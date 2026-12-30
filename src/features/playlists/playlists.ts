import { invoke } from '@tauri-apps/api/core'
import { createJobId } from '../app/helpers'
import type { Job } from '../app/types'
import { basename } from '../../lib/path'
import { getFileInfosEnriched, type FileInfo } from '../../lib/tauri-files'

/** Снимок одного трека внутри сохранённого сета. */
export interface PlaylistTrack {
  inputPath: string
  inputName: string
  inputBytes: number
  inputDurationSeconds?: number | null
  artist?: string | null
  title?: string | null
  analysisBpm?: string | null
  analysisCamelotKey?: string | null
  rating?: string | null
  genre?: string | null
}

/** Сохранённый сет (как его отдаёт backend). */
export interface Playlist {
  id: string
  name: string
  folderId?: string | null
  createdAt: number
  updatedAt: number
  tracks: PlaylistTrack[]
}

/** Папка в дереве библиотеки сетов. */
export interface PlaylistFolder {
  id: string
  name: string
  parentId?: string | null
  createdAt: number
  tracks?: PlaylistTrack[]
}

/** Группа для организации плейлистов в дереве (например, «Техно»). */
export interface PlaylistGroup {
  id: string
  name: string
  createdAt: number
}

const PLAYLIST_GROUPS_KEY = 'setmix:playlist-groups:v1'

