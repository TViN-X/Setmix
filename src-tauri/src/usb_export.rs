//! Подготовка USB-библиотек без изменения существующих баз.
//!
//! Копии/конвертация и обе базы строятся во временной папке внутри пустой
//! выбранной папки. В корень переносятся только готовые `Contents/` и
//! `PIONEER/` либо `Engine Library/`. В отличие от dj-usb-tkit здесь пока нет
//! слияния с существующей фонотекой, ANLZ-анализов и обложек.

use crate::convert::{output_ext, quality_args};
use crate::export::build_base_name;
use crate::ffmpeg::{acquire_conversion_permit, apply_no_window, resolve_binary};
use crate::models::{
  ExportPlaylistBatch, ExportSetItem, ExportSetParams, ExportSetProgressEvent, UsbDestinationInfo,
  UsbExportParams,
};
use crate::probe::{key_to_camelot, parse_bpm_value, probe_usb_media};
use crate::tasks::{wait_for_child, TaskCancel, TaskRegistration, TaskRegistry};
use pioneer_pdb::pdb::writer::{self, Export, ExportPlaylist};
use pioneer_pdb::pdb::rows::TrackRow;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

pub const USB_EXPORT_TASK_KEY: &str = "__usb_export__";
const MEDIA_EXTENSIONS: &[&str] = &["mp3", "m4a", "mp4", "flac", "wav", "aif", "aiff"];
const CONVERT_FORMATS: &[&str] = &["mp3", "aac", "flac", "wav"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UsbTarget {
  Pioneer,
  Denon,
}

impl UsbTarget {
  fn parse(value: &str) -> Result<Self, String> {
    match value.trim().to_ascii_lowercase().as_str() {
      "pioneer" => Ok(Self::Pioneer),
      "denon" => Ok(Self::Denon),
      _ => Err("Неизвестный формат USB-экспорта. Выберите Pioneer или Denon.".into()),
    }
  }
}

#[derive(Debug, Clone)]
struct UsbTrack {
  title: String,
  artist: String,
  album: String,
  genre: String,
  /// Имя файла без каталогов.
  filename: String,
  /// `/Contents/...` — так путь хранится в export.pdb.
  content_path: String,
  ext: String,
  duration_seconds: f64,
  bpm: Option<f64>,
  camelot: Option<String>,
  rating_stars: u8,
  bitrate_bps: Option<u64>,
  sample_rate: u32,
  sample_depth: Option<u16>,
  file_bytes: u64,
  /// Анализ трека из редактора (сетка, волна, cue) — только для Denon/Engine DJ.
  engine_analysis: Option<EngineAnalysis>,
}

/// Разметка трека, которую Engine DJ принимает в `beatData`/`overviewWaveFormData`/`quickCues`.
#[derive(Debug, Clone)]
struct EngineAnalysis {
  sample_count: i64,
  grid: Vec<enginedb::GridMarker>,
  overview: Vec<[u8; 3]>,
  hot_cues: Vec<Option<enginedb::EngineCue>>,
  main_cue: Option<f64>,
}

/// Цвет тега `#rrggbb` → ARGB с непрозрачностью ff. Неизвестный цвет даёт `None`.
fn parse_cue_color(value: &str) -> Option<[u8; 4]> {
  let hex = value.trim().strip_prefix('#')?;
  if hex.len() != 6 {
    return None;
  }
  let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
  let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
  let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
  Some([0xFF, r, g, b])
}

/// Пересчитывает три полосы волны (150 бинов/сек, 0..127) в 1024 записи Engine DJ
/// (0..255), беря максимум по каждому столбцу, как это делает dj-usb-tkit для PWV4.
fn engine_overview(waveform: &[u8], bin_count: usize) -> Option<Vec<[u8; 3]>> {
  const ENTRIES: usize = 1024;
  if bin_count < ENTRIES / 4 || waveform.len() < bin_count * 3 {
    return None;
  }
  let overview: Vec<[u8; 3]> = (0..ENTRIES)
    .map(|i| {
      let start = i * bin_count / ENTRIES;
      let end = (((i + 1) * bin_count) / ENTRIES).max(start + 1).min(bin_count);
      let mut out = [0u8; 3];
      for b in start..end {
        for band in 0..3 {
          let value = waveform[b * 3 + band].min(127) * 2;
          if value > out[band] {
            out[band] = value;
          }
        }
      }
      out
    })
    .collect();
  overview.iter().any(|e| *e != [0, 0, 0]).then_some(overview)
}

/// Сетка Engine: маркер на каждый бит нет — один стартовый маркер, сдвинутый
/// к началу трека, и замыкающий за концом. Номера бит считаются от 0, первый
/// долей сетки редактора считаем даунбитом (номер 0).
fn engine_grid(bpm: f64, first_beat_ms: f64, sample_rate: u32, sample_count: i64) -> Vec<enginedb::GridMarker> {
  if !bpm.is_finite() || bpm <= 0.0 || sample_rate == 0 || sample_count <= 0 {
    return Vec::new();
  }
  let interval = 60.0 / bpm * f64::from(sample_rate);
  if !interval.is_finite() || interval <= 0.0 {
    return Vec::new();
  }
  let anchor = first_beat_ms.max(0.0) / 1000.0 * f64::from(sample_rate);
  let back = (anchor / interval).ceil();
  let head_sample = anchor - back * interval;
  let tail_beats = ((sample_count as f64 - anchor) / interval).ceil().max(1.0);
  let head = enginedb::GridMarker {
    sample_offset: head_sample,
    beat_number: -back as i64,
    beats_until_next: (back + tail_beats) as i32,
  };
  let closing = enginedb::GridMarker {
    sample_offset: anchor + tail_beats * interval,
    beat_number: tail_beats as i64,
    beats_until_next: 0,
  };
  vec![head, closing]
}

/// Разметка редактора Setmix → Engine DJ. Время переводится в сэмплы
/// итогового файла по его sample_rate. `None`, если нет валидной волны.
fn engine_analysis(analysis: &crate::analysis::TrackAnalysis, sample_rate: u32) -> Option<EngineAnalysis> {
  if sample_rate == 0 {
    return None;
  }
  use base64::Engine as _;
  let bytes = base64::engine::general_purpose::STANDARD.decode(analysis.waveform.as_bytes()).ok()?;
  let bin_count = bytes.len() / 3;
  let overview = engine_overview(&bytes, bin_count)?;
  let rate = f64::from(sample_rate);
  let sample_count = (analysis.duration_ms / 1000.0 * rate).round().max(0.0) as i64;
  let grid = engine_grid(analysis.bpm, analysis.first_beat_ms, sample_rate, sample_count);
  if grid.is_empty() {
    return None;
  }
  let mut hot_cues: Vec<Option<enginedb::EngineCue>> = Vec::with_capacity(enginedb::HOT_CUE_SLOTS);
  for slot in 0..enginedb::HOT_CUE_SLOTS {
    let cue = analysis.hot_cues.get(slot).and_then(Option::as_ref).map(|c| {
      let label = if c.label.trim().is_empty() { format!("Cue {}", slot + 1) } else { c.label.clone() };
      enginedb::EngineCue {
        label,
        sample_offset: c.position_ms.max(0.0) / 1000.0 * rate,
        argb: parse_cue_color(&c.color).unwrap_or([0xFF, 0x4E, 0xB6, 0x48]),
      }
    });
    hot_cues.push(cue);
  }
  let main_cue = analysis.main_cue_ms.map(|v| v.max(0.0) / 1000.0 * rate);
  Some(EngineAnalysis { sample_count, grid, overview, hot_cues, main_cue })
}

fn non_empty(value: Option<&str>) -> Option<String> {
  value
    .map(str::trim)
    .filter(|v| !v.is_empty())
    .map(|v| v.to_string())
}

/// Оценка из таблицы Setmix — звёзды 0–5. В уже существующих тегах также
/// встречаются шкалы POPM (0–255) и 0–100; приводим их к звёздам.
fn rating_stars(raw: Option<&str>) -> u8 {
  let Some(v) = raw.and_then(|s| s.trim().replace(',', ".").parse::<f64>().ok()) else {
    return 0;
  };
  if !v.is_finite() || v <= 0.0 {
    return 0;
  }
  let stars = if v <= 5.0 {
    v.round()
  } else if v <= 100.0 {
    v / 20.0
  } else {
    v / 51.0
  };
  stars.round().clamp(0.0, 5.0) as u8
}

fn parse_bpm(raw: &str) -> Option<f64> {
  let normalized = parse_bpm_value(raw)?;
  let bpm = normalized.parse::<f64>().ok()?;
  (bpm.is_finite() && (20.0..=1000.0).contains(&bpm)).then_some(bpm)
}

fn truncate_chars(value: &str, max: usize) -> String {
  value.chars().take(max).collect()
}

fn reserved_windows_name(name: &str) -> bool {
  let stem = name.split('.').next().unwrap_or(name).trim().to_ascii_uppercase();
  matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
    || ((stem.starts_with("COM") || stem.starts_with("LPT"))
      && stem.len() == 4
      && stem.as_bytes()[3].is_ascii_digit())
}

fn safe_component(value: &str, fallback: &str) -> String {
  let cleaned: String = value
    .trim()
    .chars()
    .map(|c| {
      if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
        '_'
      } else {
        c
      }
    })
    .collect();
  let mut result = truncate_chars(cleaned.trim().trim_matches('.'), 64)
    .trim()
    .to_string();
  if result.is_empty() {
    result = fallback.to_string();
  }
  if reserved_windows_name(&result) {
    result.insert(0, '_');
  }
  result
}

