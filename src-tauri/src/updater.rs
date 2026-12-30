//! Проверка и загрузка обновлений Setmix из GitHub Releases.

#[cfg(target_os = "windows")]
use crate::ffmpeg::apply_no_window;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const GITHUB_REPO: &str = "TViN-X/Setmix";
const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
static UPDATE_CANCELLED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
  pub current_version: String,
  pub latest_version: String,
  pub has_update: bool,
  pub release_url: String,
  pub release_notes: String,
  pub published_at: String,
  pub asset_name: Option<String>,
  pub asset_size: Option<u64>,
  pub download_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
  pub downloaded: u64,
  pub total: Option<u64>,
  pub percent: f64,
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
  name: String,
  size: u64,
  browser_download_url: String,
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
  tag_name: String,
  html_url: String,
  body: Option<String>,
  published_at: Option<String>,
  #[serde(default)]
  assets: Vec<GithubAsset>,
}

pub fn parse_semver(v: &str) -> Option<(u64, u64, u64)> {
  let clean = v.trim().trim_start_matches(['v', 'V']);
  let main = clean.split(['-', '+']).next()?;
  let mut parts = main.split('.');
  let major = parts.next()?.parse::<u64>().ok()?;
  let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
  let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
  Some((major, minor, patch))
}

fn is_newer(latest: &str, current: &str) -> bool {
  match (parse_semver(latest), parse_semver(current)) {
    (Some(l), Some(c)) => l > c,
    _ => false,
  }
}

fn pick_platform_asset_for<'a>(
  assets: &'a [GithubAsset],
  os: &str,
  arch: &str,
) -> Option<&'a GithubAsset> {
  match os {
    "windows" => assets
      .iter()
      .find(|a| a.name.to_lowercase().ends_with(".exe"))
      .or_else(|| assets.iter().find(|a| a.name.to_lowercase().ends_with(".msi"))),
    "macos" => {
      let dmgs: Vec<&GithubAsset> = assets
        .iter()
        .filter(|a| a.name.to_lowercase().ends_with(".dmg"))
        .collect();
      if arch == "aarch64" {
        dmgs
          .iter()
          .copied()
          .find(|a| {
            let n = a.name.to_lowercase();
            n.contains("aarch64") || n.contains("arm64")
          })
          .or_else(|| dmgs.first().copied())
      } else {
        dmgs
          .iter()
          .copied()
          .find(|a| {
            let n = a.name.to_lowercase();
            n.contains("x64") || n.contains("x86_64") || n.contains("intel")
          })
          .or_else(|| dmgs.first().copied())
      }
    }
    "linux" => assets
      .iter()
      .find(|a| a.name.to_lowercase().ends_with(".appimage"))
      .or_else(|| assets.iter().find(|a| a.name.to_lowercase().ends_with(".deb"))),
    _ => assets.first(),
  }
}

fn pick_platform_asset(assets: &[GithubAsset]) -> Option<&GithubAsset> {
  pick_platform_asset_for(assets, std::env::consts::OS, std::env::consts::ARCH)
}

fn sanitize_asset_name(name: &str) -> Result<String, String> {
  let file_name = Path::new(name)
    .file_name()
    .and_then(|s| s.to_str())
    .unwrap_or("")
    .trim();
  if file_name.is_empty()
    || file_name.contains('/')
    || file_name.contains('\\')
    || file_name.contains("..")
  {
    return Err("Некорректное имя файла обновления".into());
  }
  Ok(file_name.to_string())
}

fn open_path_or_url(target: &str) -> Result<(), String> {
  #[cfg(target_os = "windows")]
  {
    let mut cmd = Command::new("cmd");
    cmd.args(["/C", "start", "", target]);
    apply_no_window(&mut cmd);
    cmd
      .spawn()
      .map_err(|e| format!("Не удалось открыть {target}: {e}"))?;
    Ok(())
  }
  #[cfg(target_os = "macos")]
  {
    Command::new("open")
      .arg(target)
      .spawn()
      .map_err(|e| format!("Не удалось открыть {target}: {e}"))?;
    Ok(())
  }
  #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
  {
    Command::new("xdg-open")
      .arg(target)
      .spawn()
      .map_err(|e| format!("Не удалось открыть {target}: {e}"))?;
    Ok(())
  }
}

