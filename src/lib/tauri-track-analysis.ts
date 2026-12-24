import { invoke } from '@tauri-apps/api/core'

export interface CuePoint {
  positionMs: number
  label: string
  color: string
}

export interface TrackFeatures {
  energyBody: number
  energyIntro: number
  energyOutro: number
  energyCurve: number[]
  grooveFingerprint: number[]
  lufsIntegrated: number
  tempoConfidence: number
  keyConfidence?: number | null
  timbreVector?: number[]
  introBars?: number | null
  outroBars?: number | null
}

export interface TrackAnalysis {
  path: string
  version: number
  fileSize: number
  modifiedMs: number
  durationMs: number
  sampleRate: number
  sampleCount: number
  bpm: number
  firstBeatMs: number
  mainCueMs: number | null
  hotCues: (CuePoint | null)[]
  /** base64: [low, mid, high] × N (0..127), 150 бинов/сек */
  waveform: string
  binsPerSecond: number
  features?: TrackFeatures | null
}

export async function getTrackAnalysis(path: string): Promise<TrackAnalysis | null> {
  return invoke<TrackAnalysis | null>('get_track_analysis', { path })
}

export async function analyzeTrack(
  path: string,
  bpmHint?: number | null,
  force?: boolean,
  bpmMin?: number | null,
  bpmMax?: number | null,
  analysisProfile?: 'auto' | 'standard' | 'high_bpm' | null,
): Promise<TrackAnalysis> {
  return invoke<TrackAnalysis>('analyze_track', {
    path,
    bpmHint: bpmHint ?? null,
    force: force ?? false,
    bpmMin: bpmMin ?? null,
    bpmMax: bpmMax ?? null,
    analysisProfile: analysisProfile ?? null,
  })
}

export async function saveTrackAnalysis(analysis: TrackAnalysis): Promise<TrackAnalysis> {
  return invoke<TrackAnalysis>('save_track_analysis', { analysis })
}

/** Декодирует base64-волну в массив троек [low, mid, high]. */
export function decodeWaveform(analysis: TrackAnalysis): Uint8Array {
  const bin = atob(analysis.waveform)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export const CUE_COLORS = ['#38bdf8', '#22c55e', '#eab308', '#f97316', '#ef4444', '#ec4899', '#a855f7', '#14b8a6']
