//! Чтение и атомарная запись тегов аудиофайлов через lofty.
//!
//! Звук не перекодируется и не перепаковывается: Lofty правит только теги
//! (ID3v2, Vorbis Comments, MP4 ilst, RIFF INFO) во временной копии файла.

use crate::ffmpeg::resolve_binary;
use crate::models::{FileTags, FileTagsUpdate};
use crate::probe::probe_file_tags;
use lofty::config::WriteOptions;
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::tag::items::popularimeter::{Popularimeter, StarRating};
use lofty::tag::{Accessor, ItemKey, Tag, TagType};
use lofty::read_from_path;
use rayon::prelude::*;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::AppHandle;

/// Быстрое пакетное чтение жанра из тегов (для умного поиска по всей базе).
#[tauri::command]
pub fn get_genres_for_paths(paths: Vec<String>) -> HashMap<String, String> {
  paths
    .into_par_iter()
    .filter_map(|p| {
      let path = Path::new(&p);
      let genre = read_lofty_tags(path)?.genre?;
      let trimmed = genre.trim().to_string();
      if trimmed.is_empty() { None } else { Some((p, trimmed)) }
    })
    .collect()
}

fn unique_path(path: PathBuf) -> PathBuf {
  if !path.exists() {
    return path;
  }
  let parent = path.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("."));
  let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("output").to_string();
  let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("").to_string();
  for i in 1..=9999 {
    let cand = if ext.is_empty() {
      parent.join(format!("{stem} ({i})"))
    } else {
      parent.join(format!("{stem} ({i}).{ext}"))
    };
    if !cand.exists() {
      return cand;
    }
  }
  path
}

fn remove_file_quiet(path: &Path) {
  if let Err(e) = fs::remove_file(path) {
    if e.kind() != std::io::ErrorKind::NotFound {
      eprintln!("[setmix] не удалось удалить '{}': {e}", path.display());
    }
  }
}

fn non_empty(value: Option<String>) -> Option<String> {
  let s = value?;
  let s = s.trim();
  if s.is_empty() { None } else { Some(s.to_string()) }
}

/// Читает теги через Lofty. `None`, если формат/файл не разобран Lofty
/// (например WMA) — тогда вызывающий код откатывается на ffprobe.
pub fn read_lofty_tags(path: &Path) -> Option<FileTags> {
  let tagged = read_from_path(path).ok()?;
  let tags = tagged.tags();
  if tags.is_empty() {
    return None;
  }
  let text = |key: ItemKey| tags.iter().find_map(|t| non_empty(t.get_string(key).map(str::to_string)));
  let common = |get: fn(&Tag) -> Option<String>| tags.iter().find_map(get);

  let rating = tags
    .iter()
    .flat_map(|t| t.ratings().collect::<Vec<_>>())
    .map(|p| u8::from(p.rating()))
    .find(|v| (1..=5).contains(v))
    .map(|v| v.to_string());

  Some(FileTags {
    title: common(|t| non_empty(t.title().map(|v| v.to_string()))),
    artist: common(|t| non_empty(t.artist().map(|v| v.to_string()))),
    album: common(|t| non_empty(t.album().map(|v| v.to_string()))),
    genre: common(|t| non_empty(t.genre().map(|v| v.to_string()))),
    rating,
    bpm: text(ItemKey::IntegerBpm).or_else(|| text(ItemKey::Bpm)),
    initial_key: text(ItemKey::InitialKey),
  })
}

/// Запись значения текстового поля: None — не трогать, "" — очистить.
fn write_text(tag: &mut Tag, key: ItemKey, value: &Option<String>) {
  match value {
    None => {}
    Some(s) if s.trim().is_empty() => tag.remove_key(key),
    Some(s) => {
      tag.insert_text(key, s.trim().to_string());
    }
  }
}

