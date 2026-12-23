//! Обложки альбомов для таблицы треков и плеера.
//!
//! Источники: встроенная в аудиофайл обложка (ID3 APIC, MP4 `covr`,
//! FLAC PICTURE, Ogg METADATA_BLOCK_PICTURE и т.п.) и изображения рядом с
//! файлом (`cover.jpg`, `folder.png`, `front.*`, `album.*`, `artwork.*`).
//! Встроенная обложка один раз извлекается ffmpeg в JPEG-кеш в app local data.

use crate::ffmpeg::{apply_no_window, resolve_binary};
use lofty::config::ParseOptions;
use lofty::file::TaggedFileExt;
use lofty::picture::{MimeType, PictureType};
use lofty::probe::Probe;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::UNIX_EPOCH;
use tauri::{AppHandle, Manager};

const SIDECAR_STEMS: &[&str] = &["cover", "folder", "front", "album", "artwork"];
const SIDECAR_EXTS: &[&str] = &["jpg", "jpeg", "png", "webp"];

pub fn covers_dir(app: &AppHandle) -> Result<PathBuf, String> {
  let base = app
    .path()
    .app_local_data_dir()
    .map_err(|e| format!("Не удалось получить app local data dir: {e}"))?;
  Ok(base.join("covers"))
}

/// Ключ кеша: путь + размер + mtime. После перезаписи тегов (меняется mtime)
/// обложка извлекается заново, старое имя кеша просто перестаёт использоваться.
fn cache_stamp(input: &Path) -> String {
  let meta = fs::metadata(input).ok();
  let len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
  let mtime_nanos = meta
    .as_ref()
    .and_then(|m| m.modified().ok())
    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
    .map(|d| d.as_nanos())
    .unwrap_or(0);
  let mut hasher = Sha256::new();
  hasher.update(input.to_string_lossy().as_bytes());
  hasher.update(len.to_le_bytes());
  hasher.update(mtime_nanos.to_le_bytes());
  let digest = format!("{:x}", hasher.finalize());
  digest[..24].to_string()
}

pub fn embedded_cover_cache_path(input: &Path, cache_dir: &Path) -> PathBuf {
  cache_dir.join(format!("{}.jpg", cache_stamp(input)))
}

/// Извлекает встроенную обложку (первый видеопоток файла) в JPEG не больше
/// 512 px по каждой стороне. `false` — обложки нет или ffmpeg не смог её достать.
pub fn extract_embedded_cover(ffmpeg_bin: &Path, input: &Path, dest_jpeg: &Path) -> bool {
  let Some(parent) = dest_jpeg.parent() else {
    return false;
  };
  if fs::create_dir_all(parent).is_err() {
    return false;
  }
  let stem = dest_jpeg
    .file_stem()
    .and_then(|s| s.to_str())
    .unwrap_or("cover");
  // Уникальный временный файл с расширением .jpg — ffmpeg выбирает формат по нему.
  let tmp = parent.join(format!("{stem}.{}.tmp.jpg", uuid::Uuid::new_v4()));

  let mut cmd = Command::new(ffmpeg_bin);
  apply_no_window(&mut cmd);
  cmd
    .args(["-v", "error", "-y", "-i"])
    .arg(input)
    .args([
      "-map",
      "0:v:0",
      "-frames:v",
      "1",
      "-vf",
      "scale=w='min(512,iw)':h='min(512,ih)':force_original_aspect_ratio=decrease",
      "-q:v",
      "3",
    ])
    .arg(&tmp)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null());

  let ok = cmd.status().map(|s| s.success()).unwrap_or(false)
    && fs::metadata(&tmp).map(|m| m.len() > 0).unwrap_or(false);
  if ok && fs::rename(&tmp, dest_jpeg).is_ok() {
    return true;
  }
  let _ = fs::remove_file(&tmp);
  // Возможная гонка: параллельный запрос уже успел положить кеш.
  ok && dest_jpeg.is_file()
}

/// Достаёт встроенную обложку из кеша или извлекает её. `None` — обложки нет.
pub fn ensure_embedded_cover(ffmpeg_bin: &Path, input: &Path, cache_dir: &Path) -> Option<PathBuf> {
  let dest = embedded_cover_cache_path(input, cache_dir);
  if dest.is_file() {
    return Some(dest);
  }
  if extract_embedded_cover(ffmpeg_bin, input, &dest) {
    Some(dest)
  } else {
    None
  }
}

/// Изображение-обложка, лежащее рядом с аудиофайлом (приоритет: cover, folder,
/// front, album, artwork; расширения: jpg, jpeg, png, webp).
pub fn find_sidecar_cover(input: &Path) -> Option<PathBuf> {
  let dir = input.parent()?;
  let entries = fs::read_dir(dir).ok()?;
  let mut best: Option<(usize, usize, PathBuf)> = None;
  for entry in entries.flatten() {
    let path = entry.path();
    if !path.is_file() {
      continue;
    }
    let stem = path
      .file_stem()
      .and_then(|s| s.to_str())
      .map(|s| s.to_lowercase());
    let ext = path
      .extension()
      .and_then(|s| s.to_str())
      .map(|s| s.to_lowercase());
    let (Some(stem), Some(ext)) = (stem, ext) else {
      continue;
    };
    let Some(stem_rank) = SIDECAR_STEMS.iter().position(|s| *s == stem) else {
      continue;
    };
    let Some(ext_rank) = SIDECAR_EXTS.iter().position(|s| *s == ext) else {
      continue;
    };
    let better = match &best {
      Some((sr, er, _)) => (stem_rank, ext_rank) < (*sr, *er),
      None => true,
    };
    if better {
      best = Some((stem_rank, ext_rank, path));
    }
  }
  best.map(|(_, _, path)| path)
}

