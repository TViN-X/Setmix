//! Экспорт сета: копирование/конвертация отобранных треков с шаблонным
//! переименованием и возможностью отмены.

use crate::convert::{output_ext, part_output_path, quality_args, unique_path};
use crate::ffmpeg::{acquire_conversion_permit, apply_no_window, resolve_binary};
use crate::models::{ExportSetItem, ExportSetParams, ExportSetProgressEvent};
use crate::tasks::{wait_for_child, TaskRegistration, EXPORT_TASK_KEY};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::{AppHandle, Emitter, Manager};

fn sanitize_file_name(name: &str) -> String {
  // Windows reserved chars: <>:"/\|?*
  let mut s = name
    .chars()
    .map(|c| match c {
      '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
      _ => c,
    })
    .collect::<String>();
  while s.contains("  ") {
    s = s.replace("  ", " ");
  }
  s.trim().trim_matches('.').to_string()
}

fn remove_file_quiet(path: &Path) {
  if let Err(e) = fs::remove_file(path) {
    if e.kind() != std::io::ErrorKind::NotFound {
      eprintln!("[setmix] не удалось удалить '{}': {e}", path.display());
    }
  }
}

pub(crate) fn build_base_name(it: &ExportSetItem, idx: usize, input_path: &Path, params: &ExportSetParams) -> String {
  if !params.rename_by_template {
    return sanitize_file_name(
      input_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("track"),
    );
  }

  let n = idx + 1;
  let artist = it.artist.as_deref().unwrap_or("").trim();
  let title = it.title.as_deref().unwrap_or("").trim();
  let fallback = input_path
    .file_stem()
    .and_then(|s| s.to_str())
    .unwrap_or("track")
    .to_string();
  let main = if !artist.is_empty() && !title.is_empty() {
    format!("{artist} - {title}")
  } else if !title.is_empty() {
    title.to_string()
  } else if !artist.is_empty() {
    artist.to_string()
  } else {
    fallback
  };

  let mut parts = vec![format!("{n}. {main}")];
  if params.include_bpm {
    if let Some(bpm) = it.bpm.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
      parts.push(format!("({bpm})"));
    }
  }
  if params.include_key {
    let camelot = it
      .camelot_key
      .as_deref()
      .map(|s| s.trim())
      .filter(|s| !s.is_empty());
    let musical = it
      .musical_key
      .as_deref()
      .map(|s| s.trim())
      .filter(|s| !s.is_empty());
    if let (Some(c), Some(m)) = (camelot, musical) {
      parts.push(format!("[{}/{}]", c.to_uppercase(), m));
    } else if let Some(c) = camelot {
      parts.push(format!("[{}]", c.to_uppercase()));
    }
  }
  sanitize_file_name(&parts.join(" "))
}

#[tauri::command]
pub fn export_set(app: AppHandle, params: ExportSetParams) -> Result<(), String> {
  if params.dest_dir.trim().is_empty() {
    return Err("Папка назначения обязательна".to_string());
  }
  let dest = PathBuf::from(&params.dest_dir);
  fs::create_dir_all(&dest).map_err(|e| format!("Не удалось создать папку назначения: {e}"))?;
  if app.state::<crate::tasks::TaskRegistry>().is_active(EXPORT_TASK_KEY) {
    return Err("Экспорт уже выполняется".to_string());
  }

  let (registration, cancel) = TaskRegistration::new(&app, EXPORT_TASK_KEY);
  let app2 = app.clone();
  std::thread::spawn(move || {
    let _registration = registration;
    let res: Result<Vec<String>, String> = (|| {
      let ffmpeg_bin = if params.should_convert {
        Some(resolve_binary(&app2, "ffmpeg")?)
      } else {
        None
      };

      let total = params.items.len().max(1);
      let mut out_paths: Vec<String> = Vec::with_capacity(params.items.len());
      let mut created: Vec<PathBuf> = Vec::with_capacity(params.items.len());

      for (idx, it) in params.items.iter().enumerate() {
        if cancel.is_cancelled() {
          return Err(String::new());
        }
        let input_path = PathBuf::from(&it.path);
        if !input_path.exists() {
          continue;
        }

        let base_name = build_base_name(it, idx, &input_path, &params);
        let ext = if params.should_convert {
          output_ext(&params.output_format).to_string()
        } else {
          input_path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("mp3")
            .to_string()
        };

        let output_path = unique_path(dest.join(format!("{base_name}.{ext}")));
        let part_path = part_output_path(&output_path);

        let _ = app2.emit(
          "set://export-progress",
          ExportSetProgressEvent {
            current: idx + 1,
            total,
            name: output_path
              .file_name()
              .and_then(|s| s.to_str())
              .unwrap_or("")
              .to_string(),
            percent: Some(((idx + 1) as f64 / total.max(1) as f64) * 100.0),
            speed_mb_s: None,
          },
        );

        if let Some(ffmpeg_bin) = &ffmpeg_bin {
          let _permit = acquire_conversion_permit();
          let mut cmd = Command::new(ffmpeg_bin);
          cmd.arg("-y").arg("-i").arg(&input_path);
          for a in quality_args(&params.output_format, &params.quality) {
            cmd.arg(a);
          }
          cmd.arg(&part_path);
          cmd.stdout(Stdio::null());
          cmd.stderr(Stdio::piped());
          apply_no_window(&mut cmd);

          let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => return Err(format!("ffmpeg не запускается: {e}")),
          };
          let stderr_handle = child.stderr.take().map(|stderr| {
            std::thread::spawn(move || {
              use std::io::{BufRead, BufReader};
              BufReader::new(stderr)
                .lines()
                .map_while(Result::ok)
                .take(8)
                .collect::<Vec<_>>()
                .join("\n")
            })
          });

          match wait_for_child(&mut child, &cancel) {
            Ok(Some(status)) => {
              let stderr_text = stderr_handle
                .and_then(|h| h.join().ok())
                .unwrap_or_default();
              if !status.success() {
                remove_file_quiet(&part_path);
                return Err(format!("Ошибка конвертации: {stderr_text}"));
              }
            }
            Ok(None) => {
              let _ = stderr_handle.and_then(|h| h.join().ok());
              remove_file_quiet(&part_path);
              return Err(String::new());
            }
            Err(e) => {
              remove_file_quiet(&part_path);
              return Err(format!("Ошибка ожидания ffmpeg: {e}"));
            }
          }
        } else if let Err(e) = fs::copy(&input_path, &part_path) {
          remove_file_quiet(&part_path);
          return Err(format!("Не удалось скопировать файл: {e}"));
        }

        if fs::rename(&part_path, &output_path).is_err() {
          // На случай разных томов/занятости: копируем с перезаписью и убираем part.
          let res = fs::copy(&part_path, &output_path);
          remove_file_quiet(&part_path);
          if let Err(e) = res {
            return Err(format!(
              "Не удалось сохранить '{}': {e}",
              output_path.display()
            ));
          }
        }
        created.push(output_path.clone());
        out_paths.push(output_path.to_string_lossy().to_string());
      }

      Ok(out_paths)
    })();

    match res {
      Ok(paths) => {
        let _ = app2.emit("set://export-done", paths);
      }
      Err(err) if err.is_empty() => {
        let _ = app2.emit("set://export-cancelled", ());
      }
      Err(err) => {
        let _ = app2.emit("set://export-error", err);
      }
    }
  });

  Ok(())
}

#[tauri::command]
pub fn cancel_export(app: AppHandle) -> bool {
  app.state::<crate::tasks::TaskRegistry>().cancel(EXPORT_TASK_KEY)
}
