import { invoke } from '@tauri-apps/api/core'
import type { Job } from '../features/app/types'

export type EnergyArcPreset = 'steady' | 'warmup' | 'peak_wave' | 'cooldown'

export interface SetTrackInput {
  id: string
  path: string
  bpm?: number | null
  camelotKey?: string | null
  artist?: string | null
  genre?: string | null
  rating?: number | null
  durationSeconds?: number | null
}

export interface SetBuildOptions {
  arc: EnergyArcPreset
  lockFirst: boolean
  lockLast: boolean
  avoidSameArtist: boolean
  variants?: number
  targetCount?: number | null
  targetMinutes?: number | null
}

export interface TransitionReport {
  fromId: string
  toId: string
  score: number
  level: 'good' | 'warn' | 'bad'
  keyLabel?: string | null
  bpmDelta?: number | null
  bpmHalfDouble: boolean
  energyDelta?: number | null
  grooveSim?: number | null
  timbreSim?: number | null
  mixableScore?: number | null
  lufsDelta?: number | null
  sameArtist: boolean
}

export interface SetEvaluation {
  transitions: TransitionReport[]
  averageScore: number
  energyProfile: Array<number | null>
  analyzedFeaturesCount: number
}

export interface SetVariant {
  orderIds: string[]
  evaluation: SetEvaluation
  totalObjective: number
}

export interface SetBuildResult {
  variants: SetVariant[]
}

export function jobToSetTrackInput(job: Job): SetTrackInput {
  const bpmNum = job.analysisBpm ? Number(job.analysisBpm.trim().replace(',', '.')) : NaN
  const ratingNum = job.rating ? Number(job.rating.trim()) : NaN
  return {
    id: job.jobId,
    path: job.inputPath,
    bpm: Number.isFinite(bpmNum) && bpmNum > 0 ? bpmNum : null,
    camelotKey: job.analysisCamelotKey ?? null,
    artist: job.artist ?? null,
    genre: job.genre ?? null,
    rating: Number.isFinite(ratingNum) && ratingNum > 0 ? ratingNum : null,
    durationSeconds: job.inputDurationSeconds ?? null,
  }
}

export async function evaluateSetTransitions(
  jobs: Job[],
  options?: Partial<SetBuildOptions>,
): Promise<SetEvaluation> {
  return invoke<SetEvaluation>('evaluate_set_transitions', {
    tracks: jobs.map(jobToSetTrackInput),
    options: options
      ? {
          arc: options.arc ?? 'peak_wave',
          lockFirst: options.lockFirst ?? false,
          lockLast: options.lockLast ?? false,
          avoidSameArtist: options.avoidSameArtist ?? true,
          variants: options.variants ?? 3,
        }
      : null,
  })
}

export async function buildSet(
  jobs: Job[],
  options: SetBuildOptions,
): Promise<SetBuildResult> {
  return invoke<SetBuildResult>('build_set', {
    tracks: jobs.map(jobToSetTrackInput),
    options,
  })
}
