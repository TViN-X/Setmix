//! Конвертация аудио через ffmpeg: временный `.part`, атомарная публикация,
//! отмена задачи и адаптивный лимит параллельности.

use crate::ffmpeg::{acquire_conversion_permit, apply_no_window, resolve_binary};
use crate::models::{
  ConvertCancelledEvent, ConvertDoneEvent, ConvertErrorEvent, ConvertJob, ConvertOptions,
  ConvertProgressEvent,
};
use crate::probe::probe_file_summary;
use crate::tasks::{wait_for_child, TaskRegistration};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::{AppHandle, Emitter, Manager};

pub fn output_ext(format: &str) -> &str {
  match format {
    "aac" => "m4a",
    "opus" => "ogg",
    other => other,
  }
}

pub fn output_path(input_path: &Path, format: &str, output_dir: Option<&Path>) -> PathBuf {
  let ext = output_ext(format);
  let parent = output_dir.unwrap_or_else(|| input_path.parent().unwrap_or_else(|| Path::new(".")));
  let stem = input_path
    .file_stem()
    .and_then(|s| s.to_str())
    .unwrap_or("output");
  parent.join(format!("{stem}.{ext}"))
}

pub fn unique_path(path: PathBuf) -> PathBuf {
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

pub fn quality_args(format: &str, quality: &str) -> Vec<String> {
  match format {
    // Для .ogg ffmpeg по умолчанию берёт Vorbis — явно указываем Opus.
    "opus" => {
      let k = format!("{quality}k");
      vec!["-c:a".into(), "libopus".into(), "-b:a".into(), k]
    }
    "mp3" | "aac" => {
      let k = format!("{quality}k");
      vec!["-b:a".into(), k]
    }
    "flac" => vec!["-compression_level".into(), quality.to_string()],
    "wav" => vec![],
    _ => vec![],
  }
}

/// Путь для временного файла конвертации в той же директории, что и итоговый
/// (один том → `fs::rename` атомарен). Расширение сохраняется последним, чтобы
/// ffmpeg выбрал формат по нему: `stem.part.mp3`.
pub fn part_output_path(output_path: &Path) -> PathBuf {
  let parent = output_path.parent().unwrap_or_else(|| Path::new("."));
  let stem = output_path
    .file_stem()
    .and_then(|s| s.to_str())
    .unwrap_or("output");
  match output_path.extension().and_then(|s| s.to_str()) {
    Some(ext) if !ext.is_empty() => parent.join(format!("{stem}.part.{ext}")),
    _ => parent.join(format!("{stem}.part")),
  }
}

fn same_file(a: &Path, b: &Path) -> bool {
  if a == b {
    return true;
  }
  match (fs::canonicalize(a), fs::canonicalize(b)) {
    (Ok(ca), Ok(cb)) => ca == cb,
    _ => false,
  }
}

/// Итоговый путь для конвертации.
/// При `overwrite == false` (по умолчанию) никогда не перезаписывает существующий файл.
/// При `overwrite == true` разрешает атомарную перезапись целевого файла.
fn resolve_convert_output_path(
  input_path: &Path,
  format: &str,
  output_dir: Option<&Path>,
  overwrite: bool,
) -> PathBuf {
  let candidate = output_path(input_path, format, output_dir);
  if overwrite {
    return candidate;
  }
  if same_file(&candidate, input_path) {
    return unique_path(candidate);
  }
  unique_path(candidate)
}

/// Атомарно заменяет `target` файлом `part_path`.
/// Если `target` уже существует (например, при `overwrite = true` или конвертации в тот же формат),
/// временно переименовывает его в `.bak`, чтобы при сбое вернуть исходник на место.
fn publish_converted_file(part_path: &Path, target: &Path) -> Result<(), String> {
  if !target.exists() {
    return fs::rename(part_path, target)
      .map_err(|e| format!("Не удалось сохранить результат '{}': {e}", target.display()));
  }
  let parent = target.parent().unwrap_or_else(|| Path::new("."));
  let stem = target.file_stem().and_then(|s| s.to_str()).unwrap_or("output");
  let ext = target.extension().and_then(|s| s.to_str()).unwrap_or("tmp");
  let backup_path = parent.join(format!("{stem}.overwrite.bak.{ext}"));
  remove_file_quiet(&backup_path);
  fs::rename(target, &backup_path)
    .map_err(|e| format!("Не удалось подготовить замену '{}': {e}", target.display()))?;
  if let Err(e) = fs::rename(part_path, target) {
    let _ = fs::rename(&backup_path, target);
    return Err(format!("Не удалось сохранить результат '{}': {e}", target.display()));
  }
  remove_file_quiet(&backup_path);
  Ok(())
}

fn remove_file_quiet(path: &Path) {
  if let Err(e) = fs::remove_file(path) {
    if e.kind() != std::io::ErrorKind::NotFound {
      eprintln!("[setmix] не удалось удалить '{}': {e}", path.display());
    }
  }
}

fn parse_progress_kv(line: &str) -> Option<(&str, &str)> {
  let (k, v) = line.split_once('=')?;
  Some((k.trim(), v.trim()))
}

/// Собирает команду ffmpeg для конвертации одного файла в `.part`-файл.
/// Вынесено из `start_convert`, чтобы команда была покрыта тестами без Tauri.
pub struct ConvertCommandParams<'a> {
  pub ffmpeg_bin: &'a Path,
  pub input_path: &'a Path,
  pub part_path: &'a Path,
  pub format: &'a str,
  pub quality: &'a str,
  pub artist: Option<&'a str>,
  pub title: Option<&'a str>,
}

