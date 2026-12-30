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

export type TrackSectionKind =
  | 'intro'
  | 'breakdown'
  | 'buildup'
  | 'drop'
  | 'groove'
  | 'outro'

export interface TrackSection {
  kind: TrackSectionKind
  startMs: number
  endMs: number
  startBar: number
  bars: number
  energy: number
}

export const SECTION_STYLE: Record<
  TrackSectionKind,
  { color: string; shortRu: string; shortEn: string; labelRu: string; labelEn: string }
> = {
  intro: { color: '#38bdf8', shortRu: 'Интро', shortEn: 'Intro', labelRu: 'Интро', labelEn: 'Intro' },
  buildup: { color: '#f59e0b', shortRu: 'Разгон', shortEn: 'Build', labelRu: 'Разгон', labelEn: 'Buildup' },
  drop: { color: '#818cf8', shortRu: 'Дроп', shortEn: 'Drop', labelRu: 'Дроп', labelEn: 'Drop' },
  groove: { color: '#14b8a6', shortRu: 'Грув', shortEn: 'Groove', labelRu: 'Грув', labelEn: 'Groove' },
  breakdown: { color: '#d4a359', shortRu: 'Яма', shortEn: 'Down', labelRu: 'Яма', labelEn: 'Down' },
  outro: { color: '#22c55e', shortRu: 'Аутро', shortEn: 'Outro', labelRu: 'Аутро', labelEn: 'Outro' },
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
  sections?: TrackSection[]
  /** true, если разметка (сетка, секции, cue) сохранялась пользователем вручную */
  manualEdited?: boolean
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
  fixedBpm?: number | null,
  fixedFirstBeatMs?: number | null,
): Promise<TrackAnalysis> {
  return invoke<TrackAnalysis>('analyze_track', {
    path,
    bpmHint: bpmHint ?? null,
    force: force ?? false,
    bpmMin: bpmMin ?? null,
    bpmMax: bpmMax ?? null,
    analysisProfile: analysisProfile ?? null,
    fixedBpm: fixedBpm ?? null,
    fixedFirstBeatMs: fixedFirstBeatMs ?? null,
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