fn write_tag(tagged: &mut lofty::file::TaggedFile, tags: &FileTagsUpdate, is_wav: bool) -> Result<(), String> {
  let primary = tagged.primary_tag_type();
  // Если у файла уже есть тег другого типа (например RIFF INFO в WAV), правим его,
  // чтобы не заводить второй, конкурирующий набор метаданных.
  let has_riff = tagged.tags().iter().any(|t| t.tag_type() == TagType::RiffInfo);
  let kind = if is_wav && has_riff {
    TagType::RiffInfo
  } else if tagged.primary_tag().is_some() {
    primary
  } else {
    tagged.tags().first().map(|t| t.tag_type()).unwrap_or(primary)
  };
  let mut tag = tagged.remove(kind).unwrap_or_else(|| Tag::new(kind));

  write_text(&mut tag, ItemKey::TrackTitle, &tags.title);
  write_text(&mut tag, ItemKey::TrackArtist, &tags.artist);
  write_text(&mut tag, ItemKey::AlbumTitle, &tags.album);
  write_text(&mut tag, ItemKey::Genre, &tags.genre);

  // BPM: ID3v2 хранит TBPM как текст (IntegerBpm); MP4/Vorbis — через Bpm.
  let bpm_key = if kind == TagType::Id3v2 { ItemKey::IntegerBpm } else { ItemKey::Bpm };
  write_text(&mut tag, bpm_key, &tags.bpm);
  write_text(&mut tag, ItemKey::InitialKey, &tags.initial_key);

  if let Some(raw) = &tags.rating {
    tag.remove_key(ItemKey::Popularimeter);
    let trimmed = raw.trim();
    if !trimmed.is_empty() {
      let stars: u8 = trimmed.parse().map_err(|_| "Рейтинг должен быть числом от 1 до 5")?;
      let star = StarRating::try_from(stars).map_err(|_| "Рейтинг должен быть числом от 1 до 5")?;
      tag.insert_text(ItemKey::Popularimeter, Popularimeter::musicbee(star, 0).to_string());
    }
  }

  // Встроенные обложки в WAV не поддерживаются редактором: обычные теги пишем,
  // картинку не трогаем.
  if !is_wav {
    if let Some(cover) = &tags.cover_art {
      match cover {
        Some(image) => {
          let image_path = PathBuf::from(image);
          let image_ext = image_path.extension().and_then(|s| s.to_str()).map(str::to_ascii_lowercase);
          if !image_path.is_file() || !matches!(image_ext.as_deref(), Some("jpg" | "jpeg" | "png")) {
            return Err("Обложка должна быть существующим изображением JPG или PNG".into());
          }
          let data = fs::read(&image_path).map_err(|e| format!("Не удалось прочитать обложку: {e}"))?;
          let mime = if image_ext.as_deref() == Some("png") { MimeType::Png } else { MimeType::Jpeg };
          while tag.picture_count() > 0 {
            tag.remove_picture(0);
          }
          tag.push_picture(Picture::unchecked(data).pic_type(PictureType::CoverFront).mime_type(mime).build());
        }
        None => {
          while tag.picture_count() > 0 {
            tag.remove_picture(0);
          }
        }
      }
    }
  }

  tagged.insert_tag(tag);

  // RIFF INFO не умеет BPM/тональность/рейтинг — дублируем их в ID3v2-чанк WAV,
  // который читают dj-софт и наш редактор.
  if kind == TagType::RiffInfo {
    let mut id3 = tagged.remove(TagType::Id3v2).unwrap_or_else(|| Tag::new(TagType::Id3v2));
    write_text(&mut id3, ItemKey::IntegerBpm, &tags.bpm);
    write_text(&mut id3, ItemKey::InitialKey, &tags.initial_key);
    if let Some(raw) = &tags.rating {
      id3.remove_key(ItemKey::Popularimeter);
      let trimmed = raw.trim();
      if !trimmed.is_empty() {
        let stars: u8 = trimmed.parse().map_err(|_| "Рейтинг должен быть числом от 1 до 5")?;
        let star = StarRating::try_from(stars).map_err(|_| "Рейтинг должен быть числом от 1 до 5")?;
        id3.insert_text(ItemKey::Popularimeter, Popularimeter::musicbee(star, 0).to_string());
      }
    }
    tagged.insert_tag(id3);
  }
  Ok(())
}

#[tauri::command]
pub fn get_file_tags(app: AppHandle, path: String) -> Result<FileTags, String> {
  let ffprobe_bin = resolve_binary(&app, "ffprobe")?;
  let input_path = PathBuf::from(&path);
  if !input_path.exists() {
    return Err(format!("Файл не найден: {}", path));
  }
  probe_file_tags(&ffprobe_bin, &input_path)
}