export function readPlaylistGroups(): PlaylistGroup[] {
  try {
    const raw = window.localStorage.getItem(PLAYLIST_GROUPS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((g): g is PlaylistGroup => Boolean(g && typeof g.id === 'string' && typeof g.name === 'string'))
      .sort((a, b) => a.name.localeCompare(b.name, 'ru'))
  } catch {
    return []
  }
}

export function writePlaylistGroups(groups: PlaylistGroup[]): void {
  try {
    window.localStorage.setItem(PLAYLIST_GROUPS_KEY, JSON.stringify(groups))
  } catch {
    /* ignore */
  }
}

export const MAX_PLAYLIST_NAME_LENGTH = 80

export function normalizePlaylistName(raw: string) {
  return raw.trim().slice(0, MAX_PLAYLIST_NAME_LENGTH)
}

/** Проверяет имя при создании/переименовании. Возвращает текст ошибки или null. */
export function validatePlaylistName(raw: string, locale: 'ru' | 'en' = 'ru'): string | null {
  const name = normalizePlaylistName(raw)
  if (!name) return locale === 'en' ? 'Enter a set name' : 'Введите название сета'
  return null
}

function nameKey(name: string) {
  return normalizePlaylistName(name).toLocaleLowerCase('ru')
}

/**
 * Проверяет имя с учётом уже существующих сетов (без учёта регистра и
 * пробелов по краям). `excludeId` — сам переименовываемый сет.
 */
export function playlistNameError(
  raw: string,
  existing: ReadonlyArray<Pick<Playlist, 'id' | 'name'>>,
  excludeId: string | null = null,
  locale: 'ru' | 'en' = 'ru',
): string | null {
  const base = validatePlaylistName(raw, locale)
  if (base) return base
  const key = nameKey(raw)
  if (existing.some((p) => p.id !== excludeId && nameKey(p.name) === key)) {
    return locale === 'en' ? 'A set with this name already exists' : 'Сет с таким названием уже существует'
  }
  return null
}

/** Уникальное имя для копии: «Название (копия)», «Название (копия 2)», … */
export function uniqueCopyName(
  baseName: string,
  existing: ReadonlyArray<Pick<Playlist, 'name'>>,
  locale: 'ru' | 'en' = 'ru',
) {
  const copyWord = locale === 'en' ? 'copy' : 'копия'
  const taken = new Set(existing.map((p) => nameKey(p.name)))
  const candidate = normalizePlaylistName(`${baseName} (${copyWord})`)
  if (!taken.has(nameKey(candidate))) return candidate
  for (let i = 2; i < 1000; i++) {
    const next = normalizePlaylistName(`${baseName} (${copyWord} ${i})`)
    if (!taken.has(nameKey(next))) return next
  }
  return normalizePlaylistName(`${baseName} ${Date.now()}`)
}

/** Имя по умолчанию для нового сета: «Сет от 22.12» (с номером, если занято). */
export function suggestPlaylistName(
  existing: ReadonlyArray<Pick<Playlist, 'name'>>,
  now: Date = new Date(),
  locale: 'ru' | 'en' = 'ru',
) {
  const day = String(now.getDate()).padStart(2, '0')
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const base = locale === 'en' ? `Set ${day}.${month}` : `Сет от ${day}.${month}`
  const taken = new Set(existing.map((p) => nameKey(p.name)))
  if (!taken.has(nameKey(base))) return base
  for (let i = 2; i < 1000; i++) {
    const next = `${base} (${i})`
    if (!taken.has(nameKey(next))) return next
  }
  return normalizePlaylistName(`${base} ${now.getTime()}`)
}

export function createPlaylistId() {
  return crypto.randomUUID()
}

export function playlistTrackFromJob(job: Job): PlaylistTrack {
  return {
    inputPath: job.inputPath,
    inputName: job.inputName,
    inputBytes: job.inputBytes,
    inputDurationSeconds: job.inputDurationSeconds ?? null,
    artist: job.artist ?? null,
    title: job.title ?? null,
    analysisBpm: job.analysisBpm ?? null,
    analysisCamelotKey: job.analysisCamelotKey ?? null,
    rating: job.rating ?? null,
    genre: job.genre ?? null,
  }
}

export function jobFromPlaylistTrack(track: PlaylistTrack): Job {
  return {
    jobId: createJobId(),
    inputPath: track.inputPath,
    inputName: track.inputName || basename(track.inputPath),
    inputBytes: track.inputBytes ?? 0,
    inputDurationSeconds: track.inputDurationSeconds ?? null,
    artist: track.artist ?? null,
    title: track.title ?? null,
    analysisBpm: track.analysisBpm ?? null,
    analysisCamelotKey: track.analysisCamelotKey ?? null,
    rating: track.rating ?? null,
    genre: track.genre ?? null,
    status: 'queued',
    progressPercent: 0,
  }
}

/**
 * Перечитывает метаданные треков с диска (после перезапуска приложения файлы
 * могут быть переименованы/перемечены/перетегированы). Возвращает только
 * реально существующие файлы в исходном порядке сета; `missing` — пути,
 * которых нет или которые не удалось прочитать.
 * `probe` инжектируется для тестируемости (по умолчанию `getFileInfos`).
 */
export async function resolvePlaylistTracks(
  tracks: PlaylistTrack[],
  probe: (paths: string[]) => Promise<FileInfo[]> = getFileInfosEnriched,
): Promise<{ jobs: Job[]; missing: string[] }> {
  if (tracks.length === 0) return { jobs: [], missing: [] }
  const uniquePaths = Array.from(new Set(tracks.map((t) => t.inputPath).filter(Boolean)))
  const infos = await probe(uniquePaths)
  const byPath = new Map(infos.map((info) => [info.path, info]))
  const jobs: Job[] = []
  const missing: string[] = []
  for (const track of tracks) {
    const info = byPath.get(track.inputPath)
    if (!info) {
      if (!missing.includes(track.inputPath)) missing.push(track.inputPath)
      jobs.push({
        ...jobFromPlaylistTrack({
          inputPath: track.inputPath,
          inputName: track.inputName || basename(track.inputPath),
          inputBytes: track.inputBytes ?? 0,
          inputDurationSeconds: track.inputDurationSeconds ?? null,
          artist: track.artist ?? null,
          title: track.title ?? null,
          analysisBpm: track.analysisBpm ?? null,
          analysisCamelotKey: track.analysisCamelotKey ?? null,
          rating: track.rating ?? null,
          genre: track.genre ?? null,
        }),
        missing: true,
      })
      continue
    }
    // Сохранённые значения — запасной вариант, если у файла нет тегов.
    jobs.push(
      jobFromPlaylistTrack({
        inputPath: track.inputPath,
        inputName: info.name || track.inputName || basename(track.inputPath),
        inputBytes: info.bytes ?? track.inputBytes ?? 0,
        inputDurationSeconds: info.durationSeconds ?? track.inputDurationSeconds ?? null,
        artist: info.artist ?? track.artist ?? null,
        title: info.title ?? track.title ?? null,
        analysisBpm: info.tagBpm ?? track.analysisBpm ?? null,
        analysisCamelotKey: info.tagCamelotKey ?? track.analysisCamelotKey ?? null,
        rating: info.tagRating ?? track.rating ?? null,
        genre: info.tagGenre ?? track.genre ?? null,
      }),
    )
  }
  return { jobs, missing }
}

/**
 * Сравнивает сохранённый снимок с текущей таблицей: состав, порядок и
 * метаданные, которые попадают в снимок сета (BPM/KEY/оценка и т.п.).
 */
export function isPlaylistEqualToJobs(playlist: Playlist, jobs: Job[]) {
  return samePlaylistSnapshot(playlist.tracks, jobs.map(playlistTrackFromJob))
}

/** Суммарная длительность треков сета в секундах. */
export function playlistDurationSeconds(playlist: Pick<Playlist, 'tracks'>) {
  return playlist.tracks.reduce(
    (sum, t) => sum + (t.inputDurationSeconds && t.inputDurationSeconds > 0 ? t.inputDurationSeconds : 0),
    0,
  )
}

const DATE_FORMATS: Record<'ru' | 'en', Intl.DateTimeFormat> = {
  ru: new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }),
  en: new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }),
}

