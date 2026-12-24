//! Жизненный цикл сплэш-окна: ждём готовности ffmpeg и главного окна,
//! а также сохраняем/восстанавливаем последнее состояние окна (размер, позицию, maximized).

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SavedWindowState {
  width: u32,
  height: u32,
  x: i32,
  y: i32,
  maximized: bool,
}

fn window_state_path(app: &AppHandle) -> Option<PathBuf> {
  let dir = app.path().app_data_dir().ok()?;
  let _ = fs::create_dir_all(&dir);
  Some(dir.join("window_state.json"))
}

pub fn restore_window_state(app: &AppHandle, win: &WebviewWindow) {
  let saved = window_state_path(app)
    .and_then(|p| fs::read_to_string(p).ok())
    .and_then(|s| serde_json::from_str::<SavedWindowState>(&s).ok());

  match saved {
    Some(st) => {
      if st.width >= 800 && st.height >= 600 {
        let _ = win.set_size(PhysicalSize::new(st.width, st.height));
      }
      if st.x > -10_000 && st.y > -10_000 {
        let _ = win.set_position(PhysicalPosition::new(st.x, st.y));
      }
      if st.maximized {
        let _ = win.maximize();
      }
    }
    // Первый запуск — открываем на весь экран (maximized).
    None => {
      let _ = win.maximize();
    }
  }
}

pub fn save_window_state(app: &AppHandle, win: &WebviewWindow) {
  if win.is_visible().ok() != Some(true) || win.is_minimized().ok() == Some(true) {
    return;
  }
  let maximized = win.is_maximized().unwrap_or(false);
  let Some(path) = window_state_path(app) else { return };

  // Если окно развёрнуто, сохраняем флаг maximized, но не перезаписываем обычные размер/позицию.
  let prev = fs::read_to_string(&path)
    .ok()
    .and_then(|s| serde_json::from_str::<SavedWindowState>(&s).ok());

  let state = if maximized {
    SavedWindowState {
      width: prev.as_ref().map(|p| p.width).unwrap_or(1350),
      height: prev.as_ref().map(|p| p.height).unwrap_or(800),
      x: prev.as_ref().map(|p| p.x).unwrap_or(0),
      y: prev.as_ref().map(|p| p.y).unwrap_or(0),
      maximized: true,
    }
  } else {
    let Ok(size) = win.outer_size() else { return };
    let Ok(pos) = win.outer_position() else { return };
    if size.width < 800 || size.height < 600 {
      return;
    }
    SavedWindowState {
      width: size.width,
      height: size.height,
      x: pos.x,
      y: pos.y,
      maximized: false,
    }
  };

  if let Ok(json) = serde_json::to_string_pretty(&state) {
    let _ = fs::write(path, json);
  }
}

#[derive(Default)]
pub struct SplashLifecycleState {
  pub ffmpeg_ready: bool,
  pub main_ready: bool,
  pub splash_ready: bool,
}

pub fn splash_lifecycle_state() -> &'static Mutex<SplashLifecycleState> {
  static STATE: OnceLock<Mutex<SplashLifecycleState>> = OnceLock::new();
  STATE.get_or_init(|| Mutex::new(SplashLifecycleState::default()))
}

pub fn maybe_show_main(app: &AppHandle) {
  let show = splash_lifecycle_state()
    .lock()
    .ok()
    .is_some_and(|st| st.ffmpeg_ready && st.main_ready);

  if !show {
    return;
  }

  if let Some(main_win) = app.get_webview_window("main") {
    restore_window_state(app, &main_win);
    let _ = main_win.show();
    let _ = main_win.set_focus();
  }

  if let Some(splash) = app.get_webview_window("splashscreen") {
    let _ = splash.close();
  }
}

#[tauri::command]
pub fn notify_main_ready(app: AppHandle) {
  if let Ok(mut st) = splash_lifecycle_state().lock() {
    st.main_ready = true;
  }
  maybe_show_main(&app);
}

#[tauri::command]
pub fn notify_splash_ready() {
  if let Ok(mut st) = splash_lifecycle_state().lock() {
    st.splash_ready = true;
  }
}

#[tauri::command]
pub fn dismiss_splash_window(app: AppHandle) {
  if let Some(splash) = app.get_webview_window("splashscreen") {
    let _ = splash.close();
  }
  // Пользователь закрыл сплэш вручную — показываем main, чтобы не остаться без окон.
  if let Some(main_win) = app.get_webview_window("main") {
    restore_window_state(&app, &main_win);
    let _ = main_win.show();
    let _ = main_win.set_focus();
  }
}
