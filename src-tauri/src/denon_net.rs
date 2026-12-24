//! Автопоиск Denon Prime (StagelinQ UDP 51337) и безопасная синхронизация
//! плейлистов по SSH/SFTP (только merge в существующую `m.db`, с автобэкапом).

use crate::models::{ExportPlaylistBatch, ExportSetParams, ExportSetProgressEvent};
use crate::usb_export::build_engine_track_from_media;
use russh::client::{self, Handle};
use russh::keys::PublicKey;
use russh_sftp::client::SftpSession;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::net::UdpSocket;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

const STAGELINQ_PORT: u16 = 51337;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DenonNetConfig {
  pub ip: String,
  pub port: u16,
  pub username: String,
  #[serde(default)]
  pub password: String,
  #[serde(default)]
  pub last_mount: Option<String>,
}

impl Default for DenonNetConfig {
  fn default() -> Self {
    Self {
      ip: String::new(),
      port: 22,
      username: "root".into(),
      password: String::new(),
      last_mount: None,
    }
  }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredDenonDevice {
  pub ip: String,
  pub name: String,
  pub software: String,
  pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DenonDrive {
  pub mount_path: String,
  pub label: String,
  pub free_mb: Option<u64>,
  pub has_db: bool,
  pub db_locked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DenonNetworkExportParams {
  pub config: DenonNetConfig,
  pub mount_path: String,
  pub playlists: Vec<ExportPlaylistBatch>,
  #[serde(default)]
  pub allow_restart: bool,
  #[serde(default)]
  pub rename_by_template: bool,
  #[serde(default = "default_true")]
  pub include_bpm: bool,
  #[serde(default = "default_true")]
  pub include_key: bool,
  #[serde(default)]
  pub should_convert: bool,
  #[serde(default = "default_mp3")]
  pub output_format: String,
  #[serde(default = "default_max")]
  pub quality: String,
}

fn default_true() -> bool { true }
fn default_mp3() -> String { "mp3".into() }
fn default_max() -> String { "max".into() }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DenonNetworkExportResult {
  /// `"done"` | `"needs_restart"`
  pub status: String,
  pub uploaded_files: usize,
  pub reused_files: usize,
  pub playlists_count: usize,
  pub restarted: bool,
  pub message: String,
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
  let base = app
    .path()
    .app_data_dir()
    .map_err(|e| format!("Не удалось определить папку данных приложения: {e}"))?;
  fs::create_dir_all(&base).map_err(|e| format!("Не удалось создать папку данных: {e}"))?;
  Ok(base.join("denon_net.json"))
}

#[tauri::command]
pub fn load_denon_net_config(app: AppHandle) -> Result<DenonNetConfig, String> {
  let p = config_path(&app)?;
  if !p.is_file() {
    return Ok(DenonNetConfig::default());
  }
  let raw = fs::read_to_string(&p).map_err(|e| format!("Не удалось прочитать настройки Denon: {e}"))?;
  Ok(serde_json::from_str(&raw).unwrap_or_default())
}

#[tauri::command]
pub fn save_denon_net_config(app: AppHandle, config: DenonNetConfig) -> Result<(), String> {
  let p = config_path(&app)?;
  let json = serde_json::to_string_pretty(&config)
    .map_err(|e| format!("Не удалось сериализовать настройки Denon: {e}"))?;
  fs::write(&p, json).map_err(|e| format!("Не удалось сохранить настройки Denon: {e}"))?;
  Ok(())
}

/// Читает UTF-16BE строку с префиксом длины u32 (формат StagelinQ).
fn read_slq_str(buf: &[u8], pos: &mut usize) -> Option<String> {
  if *pos + 4 > buf.len() {
    return None;
  }
  let len = u32::from_be_bytes([buf[*pos], buf[*pos + 1], buf[*pos + 2], buf[*pos + 3]]) as usize;
  *pos += 4;
  if len == 0 || *pos + len > buf.len() {
    return Some(String::new());
  }
  let units: Vec<u16> = buf[*pos..*pos + len]
    .chunks_exact(2)
    .map(|c| u16::from_be_bytes([c[0], c[1]]))
    .collect();
  *pos += len;
  Some(String::from_utf16_lossy(&units).trim_matches('\0').trim().to_string())
}

fn parse_stagelinq_packet(buf: &[u8], ip: String) -> Option<DiscoveredDenonDevice> {
  if buf.len() < 24 || &buf[0..4] != b"airD" {
    return None;
  }
  // 4 bytes magic + 16 bytes token
  let mut pos = 20;
  let name = read_slq_str(buf, &mut pos).unwrap_or_else(|| "Denon Prime".into());
  let _event = read_slq_str(buf, &mut pos);
  let software = read_slq_str(buf, &mut pos).unwrap_or_default();
  let version = read_slq_str(buf, &mut pos).unwrap_or_default();
  Some(DiscoveredDenonDevice {
    ip,
    name: if name.is_empty() { "Denon Prime".into() } else { name },
    software,
    version,
  })
}

/// Автопоиск устройств Denon в локальной сети по StagelinQ (UDP 51337).
#[tauri::command]
pub async fn discover_denon_devices() -> Result<Vec<DiscoveredDenonDevice>, String> {
  tauri::async_runtime::spawn_blocking(move || -> Result<Vec<DiscoveredDenonDevice>, String> {
    let socket = UdpSocket::bind(("0.0.0.0", STAGELINQ_PORT)).map_err(|e| {
      format!("Не удалось открыть UDP-порт {STAGELINQ_PORT} для поиска Denon (возможно, занят другой программой): {e}")
    })?;
    let _ = socket.set_read_timeout(Some(Duration::from_millis(350)));
    let _ = socket.set_broadcast(true);

    let deadline = Instant::now() + Duration::from_millis(2600);
    let mut found: HashMap<String, DiscoveredDenonDevice> = HashMap::new();
    let mut buf = [0u8; 2048];
    while Instant::now() < deadline {
      if let Ok((n, addr)) = socket.recv_from(&mut buf) {
        let ip = addr.ip().to_string();
        if let Some(dev) = parse_stagelinq_packet(&buf[..n], ip.clone()) {
          found.entry(ip).or_insert(dev);
        }
      }
    }
    let mut out: Vec<DiscoveredDenonDevice> = found.into_values().collect();
    out.sort_by(|a, b| a.ip.cmp(&b.ip));
    Ok(out)
  })
  .await
  .map_err(|e| format!("Ошибка потока поиска: {e}"))?
}

struct SshHandler;
#[async_trait::async_trait]
impl client::Handler for SshHandler {
  type Error = russh::Error;
  async fn check_server_key(&mut self, _server_public_key: &PublicKey) -> Result<bool, Self::Error> {
    Ok(true)
  }
}

async fn connect_ssh(cfg: &DenonNetConfig) -> Result<Handle<SshHandler>, String> {
  let ip = cfg.ip.trim();
  if ip.is_empty() {
    return Err("Укажите IP-адрес устройства Denon.".into());
  }
  let port = if cfg.port == 0 { 22 } else { cfg.port };
  let ssh_cfg = Arc::new(client::Config {
    inactivity_timeout: Some(Duration::from_secs(30)),
    ..Default::default()
  });
  let mut handle = tokio::time::timeout(
    Duration::from_secs(8),
    client::connect(ssh_cfg, (ip, port), SshHandler),
  )
  .await
  .map_err(|_| format!("Превышено время ожидания подключения к {ip}:{port}. Проверьте Wi-Fi/сеть и включено ли устройство."))?
  .map_err(|e| format!("Не удалось подключиться по SSH к {ip}:{port}: {e}"))?;

  let user = if cfg.username.trim().is_empty() { "root" } else { cfg.username.trim() };
  let mut auth = handle
    .authenticate_password(user, &cfg.password)
    .await
    .map_err(|e| format!("Ошибка авторизации SSH: {e}"))?;
  if !auth && cfg.password.is_empty() {
    auth = handle
      .authenticate_none(user)
      .await
      .unwrap_or(false);
  }
  if !auth {
    return Err("Неверный логин или пароль SSH на устройстве Denon.".into());
  }
  Ok(handle)
}

async fn exec_ssh(handle: &Handle<SshHandler>, cmd: &str) -> Result<String, String> {
  let mut channel = handle
    .channel_open_session()
    .await
    .map_err(|e| format!("Не удалось открыть SSH-сессию: {e}"))?;
  channel
    .exec(true, cmd)
    .await
    .map_err(|e| format!("Не удалось выполнить команду на устройстве: {e}"))?;
  let mut out = Vec::new();
  loop {
    let Some(msg) = channel.wait().await else { break };
    match msg {
      russh::ChannelMsg::Data { data } => out.extend_from_slice(&data),
      russh::ChannelMsg::ExtendedData { data, .. } => out.extend_from_slice(&data),
      russh::ChannelMsg::Eof | russh::ChannelMsg::Close => break,
      _ => {}
    }
  }
  Ok(String::from_utf8_lossy(&out).into_owned())
}

async fn list_drives_async(cfg: &DenonNetConfig) -> Result<Vec<DenonDrive>, String> {
  let handle = connect_ssh(cfg).await?;
  let script = r#"
for root in /media/* /mnt/* /run/media/*/*; do
  [ -d "$root/Engine Library" ] || continue
  db="$root/Engine Library/Database2/m.db"
  has_db=0; [ -f "$db" ] && has_db=1
  locked=0
  if [ "$has_db" -eq 1 ]; then
    if command -v fuser >/dev/null 2>&1; then
      fuser "$db" >/dev/null 2>&1 && locked=1
    elif ls -l /proc/*/fd/* 2>/dev/null | grep -F "$db" >/dev/null 2>&1; then
      locked=1
    fi
  fi
  free_mb=$(df -m "$root" 2>/dev/null | awk 'NR==2{print $4}')
  echo "DRIVE|$root|$has_db|$locked|${free_mb:-0}"
done
"#;
  let output = exec_ssh(&handle, script).await?;
  let mut drives = Vec::new();
  for line in output.lines() {
    let Some(rest) = line.strip_prefix("DRIVE|") else { continue };
    let parts: Vec<&str> = rest.split('|').collect();
    if parts.len() < 4 { continue }
    let mount_path = parts[0].trim().to_string();
    let label = Path::new(&mount_path)
      .file_name()
      .and_then(|s| s.to_str())
      .unwrap_or(&mount_path)
      .to_string();
    let has_db = parts[1].trim() == "1";
    let db_locked = parts[2].trim() == "1";
    let free_mb = parts.get(3).and_then(|v| v.trim().parse::<u64>().ok());
    drives.push(DenonDrive { mount_path, label, free_mb, has_db, db_locked });
  }
  if drives.is_empty() {
    return Err("На устройстве не найдено ни одного накопителя с папкой «Engine Library».".into());
  }
  Ok(drives)
}

#[tauri::command]
pub async fn list_denon_drives(config: DenonNetConfig) -> Result<Vec<DenonDrive>, String> {
  list_drives_async(&config).await
}

fn sftp_norm(p: &str) -> String {
  p.replace('\\', "/")
}

#[tauri::command]
pub async fn export_denon_network(
  app: AppHandle,
  params: DenonNetworkExportParams,
) -> Result<DenonNetworkExportResult, String> {
  if params.playlists.is_empty() {
    return Err("Выберите хотя бы один плейлист для отправки на Denon.".into());
  }
  let mount = params.mount_path.trim().trim_end_matches('/').to_string();
  if mount.is_empty() {
    return Err("Выберите накопитель (SD/USB) на устройстве Denon.".into());
  }

  let handle = connect_ssh(&params.config).await?;

  // Проверяем наличие m.db и занята ли она Engine OS
  let remote_db = format!("{mount}/Engine Library/Database2/m.db");
  let check_cmd = format!(
    r#"if [ ! -f "{db}" ]; then echo "MISSING"; elif command -v fuser >/dev/null 2>&1 && fuser "{db}" >/dev/null 2>&1; then echo "LOCKED"; elif ls -l /proc/*/fd/* 2>/dev/null | grep -F "{db}" >/dev/null 2>&1; then echo "LOCKED"; else echo "FREE"; fi"#,
    db = remote_db
  );
  let state = exec_ssh(&handle, &check_cmd).await?;
  if state.contains("MISSING") {
    return Err(format!("На накопителе {mount} не найдена база Engine Library/Database2/m.db."));
  }
  let db_locked = state.contains("LOCKED");

  // Дедуплицируем треки по всем выбранным плейлистам
  let mut unique_items = Vec::new();
  let mut by_path: HashMap<String, usize> = HashMap::new();
  let mut pl_indices: Vec<(String, Vec<usize>)> = Vec::new();
  for b in &params.playlists {
    if b.items.is_empty() { continue; }
    let mut idxs = Vec::with_capacity(b.items.len());
    for item in &b.items {
      let key = sftp_norm(&item.path).to_lowercase();
      let idx = if let Some(&e) = by_path.get(&key) { e } else {
        let next = unique_items.len();
        by_path.insert(key, next);
        unique_items.push(item.clone());
        next
      };
      idxs.push(idx);
    }
    let name = if b.name.trim().is_empty() { "Setmix".to_string() } else { b.name.trim().to_string() };
    pl_indices.push((name, idxs));
  }
  if unique_items.is_empty() {
    return Err("В выбранных плейлистах нет треков.".into());
  }

  let ffprobe = crate::ffmpeg::resolve_binary(&app, "ffprobe")?;
  let temp_root = std::env::temp_dir().join(format!("setmix-denon-net-{}", uuid::Uuid::new_v4()));
  fs::create_dir_all(&temp_root).map_err(|e| format!("Не удалось создать временную папку: {e}"))?;

  let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
  let template_params = ExportSetParams {
    dest_dir: String::new(),
    items: unique_items.clone(),
    rename_by_template: params.rename_by_template,
    include_bpm: params.include_bpm,
    include_key: params.include_key,
    should_convert: params.should_convert,
    output_format: params.output_format.clone(),
    quality: params.quality.clone(),
  };

  let ch = handle
    .channel_open_session()
    .await
    .map_err(|e| format!("Не удалось открыть SFTP-канал: {e}"))?;
  ch.request_subsystem(true, "sftp")
    .await
    .map_err(|e| format!("SFTP недоступен на устройстве Denon: {e}"))?;
  let sftp = SftpSession::new(ch.into_stream())
    .await
    .map_err(|e| format!("Ошибка инициализации SFTP: {e}"))?;

  let total = unique_items.len();
  let mut engine_tracks = Vec::with_capacity(total);
  let mut uploaded_files = 0usize;
  let mut reused_files = 0usize;

  // Индексируем уже существующие аудиофайлы на диске Denon (по имени + размеру),
  // чтобы не заливать повторно треки, которые уже лежат в других папках.
  let mut existing_by_name_size: HashMap<(String, u64), PathBuf> = HashMap::new();
  let scan_cmd = format!(
    r#"find "{mount}" -maxdepth 6 -type f \( -iname "*.mp3" -o -iname "*.flac" -o -iname "*.wav" -o -iname "*.aiff" -o -iname "*.aif" -o -iname "*.m4a" -o -iname "*.aac" -o -iname "*.ogg" \) -exec stat -c "%s	%n" {{}} + 2>/dev/null"#
  );
  if let Ok(Ok(listing)) = tokio::time::timeout(Duration::from_secs(15), exec_ssh(&handle, &scan_cmd)).await {
    let prefix = format!("{}/", mount.trim_end_matches('/'));
    for line in listing.lines() {
      let Some((sz_str, full_path)) = line.split_once('\t') else { continue };
      let Ok(sz) = sz_str.trim().parse::<u64>() else { continue };
      let rel_str = full_path.trim().strip_prefix(&prefix).unwrap_or(full_path.trim());
      if rel_str.is_empty() { continue; }
      let fname = Path::new(rel_str)
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_lowercase());
      if let Some(name) = fname {
        existing_by_name_size.entry((name, sz)).or_insert_with(|| PathBuf::from(rel_str));
      }
    }
  }

  for (idx, item) in unique_items.iter().enumerate() {
    let input = Path::new(&item.path);
    if !input.is_file() {
      let _ = fs::remove_dir_all(&temp_root);
      return Err(format!("Файл не найден на ПК: {}", item.path));
    }
    let display_name = input.file_name().and_then(|s| s.to_str()).unwrap_or("").to_string();
    let _ = app.emit(
      "usb://export-progress",
      ExportSetProgressEvent {
        current: idx + 1,
        total,
        name: display_name.clone(),
        percent: Some((idx as f64 / total.max(1) as f64) * 100.0),
        speed_mb_s: None,
      },
    );

    let media = crate::probe::probe_usb_media(&ffprobe, input)
      .map_err(|e| format!("Не удалось прочитать метаданные '{}': {e}", item.path))?;
    let artist = item.artist.as_deref().or(media.artist.as_deref()).unwrap_or("Unknown Artist").trim();
    let album = media.album.as_deref().unwrap_or("Unknown Album").trim();
    let safe = |s: &str, fb: &str| {
      let c: String = s.chars().map(|ch| if matches!(ch, '<'|'>'|':'|'"'|'/'|'\\'|'|'|'?'|'*') { '_' } else { ch }).collect();
      let t = c.trim().trim_matches('.').to_string();
      if t.is_empty() { fb.to_string() } else { t }
    };
    let fa = safe(artist, "Unknown Artist");
    let fl = safe(album, "Unknown Album");
    let ext = input.extension().and_then(|s| s.to_str()).unwrap_or("mp3").to_ascii_lowercase();
    let base = crate::export::build_base_name(item, idx, input, &template_params);
    let filename = format!("{base}.{ext}");
    let orig_name_lower = input
      .file_name()
      .and_then(|s| s.to_str())
      .map(|s| s.to_lowercase())
      .unwrap_or_default();
    let file_size = fs::metadata(input).map(|m| m.len()).unwrap_or(0);

    let mut rel = PathBuf::from("Contents").join(&fa).join(&fl).join(&filename);
    let remote_dir = format!("{mount}/Contents/{fa}/{fl}");
    let remote_file = format!("{remote_dir}/{filename}");

    if let Some(existing_rel) = existing_by_name_size
      .get(&(filename.to_lowercase(), file_size))
      .or_else(|| existing_by_name_size.get(&(orig_name_lower, file_size)))
    {
      rel = existing_rel.clone();
      reused_files += 1;
      let _ = app.emit(
        "usb://export-progress",
        ExportSetProgressEvent {
          current: idx + 1,
          total,
          name: display_name.clone(),
          percent: Some(((idx + 1) as f64 / total.max(1) as f64) * 100.0),
          speed_mb_s: None,
        },
      );
    } else if sftp.metadata(&remote_file).await.is_err() {
      let _ = exec_ssh(&handle, &format!(r#"mkdir -p "{remote_dir}""#)).await?;
      let data = fs::read(input).map_err(|e| format!("Не удалось прочитать '{}': {e}", item.path))?;
      let mut rf = sftp
        .create(&remote_file)
        .await
        .map_err(|e| format!("Не удалось создать файл на Denon ({remote_file}): {e}"))?;
      let chunk_size = 64 * 1024;
      let total_bytes = data.len().max(1);
      let mut sent = 0usize;
      let started = Instant::now();
      let mut last_emit = Instant::now();
      for chunk in data.chunks(chunk_size) {
        tokio::io::AsyncWriteExt::write_all(&mut rf, chunk)
          .await
          .map_err(|e| format!("Ошибка загрузки файла на Denon: {e}"))?;
        sent += chunk.len();
        if last_emit.elapsed() >= Duration::from_millis(200) || sent >= data.len() {
          let elapsed_s = started.elapsed().as_secs_f64().max(0.001);
          let speed_mb_s = (sent as f64 / (1024.0 * 1024.0)) / elapsed_s;
          let overall_pct = ((idx as f64 + (sent as f64 / total_bytes as f64)) / total.max(1) as f64) * 100.0;
          let _ = app.emit(
            "usb://export-progress",
            ExportSetProgressEvent {
              current: idx + 1,
              total,
              name: display_name.clone(),
              percent: Some(overall_pct.min(100.0)),
              speed_mb_s: Some(speed_mb_s),
            },
          );
          last_emit = Instant::now();
        }
      }
      uploaded_files += 1;
    } else {
      reused_files += 1;
    }

    let et = build_engine_track_from_media(
      &app,
      item,
      input,
      input,
      &rel,
      media,
      (idx + 1) as i64,
      now as i64,
    );
    engine_tracks.push(et);
  }

  // Если база занята Engine OS и пользователь ещё не подтвердил перезапуск — выходим безопасно!
  if db_locked && !params.allow_restart {
    let _ = fs::remove_dir_all(&temp_root);
    return Ok(DenonNetworkExportResult {
      status: "needs_restart".into(),
      uploaded_files,
      reused_files,
      playlists_count: pl_indices.len(),
      restarted: false,
      message: "Файлы загружены, но база m.db сейчас открыта Engine OS. Обновить базу и перезапустить устройство?".into(),
    });
  }

  // Бэкап на самом устройстве + локальная копия
  let _ = exec_ssh(&handle, &format!(r#"cp -f "{db}" "{db}.bak""#, db = remote_db)).await?;
  let local_db = temp_root.join("m.db");
  let db_bytes = sftp
    .read(&remote_db)
    .await
    .map_err(|e| format!("Не удалось скачать m.db с устройства: {e}"))?;
  fs::write(&local_db, &db_bytes).map_err(|e| format!("Не удалось сохранить локальную копию m.db: {e}"))?;

  if let Ok(base) = app.path().app_data_dir() {
    let bdir = base.join("denon_backups");
    let _ = fs::create_dir_all(&bdir);
    let _ = fs::write(bdir.join(format!("m-{now}.db.bak")), &db_bytes);
  }

  let eng_pls: Vec<enginedb::EnginePlaylist> = pl_indices
    .iter()
    .enumerate()
    .map(|(i, (name, idxs))| enginedb::EnginePlaylist {
      id: (i + 1) as i64,
      parent_id: 0,
      title: name.clone(),
      track_ids: idxs.iter().map(|&idx| (idx + 1) as i64).collect(),
    })
    .collect();
  enginedb::merge_engine_m_db(&local_db, &engine_tracks, &eng_pls)
    .map_err(|e| format!("Не удалось обновить m.db: {e}"))?;

  if db_locked && params.allow_restart {
    let _ = exec_ssh(&handle, "systemctl stop engine.service 2>/dev/null || killall -TERM engine 2>/dev/null || true; sleep 1").await;
  }

  let merged_bytes = fs::read(&local_db).map_err(|e| format!("Не удалось прочитать обновлённую m.db: {e}"))?;
  let remote_tmp = format!("{remote_db}.tmp");
  let mut wf = sftp
    .create(&remote_tmp)
    .await
    .map_err(|e| format!("Не удалось записать временную m.db на Denon: {e}"))?;
  tokio::io::AsyncWriteExt::write_all(&mut wf, &merged_bytes)
    .await
    .map_err(|e| format!("Ошибка загрузки m.db на Denon: {e}"))?;
  drop(wf);
  let _ = exec_ssh(&handle, &format!(r#"mv -f "{tmp}" "{db}" && sync"#, tmp = remote_tmp, db = remote_db)).await?;
  let _ = fs::remove_dir_all(&temp_root);

  let mut restarted = false;
  if db_locked && params.allow_restart {
    restarted = true;
    let _ = exec_ssh(&handle, "sync && (systemctl start engine.service || systemctl restart engine.service || reboot) &").await;
  }

  Ok(DenonNetworkExportResult {
    status: "done".into(),
    uploaded_files,
    reused_files,
    playlists_count: pl_indices.len(),
    restarted,
    message: if restarted {
      "База успешно обновлена, сервис Engine перезапускается для применения изменений.".into()
    } else {
      "Плейлисты успешно добавлены на устройство Denon.".into()
    },
  })
}

async fn open_sftp(handle: &Handle<SshHandler>) -> Result<SftpSession, String> {
  let ch = handle
    .channel_open_session()
    .await
    .map_err(|e| format!("Не удалось открыть SFTP-канал: {e}"))?;
  ch.request_subsystem(true, "sftp")
    .await
    .map_err(|e| format!("SFTP недоступен на устройстве Denon: {e}"))?;
  SftpSession::new(ch.into_stream())
    .await
    .map_err(|e| format!("Ошибка инициализации SFTP: {e}"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DenonRemotePlaylist {
  pub id: i64,
  pub title: String,
  pub track_count: i64,
}

#[tauri::command]
pub async fn list_denon_playlists(
  config: DenonNetConfig,
  mount_path: String,
) -> Result<Vec<DenonRemotePlaylist>, String> {
  let mount = mount_path.trim().trim_end_matches('/').to_string();
  let remote_db = format!("{mount}/Engine Library/Database2/m.db");
  let handle = connect_ssh(&config).await?;
  let sftp = open_sftp(&handle).await?;
  let db_bytes = sftp
    .read(&remote_db)
    .await
    .map_err(|e| format!("Не удалось прочитать m.db с устройства: {e}"))?;
  let tmp = std::env::temp_dir().join(format!("setmix-denon-list-{}.db", std::process::id()));
  fs::write(&tmp, &db_bytes).map_err(|e| format!("Не удалось сохранить временную m.db: {e}"))?;
  let rows = enginedb::list_engine_playlists(&tmp)
    .map_err(|e| format!("Не удалось прочитать список плейлистов: {e}"));
  let _ = fs::remove_file(&tmp);
  Ok(
    rows?
      .into_iter()
      .map(|(id, title, track_count)| DenonRemotePlaylist { id, title, track_count })
      .collect(),
  )
}

#[tauri::command]
pub async fn delete_denon_playlist(
  app: AppHandle,
  config: DenonNetConfig,
  mount_path: String,
  playlist_id: i64,
  allow_restart: bool,
) -> Result<DenonNetworkExportResult, String> {
  let mount = mount_path.trim().trim_end_matches('/').to_string();
  let remote_db = format!("{mount}/Engine Library/Database2/m.db");
  let handle = connect_ssh(&config).await?;
  let db_locked = exec_ssh(&handle, &format!(r#"fuser "{db}" 2>/dev/null || lsof "{db}" 2>/dev/null"#, db = remote_db))
    .await
    .map(|s| !s.trim().is_empty())
    .unwrap_or(false);

  if db_locked && !allow_restart {
    return Ok(DenonNetworkExportResult {
      status: "needs_restart".into(),
      uploaded_files: 0,
      reused_files: 0,
      playlists_count: 0,
      restarted: false,
      message: "База m.db сейчас открыта Engine OS. Удалить плейлист и перезапустить сервис Engine?".into(),
    });
  }

  let sftp = open_sftp(&handle).await?;
  let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
  let _ = exec_ssh(&handle, &format!(r#"cp -f "{db}" "{db}.bak""#, db = remote_db)).await?;
  let db_bytes = sftp
    .read(&remote_db)
    .await
    .map_err(|e| format!("Не удалось скачать m.db с устройства: {e}"))?;
  let tmp = std::env::temp_dir().join(format!("setmix-denon-del-{now}.db"));
  fs::write(&tmp, &db_bytes).map_err(|e| format!("Не удалось сохранить временную m.db: {e}"))?;
  if let Ok(base) = app.path().app_data_dir() {
    let bdir = base.join("denon_backups");
    let _ = fs::create_dir_all(&bdir);
    let _ = fs::write(bdir.join(format!("m-{now}.db.bak")), &db_bytes);
  }
  enginedb::delete_engine_playlist(&tmp, playlist_id)
    .map_err(|e| format!("Не удалось удалить плейлист из m.db: {e}"))?;

  if db_locked && allow_restart {
    let _ = exec_ssh(&handle, "systemctl stop engine.service 2>/dev/null || killall -TERM engine 2>/dev/null || true; sleep 1").await;
  }

  let merged_bytes = fs::read(&tmp).map_err(|e| format!("Не удалось прочитать обновлённую m.db: {e}"))?;
  let _ = fs::remove_file(&tmp);
  let remote_tmp = format!("{remote_db}.tmp");
  let mut wf = sftp
    .create(&remote_tmp)
    .await
    .map_err(|e| format!("Не удалось записать временную m.db на Denon: {e}"))?;
  tokio::io::AsyncWriteExt::write_all(&mut wf, &merged_bytes)
    .await
    .map_err(|e| format!("Ошибка загрузки m.db на Denon: {e}"))?;
  drop(wf);
  let _ = exec_ssh(&handle, &format!(r#"mv -f "{tmp}" "{db}" && sync"#, tmp = remote_tmp, db = remote_db)).await?;

  let mut restarted = false;
  if db_locked && allow_restart {
    restarted = true;
    let _ = exec_ssh(&handle, "sync && (systemctl start engine.service || systemctl restart engine.service || reboot) &").await;
  }

  Ok(DenonNetworkExportResult {
    status: "done".into(),
    uploaded_files: 0,
    reused_files: 0,
    playlists_count: 0,
    restarted,
    message: if restarted {
      "Плейлист удалён, сервис Engine перезапускается.".into()
    } else {
      "Плейлист удалён с устройства Denon.".into()
    },
  })
}