#[tauri::command]
pub async fn check_github_update() -> Result<UpdateInfo, String> {
  tauri::async_runtime::spawn_blocking(move || -> Result<UpdateInfo, String> {
    let url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases/latest");
    let client = reqwest::blocking::Client::builder()
      .connect_timeout(Duration::from_secs(10))
      .timeout(Duration::from_secs(15))
      .build()
      .map_err(|e| format!("HTTP client error: {e}"))?;

    let resp = client
      .get(&url)
      .header("User-Agent", format!("Setmix/{CURRENT_VERSION}"))
      .header("Accept", "application/vnd.github+json")
      .send()
      .map_err(|e| format!("Ошибка сети при проверке обновлений: {e}"))?;

    if resp.status().as_u16() == 404 {
      return Ok(UpdateInfo {
        current_version: CURRENT_VERSION.to_string(),
        latest_version: CURRENT_VERSION.to_string(),
        has_update: false,
        release_url: format!("https://github.com/{GITHUB_REPO}/releases"),
        release_notes: String::new(),
        published_at: String::new(),
        asset_name: None,
        asset_size: None,
        download_url: None,
      });
    }

    if !resp.status().is_success() {
      return Err(format!(
        "GitHub API вернул статус {}",
        resp.status().as_u16()
      ));
    }

    let body_text = resp
      .text()
      .map_err(|e| format!("Ошибка чтения ответа GitHub API: {e}"))?;
    let release: GithubRelease = serde_json::from_str(&body_text)
      .map_err(|e| format!("Ошибка разбора ответа GitHub API: {e}"))?;

    let latest_clean = release.tag_name.trim().trim_start_matches(['v', 'V']).to_string();
    let has_update = is_newer(&release.tag_name, CURRENT_VERSION);
    let asset = pick_platform_asset(&release.assets);

    Ok(UpdateInfo {
      current_version: CURRENT_VERSION.to_string(),
      latest_version: latest_clean,
      has_update,
      release_url: release.html_url,
      release_notes: release.body.unwrap_or_default(),
      published_at: release.published_at.unwrap_or_default(),
      asset_name: asset.map(|a| a.name.clone()),
      asset_size: asset.map(|a| a.size),
      download_url: asset.map(|a| a.browser_download_url.clone()),
    })
  })
  .await
  .map_err(|e| format!("Update task error: {e}"))?
}

#[cfg(target_os = "windows")]
fn ps_escape_single_quoted(value: &str) -> String {
  value.replace('\'', "''")
}

