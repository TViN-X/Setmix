//! Библиотека сохранённых сетов (плейлистов).
//!
//! Каждый сет хранится отдельным JSON-файлом в `<app_data_dir>/playlists/<id>.json`.
//! Снимок треков (пути, метаданные, BPM/KEY/оценка) хранится как есть в JSON,
//! чтобы новые поля фронтенда не требовали изменений на стороне Rust.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

const MAX_NAME_CHARS: usize = 80;
const MAX_TRACKS: usize = 10_000;
const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;

/// Сериализует операции записи между потоками (команды могут вызываться параллельно).
static STORE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
  pub id: String,
  pub name: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub folder_id: Option<String>,
  pub created_at: u64,
  pub updated_at: u64,
  #[serde(default)]
  pub tracks: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistFolder {
  pub id: String,
  pub name: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub parent_id: Option<String>,
  pub created_at: u64,
  #[serde(default)]
  pub tracks: Vec<serde_json::Value>,
}

fn now_ms() -> u64 {
  SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_millis() as u64)
    .unwrap_or(0)
}

fn playlists_dir(app: &AppHandle) -> Result<PathBuf, String> {
  let base = app
    .path()
    .app_data_dir()
    .map_err(|e| format!("Не удалось определить папку данных приложения: {e}"))?;
  let dir = base.join("playlists");
  fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать папку библиотеки сетов: {e}"))?;
  Ok(dir)
}

/// Идентификатор должен быть UUID — это одновременно защита от выхода за пределы
/// папки библиотеки (никаких `..`, слэшей и т.п. в имени файла).
fn validate_id(id: &str) -> Result<(), String> {
  let trimmed = id.trim();
  if trimmed.is_empty() || trimmed.len() > 64 || !uuid::Uuid::parse_str(trimmed).is_ok() || trimmed != id {
    return Err("Некорректный идентификатор сета".to_string());
  }
  Ok(())
}

fn normalize_name(raw: &str) -> Result<String, String> {
  let name: String = raw.trim().chars().take(MAX_NAME_CHARS).collect();
  if name.is_empty() {
    return Err("Название сета не может быть пустым".to_string());
  }
  Ok(name)
}

fn file_path(dir: &Path, id: &str) -> Result<PathBuf, String> {
  validate_id(id)?;
  Ok(dir.join(format!("{id}.json")))
}

fn read_playlist(path: &Path) -> Result<Playlist, String> {
  let meta = fs::metadata(path).map_err(|e| format!("Не удалось прочитать файл сета: {e}"))?;
  if meta.len() > MAX_FILE_BYTES {
    return Err("Файл сета слишком большой".to_string());
  }
  let raw = fs::read_to_string(path).map_err(|e| format!("Не удалось прочитать файл сета: {e}"))?;
  serde_json::from_str::<Playlist>(&raw).map_err(|e| format!("Повреждённый файл сета: {e}"))
}

fn list_in_dir(dir: &Path) -> Vec<Playlist> {
  let mut out: Vec<Playlist> = Vec::new();
  let Ok(entries) = fs::read_dir(dir) else {
    return out;
  };
  for entry in entries.flatten() {
    let path = entry.path();
    if path.extension().and_then(|e| e.to_str()) != Some("json") {
      continue;
    }
    if path.file_name().and_then(|n| n.to_str()) == Some("folders.json") {
      continue;
    }
    match read_playlist(&path) {
      Ok(playlist) => {
        if validate_id(&playlist.id).is_ok() {
          out.push(playlist);
        }
      }
      Err(e) => eprintln!("[setmix] пропускаю файл сета '{}': {e}", path.display()),
    }
  }
  out.sort_by(|a, b| {
    b.updated_at
      .cmp(&a.updated_at)
      .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
  });
  out
}

fn save_in_dir(dir: &Path, mut playlist: Playlist) -> Result<Playlist, String> {
  validate_id(&playlist.id)?;
  playlist.name = normalize_name(&playlist.name)?;
  if playlist.tracks.len() > MAX_TRACKS {
    return Err(format!("Слишком много треков в сете (максимум {MAX_TRACKS})"));
  }
  let path = file_path(dir, &playlist.id)?;
  let now = now_ms();
  let created_at = match read_playlist(&path) {
    Ok(existing) => existing.created_at,
    Err(_) => now,
  };
  playlist.created_at = created_at;
  playlist.updated_at = now.max(created_at);

  let json = serde_json::to_string_pretty(&playlist).map_err(|e| format!("Не удалось сериализовать сет: {e}"))?;
  let tmp = dir.join(format!("{}.json.tmp", playlist.id));
  fs::write(&tmp, json.as_bytes()).map_err(|e| format!("Не удалось сохранить сет: {e}"))?;
  if let Err(e) = fs::rename(&tmp, &path) {
    let _ = fs::remove_file(&tmp);
    return Err(format!("Не удалось сохранить сет: {e}"));
  }
  Ok(playlist)
}