fn set_file_tags_inner(path: &str, tags: &FileTagsUpdate) -> Result<(), String> {
  let input_path = PathBuf::from(path);
  if !input_path.exists() {
    return Err(format!("Файл не найден: {}", path));
  }

  let parent = input_path.parent().unwrap_or_else(|| Path::new("."));
  let stem = input_path
    .file_stem()
    .and_then(|s| s.to_str())
    .unwrap_or("file");
  let ext = input_path.extension().and_then(|s| s.to_str()).unwrap_or("");

  // Временный файл в той же директории, что и исходник (один том → rename атомарен).
  let tmp_name = if ext.is_empty() {
    format!("{}.tags.tmp", stem)
  } else {
    format!("{}.tags.tmp.{}", stem, ext)
  };
  let tmp_path = unique_path(parent.join(tmp_name));

  if let Err(e) = fs::copy(&input_path, &tmp_path) {
    remove_file_quiet(&tmp_path);
    return Err(format!("Не удалось подготовить копию файла: {e}"));
  }

  let save_result = (|| -> Result<(), String> {
    let mut tagged = read_from_path(&tmp_path)
      .map_err(|e| format!("Формат файла не поддерживается для записи тегов: {e}"))?;
    write_tag(&mut tagged, &tags, ext.eq_ignore_ascii_case("wav"))?;
    tagged
      .save_to_path(&tmp_path, WriteOptions::default())
      .map_err(|e| format!("Ошибка записи тегов: {e}"))
  })();
  if let Err(e) = save_result {
    remove_file_quiet(&tmp_path);
    return Err(e);
  }

  // Безопасная замена: исходник сначала уходит в резервную копию, затем на его
  // место атомарно переименовывается tmp. При любом сбое исходник возвращается.
  let backup_name = if ext.is_empty() {
    format!("{}.tags.bak", stem)
  } else {
    format!("{}.tags.bak.{}", stem, ext)
  };
  let backup_path = unique_path(parent.join(backup_name));

  let mut last_rename_err = None;
  for attempt in 0..8 {
    match fs::rename(&input_path, &backup_path) {
      Ok(()) => {
        last_rename_err = None;
        break;
      }
      Err(e) => {
        let is_sharing_violation = e.raw_os_error() == Some(32) || e.raw_os_error() == Some(5);
        last_rename_err = Some(e);
        if is_sharing_violation && attempt < 7 {
          std::thread::sleep(std::time::Duration::from_millis(120));
          continue;
        }
        break;
      }
    }
  }
  if let Some(e) = last_rename_err {
    remove_file_quiet(&tmp_path);
    // Если Windows не даёт переименовать файл (os error 32 — файл открыт на чтение в другом приложении),
    // пробуем записать теги напрямую на месте; если файл заблокирован эксклюзивно — отдаём понятное сообщение.
    let in_place = (|| -> Result<(), String> {
      let mut tagged = read_from_path(&input_path)
        .map_err(|err| format!("{err}"))?;
      write_tag(&mut tagged, &tags, ext.eq_ignore_ascii_case("wav"))?;
      tagged
        .save_to_path(&input_path, WriteOptions::default())
        .map_err(|err| format!("{err}"))
    })();
    if in_place.is_ok() {
      return Ok(());
    }
    if e.raw_os_error() == Some(32) {
      return Err(
        "Файл открыт в другой программе (например, в другом DJ-плеере) — закройте его для записи тегов"
          .to_string(),
      );
    }
    return Err(format!("Не удалось подготовить замену файла: {e}"));
  }

  if let Err(e) = fs::rename(&tmp_path, &input_path) {
    let rollback = fs::rename(&backup_path, &input_path);
    remove_file_quiet(&tmp_path);
    return Err(match rollback {
      Ok(()) => format!("Не удалось заменить файл: {e}; исходник восстановлен"),
      Err(re) => format!(
        "Не удалось заменить файл: {e}; не удалось восстановить исходник из '{}': {re}",
        backup_path.display()
      ),
    });
  }

  // Замена прошла успешно — резервная копия больше не нужна.
  if let Err(e) = fs::remove_file(&backup_path) {
    eprintln!(
      "[setmix] теги записаны, но не удалось удалить резервную копию '{}': {e}",
      backup_path.display()
    );
  }

  Ok(())
}