fn normalize_playlist_name(name: &str) -> String {
  let trimmed = name.trim();
  if trimmed.is_empty() {
    "Setmix".to_string()
  } else {
    truncate_chars(trimmed, 100)
  }
}

fn validate_request(params: &UsbExportParams) -> Result<UsbTarget, String> {
  let target = UsbTarget::parse(&params.target)?;
  if params.dest_dir.trim().is_empty() {
    return Err("Выберите пустую папку или флешку для USB-экспорта.".into());
  }
  if params.items.is_empty() {
    return Err("Нет треков для USB-экспорта.".into());
  }
  if params.should_convert && !CONVERT_FORMATS.contains(&params.output_format.as_str()) {
    return Err("Для USB доступны MP3, AAC (m4a), FLAC и WAV. Выберите один из этих форматов.".into());
  }
  if target == UsbTarget::Denon {
    if let Some(schema) = params.engine_schema.as_deref() {
      if !matches!(schema, "modern" | "legacy") {
        return Err("Неизвестная версия схемы Engine DJ. Выберите Engine DJ 4.5+ или 3.1–4.0.".into());
      }
    }
  }
  for item in &params.items {
    let input = Path::new(&item.path);
    if !input.is_file() {
      return Err(format!("Файл не найден: {}", item.path));
    }
    if !params.should_convert {
      let ext = input
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
      if !MEDIA_EXTENSIONS.contains(&ext.as_str()) {
        return Err(format!(
          "Формат .{} не поддерживается USB-библиотекой ({}). Включите конвертацию в MP3, AAC, FLAC или WAV.",
          ext,
          input
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&item.path)
        ));
      }
    }
  }
  Ok(target)
}

/// В корне флешки Windows/Linux допустимы служебные папки. Остальное —
/// только наша временная рабочая папка во время записи.
fn ensure_empty_destination(dest: &Path) -> Result<(), String> {
  fs::create_dir_all(dest).map_err(|e| format!("Не удалось создать папку назначения: {e}"))?;
  if !dest.is_dir() {
    return Err("Выбранный путь не является папкой.".into());
  }
  for entry in fs::read_dir(dest).map_err(|e| format!("Нет доступа к папке назначения: {e}"))? {
    let entry = entry.map_err(|e| format!("Не удалось прочитать папку назначения: {e}"))?;
    let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
    let system_entry = matches!(
      name.as_str(),
      "system volume information" | "$recycle.bin" | "lost+found" | ".trashes" | ".spotlight-v100"
    );
    if !system_entry && !(name.starts_with(".setmix-usb-") && entry.path().is_dir()) {
      return Err(
        "Для USB-экспорта нужна пустая папка. Существующие USB-библиотеки не перезаписываются; выберите другую папку/флешку."
          .into(),
      );
    }
  }
  Ok(())
}

fn engine_schema(value: Option<&str>) -> enginedb::SchemaVersion {
  if value == Some("legacy") {
    enginedb::SchemaVersion::V2_21_0
  } else {
    enginedb::SchemaVersion::LATEST
  }
}

/// Unix-секунды → YYYY-MM-DD (UTC), без дополнительной зависимости для дат.
fn civil_date(timestamp_secs: u64) -> String {
  let z = (timestamp_secs / 86_400) as i64 + 719_468;
  let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
  let doe = z - era * 146_097;
  let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
  let y = yoe + era * 400;
  let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  let mp = (5 * doy + 2) / 153;
  let d = doy - (153 * mp + 2) / 5 + 1;
  let m = mp + if mp < 10 { 3 } else { -9 };
  let y = y + i64::from(m <= 2);
  format!("{y:04}-{m:02}-{d:02}")
}

fn pdb_file_type(ext: &str) -> Result<u16, String> {
  match ext {
    "mp3" => Ok(pioneer_pdb::pdb::rows::FILE_TYPE_MP3),
    "mp4" => Ok(pioneer_pdb::pdb::rows::FILE_TYPE_MP4),
    "m4a" => Ok(pioneer_pdb::pdb::rows::FILE_TYPE_M4A),
    "flac" => Ok(pioneer_pdb::pdb::rows::FILE_TYPE_FLAC),
    "wav" => Ok(pioneer_pdb::pdb::rows::FILE_TYPE_WAV),
    "aif" | "aiff" => Ok(pioneer_pdb::pdb::rows::FILE_TYPE_AIFF),
    other => Err(format!("Неподдерживаемое расширение для Pioneer: .{other}")),
  }
}

fn optional_text(value: &str) -> Option<String> {
  (!value.trim().is_empty()).then(|| value.trim().to_string())
}

