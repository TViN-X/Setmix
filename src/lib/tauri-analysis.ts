import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

export interface FileAnalysis {
  path: string
  bpm: string | null
  camelotKey: string | null
}

export interface AnalyzeProgressEvent {
  current: number
  total: number
}

export async function analyzeFiles(paths: string[]) {
  return invoke<FileAnalysis[]>('analyze_files', { paths })
}

export async function listenAnalyzeProgress(onEvent: (event: AnalyzeProgressEvent) => void) {
  return listen<AnalyzeProgressEvent>('analysis://progress', (event) => onEvent(event.payload))
}