/// Быстрое in-process извлечение встроенной обложки через lofty (~1 мс, без запуска ffmpeg).
/// Возвращает:
/// - `Some(Some(path))` — обложка найдена и закеширована
/// - `Some(None)` — файл успешно прочитан, встроенной обложки точно нет (ffmpeg не нужен)
/// - `None` — lofty не смог разобрать контейнер (нужен fallback на ffmpeg)
fn extract_embedded_cover_fast(input: &Path, cache_dir: &Path) -> Option<Option<PathBuf>> {
  let stamp = cache_stamp(input);
  for ext in ["jpg", "png", "webp"] {
    let cand = cache_dir.join(format!("{stamp}.{ext}"));
    if cand.is_file() {
      return Some(Some(cand));
    }
  }

  let tagged = Probe::open(input)
    .ok()?
    .options(ParseOptions::new().read_properties(false))
    .read()
    .ok()?;

  let mut best_pic = None;
  if let Some(tag) = tagged.primary_tag() {
    for pic in tag.pictures() {
      if pic.data().is_empty() {
        continue;
      }
      if pic.pic_type() == PictureType::CoverFront {
        best_pic = Some(pic);
        break;
      }
      if best_pic.is_none() {
        best_pic = Some(pic);
      }
    }
  }
  if best_pic.is_none() {
    for tag in tagged.tags() {
      for pic in tag.pictures() {
        if pic.data().is_empty() {
          continue;
        }
        if pic.pic_type() == PictureType::CoverFront {
          best_pic = Some(pic);
          break;
        }
        if best_pic.is_none() {
          best_pic = Some(pic);
        }
      }
      if best_pic.is_some() {
        break;
      }
    }
  }

  let Some(pic) = best_pic else {
    return Some(None);
  };

  let ext = match pic.mime_type() {
    Some(MimeType::Png) => "png",
    Some(MimeType::Unknown(s)) if s.eq_ignore_ascii_case("image/webp") => "webp",
    _ => "jpg",
  };
  if fs::create_dir_all(cache_dir).is_err() {
    return None;
  }
  let dest = cache_dir.join(format!("{stamp}.{ext}"));
  let tmp = cache_dir.join(format!("{stamp}.{}.{ext}.tmp", uuid::Uuid::new_v4()));
  if fs::write(&tmp, pic.data()).is_ok() && fs::rename(&tmp, &dest).is_ok() {
    return Some(Some(dest));
  }
  let _ = fs::remove_file(&tmp);
  if dest.is_file() {
    Some(Some(dest))
  } else {
    None
  }
}

/// Полный поиск обложки для трека. Возвращает путь к файлу-изображению
/// (встроенная обложка — файл в кеше приложения) или `None`.
pub fn resolve_cover_file(ffmpeg_bin: Option<&Path>, cache_dir: &Path, input: &Path) -> Option<PathBuf> {
  match extract_embedded_cover_fast(input, cache_dir) {
    Some(Some(cover)) => return Some(cover),
    Some(None) => return find_sidecar_cover(input),
    None => {}
  }
  if let Some(ffmpeg) = ffmpeg_bin {
    if let Some(cover) = ensure_embedded_cover(ffmpeg, input, cache_dir) {
      return Some(cover);
    }
  }
  find_sidecar_cover(input)
}

/// Команда для фронтенда: путь к обложке трека или `null`, если её нет.
/// Путь точечно открывается WebView через asset-протокол.
#[tauri::command]
pub async fn get_track_cover(app: AppHandle, path: String) -> Result<Option<String>, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let input = PathBuf::from(&path);
    if !input.is_file() {
      return Err(format!("Файл не найден: {path}"));
    }
    let cache_dir = covers_dir(&app).unwrap_or_else(|_| std::env::temp_dir().join("setmix-covers"));
    let ffmpeg_bin = resolve_binary(&app, "ffmpeg").ok();
    // Пользовательское изображение для замены обложки тоже показываем через защищённый asset-протокол.
    let is_image = input
      .extension()
      .and_then(|s| s.to_str())
      .map(|s| matches!(s.to_ascii_lowercase().as_str(), "jpg" | "jpeg" | "png" | "webp"))
      .unwrap_or(false);
    let cover = if is_image {
      ffmpeg_bin.as_deref().and_then(|ffmpeg| ensure_embedded_cover(ffmpeg, &input, &cache_dir))
    } else {
      resolve_cover_file(ffmpeg_bin.as_deref(), &cache_dir, &input)
    };
    if let Some(cover) = &cover {
      if let Err(e) = app.asset_protocol_scope().allow_file(cover) {
        eprintln!("[setmix] не удалось разрешить asset-доступ к обложке '{}': {e}", cover.display());
      }
    }
    Ok(cover.map(|p| p.to_string_lossy().to_string()))
  })
  .await
  .map_err(|e| format!("Не удалось получить обложку: {e}"))?
}