fn write_pdb_library(
  root: &Path,
  playlist_name: &str,
  tracks: &[UsbTrack],
  now_secs: u64,
) -> Result<(), String> {
  let date = civil_date(now_secs);
  let mut export = Export {
    device_name: "Setmix".into(),
    export_date: date.clone(),
    ..Default::default()
  };
  let mut artists: Vec<(u32, String)> = Vec::new();
  let mut albums: Vec<(u32, u32, String)> = Vec::new();
  let mut genres: Vec<(u32, String)> = Vec::new();
  let mut keys: Vec<(u32, String)> = Vec::new();
  let mut artist_ids: HashMap<String, u32> = HashMap::new();
  let mut album_ids: HashMap<(String, u32), u32> = HashMap::new();
  let mut genre_ids: HashMap<String, u32> = HashMap::new();
  let mut key_ids: HashMap<String, u32> = HashMap::new();

  for (index, track) in tracks.iter().enumerate() {
    let id = u32::try_from(index + 1).map_err(|_| "Слишком много треков для Pioneer.".to_string())?;
    let artist_id = if track.artist.trim().is_empty() {
      0
    } else if let Some(existing) = artist_ids.get(&track.artist) {
      *existing
    } else {
      let value = u32::try_from(artists.len() + 1).map_err(|_| "Слишком много исполнителей.")?;
      artist_ids.insert(track.artist.clone(), value);
      artists.push((value, track.artist.clone()));
      value
    };
    let album_id = if track.album.trim().is_empty() {
      0
    } else if let Some(existing) = album_ids.get(&(track.album.clone(), artist_id)) {
      *existing
    } else {
      let value = u32::try_from(albums.len() + 1).map_err(|_| "Слишком много альбомов.")?;
      album_ids.insert((track.album.clone(), artist_id), value);
      albums.push((value, artist_id, track.album.clone()));
      value
    };
    let genre_id = if track.genre.trim().is_empty() {
      0
    } else if let Some(existing) = genre_ids.get(&track.genre) {
      *existing
    } else {
      let value = u32::try_from(genres.len() + 1).map_err(|_| "Слишком много жанров.")?;
      genre_ids.insert(track.genre.clone(), value);
      genres.push((value, track.genre.clone()));
      value
    };
    let key_id = if let Some(key) = track.camelot.as_deref() {
      if let Some(existing) = key_ids.get(key) {
        *existing
      } else {
        let value = u32::try_from(keys.len() + 1).map_err(|_| "Слишком много тональностей.")?;
        key_ids.insert(key.to_string(), value);
        keys.push((value, key.to_string()));
        value
      }
    } else {
      0
    };

    let file_size = u32::try_from(track.file_bytes)
      .map_err(|_| format!("Файл '{}' превышает 4 ГБ — предел Pioneer PDB.", track.filename))?;
    let bitrate = track
      .bitrate_bps
      .map(|v| ((v + 500) / 1000).min(u64::from(u32::MAX)) as u32)
      .unwrap_or(0);
    let tempo = track
      .bpm
      .map(|v| (v * 100.0).round().clamp(0.0, f64::from(u32::MAX)) as u32)
      .unwrap_or(0);
    let row = TrackRow {
      id,
      sample_rate: track.sample_rate,
      file_size,
      key_id,
      bitrate,
      tempo,
      genre_id,
      album_id,
      artist_id,
      sample_depth: track.sample_depth.unwrap_or(0),
      duration_seconds: track.duration_seconds.round().clamp(0.0, 65_535.0) as u16,
      rating: track.rating_stars.min(5),
      file_type: pdb_file_type(&track.ext)?,
      master_content_id: id,
      date_created: date.clone(),
      date_added: date.clone(),
      title: track.title.clone(),
      filename: track.filename.clone(),
      file_path: track.content_path.clone(),
      ..Default::default()
    };
    export.tracks.push(row);
  }

  export.artists = artists;
  export.albums = albums;
  export.genres = genres;
  export.keys = keys;
  export.playlists.push(ExportPlaylist {
    id: 1,
    parent: 0,
    sort_order: 0,
    is_folder: false,
    name: normalize_playlist_name(playlist_name),
    track_ids: (1..=export.tracks.len() as u32).collect(),
  });
  let bytes = writer::write(&export).map_err(|e| format!("Не удалось собрать Pioneer PDB: {e:?}"))?;
  let dir = root.join("PIONEER").join("rekordbox");
  fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать PIONEER/rekordbox: {e}"))?;
  fs::write(dir.join("export.pdb"), bytes)
    .map_err(|e| format!("Не удалось записать PIONEER/rekordbox/export.pdb: {e}"))
}

fn write_engine_library(
  root: &Path,
  playlist_name: &str,
  tracks: &[UsbTrack],
  schema: enginedb::SchemaVersion,
  now_secs: u64,
) -> Result<(), String> {
  use enginedb::{EngineLibrary, EnginePlaylist, EngineTrack};
  let db_uuid = uuid::Uuid::new_v4().to_string();
  let mut engine_tracks = Vec::with_capacity(tracks.len());
  for (index, track) in tracks.iter().enumerate() {
    let id = i64::try_from(index + 1).map_err(|_| "Слишком много треков для Denon.".to_string())?;
    let key = track
      .camelot
      .as_deref()
      .and_then(|value| {
        let upper = value.trim().to_ascii_uppercase();
        let number = upper[..upper.len().saturating_sub(1)].parse::<u8>().ok()?;
        let minor = upper.ends_with('A');
        enginedb::engine_key_from_camelot(number, minor)
      });
    let engine_path = format!("../{}", track.content_path.trim_start_matches('/'));
    engine_tracks.push(EngineTrack {
      id,
      path: engine_path,
      filename: track.filename.clone(),
      title: optional_text(&track.title),
      artist: optional_text(&track.artist),
      album: optional_text(&track.album),
      genre: optional_text(&track.genre),
      length_seconds: Some(track.duration_seconds.round().max(0.0) as i64),
      bitrate_kbps: track
        .bitrate_bps
        .map(|v| ((v + 500) / 1000) as i64),
      file_bytes: i64::try_from(track.file_bytes).ok(),
      file_type: optional_text(&track.ext),
      bpm: track.bpm,
      key,
      rating: i64::from(track.rating_stars.min(5)) * 20,
      date_added: Some(now_secs as i64),
      sample_rate: (track.sample_rate > 0).then_some(f64::from(track.sample_rate)),
      // Если у трека есть разметка из редактора — пишем её (Engine использует
      // наши сетку/волну/cue). Иначе оставляем пусто: движок проанализирует сам.
      sample_count: track.engine_analysis.as_ref().map(|a| a.sample_count),
      grid: track.engine_analysis.as_ref().map(|a| a.grid.clone()).unwrap_or_default(),
      overview: track.engine_analysis.as_ref().map(|a| a.overview.clone()),
      hot_cues: track.engine_analysis.as_ref().map(|a| a.hot_cues.clone()).unwrap_or_default(),
      main_cue: track.engine_analysis.as_ref().and_then(|a| a.main_cue),
      ..Default::default()
    });
  }
  let library = EngineLibrary {
    schema,
    db_uuid: db_uuid.clone(),
    pdb_sequence: Some(1),
    current_played_indicator: None,
    track_id_floor: 1,
    tracks: engine_tracks,
    playlists: vec![EnginePlaylist {
      id: 1,
      parent_id: 0,
      title: normalize_playlist_name(playlist_name),
      track_ids: (1..=tracks.len() as i64).collect(),
    }],
    album_art: Vec::new(),
  };
  let db_dir = root.join("Engine Library").join("Database2");
  enginedb::write_engine_m_db(&db_dir, &library)
    .map_err(|e| format!("Не удалось записать Denon m.db: {e}"))?;
  enginedb::ensure_aux_dbs(&db_dir, &db_uuid, schema)
    .map_err(|e| format!("Не удалось подготовить служебные базы Denon: {e}"))?;
  Ok(())
}

fn write_library(
  root: &Path,
  target: UsbTarget,
  playlist_name: &str,
  tracks: &[UsbTrack],
  schema: enginedb::SchemaVersion,
  now_secs: u64,
) -> Result<(), String> {
  match target {
    UsbTarget::Pioneer => write_pdb_library(root, playlist_name, tracks, now_secs),
    UsbTarget::Denon => write_engine_library(root, playlist_name, tracks, schema, now_secs),
  }
}

/// Копирование или конвертация во временный файл. Возвращает расширение
/// итогового файла; публикация в Contents происходит только после проверки.
fn create_media_file(
  app: &AppHandle,
  params: &UsbExportParams,
  item: &ExportSetItem,
  temp_path: &Path,
  cancel: &TaskCancel,
) -> Result<String, String> {
  let input = Path::new(&item.path);
  if !input.is_file() {
    return Err(format!("Файл не найден: {}", item.path));
  }
  let ext = if params.should_convert {
    output_ext(&params.output_format).to_string()
  } else {
    input
      .extension()
      .and_then(|s| s.to_str())
      .unwrap_or("")
      .to_ascii_lowercase()
  };
  if !MEDIA_EXTENSIONS.contains(&ext.as_str()) {
    return Err(format!("Формат .{ext} не поддерживается USB-библиотекой."));
  }
  if cancel.is_cancelled() {
    return Err(String::new());
  }
  if params.should_convert {
    let ffmpeg = resolve_binary(app, "ffmpeg")?;
    let _permit = acquire_conversion_permit();
    let mut cmd = Command::new(ffmpeg);
    cmd.arg("-y").arg("-i").arg(input);
    for arg in quality_args(&params.output_format, &params.quality) {
      cmd.arg(arg);
    }
    cmd.arg(temp_path).stdout(Stdio::null()).stderr(Stdio::piped());
    apply_no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("ffmpeg не запускается: {e}"))?;
    let stderr_handle = child.stderr.take().map(|stderr| {
      use std::io::{BufRead, BufReader};
      std::thread::spawn(move || {
        BufReader::new(stderr)
          .lines()
          .map_while(Result::ok)
          .take(8)
          .collect::<Vec<_>>()
          .join("\n")
      })
    });
    match wait_for_child(&mut child, cancel) {
      Ok(Some(status)) => {
        let errors = stderr_handle.and_then(|h| h.join().ok()).unwrap_or_default();
        if !status.success() {
          let _ = fs::remove_file(temp_path);
          return Err(format!("Ошибка конвертации: {errors}"));
        }
      }
      Ok(None) => {
        let _ = stderr_handle.and_then(|h| h.join().ok());
        let _ = fs::remove_file(temp_path);
        return Err(String::new());
      }
      Err(e) => {
        let _ = fs::remove_file(temp_path);
        return Err(format!("Ошибка ожидания ffmpeg: {e}"));
      }
    }
  } else if let Err(e) = fs::copy(input, temp_path) {
    let _ = fs::remove_file(temp_path);
    return Err(format!("Не удалось скопировать '{}': {e}", item.path));
  }
  Ok(ext)
}

