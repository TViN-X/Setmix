//! Интеграция с проводником ОС (контекстное меню Windows) и обработка CLI-запуска
//! (`--open <files...>` и `--convert <files...>`).

use serde::Serialize;
use std::path::Path;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

#[cfg(target_os = "windows")]
use crate::ffmpeg::apply_no_window;
#[cfg(target_os = "windows")]
use std::process::Command;

#[cfg(target_os = "windows")]
const AUDIO_EXTENSIONS: &[&str] = &[
  ".mp3", ".flac", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".aiff", ".aif", ".wma",
];

#[cfg(target_os = "windows")]
const VERB_OPEN: &str = "SetmixOpen";
#[cfg(target_os = "windows")]
const VERB_CONVERT: &str = "SetmixConvert";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliLaunchRequest {
  pub mode: String, // "open" | "convert"
  pub paths: Vec<String>,
}

#[derive(Default)]
pub struct CliLaunchState {
  pub pending: Mutex<Option<CliLaunchRequest>>,
}

impl CliLaunchState {
  pub fn push(&self, mode: &str, paths: Vec<String>) {
    if paths.is_empty() {
      return;
    }
    if let Ok(mut guard) = self.pending.lock() {
      match guard.as_mut() {
        Some(existing) if existing.mode == mode => {
          for p in paths {
            if !existing.paths.iter().any(|x| x.eq_ignore_ascii_case(&p)) {
              existing.paths.push(p);
            }
          }
        }
        _ => {
          *guard = Some(CliLaunchRequest {
            mode: mode.to_string(),
            paths,
          });
        }
      }
    }
  }

  pub fn take(&self) -> Option<CliLaunchRequest> {
    self.pending.lock().ok().and_then(|mut g| g.take())
  }
}

/// Разбирает аргументы командной строки (пропуская argv[0]).
/// Возвращает `Some(("convert" | "open", paths))`, если переданы флаги или пути файлов.
pub fn parse_cli_args(args: &[String]) -> Option<(String, Vec<String>)> {
  if args.len() <= 1 {
    return None;
  }
  let mut mode: Option<&'static str> = None;
  let mut paths = Vec::new();
  for arg in &args[1..] {
    let trimmed = arg.trim();
    if trimmed.is_empty() {
      continue;
    }
    if trimmed.eq_ignore_ascii_case("--convert") {
      mode = Some("convert");
      continue;
    }
    if trimmed.eq_ignore_ascii_case("--open") {
      mode = Some("open");
      continue;
    }
    if trimmed.starts_with("--") || trimmed.starts_with("-psn_") {
      continue;
    }
    let clean = trimmed.trim_matches('"');
    if Path::new(clean).exists() {
      paths.push(clean.to_string());
    }
  }
  match (mode, paths.is_empty()) {
    (Some(m), false) => Some((m.to_string(), paths)),
    (Some("convert"), true) => Some(("convert".to_string(), Vec::new())),
    (None, false) => Some(("open".to_string(), paths)),
    _ => None,
  }
}

/// Открывает (или фокусирует) компактное окно быстрой конвертации и передаёт ему пути.
pub fn open_or_update_quick_convert(app: &AppHandle, paths: Vec<String>) {
  if !paths.is_empty() {
    app.state::<CliLaunchState>().push("convert", paths.clone());
  }

  if let Some(win) = app.get_webview_window("quick-convert") {
    let _ = win.show();
    let _ = win.unminimize();
    let _ = win.set_focus();
    if !paths.is_empty() {
      let _ = app.emit_to("quick-convert", "cli://convert-files", paths);
    }
    return;
  }

  let builder = WebviewWindowBuilder::new(
    app,
    "quick-convert",
    WebviewUrl::App("index.html?mode=quick-convert".into()),
  )
  .title("Setmix — Быстрая конвертация")
  .inner_size(520.0, 580.0)
  .min_inner_size(460.0, 420.0)
  .center()
  .decorations(false)
  .resizable(true)
  .visible(true);

  if let Ok(win) = builder.build() {
    let _ = win.set_focus();
  }
}

#[tauri::command]
pub fn take_cli_launch_paths(app: AppHandle) -> Option<CliLaunchRequest> {
  app.state::<CliLaunchState>().take()
}

#[cfg(target_os = "windows")]
fn run_reg(args: &[String]) -> Result<(), String> {
  let mut cmd = Command::new("reg");
  apply_no_window(&mut cmd);
  let output = cmd
    .args(args)
    .output()
    .map_err(|e| format!("Не удалось запустить reg.exe: {e}"))?;
  if !output.status.success() {
    let stderr = String::from_utf8_lossy(&output.stderr);
    return Err(format!("Ошибка reg.exe: {}", stderr.trim()));
  }
  Ok(())
}

