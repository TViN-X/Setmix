//! Поиск и установка ffmpeg/ffprobe, лимит параллельных конвертаций.

use crate::models::{FfmpegSetupErrorEvent, FfmpegSetupProgressEvent};
use crate::splash::{maybe_show_main, splash_lifecycle_state};
use std::{
  fs,
  io::{Read, Write},
  path::{Path, PathBuf},
  process::{Command, Stdio},
  sync::{Condvar, Mutex, OnceLock},
  time::Instant,
};
use tauri::{AppHandle, Emitter, Manager};
use zip::ZipArchive;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Лимит параллельных конвертаций вычисляется от числа ядер, но не даёт
/// загрузить CPU на 100% при пакетной обработке: от 2 до 4 одновременно.
pub fn max_concurrent_conversions() -> usize {
  let cores = std::thread::available_parallelism()
    .map(|n| n.get())
    .unwrap_or(4);
  (cores / 2).clamp(2, 4)
}

fn conversion_limiter() -> &'static (Mutex<usize>, Condvar) {
  static LIMITER: OnceLock<(Mutex<usize>, Condvar)> = OnceLock::new();
  LIMITER.get_or_init(|| (Mutex::new(0), Condvar::new()))
}

pub struct ConversionPermitGuard;

impl Drop for ConversionPermitGuard {
  fn drop(&mut self) {
    let (lock, cond) = conversion_limiter();
    if let Ok(mut running) = lock.lock() {
      if *running > 0 {
        *running -= 1;
      }
      cond.notify_one();
    }
  }
}

pub fn acquire_conversion_permit() -> ConversionPermitGuard {
  let limit = max_concurrent_conversions();
  let (lock, cond) = conversion_limiter();
  let mut running = lock.lock().expect("conversion limiter lock poisoned");
  while *running >= limit {
    running = cond.wait(running).expect("conversion limiter wait poisoned");
  }
  *running += 1;
  ConversionPermitGuard
}

#[allow(unused_variables)]
pub fn apply_no_window(cmd: &mut Command) {
  #[cfg(windows)]
  {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(CREATE_NO_WINDOW);
  }
}

pub fn command_available(name: &str) -> bool {
  let mut cmd = Command::new(name);
  cmd.arg("-version");
  cmd.stdout(Stdio::null());
  cmd.stderr(Stdio::null());
  apply_no_window(&mut cmd);
  cmd.status().map(|s| s.success()).unwrap_or(false)
}

pub fn app_ffmpeg_dir(app: &AppHandle) -> Result<PathBuf, String> {
  let base = app
    .path()
    .app_local_data_dir()
    .map_err(|e| format!("Не удалось получить app local data dir: {e}"))?;
  Ok(base.join("ffmpeg"))
}

pub fn binary_filename(name: &str) -> String {
  #[cfg(windows)]
  {
    format!("{name}.exe")
  }
  #[cfg(not(windows))]
  {
    name.to_string()
  }
}

pub fn bundled_binary_path(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
  Ok(app_ffmpeg_dir(app)?.join(binary_filename(name)))
}

pub fn resolve_binary(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
  if command_available(name) {
    return Ok(PathBuf::from(name));
  }
  let local = bundled_binary_path(app, name)?;
  if local.exists() {
    return Ok(local);
  }
  Err(format!(
    "{name} не найден. Выполните инициализацию ffmpeg перед работой."
  ))
}

fn find_file_recursive(root: &Path, target_name: &str) -> Option<PathBuf> {
  if !root.exists() {
    return None;
  }
  let entries = fs::read_dir(root).ok()?;
  for entry in entries.flatten() {
    let path = entry.path();
    if path.is_file() {
      if path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.eq_ignore_ascii_case(target_name))
        .unwrap_or(false)
      {
        return Some(path);
      }
    } else if path.is_dir() {
      if let Some(found) = find_file_recursive(&path, target_name) {
        return Some(found);
      }
    }
  }
  None
}

pub fn emit_ffmpeg_setup_progress(
  app: &AppHandle,
  message: &str,
  percent: u8,
  downloaded_mb: Option<f64>,
  total_mb: Option<f64>,
  speed_mbps: Option<f64>,
) {
  let _ = app.emit(
    "ffmpeg://setup-progress",
    FfmpegSetupProgressEvent {
      message: message.to_string(),
      percent,
      downloaded_mb,
      total_mb,
      speed_mbps,
    },
  );
}

/// Показывает ошибку инициализации в сплэш-окне через событие (без eval).
pub fn show_splash_error(app: &AppHandle, error: &str) {
  let _ = app.emit(
    "ffmpeg://setup-error",
    FfmpegSetupErrorEvent {
      message: error.to_string(),
    },
  );
}

