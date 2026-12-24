//! Метаданные аудиофайлов через ffprobe: один процесс на файл.

use crate::ffmpeg::apply_no_window;
use crate::models::{
  AnalyzeProgressEvent, FileAnalysis, FileInfo, FileSummary, FileTags,
};
use rayon::prelude::*;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::{AppHandle, Emitter, Manager};

fn get_from_obj_case_insensitive(
  obj: &serde_json::Map<String, serde_json::Value>,
  key: &str,
) -> Option<String> {
  for (k, v) in obj {
    if k.eq_ignore_ascii_case(key) {
      let s = v.as_str()?.trim();
      return if s.is_empty() { None } else { Some(s.to_string()) };
    }
  }
  None
}

/// Теги формата и первого потока с тегами из уже распарсенного JSON ffprobe.
fn extract_tag_maps<'a>(
  json: &'a serde_json::Value,
) -> (
  Option<&'a serde_json::Map<String, serde_json::Value>>,
  Option<&'a serde_json::Map<String, serde_json::Value>>,
) {
  let format_tags = json
    .get("format")
    .and_then(|f| f.get("tags"))
    .and_then(|t| t.as_object());
  let stream_tags = json
    .get("streams")
    .and_then(|s| s.as_array())
    .and_then(|arr| {
      arr
        .iter()
        .find_map(|stream| stream.get("tags").and_then(|t| t.as_object()))
    });
  (format_tags, stream_tags)
}

fn lookup_tag(
  format_tags: Option<&serde_json::Map<String, serde_json::Value>>,
  stream_tags: Option<&serde_json::Map<String, serde_json::Value>>,
  keys: &[&str],
) -> Option<String> {
  for key in keys {
    if let Some(v) = format_tags.and_then(|m| get_from_obj_case_insensitive(m, key)) {
      return Some(v);
    }
    if let Some(v) = stream_tags.and_then(|m| get_from_obj_case_insensitive(m, key)) {
      return Some(v);
    }
  }
  None
}

const BPM_KEYS: &[&str] = &["bpm", "tempo", "TBPM", "tmpo", "IBPM"];
const KEY_KEYS: &[&str] = &[
  "initial_key",
  "initialkey",
  "key",
  "TKEY",
  "IKEY",
  "tonality",
  "tonal",
  "key_name",
];
const RATING_KEYS: &[&str] = &["rating", "fmps_rating", "rate", "rtng"];

/// Разбирает теги из JSON: artist/title + распознанные BPM/Camelot/rating.
pub fn parse_summary_tags(json: &serde_json::Value) -> FileSummary {
  let (format_tags, stream_tags) = extract_tag_maps(json);
  let get = |keys: &[&str]| lookup_tag(format_tags, stream_tags, keys);

  let bpm = get(BPM_KEYS).and_then(|s| parse_bpm_value(&s));
  let camelot_key = get(KEY_KEYS).and_then(|k| key_to_camelot(&k));

  FileSummary {
    duration_seconds: None,
    artist: get(&["artist"]),
    title: get(&["title"]),
    tag_album: get(&["album"]),
    tag_genre: get(&["genre"]),
    tag_bpm: bpm,
    tag_camelot_key: camelot_key,
    tag_rating: get(RATING_KEYS),
  }
}

/// Один запуск ffprobe: длительность, artist/title и BPM/Camelot/rating из тегов.
pub fn probe_file_summary(ffprobe_bin: &Path, input_path: &Path) -> FileSummary {
  let mut cmd = Command::new(ffprobe_bin);
  cmd.args(["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams"]);
  cmd.arg(input_path);
  apply_no_window(&mut cmd);
  let output = match cmd.output() {
    Ok(o) if o.status.success() => o,
    _ => return FileSummary::default(),
  };
  let Ok(json) = serde_json::from_slice::<serde_json::Value>(&output.stdout) else {
    return FileSummary::default();
  };

  let mut summary = parse_summary_tags(&json);
  // Уточняем теги через Lofty: ffprobe не отдаёт рейтинг ID3 POPM и часть ключей.
  if let Some(t) = crate::tags::read_lofty_tags(input_path) {
    if t.artist.is_some() { summary.artist = t.artist; }
    if t.title.is_some() { summary.title = t.title; }
    if t.album.is_some() { summary.tag_album = t.album; }
    if t.genre.is_some() { summary.tag_genre = t.genre; }
    if let Some(bpm) = t.bpm.and_then(|b| parse_bpm_value(&b)) { summary.tag_bpm = Some(bpm); }
    if let Some(key) = t.initial_key.as_deref().and_then(key_to_camelot) { summary.tag_camelot_key = Some(key); }
    if t.rating.is_some() { summary.tag_rating = t.rating; }
  }
  summary.duration_seconds = json
    .get("format")
    .and_then(|f| f.get("duration"))
    .and_then(|d| d.as_str())
    .and_then(|s| s.trim().parse::<f64>().ok())
    .filter(|d| d.is_finite() && *d > 0.0);
  summary
}

