import { invoke } from '@tauri-apps/api/core'
import { trStatic } from './locale'

export interface FileTags {
  title?: string | null
  artist?: string | null
  album?: string | null
  genre?: string | null
  rating?: string | null
  bpm?: string | null
  initialKey?: string | null
}

export interface SetFileTagsInput {
  title?: string | null
  artist?: string | null
  album?: string | null
  genre?: string | null
  rating?: string | null
  bpm?: string | null
  initialKey?: string | null
  /** Путь к файлу изображения; null — удалить обложку; поле не передано — не менять. */
  coverArt?: string | null
}

const FALLBACK_TAGS_STORAGE_KEY = 'easy-converter:fallback-file-tags:v1'

interface FallbackTagsMap {
  [path: string]: FileTags
}

function readFallbackTagsMap(): FallbackTagsMap {
  try {
    const raw = window.localStorage.getItem(FALLBACK_TAGS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as FallbackTagsMap
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeFallbackTagsMap(next: FallbackTagsMap) {
  try {
    window.localStorage.setItem(FALLBACK_TAGS_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // ignore storage failures
  }
}

function normalizeTagValue(v: string | null | undefined) {
  if (v == null) return null
  const t = v.trim()
  return t === '' ? null : t
}

function mergePreferPrimary(primary: FileTags, fallback: FileTags | undefined): FileTags {
  if (!fallback) return primary
  return {
    title: normalizeTagValue(primary.title) ?? normalizeTagValue(fallback.title),
    artist: normalizeTagValue(primary.artist) ?? normalizeTagValue(fallback.artist),
    album: normalizeTagValue(primary.album) ?? normalizeTagValue(fallback.album),
    genre: normalizeTagValue(primary.genre) ?? normalizeTagValue(fallback.genre),
    rating: normalizeTagValue(primary.rating) ?? normalizeTagValue(fallback.rating),
    bpm: normalizeTagValue(primary.bpm) ?? normalizeTagValue(fallback.bpm),
    initialKey: normalizeTagValue(primary.initialKey) ?? normalizeTagValue(fallback.initialKey),
  }
}

export function getFallbackTagsForPath(path: string): FileTags | null {
  const map = readFallbackTagsMap()
  return map[path] ?? null
}

function updateFallbackTags(path: string, patch: SetFileTagsInput) {
  const map = readFallbackTagsMap()
  const prev = map[path] ?? {}
  const next: FileTags = { ...prev }
  const apply = (k: keyof SetFileTagsInput) => {
    if (!(k in patch)) return
    const val = normalizeTagValue(patch[k] ?? null)
    ;(next as unknown as Record<string, unknown>)[k] = val
  }
  apply('title')
  apply('artist')
  apply('album')
  apply('genre')
  apply('rating')
  apply('bpm')
  apply('initialKey')
  // coverArt умышленно не сохраняем в fallback: JS-браузер не может подтвердить запись обложки в файл.
  map[path] = next
  writeFallbackTagsMap(map)
}

export async function getFileTags(path: string) {
  const fallback = getFallbackTagsForPath(path) ?? undefined
  try {
    const fileTags = await invoke<FileTags>('get_file_tags', { path })
    return mergePreferPrimary(fileTags, fallback)
  } catch {
    if (fallback) return fallback
    throw new Error(trStatic('Не удалось прочитать теги файла', 'Could not read file tags'))
  }
}

export async function setFileTags(path: string, tags: SetFileTagsInput) {
  // Ошибку записи файла нужно показать пользователю, а не скрывать за локальной копией.
  await invoke<void>('set_file_tags', { path, tags })
  updateFallbackTags(path, tags)
  try {
    window.dispatchEvent(new CustomEvent('setmix:file-updated', { detail: path }))
  } catch {
    // ignore event errors
  }
}

