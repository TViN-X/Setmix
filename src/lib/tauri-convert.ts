import { listen } from '@tauri-apps/api/event'
import { invoke } from '@tauri-apps/api/core'

export interface ConvertOptions {
  outputFormat: string
  quality: string
  outputDir?: string | null
  overwrite?: boolean
}

export interface ConvertJob {
  jobId: string
  inputPath: string
  inputName: string
  inputBytes: number
}

export interface ConvertProgressEvent {
  jobId: string
  percent: number
  speed?: string | null
  etaSeconds?: number | null
}

export interface ConvertDoneEvent {
  jobId: string
  outputPath: string
}

export interface ConvertErrorEvent {
  jobId: string
  message: string
}

export async function startConvert(job: ConvertJob, options: ConvertOptions) {
  return invoke<void>('start_convert', { job, options })
}

export async function listenConvertProgress(
  onEvent: (event: ConvertProgressEvent) => void,
) {
  return listen<ConvertProgressEvent>('convert://progress', (event) => onEvent(event.payload))
}

export async function listenConvertDone(onEvent: (event: ConvertDoneEvent) => void) {
  return listen<ConvertDoneEvent>('convert://done', (event) => onEvent(event.payload))
}

export async function listenConvertError(
  onEvent: (event: ConvertErrorEvent) => void,
) {
  return listen<ConvertErrorEvent>('convert://error', (event) => onEvent(event.payload))
}

export interface ConvertCancelledEvent {
  jobId: string
}

/** Отменяет активную конвертацию: процесс ffmpeg завершается, временный файл удаляется. */
export async function cancelConvert(jobId: string) {
  return invoke<boolean>('cancel_convert', { jobId })
}

export async function listenConvertCancelled(
  onEvent: (event: ConvertCancelledEvent) => void,
) {
  return listen<ConvertCancelledEvent>('convert://cancelled', (event) => onEvent(event.payload))
}

