import { invoke } from '@tauri-apps/api/core'

export interface FileInfo {
  path: string
  name: string
  bytes: number
  durationSeconds?: number | null
  artist?: string | null
  title?: string | null
  /** BPM из тегов файла (ffprobe), если есть */
  tagBpm?: string | null
  /** Ключ Camelot из тегов (initial_key / key / TKEY и т.д.), если распознан */
  tagCamelotKey?: string | null
  /** Оценка из тегов (rating / fmps_rating), если есть */
  tagRating?: string | null
}

export async function getFileInfos(paths: string[]) {
  return invoke<FileInfo[]>('get_file_infos', { paths })
}

/** Как getFileInfos, но молча пропускает отсутствующие/нечитаемые файлы (для загрузки сохранённых сетов). */
export async function getFileInfosEnriched(paths: string[]) {
  return invoke<FileInfo[]>('get_file_infos_enriched', { paths })
}

