#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod analysis;
mod club_structure;
mod convert;
mod covers;
mod denon_net;
mod export;
mod ffmpeg;
mod models;
mod playlists;
mod probe;
mod set_builder;
mod shell_integration;
mod splash;
mod tags;
mod tasks;
mod updater;
mod usb_export;

use tauri::{Emitter, Manager};

fn main() {
  tauri::Builder::default()
    .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
      if let Some((mode, paths)) = shell_integration::parse_cli_args(&args) {
        if mode == "convert" {
          shell_integration::open_or_update_quick_convert(app, paths);
          return;
        }
        if !paths.is_empty() {
          app.state::<shell_integration::CliLaunchState>().push("open", paths.clone());
          let _ = app.emit_to("main", "cli://open-files", paths);
        }
      }
      if let Some(main_win) = app.get_webview_window("main") {
        splash::restore_window_state(app, &main_win);
        let _ = main_win.show();
        let _ = main_win.unminimize();
        let _ = main_win.set_focus();
      }
    }))
    .plugin(tauri_plugin_dialog::init())
    .manage(tasks::TaskRegistry::default())
    .manage(shell_integration::CliLaunchState::default())
    .invoke_handler(tauri::generate_handler![
      convert::start_convert,
      convert::cancel_convert,
      export::export_set,
      export::cancel_export,
      usb_export::export_usb,
      usb_export::cancel_usb_export,
      usb_export::inspect_usb_destination,
      denon_net::load_denon_net_config,
      denon_net::save_denon_net_config,
      denon_net::discover_denon_devices,
      denon_net::list_denon_drives,
      denon_net::export_denon_network,
      denon_net::list_denon_playlists,
      denon_net::delete_denon_playlist,
      probe::get_file_infos,
      probe::get_file_infos_enriched,
      probe::scan_dropped_paths,
      probe::analyze_files,
      covers::get_track_cover,
      ffmpeg::ensure_ffmpeg,
      ffmpeg::retry_ffmpeg_setup,
      splash::notify_main_ready,
      splash::notify_splash_ready,
      splash::dismiss_splash_window,
      tags::get_file_tags,
      tags::set_file_tags,
      tags::get_genres_for_paths,
      playlists::list_playlists,
      playlists::save_playlist,
      playlists::delete_playlist,
      playlists::clear_library,
      playlists::backup_library_db,
      playlists::restore_library_db,
      playlists::list_playlist_folders,
      playlists::save_playlist_folders,
      playlists::grant_playlist_assets,
      analysis::get_track_analysis,
      analysis::analyze_track,
      analysis::save_track_analysis,
      analysis::take_key_segments,
      set_builder::evaluate_set_transitions,
      set_builder::build_set,
      updater::check_github_update,
      updater::download_and_open_update,
      updater::cancel_update_download,
      updater::open_external_url,
      shell_integration::get_context_menu_enabled,
      shell_integration::set_context_menu_enabled,
      shell_integration::take_cli_launch_paths
    ])
    .on_window_event(|window, event| {
      if window.label() != "main" {
        return;
      }
      if matches!(
        event,
        tauri::WindowEvent::Resized(_)
          | tauri::WindowEvent::Moved(_)
          | tauri::WindowEvent::CloseRequested { .. }
      ) {
        if let Some(win) = window.app_handle().get_webview_window("main") {
          splash::save_window_state(window.app_handle(), &win);
        }
      }
    })
    .setup(|app| {
      let args: Vec<String> = std::env::args().collect();
      if args.iter().any(|a| a.eq_ignore_ascii_case("--enable-context-menu")) {
        let _ = shell_integration::set_context_menu_enabled(true);
      }
      if let Some((mode, paths)) = shell_integration::parse_cli_args(&args) {
        if mode == "convert" {
          if let Some(main_win) = app.get_webview_window("main") {
            let _ = main_win.hide();
          }
          if let Some(splash_win) = app.get_webview_window("splashscreen") {
            let _ = splash_win.close();
          }
          shell_integration::open_or_update_quick_convert(app.handle(), paths);
          return Ok(());
        }
        if !paths.is_empty() {
          app.state::<shell_integration::CliLaunchState>().push("open", paths);
        }
      }
      // Make sure we never show an empty main window before frontend is ready.
      if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.hide();
      }
      let handle = app.handle().clone();
      std::thread::spawn(move || {
        ffmpeg::spawn_splash_setup(&handle);
      });
      Ok(())
    })
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}