fn delete_in_dir(dir: &Path, id: &str) -> Result<bool, String> {
  let path = file_path(dir, id)?;
  match fs::remove_file(&path) {
    Ok(()) => Ok(true),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
    Err(e) => Err(format!("Не удалось удалить сет: {e}")),
  }
}

fn folders_file_path(dir: &Path) -> PathBuf {
  dir.join("folders.json")
}

fn read_folders_in_dir(dir: &Path) -> Vec<PlaylistFolder> {
  let path = folders_file_path(dir);
  let Ok(raw) = fs::read_to_string(&path) else {
    return Vec::new();
  };
  let Ok(folders) = serde_json::from_str::<Vec<PlaylistFolder>>(&raw) else {
    eprintln!("[setmix] повреждённый файл папок '{}'", path.display());
    return Vec::new();
  };
  folders
    .into_iter()
    .filter(|f| validate_id(&f.id).is_ok() && !f.name.trim().is_empty())
    .collect()
}

fn write_folders_in_dir(dir: &Path, folders: Vec<PlaylistFolder>) -> Result<Vec<PlaylistFolder>, String> {
  let mut cleaned = Vec::with_capacity(folders.len());
  for mut f in folders {
    validate_id(&f.id)?;
    f.name = normalize_name(&f.name)?;
    if let Some(pid) = f.parent_id.as_deref() {
      validate_id(pid)?;
    }
    if f.tracks.len() > MAX_TRACKS {
      return Err(format!("Слишком много треков в папке (максимум {MAX_TRACKS})"));
    }
    if f.created_at == 0 {
      f.created_at = now_ms();
    }
    cleaned.push(f);
  }
  let target = folders_file_path(dir);
  let tmp = dir.join("folders.json.tmp");
  let json = serde_json::to_string_pretty(&cleaned).map_err(|e| format!("Не удалось сериализовать папки: {e}"))?;
  fs::write(&tmp, json.as_bytes()).map_err(|e| format!("Не удалось сохранить папки: {e}"))?;
  if let Err(e) = fs::rename(&tmp, &target) {
    let _ = fs::remove_file(&tmp);
    return Err(format!("Не удалось сохранить папки: {e}"));
  }
  Ok(cleaned)
}

/// Все сохранённые сеты, сначала недавно изменённые.
#[tauri::command]
pub fn list_playlists(app: AppHandle) -> Result<Vec<Playlist>, String> {
  let _guard = STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
  let dir = playlists_dir(&app)?;
  Ok(list_in_dir(&dir))
}

/// Список папок библиотеки сетов.
#[tauri::command]
pub fn list_playlist_folders(app: AppHandle) -> Result<Vec<PlaylistFolder>, String> {
  let _guard = STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
  let dir = playlists_dir(&app)?;
  Ok(read_folders_in_dir(&dir))
}

/// Перезаписывает дерево папок библиотеки сетов.
#[tauri::command]
pub fn save_playlist_folders(app: AppHandle, folders: Vec<PlaylistFolder>) -> Result<Vec<PlaylistFolder>, String> {
  let _guard = STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
  let dir = playlists_dir(&app)?;
  write_folders_in_dir(&dir, folders)
}

/// Создаёт новый сет или обновляет существующий (по `id`) и возвращает
/// сохранённый вариант с проставленными `createdAt` / `updatedAt`.
#[tauri::command]
pub fn save_playlist(app: AppHandle, playlist: Playlist) -> Result<Playlist, String> {
  let _guard = STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
  let dir = playlists_dir(&app)?;
  save_in_dir(&dir, playlist)
}

/// Удаляет сет по `id`. Возвращает `true`, если файл был удалён.
#[tauri::command]
pub fn delete_playlist(app: AppHandle, id: String) -> Result<bool, String> {
  let _guard = STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
  let dir = playlists_dir(&app)?;
  delete_in_dir(&dir, &id)
}

/// Полностью очищает библиотеку: удаляет все сеты, папки и кэш анализа треков.
#[tauri::command]
pub fn clear_library(app: AppHandle) -> Result<(), String> {
  let _guard = STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
  let dir = playlists_dir(&app)?;
  if let Ok(entries) = fs::read_dir(&dir) {
    for entry in entries.flatten() {
      let path = entry.path();
      if path.is_file() {
        let _ = fs::remove_file(&path);
      }
    }
  }
  if let Ok(analysis_dir) = crate::analysis::analysis_dir(&app) {
    if let Ok(entries) = fs::read_dir(&analysis_dir) {
      for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
          let _ = fs::remove_file(&path);
        }
      }
    }
  }
  Ok(())
}