#[cfg(test)]
mod tests {
  use super::*;

  fn find_ffmpeg() -> PathBuf {
    let ok = Command::new("ffmpeg")
      .arg("-version")
      .stdout(Stdio::null())
      .stderr(Stdio::null())
      .status()
      .map(|s| s.success())
      .unwrap_or(false);
    if ok {
      return PathBuf::from("ffmpeg");
    }
    let local = std::env::var_os("LOCALAPPDATA")
      .map(|d| PathBuf::from(d).join("com.tvin.setmix").join("ffmpeg").join("ffmpeg.exe"));
    if let Some(p) = local {
      if p.exists() {
        return p;
      }
    }
    panic!("ffmpeg не найден: тесты обложек требуют установленный ffmpeg");
  }

  fn temp_dir(tag: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
      .duration_since(UNIX_EPOCH)
      .unwrap()
      .as_nanos();
    let dir = std::env::temp_dir().join(format!("setmix-covers-test-{tag}-{nanos}"));
    fs::create_dir_all(&dir).unwrap();
    dir
  }

  fn is_jpeg(path: &Path) -> bool {
    fs::read(path).map(|b| b.len() > 3 && b[0] == 0xFF && b[1] == 0xD8).unwrap_or(false)
  }

  /// Трек с встроенной обложкой (MP3 + attached_pic): обложка извлекается
  /// в JPEG-кеш, повторный вызов берёт её из кеша, а рядом лежащий файл не мешает.
  #[test]
  fn extracts_embedded_cover_into_cache() {
    let ffmpeg = find_ffmpeg();
    let dir = temp_dir("embedded");
    let album = dir.join("album");
    let cache = dir.join("cache");
    fs::create_dir_all(&album).unwrap();

    // Картинка 800x800 и аудио 1с.
    let img = dir.join("art.png");
    let wav = dir.join("tone.wav");
    assert!(Command::new(&ffmpeg)
      .args(["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=800x800:d=1", "-frames:v", "1"])
      .arg(&img)
      .status()
      .unwrap()
      .success());
    assert!(Command::new(&ffmpeg)
      .args(["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1"])
      .arg(&wav)
      .status()
      .unwrap()
      .success());

    let mp3 = album.join("трек.mp3");
    assert!(Command::new(&ffmpeg)
      .args(["-y", "-v", "error", "-i"])
      .arg(&wav)
      .arg("-i")
      .arg(&img)
      .args(["-map", "0:a", "-map", "1:v", "-c:a", "libmp3lame", "-b:a", "128k", "-c:v", "mjpeg", "-disposition:v", "attached_pic", "-id3v2_version", "3"])
      .arg(&mp3)
      .status()
      .unwrap()
      .success());

    let cover = ensure_embedded_cover(&ffmpeg, &mp3, &cache).expect("встроенная обложка не извлечена");
    assert!(cover.starts_with(&cache));
    assert!(is_jpeg(&cover), "кеш должен быть JPEG");
    assert!(fs::metadata(&cover).unwrap().len() > 1000);

    // Кеш переиспользуется (путь детерминирован).
    assert_eq!(ensure_embedded_cover(&ffmpeg, &mp3, &cache).as_deref(), Some(cover.as_path()));

    // У трека без обложки и без sidecar — None.
    let no_cover = album.join("без-обложки.wav");
    fs::copy(&wav, &no_cover).unwrap();
    assert!(ensure_embedded_cover(&ffmpeg, &no_cover, &cache).is_none());

    let _ = fs::remove_dir_all(&dir);
  }

  /// Поиск sidecar-обложки: приоритет имён и расширений, регистронезависимость.
  #[test]
  fn finds_sidecar_cover_by_priority() {
    let dir = temp_dir("sidecar");
    let track = dir.join("track.mp3");
    fs::write(&track, b"not audio").unwrap();
    assert!(find_sidecar_cover(&track).is_none());

    fs::write(dir.join("artwork.png"), b"x").unwrap();
    assert_eq!(find_sidecar_cover(&track).unwrap().file_name().unwrap(), "artwork.png");

    fs::write(dir.join("Folder.JPG"), b"x").unwrap();
    assert_eq!(find_sidecar_cover(&track).unwrap().file_name().unwrap(), "Folder.JPG");

    fs::write(dir.join("cover.webp"), b"x").unwrap();
    fs::write(dir.join("cover.jpg"), b"x").unwrap();
    assert_eq!(find_sidecar_cover(&track).unwrap().file_name().unwrap(), "cover.jpg");

    // Без встроенной обложки resolve_cover_file возвращает sidecar.
    assert!(resolve_cover_file(None, &dir.join("cache"), &track).is_some());
    let _ = fs::remove_dir_all(&dir);
  }
}