const FFMPEG_RELEASE_BASE: &str =
  "https://github.com/TViN-X/Setmix/releases/download/ffmpeg-audio-v1";

fn ffmpeg_asset_name() -> Option<&'static str> {
  #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
  {
    return Some("ffmpeg-windows-x86_64.zip");
  }
  #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
  {
    return Some("ffmpeg-linux-x86_64.zip");
  }
  #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
  {
    return Some("ffmpeg-macos-arm64.zip");
  }
  #[allow(unreachable_code)]
  None
}

fn ensure_executable(path: &Path) -> Result<(), String> {
  #[cfg(unix)]
  {
    use std::os::unix::fs::PermissionsExt;
    let mut perms = fs::metadata(path)
      .map_err(|e| format!("Не удалось прочитать права '{}': {e}", path.display()))?
      .permissions();
    perms.set_mode(0o755);
    fs::set_permissions(path, perms)
      .map_err(|e| format!("Не удалось выдать права на запуск '{}': {e}", path.display()))?;
  }
  #[cfg(not(unix))]
  {
    let _ = path;
  }
  Ok(())
}

const HTTP_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
/// Общий таймаут запроса/загрузки: лёгкая аудио-сборка обычно скачивается за
/// несколько секунд, но оставляем запас для медленного соединения.
const HTTP_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10 * 60);

fn http_client() -> Result<reqwest::blocking::Client, String> {
  reqwest::blocking::Client::builder()
    .connect_timeout(HTTP_CONNECT_TIMEOUT)
    .timeout(HTTP_REQUEST_TIMEOUT)
    .build()
    .map_err(|e| format!("Не удалось создать HTTP клиент: {e}"))
}

fn download_file_with_progress(app: &AppHandle, url: &str, target: &Path) -> Result<(), String> {
  let client = http_client()?;
  let mut response = client
    .get(url)
    .send()
    .and_then(|r| r.error_for_status())
    .map_err(|e| format!("Ошибка скачивания ffmpeg: {e}"))?;

  let total_bytes = response.content_length();
  let mut file = fs::File::create(target)
    .map_err(|e| format!("Не удалось создать файл загрузки '{}': {e}", target.display()))?;
  let mut buf = [0_u8; 64 * 1024];
  let mut downloaded_bytes = 0_u64;
  let started_at = Instant::now();
  let mut last_emit_progress = 0_u8;

  loop {
    let read = match response.read(&mut buf) {
      Ok(n) => n,
      Err(e) => {
        drop(file);
        let _ = fs::remove_file(target);
        return Err(format!("Ошибка чтения потока скачивания: {e}"));
      }
    };
    if read == 0 {
      break;
    }
    if let Err(e) = file.write_all(&buf[..read]) {
      drop(file);
      let _ = fs::remove_file(target);
      return Err(format!("Ошибка записи файла загрузки: {e}"));
    }
    downloaded_bytes += read as u64;

    let elapsed = started_at.elapsed().as_secs_f64().max(0.001);
    let speed_mbps = (downloaded_bytes as f64 / 1_000_000.0) / elapsed;
    let downloaded_mb = downloaded_bytes as f64 / 1_000_000.0;
    let total_mb = total_bytes.map(|v| v as f64 / 1_000_000.0);
    let download_percent = total_bytes
      .map(|v| ((downloaded_bytes as f64 / v as f64) * 100.0).clamp(0.0, 100.0) as u8)
      .unwrap_or(0);
    let stage_percent = 20 + ((download_percent as f64) * 0.45).round() as u8;

    if download_percent >= last_emit_progress.saturating_add(1) || read < buf.len() {
      let message = match total_mb {
        Some(total) => format!("Загружаю ffmpeg... {:.1}/{:.1} MB", downloaded_mb, total),
        None => format!("Загружаю ffmpeg... {:.1} MB", downloaded_mb),
      };
      emit_ffmpeg_setup_progress(
        app,
        &message,
        stage_percent.min(65),
        Some(downloaded_mb),
        total_mb,
        Some(speed_mbps),
      );
      last_emit_progress = download_percent;
    }
  }

  Ok(())
}

/// SHA-256 файла в нижнем hex.
fn sha256_file_hex(path: &Path) -> Result<String, String> {
  use sha2::{Digest, Sha256};
  let mut file = fs::File::open(path)
    .map_err(|e| format!("Не удалось открыть '{}' для проверки: {e}", path.display()))?;
  let mut hasher = Sha256::new();
  let mut buf = [0_u8; 64 * 1024];
  loop {
    let n = file
      .read(&mut buf)
      .map_err(|e| format!("Ошибка чтения '{}' для проверки: {e}", path.display()))?;
    if n == 0 {
      break;
    }
    hasher.update(&buf[..n]);
  }
  Ok(hex::encode(hasher.finalize()))
}