pub fn build_convert_command(p: &ConvertCommandParams<'_>) -> Command {
  let mut cmd = Command::new(p.ffmpeg_bin);
  apply_no_window(&mut cmd);
  cmd
    .arg("-y")
    .arg("-i")
    .arg(p.input_path)
    .args(["-vn", "-sn", "-map_metadata", "0", "-map_metadata:s:a", "0:s:a"])
    .args(["-progress", "pipe:1", "-nostats", "-v", "error"]);

  for a in quality_args(p.format, p.quality) {
    cmd.arg(a);
  }
  if let Some(artist) = p.artist {
    cmd.arg("-metadata");
    cmd.arg(format!("artist={artist}"));
  }
  if let Some(title) = p.title {
    cmd.arg("-metadata");
    cmd.arg(format!("title={title}"));
  }

  cmd.arg(p.part_path);
  cmd.stdout(Stdio::piped());
  cmd.stderr(Stdio::piped());
  cmd
}

pub fn emit_progress(app: &AppHandle, payload: ConvertProgressEvent) {
  let _ = app.emit("convert://progress", payload);
}

pub fn emit_done(app: &AppHandle, payload: ConvertDoneEvent) {
  let _ = app.emit("convert://done", payload);
}

pub fn emit_error(app: &AppHandle, payload: ConvertErrorEvent) {
  let _ = app.emit("convert://error", payload);
}

fn emit_cancelled(app: &AppHandle, payload: ConvertCancelledEvent) {
  let _ = app.emit("convert://cancelled", payload);
}