#[tauri::command]
pub fn set_file_tags(app: AppHandle, path: String, tags: FileTagsUpdate) -> Result<(), String> {
  set_file_tags_inner(&path, &tags)?;
  // Обновляем сигнатуру (file_size / modified_ms) в кэше анализа,
  // чтобы правка тегов или звёзд не сбрасывала BPM/Key/сетку/волну.
  crate::analysis::refresh_analysis_signature(&app, &path);
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::process::{Command, Stdio};
  use std::time::{SystemTime, UNIX_EPOCH};

  fn ffmpeg_bin() -> PathBuf {
    let local = std::env::var_os("LOCALAPPDATA")
      .map(|d| PathBuf::from(d).join("com.tvin.setmix").join("ffmpeg").join("ffmpeg.exe"));
    if let Some(p) = local.filter(|p| p.exists()) {
      return p;
    }
    let ok = Command::new("ffmpeg")
      .arg("-version")
      .stdout(Stdio::null())
      .stderr(Stdio::null())
      .status()
      .map(|s| s.success())
      .unwrap_or(false);
    assert!(ok, "тесты тегов требуют ffmpeg");
    PathBuf::from("ffmpeg")
  }

  fn temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("setmix-tags-test-{tag}-{nanos}"));
    fs::create_dir_all(&dir).unwrap();
    dir
  }

  fn make_source(ffmpeg: &Path, dir: &Path) -> PathBuf {
    let src = dir.join("src.wav");
    let ok = Command::new(ffmpeg)
      .args(["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1"])
      .args(["-metadata", "artist=Old Artist", "-metadata", "title=Old Title"])
      .arg(&src)
      .status()
      .expect("ffmpeg не запустился");
    assert!(ok.success());
    src
  }

  fn audio_md5(ffmpeg: &Path, path: &Path) -> String {
    let out = Command::new(ffmpeg)
      .args(["-v", "error", "-i"])
      .arg(path)
      .args(["-map", "0:a:0", "-f", "md5", "-"])
      .output()
      .unwrap();
    assert!(out.status.success(), "ffmpeg md5: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
  }

  fn convert(ffmpeg: &Path, src: &Path, dst: &Path, args: &[&str]) {
    let ok = Command::new(ffmpeg)
      .args(["-y", "-v", "error", "-i"])
      .arg(src)
      .args(args)
      .arg(dst)
      .status()
      .unwrap();
    assert!(ok.success(), "не удалось получить {}", dst.display());
  }

  fn update_full() -> FileTagsUpdate {
    FileTagsUpdate {
      title: Some("New Title".into()),
      artist: Some("New Artist".into()),
      album: Some("Album X".into()),
      genre: Some("House".into()),
      rating: Some("4".into()),
      bpm: Some("128".into()),
      initial_key: Some("8A".into()),
      cover_art: None,
    }
  }

  fn assert_full(path: &Path) {
    let t = read_lofty_tags(path).expect("Lofty должен прочитать теги");
    assert_eq!(t.title.as_deref(), Some("New Title"), "title {}", path.display());
    assert_eq!(t.artist.as_deref(), Some("New Artist"), "artist {}", path.display());
    assert_eq!(t.album.as_deref(), Some("Album X"));
    assert_eq!(t.genre.as_deref(), Some("House"));
    assert_eq!(t.bpm.as_deref(), Some("128"), "bpm {}", path.display());
    assert_eq!(t.initial_key.as_deref(), Some("8A"), "key {}", path.display());
    assert_eq!(t.rating.as_deref(), Some("4"), "rating {}", path.display());
  }

  #[test]
  fn tags_roundtrip_without_reencode() {
    let ffmpeg = ffmpeg_bin();
    let dir = temp_dir("roundtrip");
    let src = make_source(&ffmpeg, &dir);
    let cases: Vec<(&str, Vec<&str>)> = vec![
      ("wav", vec![]),
      ("mp3", vec!["-c:a", "libmp3lame", "-b:a", "128k", "-id3v2_version", "3"]),
      ("flac", vec!["-c:a", "flac"]),
      ("m4a", vec!["-c:a", "aac", "-b:a", "128k"]),
      ("ogg", vec!["-c:a", "libvorbis", "-q:a", "3"]),
      ("opus", vec!["-c:a", "libopus", "-b:a", "96k"]),
    ];
    for (ext, args) in cases {
      let path = dir.join(format!("track.{ext}"));
      convert(&ffmpeg, &src, &path, &args);
      let before = audio_md5(&ffmpeg, &path);
      set_file_tags_inner(&path.to_string_lossy(), &update_full()).unwrap_or_else(|e| panic!("{ext}: {e}"));
      assert_full(&path);
      assert_eq!(before, audio_md5(&ffmpeg, &path), "звук {ext} изменился при записи тегов");
      assert!(!dir.join(format!("track.tags.tmp.{ext}")).exists());
      // Частичная правка и очистка полей.
      let partial = FileTagsUpdate {
        title: Some("Only Title".into()),
        rating: Some(String::new()),
        bpm: Some(String::new()),
        ..FileTagsUpdate::default()
      };
      set_file_tags_inner(&path.to_string_lossy(), &partial).unwrap_or_else(|e| panic!("{ext}: {e}"));
      let t = read_lofty_tags(&path).unwrap();
      assert_eq!(t.title.as_deref(), Some("Only Title"), "{ext}");
      assert_eq!(t.artist.as_deref(), Some("New Artist"), "{ext}: artist не должен трогаться");
      assert_eq!(t.rating, None, "{ext}: рейтинг должен очиститься");
      assert_eq!(t.bpm, None, "{ext}: bpm должен очиститься");
      assert_eq!(t.initial_key.as_deref(), Some("8A"));
      let bad = FileTagsUpdate { rating: Some("9".into()), ..FileTagsUpdate::default() };
      assert!(set_file_tags_inner(&path.to_string_lossy(), &bad).is_err());
      assert_eq!(read_lofty_tags(&path).unwrap().title.as_deref(), Some("Only Title"));
    }
    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn cover_replace_and_remove() {
    let ffmpeg = ffmpeg_bin();
    let dir = temp_dir("cover");
    let src = make_source(&ffmpeg, &dir);
    let red = dir.join("red.png");
    let blue = dir.join("blue.jpg");
    for (dst, color) in [(&red, "red"), (&blue, "blue")] {
      let ok = Command::new(&ffmpeg)
        .args(["-y", "-v", "error", "-f", "lavfi", "-i", &format!("color=c={color}:s=16x16:d=1")])
        .args(["-frames:v", "1"])
        .arg(dst)
        .status()
        .unwrap();
      assert!(ok.success());
    }
    for ext in ["mp3", "flac", "m4a", "ogg", "opus"] {
      let path = dir.join(format!("cover.{ext}"));
      let codec: Vec<&str> = match ext {
        "mp3" => vec!["-c:a", "libmp3lame", "-b:a", "128k"],
        "flac" => vec!["-c:a", "flac"],
        "m4a" => vec!["-c:a", "aac", "-b:a", "128k"],
        "ogg" => vec!["-c:a", "libvorbis", "-q:a", "3"],
        _ => vec!["-c:a", "libopus", "-b:a", "96k"],
      };
      convert(&ffmpeg, &src, &path, &codec);
      let set_cover = |img: Option<&Path>| {
        let tags = FileTagsUpdate {
          cover_art: Some(img.map(|p| p.to_string_lossy().into_owned())),
          ..FileTagsUpdate::default()
        };
        set_file_tags_inner(&path.to_string_lossy(), &tags).unwrap_or_else(|e| panic!("{ext}: {e}"));
      };
      set_cover(Some(&red));
      let tagged = read_from_path(&path).unwrap();
      let pics: Vec<&Picture> = tagged.tags().iter().flat_map(|t| t.pictures()).collect();
      assert_eq!(pics.len(), 1, "{ext}: одна обложка");
      assert_eq!(pics[0].mime_type(), Some(&MimeType::Png), "{ext}");
      assert!(pics[0].data().starts_with(b"\x89PNG"), "{ext}");
      set_cover(Some(&blue));
      let tagged = read_from_path(&path).unwrap();
      let pics: Vec<&Picture> = tagged.tags().iter().flat_map(|t| t.pictures()).collect();
      assert_eq!(pics.len(), 1, "{ext}: обложка заменена, а не добавлена");
      assert_eq!(pics[0].mime_type(), Some(&MimeType::Jpeg), "{ext}");
      assert!(pics[0].data().starts_with(&[0xFF, 0xD8]), "{ext}");
      // Без cover_art обложка сохраняется.
      set_file_tags_inner(&path.to_string_lossy(), &update_full()).unwrap();
      let tagged = read_from_path(&path).unwrap();
      assert_eq!(tagged.tags().iter().map(|t| t.picture_count()).sum::<u32>(), 1, "{ext}");
      set_cover(None);
      let tagged = read_from_path(&path).unwrap();
      assert_eq!(tagged.tags().iter().map(|t| t.picture_count()).sum::<u32>(), 0, "{ext}");
      assert_full(&path);
    }
    let _ = fs::remove_dir_all(&dir);
  }
}