#[cfg(target_os = "windows")]
fn spawn_silent_update_and_relaunch(app: &AppHandle, installer_path: &Path) -> Result<(), String> {
  let current_exe = std::env::current_exe()
    .map_err(|e| format!("Не удалось определить путь к Setmix.exe: {e}"))?;
  let install_dir = current_exe
    .parent()
    .ok_or_else(|| "Не удалось определить папку установки Setmix".to_string())?;
  let pid = std::process::id();

  let installer_str = installer_path.to_string_lossy().to_string();
  let exe_str = current_exe.to_string_lossy().to_string();
  let dir_str = install_dir
    .to_string_lossy()
    .trim_end_matches(['\\', '/'])
    .to_string();
  let is_msi = installer_str.to_lowercase().ends_with(".msi");

  let install_cmd = if is_msi {
    format!(
      "Start-Process -FilePath 'msiexec.exe' -ArgumentList \"/i `\"$installer`\" /qn /norestart\" -Wait"
    )
  } else {
    // NSIS requires /D= to be the final, unquoted argument even when the path contains spaces.
    format!(
      "Start-Process -FilePath $installer -ArgumentList \"/S /UPDATE /CONTEXTMENU /D=$installDir\" -Wait"
    )
  };

  let script = format!(
    "\u{FEFF}$ErrorActionPreference = 'SilentlyContinue'\r\n\
$installer = '{installer}'\r\n\
$exePath = '{exe}'\r\n\
$installDir = '{dir}'\r\n\
$parentPid = {pid}\r\n\
try {{ Wait-Process -Id $parentPid -Timeout 30 -ErrorAction SilentlyContinue }} catch {{}}\r\n\
Start-Sleep -Milliseconds 350\r\n\
{install_cmd}\r\n\
Start-Sleep -Milliseconds 300\r\n\
if (Test-Path -LiteralPath $exePath) {{\r\n\
  Start-Process -FilePath $exePath -ArgumentList '--enable-context-menu' -WorkingDirectory $installDir\r\n\
}}\r\n\
Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue\r\n\
Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue\r\n",
    installer = ps_escape_single_quoted(&installer_str),
    exe = ps_escape_single_quoted(&exe_str),
    dir = ps_escape_single_quoted(&dir_str),
    pid = pid,
    install_cmd = install_cmd,
  );

  let script_dir = installer_path
    .parent()
    .map(Path::to_path_buf)
    .unwrap_or_else(|| std::env::temp_dir().join("Setmix-Update"));
  fs::create_dir_all(&script_dir)
    .map_err(|e| format!("Не удалось создать папку скрипта обновления: {e}"))?;
  let script_path = script_dir.join("apply_update.ps1");
  fs::write(&script_path, script.as_bytes())
    .map_err(|e| format!("Не удалось записать скрипт обновления: {e}"))?;

  let mut cmd = Command::new("powershell");
  cmd.args([
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-WindowStyle",
    "Hidden",
    "-File",
    &script_path.to_string_lossy(),
  ]);
  apply_no_window(&mut cmd);
  cmd
    .spawn()
    .map_err(|e| format!("Не удалось запустить тихое обновление: {e}"))?;

  app.exit(0);
  Ok(())
}

#[tauri::command]
pub fn cancel_update_download() {
  UPDATE_CANCELLED.store(true, Ordering::SeqCst);
}

