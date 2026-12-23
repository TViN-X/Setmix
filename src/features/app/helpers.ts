import { PLAYER_VOLUME_STORAGE_KEY, QUALITY_BY_FORMAT } from './constants'

const CAMLOTO_KEY_COLORS: Record<
  string,
  {
    bg: string
    fg: string
    border: string
  }
> = {
  // Colors approximated from the Camelot wheel (high-contrast readable chips).
  '1A': { bg: '#B38CFF', fg: '#0B0E14', border: '#7A4EE6' },
  '2A': { bg: '#8EE3D0', fg: '#0B0E14', border: '#32B8A1' },
  '3A': { bg: '#F0C06B', fg: '#0B0E14', border: '#D39A3E' },
  '4A': { bg: '#FF9FB1', fg: '#0B0E14', border: '#E56A8A' },
  '5A': { bg: '#FF6D6D', fg: '#0B0E14', border: '#E04444' },
  '6A': { bg: '#FF4F7B', fg: '#FFFFFF', border: '#E22E5B' },
  '7A': { bg: '#C77DFF', fg: '#0B0E14', border: '#9A52D8' },
  '8A': { bg: '#8B6CF7', fg: '#FFFFFF', border: '#6A46D9' },
  '9A': { bg: '#5C7CFF', fg: '#FFFFFF', border: '#3552E6' },
  '10A': { bg: '#49D5FF', fg: '#0B0E14', border: '#12A8D6' },
  '11A': { bg: '#4DE8A6', fg: '#0B0E14', border: '#1FBF7A' },
  '12A': { bg: '#7FE5C9', fg: '#0B0E14', border: '#2DBBA0' },
  '1B': { bg: '#B7F2A7', fg: '#0B0E14', border: '#74D87A' },
  '2B': { bg: '#D6F29A', fg: '#0B0E14', border: '#B1E56A' },
  '3B': { bg: '#F3F27A', fg: '#0B0E14', border: '#D8D84A' },
  '4B': { bg: '#F7C46E', fg: '#0B0E14', border: '#D39A3E' },
  '5B': { bg: '#F7A8C6', fg: '#0B0E14', border: '#E56A8A' },
  '6B': { bg: '#E56C83', fg: '#FFFFFF', border: '#C94B64' },
  '7B': { bg: '#D57EEB', fg: '#0B0E14', border: '#AA5FD0' },
  '8B': { bg: '#A76FF2', fg: '#FFFFFF', border: '#7C4CD3' },
  '9B': { bg: '#7D5AEF', fg: '#FFFFFF', border: '#5B38D0' },
  '10B': { bg: '#5AC7F2', fg: '#0B0E14', border: '#2BA6D8' },
  '11B': { bg: '#3C88F5', fg: '#FFFFFF', border: '#2C5CE0' },
  '12B': { bg: '#56D3C6', fg: '#0B0E14', border: '#2FB7A4' },
}

const CAMELOT_TO_MUSICAL_KEY: Record<string, string> = {
  '1A': 'G#m',
  '2A': 'D#m',
  '3A': 'A#m',
  '4A': 'Fm',
  '5A': 'Cm',
  '6A': 'Gm',
  '7A': 'Dm',
  '8A': 'Am',
  '9A': 'Em',
  '10A': 'Bm',
  '11A': 'F#m',
  '12A': 'C#m',
  '1B': 'B',
  '2B': 'F#',
  '3B': 'C#',
  '4B': 'G#',
  '5B': 'D#',
  '6B': 'A#',
  '7B': 'F',
  '8B': 'C',
  '9B': 'G',
  '10B': 'D',
  '11B': 'A',
  '12B': 'E',
}

export function readSavedPlayerVolume() {
  try {
    const raw = window.localStorage.getItem(PLAYER_VOLUME_STORAGE_KEY)
    if (raw == null) return 1
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return 1
    return Math.max(0, Math.min(1, parsed))
  } catch {
    return 1
  }
}

export function maxQualityForFormat(format: string) {
  const options = QUALITY_BY_FORMAT[format] ?? QUALITY_BY_FORMAT.mp3
  return options[options.length - 1]?.value ?? '128'
}

export function createJobId() {
  return crypto.randomUUID()
}

export function fileExt(nameOrPath: string) {
  const normalized = nameOrPath.replaceAll('\\', '/')
  const last = normalized.split('/').pop() ?? normalized
  const idx = last.lastIndexOf('.')
  if (idx < 0 || idx === last.length - 1) return ''
  return last.slice(idx + 1).toLowerCase()
}

export function camelotKeyColors(camelotKey: string) {
  return CAMLOTO_KEY_COLORS[camelotKey.trim()] ?? null
}

export function camelotToMusicalKey(camelotKey: string) {
  return CAMELOT_TO_MUSICAL_KEY[camelotKey.trim().toUpperCase()] ?? null
}

export function typeBadgeClass(ext: string) {
  const type = ext.toLowerCase()
  if (type === 'mp3') return 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
  if (type === 'wav') return 'border-slate-500/25 bg-slate-500/10 text-slate-700 dark:text-slate-300'
  if (type === 'flac') return 'border-indigo-500/25 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300'
  if (type === 'ogg' || type === 'opus') return 'border-fuchsia-500/25 bg-fuchsia-500/10 text-fuchsia-700 dark:text-fuchsia-300'
  if (type === 'm4a' || type === 'aac') return 'border-amber-500/25 bg-amber-500/10 text-amber-800 dark:text-amber-300'
  if (type === 'wma') return 'border-cyan-500/25 bg-cyan-500/10 text-cyan-800 dark:text-cyan-300'
  return 'border-[rgb(var(--border))] bg-black/2 text-[rgb(var(--muted))] dark:bg-white/5'
}
