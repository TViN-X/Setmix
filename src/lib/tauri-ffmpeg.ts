import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

export interface FfmpegSetupProgressEvent {
  message: string
  percent: number
  downloadedMb?: number | null
  totalMb?: number | null
  speedMbps?: number | null
}

export async function ensureFfmpeg() {
  return invoke<void>('ensure_ffmpeg')
}

export async function listenFfmpegSetupProgress(
  onEvent: (event: FfmpegSetupProgressEvent) => void,
) {
  return listen<FfmpegSetupProgressEvent>('ffmpeg://setup-progress', (event) => onEvent(event.payload))
}

export async function listenFfmpegSetupDone(onEvent: () => void) {
  return listen<boolean>('ffmpeg://setup-done', () => onEvent())
}

export async function listenFfmpegSetupError(onEvent: (message: string) => void) {
  return listen<string>('ffmpeg://setup-error', (event) => onEvent(event.payload))
}

