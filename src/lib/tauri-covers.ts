import { invoke } from '@tauri-apps/api/core'

/** Путь к файлу обложки трека (встроенная извлекается в кеш приложения) или null. */
export async function getTrackCover(path: string) {
  return invoke<string | null>('get_track_cover', { path })
}
