import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

declare const __APP_VERSION__: string

export const APP_VERSION = __APP_VERSION__
export const GITHUB_RELEASES_URL = 'https://github.com/TViN-X/Setmix/releases'

export interface UpdateInfo {
  currentVersion: string
  latestVersion: string
  hasUpdate: boolean
  releaseUrl: string
  releaseNotes: string
  publishedAt: string
  assetName: string | null
  assetSize: number | null
  downloadUrl: string | null
}

export interface UpdateProgressEvent {
  downloaded: number
  total: number | null
  percent: number
}

export async function checkGithubUpdate(): Promise<UpdateInfo> {
  return invoke<UpdateInfo>('check_github_update')
}

export async function downloadAndOpenUpdate(downloadUrl: string, assetName: string): Promise<string> {
  return invoke<string>('download_and_open_update', { downloadUrl, assetName })
}

export async function cancelUpdateDownload(): Promise<void> {
  return invoke<void>('cancel_update_download')
}

export async function openExternalUrl(url: string): Promise<void> {
  return invoke<void>('open_external_url', { url })
}

export async function listenUpdateProgress(
  handler: (event: UpdateProgressEvent) => void,
): Promise<UnlistenFn> {
  return listen<UpdateProgressEvent>('update://progress', (e) => handler(e.payload))
}