#[cfg(target_os = "windows")]
fn verb_base_key(ext: &str, verb: &str) -> String {
  format!(r"HKCU\Software\Classes\SystemFileAssociations\{ext}\shell\{verb}")
}

#[tauri::command]
pub fn get_context_menu_enabled() -> Result<bool, String> {
  #[cfg(target_os = "windows")]
  {
    let mut cmd = Command::new("reg");
    apply_no_window(&mut cmd);
    let ok = cmd
      .args(["query", &verb_base_key(".mp3", VERB_CONVERT)])
      .output()
      .map(|o| o.status.success())
      .unwrap_or(false);
    Ok(ok)
  }
  #[cfg(not(target_os = "windows"))]
  {
    Ok(false)
  }
}

#[tauri::command]
pub fn set_context_menu_enabled(enabled: bool) -> Result<bool, String> {
  #[cfg(target_os = "windows")]
  {
    if enabled {
      let exe = std::env::current_exe()
        .map_err(|e| format!("Не удалось определить путь к Setmix: {e}"))?;
      let exe_str = exe.to_string_lossy().to_string();
      let icon_val = format!("\"{exe_str}\",0");
      // %1 — путь к файлу; для множественного выбора Windows передаёт его же,
      // но с MultiSelectModel=Player пункт виден и при выделении нескольких файлов.
      let open_cmd = format!("\"{exe_str}\" --open \"%1\"");
      let convert_cmd = format!("\"{exe_str}\" --convert \"%1\"");

      for ext in AUDIO_EXTENSIONS {
        let open_key = verb_base_key(ext, VERB_OPEN);
        let convert_key = verb_base_key(ext, VERB_CONVERT);

        run_reg(&[
          "add".into(),
          open_key.clone(),
          "/ve".into(),
          "/d".into(),
          "Открыть в Setmix".into(),
          "/f".into(),
        ])?;
        run_reg(&[
          "add".into(),
          open_key.clone(),
          "/v".into(),
          "Icon".into(),
          "/d".into(),
          icon_val.clone(),
          "/f".into(),
        ])?;
        // Без MultiSelectModel Windows 11 не показывает пункт в контекстном меню.
        run_reg(&[
          "add".into(),
          open_key.clone(),
          "/v".into(),
          "MultiSelectModel".into(),
          "/d".into(),
          "Player".into(),
          "/f".into(),
        ])?;
        run_reg(&[
          "add".into(),
          format!(r"{open_key}\command"),
          "/ve".into(),
          "/d".into(),
          open_cmd.clone(),
          "/f".into(),
        ])?;

        run_reg(&[
          "add".into(),
          convert_key.clone(),
          "/ve".into(),
          "/d".into(),
          "Конвертировать в Setmix".into(),
          "/f".into(),
        ])?;
        run_reg(&[
          "add".into(),
          convert_key.clone(),
          "/v".into(),
          "Icon".into(),
          "/d".into(),
          icon_val.clone(),
          "/f".into(),
        ])?;
        run_reg(&[
          "add".into(),
          convert_key.clone(),
          "/v".into(),
          "MultiSelectModel".into(),
          "/d".into(),
          "Player".into(),
          "/f".into(),
        ])?;
        run_reg(&[
          "add".into(),
          format!(r"{convert_key}\command"),
          "/ve".into(),
          "/d".into(),
          convert_cmd.clone(),
          "/f".into(),
        ])?;
      }
      Ok(true)
    } else {
      for ext in AUDIO_EXTENSIONS {
        for verb in [VERB_OPEN, VERB_CONVERT] {
          let mut cmd = Command::new("reg");
          apply_no_window(&mut cmd);
          let _ = cmd.args(["delete", &verb_base_key(ext, verb), "/f"]).output();
        }
      }
      Ok(false)
    }
  }
  #[cfg(not(target_os = "windows"))]
  {
    let _ = enabled;
    Err("Контекстное меню поддерживается только в Windows".into())
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn parse_cli_args_ignores_empty_launch() {
    assert!(parse_cli_args(&["setmix.exe".into()]).is_none());
  }

  #[test]
  fn parse_cli_args_recognizes_convert_flag_without_files() {
    let res = parse_cli_args(&["setmix.exe".into(), "--convert".into()]);
    assert_eq!(res, Some(("convert".into(), vec![])));
  }
}