#[tauri::command]
pub fn start_convert(app: AppHandle, job: ConvertJob, options: ConvertOptions) -> Result<(), String> {
  let ffmpeg_bin = resolve_binary(&app, "ffmpeg")?;
  let ffprobe_bin = resolve_binary(&app, "ffprobe")?;
  let input_path = PathBuf::from(&job.input_path);
  if !input_path.exists() {
    return Err(format!("Файл не найден: {}", job.input_path));
  }

  let output_dir = options.output_dir.clone();
  let output_dir_path = output_dir.as_deref().map(Path::new);
  let output_path = resolve_convert_output_path(
    &input_path,
    &options.output_format,
    output_dir_path,
    options.overwrite,
  );
  let part_path = part_output_path(&output_path);
  let job_id = job.job_id.clone();
  let format = options.output_format.clone();
  let quality = options.quality.clone();

  let (registration, cancel) = TaskRegistration::new(&app, &job_id);

  std::thread::spawn(move || {
    let _registration = registration;
    let _permit = acquire_conversion_permit();
    let finish_cancelled = |app: &AppHandle, job_id: String, part_path: &Path| {
      remove_file_quiet(part_path);
      emit_cancelled(
        app,
        ConvertCancelledEvent {
          job_id,
        },
      );
    };

    // Один вызов ffprobe: длительность и теги artist/title для сохранения метаданных.
    let summary = probe_file_summary(&ffprobe_bin, &input_path);
    let duration_seconds = summary.duration_seconds;
    let input_artist = summary.artist;
    let input_title = summary.title;

    // Пишем во временный файл `.part.<ext>`, итоговое имя получаем атомарным rename только после успеха.
    let mut cmd = build_convert_command(&ConvertCommandParams {
      ffmpeg_bin: &ffmpeg_bin,
      input_path: &input_path,
      part_path: &part_path,
      format: &format,
      quality: &quality,
      artist: input_artist.as_deref(),
      title: input_title.as_deref(),
    });

    let mut child = match cmd.spawn() {
      Ok(c) => c,
      Err(e) => {
        remove_file_quiet(&part_path);
        emit_error(
          &app,
          ConvertErrorEvent {
            job_id: job_id.clone(),
            message: format!("ffmpeg не найден или не запускается: {e}"),
          },
        );
        return;
      }
    };

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    if let Some(stdout) = stdout {
      let app_clone = app.clone();
      let job_id_clone = job_id.clone();
      let cancel_progress = cancel.clone();
      std::thread::spawn(move || {
        use std::io::{BufRead, BufReader};
        let mut out_time_ms: Option<u64> = None;
        let mut speed: Option<String> = None;

        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
          if cancel_progress.is_cancelled() {
            break;
          }
          if let Some((k, v)) = parse_progress_kv(&line) {
            match k {
              "out_time_ms" => out_time_ms = v.parse::<u64>().ok(),
              "speed" => speed = Some(v.to_string()),
              "progress" if v == "end" => {
                emit_progress(
                  &app_clone,
                  ConvertProgressEvent {
                    job_id: job_id_clone.clone(),
                    percent: 100.0,
                    speed: speed.clone(),
                    eta_seconds: Some(0.0),
                  },
                );
              }
              _ => {}
            }
          }

          if let (Some(ms), Some(total)) = (out_time_ms, duration_seconds) {
            let seconds = (ms as f64) / 1_000_000.0;
            let percent = ((seconds / total) * 100.0).clamp(0.0, 100.0);
            let remaining = (total - seconds).max(0.0);
            emit_progress(
              &app_clone,
              ConvertProgressEvent {
                job_id: job_id_clone.clone(),
                percent,
                speed: speed.clone(),
                eta_seconds: Some(remaining),
              },
            );
          }
        }
      });
    }

    let stderr_handle = if let Some(stderr) = stderr {
      Some(std::thread::spawn(move || {
        use std::io::{BufRead, BufReader};
        BufReader::new(stderr)
          .lines()
          .map_while(Result::ok)
          .take(50)
          .collect::<Vec<_>>()
          .join("\n")
      }))
    } else {
      None
    };

    let status = match wait_for_child(&mut child, &cancel) {
      Ok(Some(s)) => s,
      Ok(None) => {
        let _ = stderr_handle.and_then(|h| h.join().ok());
        finish_cancelled(&app, job_id, &part_path);
        return;
      }
      Err(e) => {
        remove_file_quiet(&part_path);
        emit_error(
          &app,
          ConvertErrorEvent {
            job_id: job_id.clone(),
            message: format!("Ошибка ожидания ffmpeg: {e}"),
          },
        );
        return;
      }
    };

    let stderr_snippet = stderr_handle
      .and_then(|h| h.join().ok())
      .unwrap_or_default();

    if status.success() {
      // Атомарно публикуем результат: недописанный .part не попадёт под итоговым именем.
      if let Err(message) = publish_converted_file(&part_path, &output_path) {
        remove_file_quiet(&part_path);
        emit_error(&app, ConvertErrorEvent { job_id, message });
        return;
      }
      emit_done(
        &app,
        ConvertDoneEvent {
          job_id,
          output_path: output_path.to_string_lossy().to_string(),
        },
      );
      return;
    }

    remove_file_quiet(&part_path);
    emit_error(
      &app,
      ConvertErrorEvent {
        job_id,
        message: if stderr_snippet.is_empty() {
          "ffmpeg завершился с ошибкой".into()
        } else {
          format!("ffmpeg: {stderr_snippet}")
        },
      },
    );
  });

  Ok(())
}

#[tauri::command]
pub fn cancel_convert(app: AppHandle, job_id: String) -> bool {
  app.state::<crate::tasks::TaskRegistry>().cancel(&job_id)
}

#[cfg(test)]
mod tests {
  use super::*;
  use sha2::{Digest, Sha256};
  use std::time::{SystemTime, UNIX_EPOCH};

  /// Ищет ffmpeg/ffprobe: сначала в PATH, затем в локальной папке приложения.
  fn find_tool(name: &str) -> PathBuf {
    let ok = Command::new(name)
      .arg("-version")
      .stdout(Stdio::null())
      .stderr(Stdio::null())
      .status()
      .map(|s| s.success())
      .unwrap_or(false);
    if ok {
      return PathBuf::from(name);
    }
    let local = std::env::var_os("LOCALAPPDATA")
      .map(|d| PathBuf::from(d).join("com.tvin.setmix").join("ffmpeg").join(format!("{name}.exe")));
    if let Some(p) = local {
      if p.exists() {
        return p;
      }
    }
    panic!("{name} не найден: тесты конвертации требуют установленный ffmpeg/ffprobe");
  }

