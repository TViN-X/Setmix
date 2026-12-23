import { useCallback, useEffect, useRef, useState } from 'react'
import {
  createPlaylistId,
  deletePlaylist as deletePlaylistBackend,
  listPlaylists,
  normalizePlaylistName,
  savePlaylist as savePlaylistBackend,
  uniqueCopyName,
  type Playlist,
  type PlaylistTrack,
} from './playlists'

function sortPlaylists(list: Playlist[]) {
  return [...list].sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name, 'ru'))
}

/**
 * Библиотека сохранённых сетов: загрузка при старте, создание, перезапись,
 * переименование, дублирование и удаление. Все изменения уходят в backend
 * (JSON-файлы в папке данных приложения), локальный список — его зеркало.
 */
export function usePlaylists() {
  const [playlists, setPlaylists] = useState<Playlist[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [savingId, setSavingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const playlistsRef = useRef<Playlist[]>([])
  playlistsRef.current = playlists

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const loaded = await listPlaylists()
      if (!mountedRef.current) return
      setPlaylists(sortPlaylists(loaded))
      setError(null)
    } catch (e) {
      if (mountedRef.current) setError(String(e))
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const upsert = useCallback((saved: Playlist) => {
    setPlaylists((cur) => sortPlaylists([saved, ...cur.filter((p) => p.id !== saved.id)]))
  }, [])

  /** Создать новый сет из переданного снимка треков. Возвращает сохранённый вариант. */
  const saveNew = useCallback(
    async (name: string, tracks: PlaylistTrack[]) => {
      const now = Date.now()
      const draft: Playlist = {
        id: createPlaylistId(),
        name: normalizePlaylistName(name),
        createdAt: now,
        updatedAt: now,
        tracks,
      }
      setCreating(true)
      try {
        const saved = await savePlaylistBackend(draft)
        upsert(saved)
        return saved
      } finally {
        setCreating(false)
      }
    },
    [upsert],
  )

  /** Записать новые треки в существующий сет (id, имя и createdAt сохраняются). */
  const saveExisting = useCallback(
    async (playlist: Playlist, tracks: PlaylistTrack[]) => {
      setSavingId(playlist.id)
      try {
        const saved = await savePlaylistBackend({ ...playlist, tracks })
        upsert(saved)
        return saved
      } finally {
        setSavingId(null)
      }
    },
    [upsert],
  )

  /** Переименовать сет, не затрагивая его треки. */
  const rename = useCallback(
    async (playlist: Playlist, name: string) => {
      setSavingId(playlist.id)
      try {
        const saved = await savePlaylistBackend({ ...playlist, name: normalizePlaylistName(name) })
        upsert(saved)
        return saved
      } finally {
        setSavingId(null)
      }
    },
    [upsert],
  )

  /** Удалить сет из библиотеки. Файлы треков на диске не трогаются. */
  const remove = useCallback(async (id: string) => {
    setDeletingId(id)
    try {
      await deletePlaylistBackend(id)
      if (mountedRef.current) setPlaylists((cur) => cur.filter((p) => p.id !== id))
    } finally {
      if (mountedRef.current) setDeletingId(null)
    }
  }, [])

  /** Создать копию сета с названием «… (копия)». */
  const duplicate = useCallback(
    async (playlist: Playlist) => {
      const now = Date.now()
      const draft: Playlist = {
        id: createPlaylistId(),
        name: uniqueCopyName(playlist.name, playlistsRef.current),
        createdAt: now,
        updatedAt: now,
        tracks: playlist.tracks.map((t) => ({ ...t })),
      }
      setCreating(true)
      try {
        const saved = await savePlaylistBackend(draft)
        upsert(saved)
        return saved
      } finally {
        setCreating(false)
      }
    },
    [upsert],
  )

  return {
    playlists,
    loading,
    error,
    creating,
    savingId,
    deletingId,
    refresh,
    saveNew,
    saveExisting,
    rename,
    remove,
    duplicate,
  }
}
