import { open, save } from '@tauri-apps/plugin-dialog'
import { trStatic } from './locale'

export async function pickAudioFiles() {
  const selected = await open({
    multiple: true,
    filters: [
      {
        name: 'Audio',
        extensions: ['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'opus', 'wma', 'aiff'],
      },
    ],
  })
  if (selected == null) return []
  if (Array.isArray(selected)) return selected
  return [selected]
}

export async function pickCoverImage() {
  const selected = await open({
    multiple: false,
    filters: [{ name: trStatic('Обложка', 'Cover'), extensions: ['jpg', 'jpeg', 'png'] }],
  })
  if (typeof selected !== 'string') return null
  return selected
}

export async function pickOutputFolder() {
  const selected = await open({
    directory: true,
    multiple: false,
  })
  if (selected == null) return null
  if (Array.isArray(selected)) return selected[0] ?? null
  return selected
}

export async function pickBackupSavePath(defaultFileName: string) {
  const selected = await save({
    defaultPath: defaultFileName,
    filters: [{ name: trStatic('Резервная копия Setmix', 'Setmix backup'), extensions: ['zip'] }],
  })
  return typeof selected === 'string' && selected.trim() ? selected : null
}

export async function pickBackupOpenPath() {
  const selected = await open({
    multiple: false,
    filters: [{ name: trStatic('Резервная копия Setmix', 'Setmix backup'), extensions: ['zip'] }],
  })
  return typeof selected === 'string' && selected.trim() ? selected : null
}