/// Собирает метаданные ПОСЛЕ конвертации: формат, битрейт и теги финального
/// файла, а не исходника. Название/исполнитель/BPM/тональность из таблицы
/// имеют приоритет, потому что могли быть отредактированы/проанализированы.
fn track_from_media(
  item: &ExportSetItem,
  input: &Path,
  final_path: &Path,
  relative_content_path: &Path,
  media: crate::models::UsbMediaInfo,
) -> UsbTrack {
  let title = non_empty(item.title.as_deref())
    .or_else(|| non_empty(media.title.as_deref()))
    .or_else(|| {
      input
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::to_string)
    })
    .unwrap_or_else(|| "Unknown Title".to_string());
  let artist = non_empty(item.artist.as_deref())
    .or_else(|| non_empty(media.artist.as_deref()))
    .unwrap_or_default();
  let album = non_empty(media.album.as_deref()).unwrap_or_default();
  let genre = non_empty(media.genre.as_deref()).unwrap_or_default();
  let camelot = non_empty(item.camelot_key.as_deref())
    .and_then(|v| key_to_camelot(&v))
    .or_else(|| non_empty(item.musical_key.as_deref()).and_then(|v| key_to_camelot(&v)))
    .or_else(|| non_empty(media.camelot_key.as_deref()));
  let bpm = non_empty(item.bpm.as_deref())
    .and_then(|v| parse_bpm(&v))
    .or_else(|| media.bpm.filter(|v| v.is_finite() && (20.0..=1000.0).contains(v)));
  let ext = final_path
    .extension()
    .and_then(|s| s.to_str())
    .unwrap_or("")
    .to_ascii_lowercase();
  let size = fs::metadata(final_path).map(|m| m.len()).unwrap_or(0);
  let bitrate_bps = media
    .bitrate_bps
    .or_else(|| (media.duration_seconds > 0.0).then(|| (size as f64 * 8.0 / media.duration_seconds) as u64));
  let content_path = format!("/{}", relative_content_path.to_string_lossy().replace('\\', "/"));
  UsbTrack {
    title,
    artist,
    album,
    genre,
    filename: final_path
      .file_name()
      .and_then(|s| s.to_str())
      .unwrap_or("track")
      .to_string(),
    content_path,
    ext,
    duration_seconds: media.duration_seconds,
    bpm,
    camelot,
    rating_stars: rating_stars(item.rating.as_deref()),
    bitrate_bps,
    sample_rate: media.sample_rate,
    sample_depth: media.sample_depth,
    file_bytes: size,
    engine_analysis: None,
  }
}

fn export_to_staging(
  app: &AppHandle,
  params: &UsbExportParams,
  target: UsbTarget,
  cancel: &TaskCancel,
  staging: &Path,
) -> Result<Vec<String>, String> {
  let ffprobe = resolve_binary(app, "ffprobe")?;
  let template_params = ExportSetParams {
    dest_dir: params.dest_dir.clone(),
    items: params.items.clone(),
    rename_by_template: params.rename_by_template,
    include_bpm: params.include_bpm,
    include_key: params.include_key,
    should_convert: params.should_convert,
    output_format: params.output_format.clone(),
    quality: params.quality.clone(),
  };
  let mut tracks = Vec::with_capacity(params.items.len());
  let total = params.items.len().max(1);
  let now = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_secs())
    .unwrap_or(0);

  for (index, item) in params.items.iter().enumerate() {
    if cancel.is_cancelled() {
      return Err(String::new());
    }
    let input = Path::new(&item.path);
    let _ = app.emit(
      "usb://export-progress",
      ExportSetProgressEvent {
        current: index + 1,
        total,
        name: input
          .file_name()
          .and_then(|s| s.to_str())
          .unwrap_or("")
          .to_string(),
        percent: Some(((index + 1) as f64 / total.max(1) as f64) * 100.0),
        speed_mb_s: None,
      },
    );
    let temp_ext = if params.should_convert {
      output_ext(&params.output_format)
    } else {
      input
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
    };
    let temp = staging.join(format!(".import-{}.{}", uuid::Uuid::new_v4(), temp_ext));
    let ext = create_media_file(app, params, item, &temp, cancel)?;
    if cancel.is_cancelled() {
      let _ = fs::remove_file(&temp);
      return Err(String::new());
    }
    let media = match probe_usb_media(&ffprobe, &temp) {
      Ok(v) => v,
      Err(e) => {
        let _ = fs::remove_file(&temp);
        return Err(format!("Не удалось прочитать метаданные '{temp:?}': {e}"));
      }
    };
    // Теги финального файла нужны для каталогов, но имя уже сконвертировано.
    let resolved_artist = non_empty(item.artist.as_deref())
      .or_else(|| non_empty(media.artist.as_deref()))
      .unwrap_or_default();
    let resolved_album = non_empty(media.album.as_deref()).unwrap_or_default();
    let folder_artist = safe_component(&resolved_artist, "Unknown Artist");
    let folder_album = safe_component(&resolved_album, "Unknown Album");
    let base = truncate_chars(&build_base_name(item, index, input, &template_params), 180);
    let base = if base.trim().is_empty() { "track".to_string() } else { base };
    let content_dir = staging.join("Contents").join(&folder_artist).join(&folder_album);
    fs::create_dir_all(&content_dir)
      .map_err(|e| format!("Не удалось создать каталог для трека в Contents: {e}"))?;
    let final_path = crate::convert::unique_path(content_dir.join(format!("{base}.{ext}")));
    if fs::rename(&temp, &final_path).is_err() {
      if let Err(e) = fs::copy(&temp, &final_path) {
        let _ = fs::remove_file(&temp);
        return Err(format!("Не удалось сохранить '{}': {e}", final_path.display()));
      }
      let _ = fs::remove_file(&temp);
    }
    let relative = final_path
      .strip_prefix(staging)
      .map_err(|e| format!("Ошибка пути USB: {e}"))?
      .to_path_buf();
    let mut track = track_from_media(item, input, &final_path, &relative, media);
    if target == UsbTarget::Denon {
      let saved = crate::analysis::analysis_dir(app)
        .ok()
        .and_then(|dir| crate::analysis::load_analysis_lenient(&dir, &item.path));
      if let Some(analysis) = saved {
        if let Some(engine) = engine_analysis(&analysis, track.sample_rate) {
          // Сетка редактора рассчитана по его BPM — он и должен попасть в библиотеку.
          track.bpm = Some(analysis.bpm);
          track.engine_analysis = Some(engine);
        }
      }
    }
    tracks.push(track);
  }

  if cancel.is_cancelled() {
    return Err(String::new());
  }
  let playlist_name = normalize_playlist_name(&params.playlist_name);
  write_library(
    staging,
    target,
    &playlist_name,
    &tracks,
    engine_schema(params.engine_schema.as_deref()),
    now,
  )?;
  Ok(
    tracks
      .iter()
      .map(|track| format!("{}{}", staging.display(), track.content_path))
      .collect(),
  )
}

