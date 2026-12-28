//! DTO-структуры и события, разделяемые между командами Tauri.

use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConvertJob {
  pub job_id: String,
  pub input_path: String,
  pub input_name: String,
  pub input_bytes: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConvertOptions {
  pub output_format: String,
  pub quality: String,
  pub output_dir: Option<String>,
  #[serde(default)]
  pub overwrite: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConvertProgressEvent {
  pub job_id: String,
  pub percent: f64,
  pub speed: Option<String>,
  pub eta_seconds: Option<f64>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConvertDoneEvent {
  pub job_id: String,
  pub output_path: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConvertErrorEvent {
  pub job_id: String,
  pub message: String,
}

/// Отмена конвертации пользователем (отдельное событие, чтобы UI отличал
/// отмену от ошибки конвертации).
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConvertCancelledEvent {
  pub job_id: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct FileInfo {
  pub path: String,
  pub name: String,
  pub bytes: u64,
  #[serde(rename = "durationSeconds")]
  pub duration_seconds: Option<f64>,
  pub artist: Option<String>,
  pub title: Option<String>,
  /// BPM из метаданных файла (если есть)
  #[serde(rename = "tagBpm")]
  pub tag_bpm: Option<String>,
  /// Ключ в нотации Camelot, выведенный из тегов (initial_key / key / TKEY и т.д.)
  #[serde(rename = "tagCamelotKey")]
  pub tag_camelot_key: Option<String>,
  #[serde(rename = "tagRating")]
  pub tag_rating: Option<String>,
  #[serde(rename = "tagAlbum")]
  pub tag_album: Option<String>,
  #[serde(rename = "tagGenre")]
  pub tag_genre: Option<String>,
}

/// Всё, что нужно узнать о файле за один вызов ffprobe.
#[derive(Debug, Default, Clone)]
pub struct FileSummary {
  pub duration_seconds: Option<f64>,
  pub artist: Option<String>,
  pub title: Option<String>,
  pub tag_album: Option<String>,
  pub tag_genre: Option<String>,
  pub tag_bpm: Option<String>,
  pub tag_camelot_key: Option<String>,
  pub tag_rating: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileTags {
  pub title: Option<String>,
  pub artist: Option<String>,
  pub album: Option<String>,
  pub genre: Option<String>,
  pub rating: Option<String>,
  pub bpm: Option<String>,
  pub initial_key: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct FileTagsUpdate {
  pub title: Option<String>,
  pub artist: Option<String>,
  pub album: Option<String>,
  pub genre: Option<String>,
  pub rating: Option<String>,
  pub bpm: Option<String>,
  pub initial_key: Option<String>,
  /// Не задано — оставить обложку как есть; Some(None) — удалить; Some(Some(путь)) — заменить.
  #[serde(default)]
  pub cover_art: Option<Option<String>>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileAnalysis {
  pub path: String,
  pub bpm: Option<String>,
  pub camelot_key: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AnalyzeProgressEvent {
  pub current: usize,
  pub total: usize,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FfmpegSetupProgressEvent {
  pub message: String,
  pub percent: u8,
  pub downloaded_mb: Option<f64>,
  pub total_mb: Option<f64>,
  pub speed_mbps: Option<f64>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FfmpegSetupErrorEvent {
  pub message: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ExportSetItem {
  pub path: String,
  pub artist: Option<String>,
  pub title: Option<String>,
  pub bpm: Option<String>,
  pub camelot_key: Option<String>,
  pub musical_key: Option<String>,
  /// Оценка из таблицы (0–5 звёзд); используется только USB-экспортом.
  #[serde(default)]
  pub rating: Option<String>,
}

#[derive(Debug, Default, Clone)]
pub struct UsbMediaInfo {
  pub duration_seconds: f64,
  pub title: Option<String>,
  pub artist: Option<String>,
  pub album: Option<String>,
  pub genre: Option<String>,
  pub camelot_key: Option<String>,
  pub bpm: Option<f64>,
  pub bitrate_bps: Option<u64>,
  pub sample_rate: u32,
  pub sample_depth: Option<u16>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ExportPlaylistBatch {
  pub name: String,
  pub items: Vec<ExportSetItem>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UsbDestinationInfo {
  pub exists_pioneer: bool,
  pub exists_denon: bool,
  pub is_empty: bool,
  pub denon_schema: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UsbExportParams {
  pub dest_dir: String,
  /// `pioneer` (rekordbox export.pdb) или `denon` (Engine DJ Database2).
  pub target: String,
  #[serde(default)]
  pub playlist_name: String,
  #[serde(default)]
  pub items: Vec<ExportSetItem>,
  /// Несколько плейлистов для пакетного экспорта (с дедупликацией общих треков).
  #[serde(default)]
  pub playlists: Vec<ExportPlaylistBatch>,
  /// `fresh` (чистая флешка) или `merge` (дополнить существующую библиотеку с бэкапом).
  #[serde(default)]
  pub mode: Option<String>,
  pub rename_by_template: bool,
  pub include_bpm: bool,
  pub include_key: bool,
  pub should_convert: bool,
  pub output_format: String,
  pub quality: String,
  /// Для Denon: `modern` = Engine DJ 4.5+ (3.0.2), `legacy` = Engine DJ 3.1–4.0 (2.21.0).
  #[serde(default)]
  pub engine_schema: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ExportSetParams {
  pub dest_dir: String,
  pub items: Vec<ExportSetItem>,
  pub rename_by_template: bool,
  pub include_bpm: bool,
  pub include_key: bool,
  pub should_convert: bool,
  pub output_format: String,
  pub quality: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ExportSetProgressEvent {
  pub current: usize,
  pub total: usize,
  pub name: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub percent: Option<f64>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub speed_mb_s: Option<f64>,
}
