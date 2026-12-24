export type BpmRange = {
  min: number
  max: number
}

export const DEFAULT_BPM_RANGE: BpmRange = { min: 70, max: 192 }

export const BPM_RANGE_PRESETS: Array<{ label: string; min: number; max: number }> = [
  { label: 'Auto (70–192)', min: 70, max: 192 },
  { label: '60–120', min: 60, max: 120 },
  { label: '70–140', min: 70, max: 140 },
  { label: '78–155', min: 78, max: 155 },
  { label: '88–175', min: 88, max: 175 },
  { label: '100–200', min: 100, max: 200 },
]

const STORAGE_KEY = 'setmix.bpmRange'

export function normalizeBpmRange(min: number, max: number): BpmRange {
  const lo = Number.isFinite(min) ? Math.max(40, Math.min(240, Math.round(min))) : DEFAULT_BPM_RANGE.min
  const hi = Number.isFinite(max) ? Math.max(50, Math.min(250, Math.round(max))) : DEFAULT_BPM_RANGE.max
  if (hi >= lo + 10) return { min: lo, max: hi }
  return { min: lo, max: Math.min(250, lo + 20) }
}

export function loadSavedBpmRange(): BpmRange {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_BPM_RANGE
    const parsed = JSON.parse(raw) as Partial<BpmRange>
    if (typeof parsed.min === 'number' && typeof parsed.max === 'number') {
      return normalizeBpmRange(parsed.min, parsed.max)
    }
  } catch {
    /* ignore */
  }
  return DEFAULT_BPM_RANGE
}

export function saveBpmRange(range: BpmRange): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(normalizeBpmRange(range.min, range.max)))
  } catch {
    /* ignore */
  }
}