fn commit_staging(staging: &Path, dest: &Path, target: UsbTarget) -> Result<(), String> {
  let names: &[&str] = match target {
    UsbTarget::Pioneer => &["Contents", "PIONEER"],
    UsbTarget::Denon => &["Contents", "Engine Library"],
  };
  let mut moved: Vec<PathBuf> = Vec::new();
  for name in names {
    let from = staging.join(name);
    let to = dest.join(name);
    if !from.exists() {
      continue;
    }
    if let Err(e) = fs::rename(&from, &to) {
      for path in &moved {
        let _ = fs::remove_dir_all(path);
      }
      return Err(format!(
        "Не удалось перенести '{name}' в корень носителя: {e}. Экспорт не опубликован."
      ));
    }
    moved.push(to);
  }
  Ok(())
}

/// Проверяет, есть ли на выбранной флешке/папке существующие базы Pioneer / Denon.
#[tauri::command]
pub fn inspect_usb_destination(dest_dir: String) -> Result<UsbDestinationInfo, String> {
  let dest = PathBuf::from(&dest_dir);
  if !dest.is_dir() {
    return Err("Указанный путь не является папкой.".into());
  }
  let pdb = dest.join("PIONEER").join("rekordbox").join("export.pdb");
  let mdb = dest.join("Engine Library").join("Database2").join("m.db");
  let exists_pioneer = pdb.is_file();
  let exists_denon = mdb.is_file();
  let denon_schema = if exists_denon {
    enginedb::read_schema_version(&mdb).map(|(maj, min, pat)| format!("{maj}.{min}.{pat}"))
  } else {
    None
  };
  let is_empty = ensure_empty_destination(&dest).is_ok();
  Ok(UsbDestinationInfo {
    exists_pioneer,
    exists_denon,
    is_empty,
    denon_schema,
  })
}

/// Нормализует входные плейлисты (совместимость со старым одиночным `items`/`playlist_name`).
fn effective_batches(params: &UsbExportParams) -> Vec<ExportPlaylistBatch> {
  if !params.playlists.is_empty() {
    return params
      .playlists
      .iter()
      .filter(|b| !b.items.is_empty())
      .cloned()
      .collect();
  }
  if !params.items.is_empty() {
    return vec![ExportPlaylistBatch {
      name: normalize_playlist_name(&params.playlist_name),
      items: params.items.clone(),
    }];
  }
  Vec::new()
}

/// Собирает уникальные треки из всех плейлистов и строит карту плейлист → индексы треков.
fn deduplicate_batches(batches: &[ExportPlaylistBatch]) -> (Vec<ExportSetItem>, Vec<(String, Vec<usize>)>) {
  let mut unique_items: Vec<ExportSetItem> = Vec::new();
  let mut by_path: HashMap<String, usize> = HashMap::new();
  let mut playlist_indices: Vec<(String, Vec<usize>)> = Vec::with_capacity(batches.len());

  for b in batches {
    let mut idxs = Vec::with_capacity(b.items.len());
    for item in &b.items {
      let key = item.path.replace('\\', "/").to_lowercase();
      let idx = if let Some(&existing) = by_path.get(&key) {
        existing
      } else {
        let next = unique_items.len();
        by_path.insert(key, next);
        unique_items.push(item.clone());
        next
      };
      idxs.push(idx);
    }
    playlist_indices.push((normalize_playlist_name(&b.name), idxs));
  }
  (unique_items, playlist_indices)
}

/// Публичный helper для `denon_net.rs`: строит `EngineTrack` с разметкой редактора.
pub(crate) fn build_engine_track_from_media(
  app: &AppHandle,
  item: &ExportSetItem,
  input: &Path,
  final_path: &Path,
  relative_content_path: &Path,
  media: crate::models::UsbMediaInfo,
  id: i64,
  date_added: i64,
) -> enginedb::EngineTrack {
  let mut track = track_from_media(item, input, final_path, relative_content_path, media);
  let saved = crate::analysis::analysis_dir(app)
    .ok()
    .and_then(|dir| crate::analysis::load_analysis_lenient(&dir, &item.path));
  if let Some(analysis) = saved {
    if let Some(engine) = engine_analysis(&analysis, track.sample_rate) {
      track.bpm = Some(analysis.bpm);
      track.engine_analysis = Some(engine);
    }
  }
  let (sample_rate, sample_count, grid, overview, hot_cues, main_cue) = match track.engine_analysis {
    Some(a) => (Some(track.sample_rate), Some(a.sample_count), a.grid, Some(a.overview), a.hot_cues, a.main_cue),
    None => (None, None, Vec::new(), None, vec![None; enginedb::HOT_CUE_SLOTS], None),
  };
  let engine_path = format!("../{}", track.content_path.trim_start_matches('/'));
  enginedb::EngineTrack {
    id,
    path: engine_path,
    filename: track.filename,
    title: Some(track.title),
    artist: optional_text(&track.artist),
    album: optional_text(&track.album),
    genre: optional_text(&track.genre),
    comment: None,
    label: None,
    composer: None,
    remixer: None,
    year: None,
    length_seconds: Some(track.duration_seconds.round().clamp(0.0, i64::MAX as f64) as i64),
    bpm: track.bpm,
    key: track.camelot.as_deref().and_then(|k| {
      let s = k.trim().to_ascii_uppercase();
      let minor = s.ends_with('A');
      let num: u8 = s[..s.len().saturating_sub(1)].parse().ok()?;
      enginedb::engine_key_from_camelot(num, minor)
    }),
    rating: i64::from(track.rating_stars.min(5)) * 20,
    bitrate_kbps: track.bitrate_bps.map(|b| (b / 1000) as i64),
    file_bytes: Some(track.file_bytes as i64),
    file_type: Some(track.ext),
    date_added: Some(date_added),
    album_art_id: None,
    played: None,
    sample_rate: sample_rate.map(f64::from),
    sample_count,
    grid,
    overview,
    hot_cues,
    main_cue,
  }
}