/// Метаданные и технические параметры ИТОГОВОГО файла для USB-экспорта.
/// Запускает отдельный ffprobe: ошибка важна, чтобы не записать нулевой
/// размер/длительность в библиотеку плеера.
pub fn probe_usb_media(ffprobe_bin: &Path, input_path: &Path) -> Result<crate::models::UsbMediaInfo, String> {
  let mut cmd = Command::new(ffprobe_bin);
  cmd.args(["-v", "error", "-print_format", "json", "-show_format", "-show_streams"]);
  cmd.arg(input_path);
  apply_no_window(&mut cmd);
  let output = cmd.output().map_err(|e| format!("ffprobe не запускается: {e}"))?;
  if !output.status.success() {
    return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
  }
  let json: serde_json::Value = serde_json::from_slice(&output.stdout)
    .map_err(|e| format!("ffprobe json parse error: {e}"))?;
  let summary = parse_summary_tags(&json);
  let format = json.get("format");
  let format_tags = format.and_then(|f| f.get("tags")).and_then(|t| t.as_object());
  let streams = json.get("streams").and_then(|s| s.as_array());
  let audio = streams.and_then(|streams| {
    streams
      .iter()
      .find(|s| s.get("codec_type").and_then(|v| v.as_str()) == Some("audio"))
  });
  let stream_tags = audio.and_then(|s| s.get("tags")).and_then(|t| t.as_object());
  let get = |keys: &[&str]| lookup_tag(format_tags, stream_tags, keys);
  let number = |value: Option<&serde_json::Value>| -> Option<f64> {
    value.and_then(|v| v.as_str()).and_then(|s| s.trim().parse::<f64>().ok()).filter(|v| v.is_finite())
  };
  let duration_seconds = number(format.and_then(|f| f.get("duration"))).filter(|d| *d > 0.0)
    .ok_or_else(|| "ffprobe не сообщил длительность аудио".to_string())?;
  let sample_rate = audio.and_then(|s| number(s.get("sample_rate"))).map(|v| v.round() as u32).unwrap_or(0);
  if sample_rate == 0 {
    return Err("ffprobe не распознал аудиопоток".to_string());
  }
  let depth_keys: &[&str] = &["bits_per_raw_sample", "bits_per_sample"];
  let sample_depth = depth_keys.iter().find_map(|k| audio.and_then(|s| number(s.get(k))))
    .map(|v| v.round() as u16).filter(|v| *v > 0);
  let bitrate_bps = number(format.and_then(|f| f.get("bit_rate")))
    .or_else(|| number(audio.and_then(|s| s.get("bit_rate"))))
    .map(|v| v.round() as u64).filter(|v| *v > 0);
  let bpm = summary.tag_bpm.as_deref().and_then(|s| s.trim().parse::<f64>().ok())
    .or_else(|| get(BPM_KEYS).and_then(|s| s.trim().parse::<f64>().ok()));
  Ok(crate::models::UsbMediaInfo {
    duration_seconds,
    title: summary.title,
    artist: summary.artist,
    album: get(&["album"]),
    genre: get(&["genre"]),
    camelot_key: summary.tag_camelot_key,
    bpm,
    bitrate_bps,
    sample_rate,
    sample_depth,
  })
}

/// Полное чтение тегов для редактора (включая album/genre и «сырые» bpm/key).
/// Сначала пробуем Lofty (понимает ID3-рейтинг, MP4 tmpo, Vorbis RATING и т.п.);
/// для неподдерживаемых им форматов (WMA и пр.) откатываемся на ffprobe.
pub fn probe_file_tags(ffprobe_bin: &Path, input_path: &Path) -> Result<FileTags, String> {
  if let Some(tags) = crate::tags::read_lofty_tags(input_path) {
    return Ok(tags);
  }
  let mut cmd = Command::new(ffprobe_bin);
  cmd.args(["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams"]);
  cmd.arg(input_path);
  apply_no_window(&mut cmd);

  let output = cmd
    .output()
    .map_err(|e| format!("ffprobe не найден или не запускается: {e}"))?;
  if !output.status.success() {
    return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
  }

  let json: serde_json::Value = serde_json::from_slice(&output.stdout)
    .map_err(|e| format!("ffprobe json parse error: {e}"))?;

  let (format_tags, stream_tags) = extract_tag_maps(&json);
  let get = |keys: &[&str]| lookup_tag(format_tags, stream_tags, keys);

  Ok(FileTags {
    title: get(&["title"]),
    artist: get(&["artist"]),
    album: get(&["album"]),
    genre: get(&["genre"]),
    rating: get(RATING_KEYS),
    bpm: get(BPM_KEYS),
    initial_key: get(KEY_KEYS),
  })
}