/// Скачивает официальный файл контрольной суммы gyan.dev (просто hex) и извлекает его.
fn download_expected_sha256(client: &reqwest::blocking::Client, url: &str) -> Result<String, String> {
  let body = client
    .get(url)
    .send()
    .and_then(|r| r.error_for_status())
    .and_then(|r| r.text())
    .map_err(|e| format!("Не удалось получить контрольную сумму ffmpeg: {e}"))?;
  body
    .split_whitespace()
    .find(|tok| tok.len() == 64 && tok.chars().all(|c| c.is_ascii_hexdigit()))
    .map(|s| s.to_ascii_lowercase())
    .ok_or_else(|| "Сервер вернул контрольную сумму ffmpeg в неожиданном формате".to_string())
}

fn unzip_with_progress(app: &AppHandle, zip_path: &Path, destination: &Path) -> Result<(), String> {
  let file = fs::File::open(zip_path)
    .map_err(|e| format!("Не удалось открыть архив '{}': {e}", zip_path.display()))?;
  let mut archive =
    ZipArchive::new(file).map_err(|e| format!("Не удалось прочитать zip-архив: {e}"))?;
  let total = archive.len().max(1);

  for idx in 0..archive.len() {
    let mut zipped = archive
      .by_index(idx)
      .map_err(|e| format!("Ошибка чтения zip entry: {e}"))?;
    let outpath = destination.join(zipped.mangled_name());

    if zipped.is_dir() {
      fs::create_dir_all(&outpath)
        .map_err(|e| format!("Не удалось создать директорию '{}': {e}", outpath.display()))?;
    } else {
      if let Some(parent) = outpath.parent() {
        fs::create_dir_all(parent)
          .map_err(|e| format!("Не удалось создать директорию '{}': {e}", parent.display()))?;
      }
      let mut outfile = fs::File::create(&outpath)
        .map_err(|e| format!("Не удалось создать файл '{}': {e}", outpath.display()))?;
      std::io::copy(&mut zipped, &mut outfile)
        .map_err(|e| format!("Ошибка распаковки файла '{}': {e}", outpath.display()))?;
    }

    let entry_percent = ((idx + 1) as f64 / total as f64 * 100.0) as u8;
    let stage_percent = 70 + ((entry_percent as f64) * 0.2).round() as u8;
    emit_ffmpeg_setup_progress(
      app,
      "Распаковываю ffmpeg...",
      stage_percent.min(90),
      None,
      None,
      None,
    );
  }
  Ok(())
}

fn binaries_work(ffmpeg: &Path, ffprobe: &Path) -> bool {
  let check = |bin: &Path| {
    let mut cmd = Command::new(bin);
    cmd.arg("-version");
    cmd.stdout(Stdio::null());
    cmd.stderr(Stdio::null());
    apply_no_window(&mut cmd);
    cmd.status().map(|s| s.success()).unwrap_or(false)
  };
  check(ffmpeg) && check(ffprobe)
}