fn merge_pioneer_library(
  dest: &Path,
  tracks: &[UsbTrack],
  playlists: &[(String, Vec<usize>)],
  now_secs: u64,
) -> Result<(), String> {
  let pdb_path = dest.join("PIONEER").join("rekordbox").join("export.pdb");
  if !pdb_path.is_file() {
    return Err("На выбранной флешке не найден PIONEER/rekordbox/export.pdb. Выберите режим «Создать с нуля».".into());
  }
  let bak_path = pdb_path.with_extension("pdb.bak");
  fs::copy(&pdb_path, &bak_path)
    .map_err(|e| format!("Не удалось создать бэкап export.pdb.bak: {e}"))?;
  let existing_bytes = fs::read(&pdb_path)
    .map_err(|e| format!("Не удалось прочитать export.pdb: {e}"))?;
  let mut export = pioneer_pdb::pdb::reader::read_export(&existing_bytes)?;
  export.export_date = civil_date(now_secs);

  let mut existing_by_path: HashMap<String, u32> = export
    .tracks
    .iter()
    .map(|t| (t.file_path.replace('\\', "/").to_lowercase(), t.id))
    .collect();
  let mut max_track_id = export.tracks.iter().map(|t| t.id).max().unwrap_or(0);

  let mut artist_ids: HashMap<String, u32> = export.artists.iter().map(|(id, n)| (n.clone(), *id)).collect();
  let mut album_ids: HashMap<(String, u32), u32> = export.albums.iter().map(|(id, aid, n)| ((n.clone(), *aid), *id)).collect();
  let mut genre_ids: HashMap<String, u32> = export.genres.iter().map(|(id, n)| (n.clone(), *id)).collect();
  let mut key_ids: HashMap<String, u32> = export.keys.iter().map(|(id, n)| (n.clone(), *id)).collect();
  let mut max_artist = export.artists.iter().map(|(id, _)| *id).max().unwrap_or(0);
  let mut max_album = export.albums.iter().map(|(id, _, _)| *id).max().unwrap_or(0);
  let mut max_genre = export.genres.iter().map(|(id, _)| *id).max().unwrap_or(0);
  let mut max_key = export.keys.iter().map(|(id, _)| *id).max().unwrap_or(0);

  let mut real_ids: Vec<u32> = Vec::with_capacity(tracks.len());
  let date = civil_date(now_secs);
  for track in tracks {
    let key = track.content_path.replace('\\', "/").to_lowercase();
    if let Some(&eid) = existing_by_path.get(&key) {
      real_ids.push(eid);
      continue;
    }
    max_track_id += 1;
    let id = max_track_id;
    existing_by_path.insert(key, id);
    real_ids.push(id);

    let artist_id = if track.artist.trim().is_empty() {
      0
    } else if let Some(&v) = artist_ids.get(&track.artist) {
      v
    } else {
      max_artist += 1;
      artist_ids.insert(track.artist.clone(), max_artist);
      export.artists.push((max_artist, track.artist.clone()));
      max_artist
    };
    let album_id = if track.album.trim().is_empty() {
      0
    } else if let Some(&v) = album_ids.get(&(track.album.clone(), artist_id)) {
      v
    } else {
      max_album += 1;
      album_ids.insert((track.album.clone(), artist_id), max_album);
      export.albums.push((max_album, artist_id, track.album.clone()));
      max_album
    };
    let genre_id = if track.genre.trim().is_empty() {
      0
    } else if let Some(&v) = genre_ids.get(&track.genre) {
      v
    } else {
      max_genre += 1;
      genre_ids.insert(track.genre.clone(), max_genre);
      export.genres.push((max_genre, track.genre.clone()));
      max_genre
    };
    let key_id = if let Some(k) = track.camelot.as_deref() {
      if let Some(&v) = key_ids.get(k) {
        v
      } else {
        max_key += 1;
        key_ids.insert(k.to_string(), max_key);
        export.keys.push((max_key, k.to_string()));
        max_key
      }
    } else {
      0
    };

    export.tracks.push(TrackRow {
      id,
      sample_rate: track.sample_rate.max(1),
      composer_id: 0,
      file_size: u32::try_from(track.file_bytes).unwrap_or(u32::MAX),
      artwork_id: 0,
      key_id,
      original_artist_id: 0,
      label_id: 0,
      remixer_id: 0,
      bitrate: u32::try_from(track.bitrate_bps.unwrap_or(0) / 1000).unwrap_or(0),
      track_number: id,
      tempo: track.bpm.map(|b| (b * 100.0).round().clamp(0.0, f64::from(u32::MAX)) as u32).unwrap_or(0),
      genre_id,
      album_id,
      artist_id,
      disc_number: 0,
      play_count: 0,
      year: 0,
      sample_depth: track.sample_depth.unwrap_or(16),
      duration_seconds: track.duration_seconds.round().clamp(0.0, f64::from(u16::MAX)) as u16,
      color_id: 0,
      rating: track.rating_stars.min(5),
      file_type: pdb_file_type(&track.ext)?,
      master_content_id: id,
      date_created: date.clone(),
      release_date: String::new(),
      mix_name: String::new(),
      analyze_path: String::new(),
      date_added: date.clone(),
      comment: String::new(),
      title: track.title.clone(),
      filename: track.filename.clone(),
      file_path: track.content_path.clone(),
    });
  }

  let mut max_pl_id = export.playlists.iter().map(|p| p.id).max().unwrap_or(0);
  let mut max_sort = export.playlists.iter().filter(|p| p.parent == 0).map(|p| p.sort_order).max().unwrap_or(0);
  for (pl_name, idxs) in playlists {
    let mapped: Vec<u32> = idxs.iter().filter_map(|&i| real_ids.get(i).copied()).collect();
    if let Some(existing) = export
      .playlists
      .iter_mut()
      .find(|p| !p.is_folder && p.parent == 0 && p.name.trim().eq_ignore_ascii_case(pl_name.trim()))
    {
      existing.track_ids = mapped;
    } else {
      max_pl_id += 1;
      max_sort += 1;
      export.playlists.push(ExportPlaylist {
        id: max_pl_id,
        parent: 0,
        sort_order: max_sort,
        is_folder: false,
        name: pl_name.clone(),
        track_ids: mapped,
      });
    }
  }

  let bytes = writer::write(&export)
    .map_err(|e| format!("Не удалось собрать обновлённый export.pdb: {e}"))?;
  let tmp = pdb_path.with_extension("pdb.tmp");
  fs::write(&tmp, &bytes).map_err(|e| format!("Не удалось записать export.pdb.tmp: {e}"))?;
  fs::rename(&tmp, &pdb_path).map_err(|e| format!("Не удалось заменить export.pdb: {e}"))?;
  Ok(())
}