pub fn parse_bpm_value(raw: &str) -> Option<String> {
  let s = raw.trim().replace(',', ".");
  let v = s.parse::<f64>().ok()?;
  if !v.is_finite() || v <= 0.0 {
    return None;
  }
  if (v.round() - v).abs() < 0.01 {
    Some(format!("{}", v.round() as i64))
  } else {
    Some(format!("{:.1}", v))
  }
}

fn parse_pitch_class(raw: &str) -> Option<u8> {
  let s = raw.trim().replace('♭', "b").replace('♯', "#");
  let chars: Vec<char> = s.chars().collect();
  for i in 0..chars.len() {
    let c = chars[i];
    let up = c.to_ascii_uppercase();
    let base = match up {
      'C' => 0,
      'D' => 2,
      'E' => 4,
      'F' => 5,
      'G' => 7,
      'A' => 9,
      'B' => 11,
      _ => continue,
    };

    let mut semi = base;
    if i + 1 < chars.len() {
      let next = chars[i + 1];
      if next == '#' {
        semi = (semi + 1) % 12;
      } else if next == 'b' {
        semi = (semi + 11) % 12;
      }
    }
    return Some(semi);
  }
  None
}

pub fn key_to_camelot(raw: &str) -> Option<String> {
  let trimmed = raw.trim();
  if trimmed.is_empty() {
    return None;
  }

  // Already in camelot form: 1A..12B
  let no_space = trimmed.replace(' ', "");
  let upper = no_space.to_ascii_uppercase();
  if upper.len() >= 2 {
    let last = upper.chars().last()?;
    let letter = match last {
      'A' | 'B' => last,
      _ => '\0',
    };
    if letter != '\0' {
      let num_part = &upper[..upper.len() - 1];
      if let Ok(n) = num_part.parse::<u32>() {
        if (1..=12).contains(&n) {
          return Some(format!("{}{}", n, letter));
        }
      }
    }
  }

  let is_minor = {
    let lower = trimmed.to_ascii_lowercase();
    lower.contains("minor") || lower.contains("min") || lower.ends_with('m')
  };
  let mode_letter = if is_minor { 'A' } else { 'B' };

  let semi = parse_pitch_class(trimmed)?;
  // minor (A): 1A=Abm ... 12A=Dbm
  let minor_map: [u32; 12] = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];
  // major (B): 1B=B ... 12B=E
  let major_map: [u32; 12] = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];

  let n = if is_minor { minor_map[semi as usize] } else { major_map[semi as usize] };
  Some(format!("{}{}", n, mode_letter))
}

fn file_info_from_summary(p: String, name: String, bytes: u64, summary: FileSummary) -> FileInfo {
  FileInfo {
    path: p,
    name,
    bytes,
    duration_seconds: summary.duration_seconds,
    artist: summary.artist,
    title: summary.title,
    tag_album: summary.tag_album,
    tag_genre: summary.tag_genre,
    tag_bpm: summary.tag_bpm,
    tag_camelot_key: summary.tag_camelot_key,
    tag_rating: summary.tag_rating,
  }
}

fn file_name_of(path: &Path, fallback: &str) -> String {
  path
    .file_name()
    .and_then(|s| s.to_str())
    .unwrap_or(fallback)
    .to_string()
}