#[tauri::command]
pub async fn download_and_open_update(
  app: AppHandle,
  download_url: String,
  asset_name: String,
) -> Result<String, String> {
  UPDATE_CANCELLED.store(false, Ordering::SeqCst);
  let allowed_prefix_gh = format!("https://github.com/{GITHUB_REPO}/");
  if !download_url.starts_with(&allowed_prefix_gh)
    && !download_url.starts_with("https://objects.githubusercontent.com/")
  {
    return Err("Недопустимый URL загрузки обновления".into());
  }
  let safe_name = sanitize_asset_name(&asset_name)?;
  let app_for_exit = app.clone();

  tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
    let dir = std::env::temp_dir().join("Setmix-Update");
    fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать папку загрузки: {e}"))?;
    let dest = dir.join(&safe_name);

    let client = reqwest::blocking::Client::builder()
      .connect_timeout(Duration::from_secs(15))
      .timeout(Duration::from_secs(300))
      .build()
      .map_err(|e| format!("HTTP client error: {e}"))?;

    let mut resp = client
      .get(&download_url)
      .header("User-Agent", format!("Setmix/{CURRENT_VERSION}"))
      .send()
      .map_err(|e| format!("Ошибка загрузки обновления: {e}"))?;

    if UPDATE_CANCELLED.load(Ordering::SeqCst) {
      return Err("Загрузка обновления отменена".into());
    }

    if !resp.status().is_success() {
      return Err(format!("Ошибка загрузки: HTTP {}", resp.status().as_u16()));
    }

    let total = resp.content_length();
    let mut file = File::create(&dest).map_err(|e| format!("Не удалось сохранить файл: {e}"))?;
    let mut buf = vec![0u8; 64 * 1024];
    let mut downloaded: u64 = 0;
    let mut last_emit: u64 = 0;

    loop {
      if UPDATE_CANCELLED.load(Ordering::SeqCst) {
        drop(file);
        let _ = fs::remove_file(&dest);
        return Err("Загрузка обновления отменена".into());
      }
      let n = resp
        .read(&mut buf)
        .map_err(|e| format!("Ошибка чтения потока загрузки: {e}"))?;
      if n == 0 {
        break;
      }
      file
        .write_all(&buf[..n])
        .map_err(|e| format!("Ошибка записи файла обновления: {e}"))?;
      downloaded += n as u64;
      if downloaded - last_emit >= 256 * 1024 || total == Some(downloaded) {
        last_emit = downloaded;
        let percent = total
          .filter(|&t| t > 0)
          .map(|t| (downloaded as f64 / t as f64 * 100.0).min(100.0))
          .unwrap_or(0.0);
        let _ = app.emit(
          "update://progress",
          UpdateProgressEvent {
            downloaded,
            total,
            percent,
          },
        );
      }
    }

    drop(file);
    if UPDATE_CANCELLED.load(Ordering::SeqCst) {
      let _ = fs::remove_file(&dest);
      return Err("Загрузка обновления отменена".into());
    }
    let _ = app.emit(
      "update://progress",
      UpdateProgressEvent {
        downloaded,
        total: total.or(Some(downloaded)),
        percent: 100.0,
      },
    );

    let dest_str = dest.to_string_lossy().to_string();
    #[cfg(target_os = "windows")]
    {
      spawn_silent_update_and_relaunch(&app_for_exit, &dest)?;
    }
    #[cfg(target_os = "macos")]
    {
      let _ = app_for_exit;
      open_path_or_url(&dest_str)?;
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
      let _ = app_for_exit;
      let parent = dir.to_string_lossy().to_string();
      let _ = open_path_or_url(&parent);
    }

    Ok(dest_str)
  })
  .await
  .map_err(|e| format!("Download task error: {e}"))?
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
  let allowed_gh = format!("https://github.com/{GITHUB_REPO}");
  let allowed_donate = "https://pay.cloudtips.ru/p/d0ada6de";
  if !url.starts_with(&allowed_gh) && url != allowed_donate {
    return Err("Разрешены только ссылки на репозиторий Setmix и страницу поддержки".into());
  }
  open_path_or_url(&url)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn semver_comparison_works() {
    assert_eq!(parse_semver("v2.0.0"), Some((2, 0, 0)));
    assert_eq!(parse_semver("2.1.3-beta.1"), Some((2, 1, 3)));
    assert_eq!(parse_semver("0.9"), Some((0, 9, 0)));
    assert!(is_newer("v2.0.1", "2.0.0"));
    assert!(is_newer("2.1.0", "2.0.9"));
    assert!(!is_newer("v2.0.0", "2.0.0"));
    assert!(!is_newer("v1.9.9", "2.0.0"));
  }

  #[test]
  fn selects_platform_asset() {
    let assets = vec![
      GithubAsset {
        name: "Setmix_2.1.0_x64-setup.exe".into(),
        size: 100,
        browser_download_url: "https://example.com/win.exe".into(),
      },
      GithubAsset {
        name: "Setmix_2.1.0_aarch64.dmg".into(),
        size: 100,
        browser_download_url: "https://example.com/mac-arm.dmg".into(),
      },
      GithubAsset {
        name: "Setmix_2.1.0_x64.dmg".into(),
        size: 100,
        browser_download_url: "https://example.com/mac-x64.dmg".into(),
      },
      GithubAsset {
        name: "Setmix_2.1.0_amd64.AppImage".into(),
        size: 100,
        browser_download_url: "https://example.com/linux.AppImage".into(),
      },
    ];
    assert_eq!(
      pick_platform_asset_for(&assets, "windows", "x86_64").map(|a| a.name.as_str()),
      Some("Setmix_2.1.0_x64-setup.exe")
    );
    assert_eq!(
      pick_platform_asset_for(&assets, "macos", "aarch64").map(|a| a.name.as_str()),
      Some("Setmix_2.1.0_aarch64.dmg")
    );
    assert_eq!(
      pick_platform_asset_for(&assets, "macos", "x86_64").map(|a| a.name.as_str()),
      Some("Setmix_2.1.0_x64.dmg")
    );
    assert_eq!(
      pick_platform_asset_for(&assets, "linux", "x86_64").map(|a| a.name.as_str()),
      Some("Setmix_2.1.0_amd64.AppImage")
    );
  }
}