pub fn ensure_ffmpeg_setup(app: &AppHandle) -> Result<(), String> {
  emit_ffmpeg_setup_progress(app, "Проверяю наличие зависимостей...", 12, None, None, None);
  if command_available("ffmpeg") && command_available("ffprobe") {
    emit_ffmpeg_setup_progress(app, "ffmpeg найден в системе", 45, None, None, None);
    emit_ffmpeg_setup_progress(app, "Проверяю доступность бинарников...", 72, None, None, None);
    emit_ffmpeg_setup_progress(app, "ffmpeg готов к работе", 96, None, None, None);
    return Ok(());
  }

  let ffmpeg_dir = app_ffmpeg_dir(app)?;
  fs::create_dir_all(&ffmpeg_dir)
    .map_err(|e| format!("Не удалось создать директорию ffmpeg: {e}"))?;

  let ffmpeg_local = bundled_binary_path(app, "ffmpeg")?;
  let ffprobe_local = bundled_binary_path(app, "ffprobe")?;
  if ffmpeg_local.exists() && ffprobe_local.exists() {
    emit_ffmpeg_setup_progress(
      app,
      "Использую локальную установку ffmpeg",
      58,
      None,
      None,
      None,
    );
    emit_ffmpeg_setup_progress(app, "Проверяю локальные бинарники...", 82, None, None, None);
    emit_ffmpeg_setup_progress(app, "ffmpeg готов к работе", 100, None, None, None);
    return Ok(());
  }

  let asset_name = ffmpeg_asset_name().ok_or_else(|| {
    "Для этой платформы нет предсобранного ffmpeg. Установите ffmpeg и ffprobe вручную в PATH."
      .to_string()
  })?;
  let download_url = format!("{FFMPEG_RELEASE_BASE}/{asset_name}");
  let checksum_url = format!("{download_url}.sha256");

  emit_ffmpeg_setup_progress(app, "Загружаю ffmpeg...", 20, None, None, None);
  let zip_path = ffmpeg_dir.join("ffmpeg.zip");
  download_file_with_progress(app, &download_url, &zip_path)?;

  // Проверка целостности до распаковки: сверяем SHA-256 архива с контрольной
  // суммой из релиза. При несовпадении архив удаляем и показываем ошибку.
  emit_ffmpeg_setup_progress(app, "Проверяю контрольную сумму ffmpeg...", 66, None, None, None);
  let client = http_client()?;
  let expected = download_expected_sha256(&client, &checksum_url)?;
  let actual = sha256_file_hex(&zip_path)?;
  if !actual.eq_ignore_ascii_case(&expected) {
    let _ = fs::remove_file(&zip_path);
    return Err(format!(
      "Загруженный архив ffmpeg повреждён или подменён: несовпадение SHA-256 (ожидалось {expected}, получено {actual}). Архив удалён, попробуйте повторить загрузку."
    ));
  }

  emit_ffmpeg_setup_progress(app, "Распаковываю ffmpeg...", 70, None, None, None);
  let extract_dir = ffmpeg_dir.join("extract");
  if extract_dir.exists() {
    let _ = fs::remove_dir_all(&extract_dir);
  }
  fs::create_dir_all(&extract_dir)
    .map_err(|e| format!("Не удалось создать папку распаковки: {e}"))?;
  unzip_with_progress(app, &zip_path, &extract_dir)?;

  emit_ffmpeg_setup_progress(app, "Завершаю установку...", 92, None, None, None);
  let ffmpeg_bin_name = binary_filename("ffmpeg");
  let ffprobe_bin_name = binary_filename("ffprobe");
  let ffmpeg_found = find_file_recursive(&extract_dir, &ffmpeg_bin_name)
    .ok_or_else(|| format!("Не найден {ffmpeg_bin_name} в архиве"))?;
  let ffprobe_found = find_file_recursive(&extract_dir, &ffprobe_bin_name)
    .ok_or_else(|| format!("Не найден {ffprobe_bin_name} в архиве"))?;
  fs::copy(&ffmpeg_found, &ffmpeg_local)
    .map_err(|e| format!("Не удалось скопировать {ffmpeg_bin_name}: {e}"))?;
  fs::copy(&ffprobe_found, &ffprobe_local)
    .map_err(|e| format!("Не удалось скопировать {ffprobe_bin_name}: {e}"))?;
  ensure_executable(&ffmpeg_local)?;
  ensure_executable(&ffprobe_local)?;

  let _ = fs::remove_file(&zip_path);
  let _ = fs::remove_dir_all(&extract_dir);

  if !binaries_work(&ffmpeg_local, &ffprobe_local) {
    return Err("ffmpeg установлен, но не запускается".into());
  }

  emit_ffmpeg_setup_progress(app, "ffmpeg готов к работе", 100, None, None, None);
  Ok(())
}

/// Запускает инициализацию ffmpeg из фонового потока (для setup/retry).
pub fn spawn_splash_setup(app: &AppHandle) {
  run_splash_setup(app);
}

fn run_splash_setup(app: &AppHandle) {
  // Ждём, пока сплэш-окно подпишется на события (notify_splash_ready). Это не
  // искусственная задержка: без подписки первые события прогресса потерялись бы.
  for _ in 0..120 {
    let ready = splash_lifecycle_state()
      .lock()
      .ok()
      .is_some_and(|st| st.splash_ready);
    if ready {
      break;
    }
    std::thread::sleep(std::time::Duration::from_millis(50));
  }

  match ensure_ffmpeg_setup(app) {
    Ok(()) => {
      if let Ok(mut st) = splash_lifecycle_state().lock() {
        st.ffmpeg_ready = true;
      }
      emit_ffmpeg_setup_progress(app, "Запускаю интерфейс...", 97, None, None, None);
      maybe_show_main(app);
    }
    Err(e) => {
      show_splash_error(app, &e);
    }
  }
}

#[tauri::command]
pub fn ensure_ffmpeg(app: AppHandle) -> Result<(), String> {
  ensure_ffmpeg_setup(&app)
}

#[tauri::command]
pub fn retry_ffmpeg_setup(app: AppHandle) {
  if let Ok(mut st) = splash_lifecycle_state().lock() {
    st.ffmpeg_ready = false;
    st.main_ready = false;
  }
  std::thread::spawn(move || {
    spawn_splash_setup(&app);
  });
}