  fn temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("setmix-convert-test-{tag}-{nanos}"));
    fs::create_dir_all(&dir).unwrap();
    dir
  }

  fn sha256_of(path: &Path) -> String {
    let bytes = fs::read(path).unwrap();
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    hex::encode(hasher.finalize())
  }

  /// Генерирует исходник: 1 секунда синуса 440 Гц в WAV с тегами artist/title.
  fn make_source_wav(ffmpeg_bin: &Path, dir: &Path) -> PathBuf {
    let src = dir.join("Исходник.wav");
    let status = Command::new(ffmpeg_bin)
      .args(["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1"])
      .args(["-metadata", "artist=Setmix Test", "-metadata", "title=Test Tone"])
      .arg(&src)
      .status()
      .expect("не удалось запустить ffmpeg для генерации исходника");
    assert!(status.success(), "ffmpeg не смог сгенерировать исходный wav");
    src
  }

  struct ProbeInfo {
    codec: String,
    format: String,
    duration: f64,
    artist: Option<String>,
    title: Option<String>,
  }

  fn probe_json(ffprobe_bin: &Path, path: &Path) -> ProbeInfo {
    let out = Command::new(ffprobe_bin)
      .args(["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams"])
      .arg(path)
      .output()
      .expect("ffprobe не запустился");
    assert!(out.status.success(), "ffprobe вернул ошибку для {}", path.display());
    let json: serde_json::Value = serde_json::from_slice(&out.stdout).expect("ffprobe вернул не JSON");
    let stream = json["streams"]
      .as_array()
      .and_then(|s| s.iter().find(|s| s["codec_type"] == "audio"))
      .expect("в результате нет аудиопотока");
    // Ogg/Opus хранит теги в потоке, а не в контейнере — смотрим оба места.
    let tag = |key: &str| {
      json["format"]["tags"][key]
        .as_str()
        .or_else(|| stream["tags"][key].as_str())
        .map(|s| s.to_string())
    };
    ProbeInfo {
      codec: stream["codec_name"].as_str().unwrap_or_default().to_string(),
      format: json["format"]["format_name"].as_str().unwrap_or_default().to_string(),
      duration: json["format"]["duration"].as_str().and_then(|d| d.parse().ok()).unwrap_or(0.0),
      artist: tag("artist"),
      title: tag("title"),
    }
  }

  #[test]
  fn output_ext_and_quality_args() {
    assert_eq!(output_ext("mp3"), "mp3");
    assert_eq!(output_ext("aac"), "m4a");
    assert_eq!(output_ext("opus"), "ogg");
    assert_eq!(output_ext("flac"), "flac");
    assert_eq!(output_ext("wav"), "wav");
    assert_eq!(quality_args("mp3", "320"), vec!["-b:a", "320k"]);
    assert_eq!(quality_args("aac", "256"), vec!["-b:a", "256k"]);
    assert_eq!(quality_args("opus", "128"), vec!["-c:a", "libopus", "-b:a", "128k"]);
    assert_eq!(quality_args("flac", "8"), vec!["-compression_level", "8"]);
    assert!(quality_args("wav", "0").is_empty());
  }

  #[test]
  fn part_path_keeps_extension() {
    assert_eq!(part_output_path(Path::new("D:/out/Track.m4a")), Path::new("D:/out/Track.part.m4a"));
    assert_eq!(part_output_path(Path::new("D:/out/Track.ogg")), Path::new("D:/out/Track.part.ogg"));
  }

  /// Полный цикл конвертации по всем форматам приложения: команда ffmpeg,
  /// запись в `.part`, атомарный rename, читаемость результата через ffprobe,
  /// сохранение тегов и неизменность исходника.
  #[test]
  fn converts_all_formats_end_to_end() {
    let ffmpeg_bin = find_tool("ffmpeg");
    let ffprobe_bin = find_tool("ffprobe");
    let cases: [(&str, &str, &str, &str); 5] = [
      // (формат UI, качество, ожидаемое расширение, ожидаемый кодек ffprobe)
      ("mp3", "320", "mp3", "mp3"),
      ("aac", "256", "m4a", "aac"),
      ("opus", "128", "ogg", "opus"),
      ("flac", "8", "flac", "flac"),
      ("wav", "0", "wav", "pcm_s16le"),
    ];

    for (format, quality, ext, expected_codec) in cases {
      let dir = temp_dir(format);
      let src = make_source_wav(&ffmpeg_bin, &dir);
      let src_hash_before = sha256_of(&src);

      let out_path = resolve_convert_output_path(&src, format, Some(&dir), false);
      assert_eq!(out_path.extension().and_then(|e| e.to_str()), Some(ext), "расширение для {format}");
      let part_path = part_output_path(&out_path);

      let mut cmd = build_convert_command(&ConvertCommandParams {
        ffmpeg_bin: &ffmpeg_bin,
        input_path: &src,
        part_path: &part_path,
        format,
        quality,
        artist: Some("Setmix Test"),
        title: Some("Test Tone"),
      });
      let output = cmd.output().expect("ffmpeg не запустился");
      assert!(
        output.status.success(),
        "конвертация {format} завершилась ошибкой: {}",
        String::from_utf8_lossy(&output.stderr)
      );
      assert!(part_path.exists(), "{format}: временный .part-файл не создан");
      fs::rename(&part_path, &out_path).expect("rename .part -> итог");
      assert!(!part_path.exists(), "{format}: .part остался после rename");
      assert!(out_path.exists(), "{format}: итоговый файл не создан");
      let size = fs::metadata(&out_path).unwrap().len();
      assert!(size > 1000, "{format}: подозрительно маленький файл ({size} байт)");

      let info = probe_json(&ffprobe_bin, &out_path);
      assert_eq!(info.codec, expected_codec, "{format}: кодек результата");
      assert!((info.duration - 1.0).abs() < 0.25, "{format}: длительность {} != 1с", info.duration);
      assert!(
        info.format.split(',').any(|f| f == ext || (ext == "m4a" && f == "mp4")),
        "{format}: контейнер '{}' не соответствует .{ext}",
        info.format
      );
      println!("{format}: {} байт, кодек {}/{} ({:.3}с)", size, info.codec, info.format, info.duration);

      assert_eq!(info.artist.as_deref(), Some("Setmix Test"), "{format}: artist потерян");
      assert_eq!(info.title.as_deref(), Some("Test Tone"), "{format}: title потерян");

      // Исходник не тронут.
      assert_eq!(sha256_of(&src), src_hash_before, "{format}: исходник изменён");

      // Итог также читается через боевой probe_file_summary.
      let summary = probe_file_summary(&ffprobe_bin, &out_path);
      assert_eq!(summary.artist.as_deref(), Some("Setmix Test"), "{format}: probe_file_summary.artist");
      assert_eq!(summary.title.as_deref(), Some("Test Tone"), "{format}: probe_file_summary.title");
      assert!(summary.duration_seconds.unwrap_or(0.0) > 0.5, "{format}: probe_file_summary.duration");

      let _ = fs::remove_dir_all(&dir);
    }
  }

  /// Конвертация в тот же формат рядом с исходником не перезаписывает его.
  #[test]
  fn same_folder_conversion_does_not_overwrite_source() {
    let ffmpeg_bin = find_tool("ffmpeg");
    let ffprobe_bin = find_tool("ffprobe");
    let dir = temp_dir("same-dir");
    let src = make_source_wav(&ffmpeg_bin, &dir);
    let src_hash_before = sha256_of(&src);

    let out_path = resolve_convert_output_path(&src, "wav", Some(&dir), false);
    assert_ne!(out_path, src);
    assert_eq!(out_path.file_name().and_then(|n| n.to_str()), Some("Исходник (1).wav"));

    // Повторная конвертация не затирает уже существующий результат.
    fs::write(&out_path, b"existing").unwrap();
    let out_path2 = resolve_convert_output_path(&src, "wav", Some(&dir), false);
    assert_eq!(out_path2.file_name().and_then(|n| n.to_str()), Some("Исходник (2).wav"));

    let part_path = part_output_path(&out_path2);
    let mut cmd = build_convert_command(&ConvertCommandParams {
      ffmpeg_bin: &ffmpeg_bin,
      input_path: &src,
      part_path: &part_path,
      format: "wav",
      quality: "0",
      artist: None,
      title: None,
    });
    let output = cmd.output().expect("ffmpeg не запустился");
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    fs::rename(&part_path, &out_path2).unwrap();

    assert_eq!(sha256_of(&src), src_hash_before, "исходник изменён");
    assert_eq!(fs::read(&out_path).unwrap(), b"existing", "существующий результат перезаписан");
    assert!(probe_json(&ffprobe_bin, &out_path2).duration > 0.5);
    let _ = fs::remove_dir_all(&dir);
  }
}