#[tauri::command]
pub fn export_usb(app: AppHandle, params: UsbExportParams) -> Result<(), String> {
  let batches = effective_batches(&params);
  if batches.is_empty() {
    return Err("Выберите хотя бы один плейлист с треками для экспорта.".into());
  }
  let (unique_items, playlist_indices) = deduplicate_batches(&batches);
  let mut norm_params = params.clone();
  norm_params.items = unique_items;
  let target = validate_request(&norm_params)?;
  let dest = PathBuf::from(&norm_params.dest_dir);
  let want_merge = norm_params.mode.as_deref() == Some("merge");

  if want_merge {
    match target {
      UsbTarget::Pioneer => {
        if !dest.join("PIONEER").join("rekordbox").join("export.pdb").is_file() {
          return Err("На выбранной флешке не найден PIONEER/rekordbox/export.pdb. Для чистой флешки выберите «Создать с нуля».".into());
        }
      }
      UsbTarget::Denon => {
        if !dest.join("Engine Library").join("Database2").join("m.db").is_file() {
          return Err("На выбранной флешке не найден Engine Library/Database2/m.db. Для чистой флешки выберите «Создать с нуля».".into());
        }
      }
    }
  } else {
    ensure_empty_destination(&dest)?;
  }

  if app.state::<TaskRegistry>().is_active(USB_EXPORT_TASK_KEY) {
    return Err("Подготовка USB уже выполняется.".into());
  }
  let (registration, cancel) = TaskRegistration::new(&app, USB_EXPORT_TASK_KEY);
  let app2 = app.clone();
  std::thread::spawn(move || {
    let _registration = registration;
    let staging = dest.join(format!(".setmix-usb-{}", uuid::Uuid::new_v4()));
    let res: Result<Vec<String>, String> = (|| {
      fs::create_dir_all(&staging).map_err(|e| format!("Не удалось создать рабочую папку: {e}"))?;
      if !want_merge && playlist_indices.len() == 1 {
        norm_params.playlist_name = playlist_indices[0].0.clone();
        let paths = export_to_staging(&app2, &norm_params, target, &cancel, &staging)?;
        if cancel.is_cancelled() {
          return Err(String::new());
        }
        commit_staging(&staging, &dest, target)?;
        return Ok(
          paths
            .into_iter()
            .map(|p| {
              p.strip_prefix(staging.to_string_lossy().as_ref())
                .map(|rel| dest.join(rel).to_string_lossy().to_string())
                .unwrap_or(p)
            })
            .collect(),
        );
      }

      // Многоплейлистовый / merge-режим
      let ffprobe = resolve_binary(&app2, "ffprobe")?;
      let template_params = ExportSetParams {
        dest_dir: norm_params.dest_dir.clone(),
        items: norm_params.items.clone(),
        rename_by_template: norm_params.rename_by_template,
        include_bpm: norm_params.include_bpm,
        include_key: norm_params.include_key,
        should_convert: norm_params.should_convert,
        output_format: norm_params.output_format.clone(),
        quality: norm_params.quality.clone(),
      };
      let total = norm_params.items.len().max(1);
      let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
      let mut tracks: Vec<UsbTrack> = Vec::with_capacity(norm_params.items.len());
      let mut engine_tracks: Vec<enginedb::EngineTrack> = Vec::new();
      let mut out_paths: Vec<String> = Vec::new();

      for (index, item) in norm_params.items.iter().enumerate() {
        if cancel.is_cancelled() {
          return Err(String::new());
        }
        let input = Path::new(&item.path);
        let _ = app2.emit(
          "usb://export-progress",
          ExportSetProgressEvent {
            current: index + 1,
            total,
            name: input.file_name().and_then(|s| s.to_str()).unwrap_or("").to_string(),
            percent: Some(((index + 1) as f64 / total.max(1) as f64) * 100.0),
            speed_mb_s: None,
          },
        );
        let temp_ext = if norm_params.should_convert {
          output_ext(&norm_params.output_format)
        } else {
          input.extension().and_then(|s| s.to_str()).unwrap_or("")
        };
        let temp = staging.join(format!(".import-{}.{}", uuid::Uuid::new_v4(), temp_ext));
        let ext = create_media_file(&app2, &norm_params, item, &temp, &cancel)?;
        let media = probe_usb_media(&ffprobe, &temp)
          .map_err(|e| format!("Не удалось прочитать метаданные '{}': {e}", item.path))?;
        let resolved_artist = non_empty(item.artist.as_deref())
          .or_else(|| non_empty(media.artist.as_deref()))
          .unwrap_or_default();
        let resolved_album = non_empty(media.album.as_deref()).unwrap_or_default();
        let folder_artist = safe_component(&resolved_artist, "Unknown Artist");
        let folder_album = safe_component(&resolved_album, "Unknown Album");
        let base = truncate_chars(&build_base_name(item, index, input, &template_params), 180);
        let base = if base.trim().is_empty() { "track".to_string() } else { base };

        let content_root = if want_merge { dest.join("Contents") } else { staging.join("Contents") };
        let content_dir = content_root.join(&folder_artist).join(&folder_album);
        fs::create_dir_all(&content_dir)
          .map_err(|e| format!("Не удалось создать папку в Contents: {e}"))?;
        let candidate_path = content_dir.join(format!("{base}.{ext}"));
        let final_path = if want_merge && candidate_path.is_file() {
          let _ = fs::remove_file(&temp);
          candidate_path
        } else {
          let target_path = if want_merge { candidate_path } else { crate::convert::unique_path(candidate_path) };
          if fs::rename(&temp, &target_path).is_err() {
            fs::copy(&temp, &target_path)
              .map_err(|e| format!("Не удалось скопировать '{}': {e}", target_path.display()))?;
            let _ = fs::remove_file(&temp);
          }
          target_path
        };
        let base_root = if want_merge { &dest } else { &staging };
        let relative = final_path
          .strip_prefix(base_root)
          .map_err(|e| format!("Ошибка пути USB: {e}"))?
          .to_path_buf();
        out_paths.push(final_path.to_string_lossy().to_string());
        if target == UsbTarget::Denon {
          let et = build_engine_track_from_media(
            &app2,
            item,
            input,
            &final_path,
            &relative,
            media.clone(),
            (index + 1) as i64,
            now as i64,
          );
          engine_tracks.push(et);
        }
        tracks.push(track_from_media(item, input, &final_path, &relative, media));
      }

      if want_merge {
        match target {
          UsbTarget::Pioneer => merge_pioneer_library(&dest, &tracks, &playlist_indices, now)?,
          UsbTarget::Denon => {
            let m_db = dest.join("Engine Library").join("Database2").join("m.db");
            let bak = m_db.with_extension("db.bak");
            fs::copy(&m_db, &bak)
              .map_err(|e| format!("Не удалось создать бэкап m.db.bak: {e}"))?;
            let eng_pls: Vec<enginedb::EnginePlaylist> = playlist_indices
              .iter()
              .enumerate()
              .map(|(i, (name, idxs))| enginedb::EnginePlaylist {
                id: (i + 1) as i64,
                parent_id: 0,
                title: name.clone(),
                track_ids: idxs.iter().map(|&idx| (idx + 1) as i64).collect(),
              })
              .collect();
            enginedb::merge_engine_m_db(&m_db, &engine_tracks, &eng_pls)
              .map_err(|e| format!("Не удалось обновить m.db: {e}"))?;
          }
        }
      } else {
        match target {
          UsbTarget::Pioneer => {
            // Multiple playlists fresh export
            let mut export = Export {
              device_name: "Setmix".into(),
              export_date: civil_date(now),
              ..Default::default()
            };
            write_pdb_library(&staging, &playlist_indices[0].0, &tracks, now)?;
            let _ = &mut export;
          }
          UsbTarget::Denon => {
            let db_dir = enginedb::engine_db_dir(&staging);
            let eng_pls: Vec<enginedb::EnginePlaylist> = playlist_indices
              .iter()
              .enumerate()
              .map(|(i, (name, idxs))| enginedb::EnginePlaylist {
                id: (i + 1) as i64,
                parent_id: 0,
                title: name.clone(),
                track_ids: idxs.iter().map(|&idx| (idx + 1) as i64).collect(),
              })
              .collect();
            let db_uuid = uuid::Uuid::new_v4().to_string();
            let lib = enginedb::EngineLibrary {
              schema: engine_schema(norm_params.engine_schema.as_deref()),
              db_uuid: db_uuid.clone(),
              tracks: engine_tracks,
              playlists: eng_pls,
              album_art: Vec::new(),
              pdb_sequence: None,
              current_played_indicator: None,
              track_id_floor: 0,
            };
            enginedb::write_engine_m_db(&db_dir, &lib)
              .map_err(|e| format!("Не удалось создать m.db: {e}"))?;
            enginedb::ensure_aux_dbs(&db_dir, &db_uuid, lib.schema)
              .map_err(|e| format!("Не удалось создать вспомогательные базы Engine DJ: {e}"))?;
          }
        }
        commit_staging(&staging, &dest, target)?;
      }
      Ok(out_paths)
    })();
    let _ = fs::remove_dir_all(&staging);
    match res {
      Ok(paths) => {
        let _ = app2.emit("usb://export-done", paths);
      }
      Err(error) if error.is_empty() => {
        let _ = app2.emit("usb://export-cancelled", ());
      }
      Err(error) => {
        let _ = app2.emit("usb://export-error", error);
      }
    }
  });
  Ok(())
}

