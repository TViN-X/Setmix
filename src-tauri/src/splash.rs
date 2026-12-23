//! Жизненный цикл сплэш-окна: ждём готовности ffmpeg и главного окна.

use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};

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
    let _ = main_win.show();
    let _ = main_win.set_focus();
  }
}
