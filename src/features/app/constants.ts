import GENRE_TEXT from '../../assets/genre.txt?raw'

export const STATIC_GENRES: string[] = Array.from(
  new Set(
    GENRE_TEXT.split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  ),
).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))

export const PLAYER_VOLUME_STORAGE_KEY = 'easy-converter:player-volume'
export const SET_DRAFT_STORAGE_KEY = 'easy-converter:set-draft:v1'

export const OUTPUT_FORMATS = [
  { value: 'mp3', label: 'MP3' },
  { value: 'aac', label: 'AAC (m4a)' },
  { value: 'opus', label: 'Opus (ogg)' },
  { value: 'flac', label: 'FLAC' },
  { value: 'wav', label: 'WAV' },
] as const

export const QUALITY_BY_FORMAT: Record<string, { value: string; label: string; labelEn?: string }[]> = {
  mp3: [
    { value: '96', label: '96 kbps' },
    { value: '128', label: '128 kbps' },
    { value: '192', label: '192 kbps' },
    { value: '256', label: '256 kbps' },
    { value: '320', label: '320 kbps' },
  ],
  aac: [
    { value: '96', label: '96 kbps' },
    { value: '128', label: '128 kbps' },
    { value: '160', label: '160 kbps' },
    { value: '192', label: '192 kbps' },
    { value: '256', label: '256 kbps' },
  ],
  opus: [
    { value: '64', label: '64 kbps' },
    { value: '96', label: '96 kbps' },
    { value: '128', label: '128 kbps' },
    { value: '160', label: '160 kbps' },
    { value: '192', label: '192 kbps' },
    { value: '256', label: '256 kbps' },
  ],
  flac: [
    { value: '0', label: 'Уровень 0', labelEn: 'Level 0' },
    { value: '5', label: 'Уровень 5', labelEn: 'Level 5' },
    { value: '8', label: 'Уровень 8', labelEn: 'Level 8' },
    { value: '12', label: 'Уровень 12', labelEn: 'Level 12' },
  ],
  wav: [{ value: '0', label: 'Без потерь', labelEn: 'Lossless' }],
}

/** Подпись качества с учётом выбранного языка интерфейса. */
export function qualityLabel(option: { label: string; labelEn?: string }, locale: 'ru' | 'en' = 'ru') {
  return locale === 'en' ? (option.labelEn ?? option.label) : option.label
}