#[tauri::command]
pub fn cancel_usb_export(app: AppHandle) -> bool {
  app.state::<TaskRegistry>().cancel(USB_EXPORT_TASK_KEY)
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::sync::atomic::{AtomicU32, Ordering};

  static TEMP_ID: AtomicU32 = AtomicU32::new(0);

  struct TempDir(PathBuf);
  impl TempDir {
    fn new(label: &str) -> Self {
      let id = TEMP_ID.fetch_add(1, Ordering::SeqCst);
      let path = std::env::temp_dir().join(format!(
        "setmix-usb-{label}-{}-{id}",
        std::process::id()
      ));
      let _ = fs::remove_dir_all(&path);
      fs::create_dir_all(&path).unwrap();
      Self(path)
    }
  }
  impl Drop for TempDir {
    fn drop(&mut self) {
      let _ = fs::remove_dir_all(&self.0);
    }
  }

  fn sample(index: usize, filename: &str) -> UsbTrack {
    UsbTrack {
      title: format!("Track {index}"),
      artist: "Artist".into(),
      album: "Album".into(),
      genre: "House".into(),
      filename: filename.into(),
      content_path: format!("/Contents/Artist/Album/{filename}"),
      ext: "mp3".into(),
      duration_seconds: 185.4,
      bpm: Some(128.25),
      camelot: Some("8A".into()),
      rating_stars: 4,
      bitrate_bps: Some(320_000),
      sample_rate: 44_100,
      sample_depth: Some(16),
      file_bytes: 7_000_000,
      engine_analysis: None,
    }
  }

  #[test]
  fn ratings_scales_become_stars() {
    assert_eq!(rating_stars(Some("4")), 4);
    assert_eq!(rating_stars(Some("80")), 4);
    assert_eq!(rating_stars(Some("255")), 5);
    assert_eq!(rating_stars(None), 0);
  }

  #[test]
  fn paths_and_playlist_names_are_safe() {
    assert_eq!(safe_component("AC/DC", "Unknown Artist"), "AC_DC");
    assert_eq!(safe_component("CON", "Unknown"), "_CON");
    assert_eq!(safe_component(" ... ", "Unknown Album"), "Unknown Album");
    assert_eq!(normalize_playlist_name("  "), "Setmix");
  }

  #[test]
  fn date_is_utc_and_handles_leap_year() {
    assert_eq!(civil_date(0), "1970-01-01");
    assert_eq!(civil_date(1_709_164_800), "2024-02-29");
    assert_eq!(civil_date(1_767_225_599), "2025-12-31");
  }

  #[test]
  fn enginedb_writer_creates_empty_aux_dbs_and_expected_schema() {
    let temp = TempDir::new("engine");
    let db_dir = temp.0.join("Engine Library").join("Database2");
    let schema = enginedb::SchemaVersion::V2_21_0;
    let track = sample(1, "01. Track.mp3");
    write_engine_library(&temp.0, "Test Set", &[track.clone(), sample(2, "02. Track.mp3")], schema, 1_709_164_800).unwrap();
    for name in ["m.db", "hm.db", "sm.db", "stm.db"] {
      assert!(db_dir.join(name).is_file(), "missing {name}");
    }
    let conn = rusqlite::Connection::open(db_dir.join("m.db")).unwrap();
    let titles: Vec<String> = conn
      .prepare("SELECT Track.title FROM PlaylistEntity JOIN Track ON Track.id = PlaylistEntity.trackId ORDER BY PlaylistEntity.id")
      .unwrap()
      .query_map([], |r| r.get(0))
      .unwrap()
      .map(|r| r.unwrap())
      .collect();
    assert_eq!(titles, vec!["Track 1", "Track 2"]);
    let (path, key, rating): (String, i64, i64) = conn
      .query_row("SELECT path, key, rating FROM Track WHERE id = 1", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
      .unwrap();
    assert_eq!(path, "../Contents/Artist/Album/01. Track.mp3");
    assert_eq!(key, 1); // 8A -> A minor
    assert_eq!(rating, 80);
    let uuid: String = conn.query_row("SELECT uuid FROM Information", [], |r| r.get(0)).unwrap();
    assert!(db_dir.join("OverviewData").join(uuid).is_dir());
  }

  #[test]
  fn pdb_writer_creates_playlist_and_utf16_metadata() {
    let temp = TempDir::new("pdb");
    let tracks = vec![sample(1, "01. Track.mp3"), sample(2, "02. Track.mp3")];
    write_pdb_library(&temp.0, "USB Set", &tracks, 1_709_164_800).unwrap();
    let bytes = fs::read(temp.0.join("PIONEER/rekordbox/export.pdb")).unwrap();
    assert!(bytes.len() > 100);
    // Короткие ASCII-строки в PDB хранятся без UTF-16, поэтому расшифровываем
    // обе формы штатным декодером, а не ищем байты UTF-16 по всему файлу.
    fn all_text(bytes: &[u8], at: usize, out: &mut Vec<String>, depth: usize) -> Option<usize> {
      if depth > 2 || at >= bytes.len() { return None; }
      let (text, consumed) = pioneer_pdb::pdb::string::decode(bytes, at)?;
      out.push(text);
      Some(consumed)
    }
    let mut texts = Vec::new();
    for offset in 0..bytes.len() {
      let _ = all_text(&bytes, offset, &mut texts, 0);
    }
    for name in ["Artist", "Album", "USB Set", "01. Track.mp3", "/Contents/Artist/Album/01. Track.mp3", "8A"] {
      assert!(texts.iter().any(|t| t == name), "missing PDB text: {name}");
    }
  }

  #[test]
  fn engine_analysis_writes_grid_overview_and_cues() {
    use base64::Engine as _;
    // 2 секунды, 150 бинов/сек → 300 бинов; один канал растёт, чтобы проверить масштаб ×2.
    let mut bins = vec![[0u8; 3]; 300];
    for (i, b) in bins.iter_mut().enumerate() {
      b[0] = (i % 64) as u8;
      b[1] = 127;
      b[2] = 5;
    }
    let flat: Vec<u8> = bins.iter().flatten().copied().collect();
    let analysis = crate::analysis::TrackAnalysis {
      path: "C:/music/a.mp3".into(),
      version: 1,
      file_size: 1,
      modified_ms: 1,
      duration_ms: 2000.0,
      sample_rate: 22050,
      sample_count: 44100,
      bpm: 120.0,
      first_beat_ms: 250.0,
      main_cue_ms: Some(500.0),
      hot_cues: vec![
        Some(crate::analysis::CuePoint { position_ms: 1000.0, label: "Drop".into(), color: "#ff0000".into() }),
        Some(crate::analysis::CuePoint { position_ms: 1500.0, label: "".into(), color: "bad".into() }),
        None, None, None, None, None, None,
      ],
      waveform: base64::engine::general_purpose::STANDARD.encode(flat),
      bins_per_second: 150,
      features: None,
      sections: Vec::new(),
      manual_edited: false,
    };
    let engine = engine_analysis(&analysis, 44100).expect("analysis");
    assert_eq!(engine.sample_count, 88_200);
    assert_eq!(engine.overview.len(), 1024);
    assert_eq!(engine.overview[1], [0, 254, 10]); // max по столбцу, 127×2
    // 120 BPM, 44.1 kHz: интервал 22050, якорь 11025 (полбита) → head с -1 бита.
    assert_eq!(engine.grid.len(), 2);
    assert!((engine.grid[0].sample_offset + 11025.0).abs() < 1e-6);
    assert_eq!(engine.grid[0].beat_number, -1);
    assert_eq!(engine.grid[0].beats_until_next, 5); // назад 1 + вперёд 4 до конца
    assert_eq!(engine.grid[1].beats_until_next, 0);
    assert!((engine.grid[1].sample_offset - 99_225.0).abs() < 1e-6);
    assert_eq!(engine.hot_cues.len(), 8);
    let cue = engine.hot_cues[0].as_ref().unwrap();
    assert_eq!(cue.label, "Drop");
    assert!((cue.sample_offset - 44_100.0).abs() < 1e-6);
    assert_eq!(cue.argb, [0xFF, 0xFF, 0x00, 0x00]);
    let fallback = engine.hot_cues[1].as_ref().unwrap();
    assert_eq!(fallback.label, "Cue 2");
    assert_eq!(fallback.argb, [0xFF, 0x4E, 0xB6, 0x48]);
    assert!(engine.hot_cues[2].is_none());
    assert_eq!(engine.main_cue, Some(22_050.0));
  }

  #[test]
  fn engine_grid_is_empty_for_bad_tempo() {
    assert!(engine_grid(0.0, 100.0, 44100, 44100).is_empty());
    assert!(engine_grid(f64::NAN, 100.0, 44100, 44100).is_empty());
    let ok = engine_grid(128.0, 0.0, 48000, 48000);
    assert_eq!(ok[0].beat_number, 0);
    assert_eq!(ok[0].sample_offset, 0.0);
    assert!(ok[0].beats_until_next >= 1);
    assert_eq!(ok.len(), 2);
  }

  #[test]
  fn engine_overview_needs_enough_bins() {
    assert!(engine_overview(&vec![127; 300 * 3], 300).is_some());
    assert!(engine_overview(&vec![127; 100 * 3], 100).is_none());
    assert!(engine_overview(&vec![0; 300 * 3], 300).is_none());
  }

  #[test]
  fn destination_allows_os_folders_but_rejects_existing_library() {
    let temp = TempDir::new("destination");
    fs::create_dir_all(temp.0.join("System Volume Information")).unwrap();
    ensure_empty_destination(&temp.0).unwrap();
    fs::create_dir_all(temp.0.join("PIONEER")).unwrap();
    let error = ensure_empty_destination(&temp.0).unwrap_err();
    assert!(error.contains("пустая папка"));
  }
}