/// Разрешает WebView читать конкретный файл через asset-протокол (нужно для
/// `convertFileSrc` при воспроизведении и декодировании в analyse).
/// Вместо глобального scope `**` в tauri.conf.json доступ выдаётся точечно
/// только для путей, выбранных пользователем и прошедших через backend.
fn allow_asset_access(app: &AppHandle, paths: &[String]) {
  let scope = app.asset_protocol_scope();
  for p in paths {
    if let Err(e) = scope.allow_file(p) {
      eprintln!("[setmix] не удалось разрешить asset-доступ к '{p}': {e}");
    }
  }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DroppedFolderNode {
  pub name: String,
  pub path: String,
  pub audio_files: Vec<String>,
  pub subfolders: Vec<DroppedFolderNode>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DroppedScanResult {
  pub audio_files: Vec<String>,
  pub folders: Vec<DroppedFolderNode>,
}

fn is_supported_audio_file(path: &Path) -> bool {
  let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
    return false;
  };
  matches!(
    ext.to_ascii_lowercase().as_str(),
    "mp3" | "flac" | "wav" | "aac" | "m4a" | "ogg" | "opus" | "aiff" | "aif" | "wma" | "alac" | "webm"
  )
}

fn scan_folder(dir: &Path, depth: usize) -> Option<DroppedFolderNode> {
  if depth > 16 || !dir.is_dir() {
    return None;
  }
  let entries = std::fs::read_dir(dir).ok()?;
  let mut audio_files: Vec<String> = Vec::new();
  let mut subfolders: Vec<DroppedFolderNode> = Vec::new();
  for entry in entries.flatten() {
    let p = entry.path();
    if p.is_dir() {
      if let Some(sub) = scan_folder(&p, depth + 1) {
        subfolders.push(sub);
      }
    } else if p.is_file() && is_supported_audio_file(&p) {
      audio_files.push(p.to_string_lossy().into_owned());
    }
  }
  audio_files.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
  subfolders.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
  if audio_files.is_empty() && subfolders.is_empty() {
    return None;
  }
  let name = dir
    .file_name()
    .and_then(|s| s.to_str())
    .unwrap_or("Папка")
    .to_string();
  Some(DroppedFolderNode {
    name,
    path: dir.to_string_lossy().into_owned(),
    audio_files,
    subfolders,
  })
}

/// Разбирает пути, перетащенные из ОС: разделяет отдельные аудиофайлы
/// и рекурсивно сканирует папки (с подпапками) для таблицы и библиотеки.
#[tauri::command]
pub async fn scan_dropped_paths(paths: Vec<String>) -> Result<DroppedScanResult, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let mut audio_files: Vec<String> = Vec::new();
    let mut folders: Vec<DroppedFolderNode> = Vec::new();
    for raw in paths {
      let trimmed = raw.trim();
      if trimmed.is_empty() {
        continue;
      }
      let p = PathBuf::from(trimmed);
      if p.is_dir() {
        if let Some(node) = scan_folder(&p, 0) {
          folders.push(node);
        }
      } else if p.is_file() && is_supported_audio_file(&p) {
        audio_files.push(p.to_string_lossy().into_owned());
      }
    }
    Ok(DroppedScanResult { audio_files, folders })
  })
  .await
  .map_err(|e| format!("Ошибка фонового сканирования: {e}"))?
}

#[tauri::command]
pub async fn get_file_infos(app: AppHandle, paths: Vec<String>) -> Result<Vec<FileInfo>, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let ffprobe_bin = crate::ffmpeg::resolve_binary(&app, "ffprobe")?;
    let file_paths: Vec<String> = paths
      .into_iter()
      .filter(|p| !Path::new(p).is_dir())
      .collect();
    allow_asset_access(&app, &file_paths);
    file_paths
      .into_par_iter()
      .map(|p| -> Result<FileInfo, String> {
        let path = PathBuf::from(&p);
        let meta = std::fs::metadata(&path).map_err(|e| format!("Не удалось прочитать файл: {p} ({e})"))?;
        let name = file_name_of(&path, &p);
        let summary = probe_file_summary(&ffprobe_bin, &path);
        Ok(file_info_from_summary(p, name, meta.len(), summary))
      })
      .collect::<Result<Vec<_>, _>>()
  })
  .await
  .map_err(|e| format!("Ошибка фонового чтения метаданных: {e}"))?
}

#[tauri::command]
pub async fn get_file_infos_enriched(app: AppHandle, paths: Vec<String>) -> Result<Vec<FileInfo>, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let ffprobe_bin = crate::ffmpeg::resolve_binary(&app, "ffprobe")?;
    allow_asset_access(&app, &paths);
    Ok(
      paths
        .into_par_iter()
        .filter_map(|p| {
          let path = PathBuf::from(&p);
          let meta = std::fs::metadata(&path).ok()?;
          let name = file_name_of(&path, &p);
          let summary = probe_file_summary(&ffprobe_bin, &path);
          Some(file_info_from_summary(p, name, meta.len(), summary))
        })
        .collect(),
    )
  })
  .await
  .map_err(|e| format!("Ошибка фонового чтения метаданных: {e}"))?
}

#[tauri::command]
pub fn analyze_files(app: AppHandle, paths: Vec<String>) -> Result<Vec<FileAnalysis>, String> {
  let ffprobe_bin = crate::ffmpeg::resolve_binary(&app, "ffprobe")?;
  allow_asset_access(&app, &paths);
  let total = paths.len();
  let mut out = Vec::with_capacity(total);

  for (idx, p) in paths.into_iter().enumerate() {
    let path = PathBuf::from(&p);
    let summary = probe_file_summary(&ffprobe_bin, &path);
    out.push(FileAnalysis {
      path: p,
      bpm: summary.tag_bpm,
      camelot_key: summary.tag_camelot_key,
    });

    let _ = app.emit(
      "analysis://progress",
      AnalyzeProgressEvent {
        current: idx + 1,
        total,
      },
    );
  }

  Ok(out)
}
