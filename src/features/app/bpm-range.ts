export type AnalysisProfile = 'auto' | 'standard' | 'high_bpm'

export type BpmRange = {
  min: number
  max: number
  profile?: AnalysisProfile
}

export const DEFAULT_BPM_RANGE: BpmRange = { min: 70, max: 192, profile: 'auto' }

export const BPM_RANGE_PRESETS: Array<{
  label: string
  min: number
  max: number
  profile: AnalysisProfile
}> = [
  { label: 'Auto (70–192)', min: 70, max: 192, profile: 'auto' },
  { label: '60–120', min: 60, max: 120, profile: 'standard' },
  { label: '70–140', min: 70, max: 140, profile: 'standard' },
  { label: '78–155', min: 78, max: 155, profile: 'standard' },
  { label: '88–175', min: 88, max: 175, profile: 'auto' },
  { label: 'DnB / High BPM (155–195)', min: 155, max: 195, profile: 'high_bpm' },
  { label: '100–200', min: 100, max: 200, profile: 'auto' },
]

const STORAGE_KEY = 'setmix.bpmRange'

export function inferAnalysisProfile(min: number, max: number): AnalysisProfile {
  if (min >= 148) return 'high_bpm'
  if (max <= 152) return 'standard'
  return 'auto'
}

export function normalizeBpmRange(
  min: number,
  max: number,
  profile?: AnalysisProfile,
): BpmRange {
  const lo = Number.isFinite(min) ? Math.max(40, Math.min(240, Math.round(min))) : DEFAULT_BPM_RANGE.min
  const hi = Number.isFinite(max) ? Math.max(50, Math.min(250, Math.round(max))) : DEFAULT_BPM_RANGE.max
  const finalLo = lo
  const finalHi = hi >= lo + 10 ? hi : Math.min(250, lo + 20)
  const resolvedProfile: AnalysisProfile =
    profile === 'auto' || profile === 'standard' || profile === 'high_bpm'
      ? profile
      : inferAnalysisProfile(finalLo, finalHi)
  return { min: finalLo, max: finalHi, profile: resolvedProfile }
}

export function loadSavedBpmRange(): BpmRange {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_BPM_RANGE
    const parsed = JSON.parse(raw) as Partial<BpmRange>
    if (typeof parsed.min === 'number' && typeof parsed.max === 'number') {
      return normalizeBpmRange(parsed.min, parsed.max, parsed.profile)
    }
  } catch {
    /* ignore */
  }
  return DEFAULT_BPM_RANGE
}

export function saveBpmRange(range: BpmRange): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(normalizeBpmRange(range.min, range.max, range.profile)),
    )
  } catch {
    /* ignore */
  }
}