/// Разрешает WebView читать файлы загруженного сета через asset-протокол
/// (нужно плееру и анализу после загрузки сохранённого сета, т.к. область
/// доступа живёт в памяти и сбрасывается при перезапуске приложения).
/// Возвращает список путей, которых нет на диске.
#[tauri::command]
pub fn grant_playlist_assets(app: AppHandle, paths: Vec<String>) -> Vec<String> {
  let scope = app.asset_protocol_scope();
  let mut missing = Vec::new();
  for p in paths {
    if !Path::new(&p).is_file() {
      missing.push(p);
      continue;
    }
    if let Err(e) = scope.allow_file(&p) {
      eprintln!("[setmix] не удалось разрешить asset-доступ к '{p}': {e}");
    }
  }
  missing
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
      "setmix-playlists-test-{}-{}-{}",
      tag,
      std::process::id(),
      now_ms()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
  }

  fn make(id: &str, name: &str, tracks: usize) -> Playlist {
    Playlist {
      id: id.to_string(),
      name: name.to_string(),
      folder_id: None,
      created_at: 0,
      updated_at: 0,
      tracks: (0..tracks)
        .map(|i| json!({ "inputPath": format!("C:\\music\\track-{i}.mp3"), "inputName": format!("track-{i}.mp3") }))
        .collect(),
    }
  }

  #[test]
  fn save_list_update_delete_roundtrip() {
    let dir = temp_dir("roundtrip");
    let id_a = "11111111-1111-4111-8111-111111111111";
    let id_b = "22222222-2222-4222-8222-222222222222";

    let saved = save_in_dir(&dir, make(id_a, "  Friday set  ", 2)).unwrap();
    assert_eq!(saved.name, "Friday set");
    assert!(saved.created_at > 0);
    let first_created = saved.created_at;

    std::thread::sleep(std::time::Duration::from_millis(5));
    // Переименование + изменение состава: createdAt сохраняется, updatedAt растёт.
    let mut edited = saved.clone();
    edited.name = "Friday set v2".to_string();
    edited.tracks.pop();
    let updated = save_in_dir(&dir, edited).unwrap();
    assert_eq!(updated.name, "Friday set v2");
    assert_eq!(updated.created_at, first_created);
    assert!(updated.updated_at >= first_created);
    assert_eq!(updated.tracks.len(), 1);

    std::thread::sleep(std::time::Duration::from_millis(5));
    let saved_b = save_in_dir(&dir, make(id_b, "Saturday", 0)).unwrap();

    let list = list_in_dir(&dir);
    assert_eq!(list.len(), 2);
    // Сначала более свежий сет.
    assert_eq!(list[0].id, id_b);
    assert_eq!(list[1].id, id_a);
    assert_eq!(list[1].tracks[0]["inputName"], "track-0.mp3");
    assert!(saved_b.updated_at >= saved.updated_at);

    assert!(delete_in_dir(&dir, id_a).unwrap());
    assert!(!delete_in_dir(&dir, id_a).unwrap());
    let list = list_in_dir(&dir);
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, id_b);

    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn rejects_bad_ids_and_empty_names() {
    let dir = temp_dir("validation");
    for bad in ["", "../evil", "..\\evil", "abc", "11111111-1111-4111-8111-111111111111.json"] {
      assert!(validate_id(bad).is_err(), "id should be rejected: {bad}");
      assert!(delete_in_dir(&dir, bad).is_err());
    }
    let id = "33333333-3333-4333-8333-333333333333";
    assert!(save_in_dir(&dir, make(id, "   ", 0)).is_err());
    assert!(save_in_dir(&dir, make("not-a-uuid", "Set", 0)).is_err());

    // Пустое имя нормализуется, а слишком длинное обрезается.
    assert_eq!(normalize_name("  Set  ").unwrap(), "Set");
    let long = "x".repeat(200);
    assert_eq!(normalize_name(&long).unwrap().chars().count(), MAX_NAME_CHARS);

    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn tolerates_corrupted_and_foreign_files() {
    let dir = temp_dir("corrupted");
    let id = "44444444-4444-4444-8444-444444444444";
    save_in_dir(&dir, make(id, "Good", 1)).unwrap();
    fs::write(dir.join("broken.json"), b"{not json").unwrap();
    fs::write(dir.join("note.txt"), b"hello").unwrap();
    // Файл с валидным JSON, но невалидным id не должен попасть в выдачу.
    fs::write(dir.join("stray.json"), br#"{"id":"../x","name":"Stray","createdAt":1,"updatedAt":1}"#).unwrap();

    let list = list_in_dir(&dir);
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, id);

    let _ = fs::remove_dir_all(&dir);
  }
}