/** Дата изменения сета в локальном времени, например «22 дек., 16:40». */
export function formatPlaylistDate(timestamp: number, locale: 'ru' | 'en' = 'ru') {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '—'
  try {
    return DATE_FORMATS[locale].format(new Date(timestamp))
  } catch {
    return '—'
  }
}

/** Склонение: pluralRu(5, ['трек','трека','треков']) → 'треков'. */
export function pluralRu(n: number, forms: [one: string, few: string, many: string]) {
  const abs = Math.abs(Math.trunc(n))
  const mod10 = abs % 10
  const mod100 = abs % 100
  if (mod10 === 1 && mod100 !== 11) return forms[0]
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms[1]
  return forms[2]
}

export function tracksCountLabel(count: number, locale: 'ru' | 'en' = 'ru') {
  if (locale === 'en') return `${count} ${count === 1 ? 'track' : 'tracks'}`
  return `${count} ${pluralRu(count, ['трек', 'трека', 'треков'])}`
}

export function totalDurationLabel(seconds: number, locale: 'ru' | 'en' = 'ru') {
  const min = locale === 'en' ? 'min' : 'мин'
  const hour = locale === 'en' ? 'h' : 'ч'
  if (!Number.isFinite(seconds) || seconds <= 0) return `0 ${min}`
  const totalMinutes = Math.round(seconds / 60)
  const h = Math.floor(totalMinutes / 60)
  const m = totalMinutes % 60
  if (h > 0) return `${h} ${hour} ${m} ${min}`
  return `${Math.max(1, totalMinutes)} ${min}`
}

/** Сравнивает состояние таблицы с сохранённой версией сета для снимка «активного» сета. */
export function samePlaylistSnapshot(a: PlaylistTrack[], b: PlaylistTrack[]) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (
      x.inputPath !== y.inputPath ||
      (x.inputName || '') !== (y.inputName || '') ||
      (x.inputBytes ?? 0) !== (y.inputBytes ?? 0) ||
      (x.inputDurationSeconds ?? null) !== (y.inputDurationSeconds ?? null) ||
      (x.artist ?? null) !== (y.artist ?? null) ||
      (x.title ?? null) !== (y.title ?? null) ||
      (x.analysisBpm ?? null) !== (y.analysisBpm ?? null) ||
      (x.analysisCamelotKey ?? null) !== (y.analysisCamelotKey ?? null) ||
      (x.rating ?? null) !== (y.rating ?? null) ||
      (x.genre ?? null) !== (y.genre ?? null)
    ) {
      return false
    }
  }
  return true
}

/** Есть ли в таблице сохранённый состав по путям (без учёта порядка). */
export function hasSameTrackPaths(playlist: Playlist, jobs: Job[]) {
  if (playlist.tracks.length !== jobs.length) return false
  const counts = new Map<string, number>()
  for (const t of playlist.tracks) counts.set(t.inputPath, (counts.get(t.inputPath) ?? 0) + 1)
  for (const j of jobs) {
    const n = counts.get(j.inputPath) ?? 0
    if (n <= 0) return false
    counts.set(j.inputPath, n - 1)
  }
  return true
}

export async function listPlaylists() {
  return invoke<Playlist[]>('list_playlists')
}

export async function savePlaylist(playlist: Playlist) {
  return invoke<Playlist>('save_playlist', { playlist })
}

export async function deletePlaylist(id: string) {
  return invoke<boolean>('delete_playlist', { id })
}

export async function clearLibrary() {
  return invoke<void>('clear_library')
}

export async function listPlaylistFolders() {
  return invoke<PlaylistFolder[]>('list_playlist_folders')
}

export async function savePlaylistFolders(folders: PlaylistFolder[]) {
  return invoke<PlaylistFolder[]>('save_playlist_folders', { folders })
}

/** Разрешает плееру/анализу доступ к файлам сета. Возвращает пути, которых нет на диске. */
export async function grantPlaylistAssets(paths: string[]) {
  return invoke<string[]>('grant_playlist_assets', { paths })
}
