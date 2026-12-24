import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '../../lib/i18n'
import {
  clearLibrary as clearLibraryBackend,
  createPlaylistId,
  deletePlaylist as deletePlaylistBackend,
  listPlaylistFolders,
  listPlaylists,
  normalizePlaylistName,
  savePlaylist as savePlaylistBackend,
  savePlaylistFolders,
  uniqueCopyName,
  type Playlist,
  type PlaylistFolder,
  type PlaylistTrack,
} from './playlists'

function sortPlaylists(list: Playlist[]) {
  return [...list].sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name, 'ru'))
}

function sortFolders(list: PlaylistFolder[]) {
  return [...list].sort((a, b) => a.name.localeCompare(b.name, 'ru'))
}

function isDescendantFolder(
  folders: PlaylistFolder[],
  candidateId: string,
  ancestorId: string,
): boolean {
  let current: string | null | undefined = candidateId
  const visited = new Set<string>()
  while (current) {
    if (current === ancestorId) return true
    if (visited.has(current)) return false
    visited.add(current)
    const found = folders.find((f) => f.id === current)
    current = found?.parentId ?? null
  }
  return false
}

/**
 * Библиотека сохранённых сетов и папок: загрузка при старте, создание,
 * перезапись, переименование, дублирование, перемещение и удаление.
 */
export function usePlaylists() {
  const { locale } = useI18n()
  const [playlists, setPlaylists] = useState<Playlist[]>([])
  const [folders, setFolders] = useState<PlaylistFolder[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [savingId, setSavingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const playlistsRef = useRef<Playlist[]>([])
  playlistsRef.current = playlists
  const foldersRef = useRef<PlaylistFolder[]>([])
  foldersRef.current = folders

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [loaded, loadedFolders] = await Promise.all([
        listPlaylists(),
        listPlaylistFolders().catch(() => [] as PlaylistFolder[]),
      ])
      if (!mountedRef.current) return
      setPlaylists(sortPlaylists(loaded))
      setFolders(sortFolders(loadedFolders))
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

  /** Создать новый сет из переданного снимка треков. */
  const saveNew = useCallback(
    async (name: string, tracks: PlaylistTrack[], folderId: string | null = null) => {
      const now = Date.now()
      const draft: Playlist = {
        id: createPlaylistId(),
        name: normalizePlaylistName(name),
        folderId: folderId ?? null,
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

  /** Записать новые треки в существующий сет (id, имя, папка и createdAt сохраняются). */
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

  /** Переместить сет в указанную папку (или в корень, если folderId === null). */
  const movePlaylistToFolder = useCallback(
    async (playlistId: string, folderId: string | null) => {
      const existing = playlistsRef.current.find((p) => p.id === playlistId)
      if (!existing) return null
      const nextFolderId = folderId ?? null
      if ((existing.folderId ?? null) === nextFolderId) return existing
      setSavingId(playlistId)
      try {
        const saved = await savePlaylistBackend({ ...existing, folderId: nextFolderId })
        upsert(saved)
        return saved
      } finally {
        setSavingId(null)
      }
    },
    [upsert],
  )

  /** Добавить треки в существующий сет (пропуская уже существующие пути). */
  const appendTracksToPlaylist = useCallback(
    async (playlistId: string, tracks: PlaylistTrack[]) => {
      const existing = playlistsRef.current.find((p) => p.id === playlistId)
      if (!existing) return null
      const existingPaths = new Set(existing.tracks.map((t) => t.inputPath))
      const toAdd = tracks.filter((t) => !existingPaths.has(t.inputPath))
      if (toAdd.length === 0) {
        return { saved: existing, addedCount: 0 }
      }
      setSavingId(playlistId)
      try {
        const saved = await savePlaylistBackend({
          ...existing,
          tracks: [...existing.tracks, ...toAdd],
        })
        upsert(saved)
        return { saved, addedCount: toAdd.length }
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

  /** Создать копию сета с названием «… (копия)» в той же папке. */
  const duplicate = useCallback(
    async (playlist: Playlist) => {
      const now = Date.now()
      const draft: Playlist = {
        id: createPlaylistId(),
        name: uniqueCopyName(playlist.name, playlistsRef.current, locale),
        folderId: playlist.folderId ?? null,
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
    [upsert, locale],
  )

  // ---- операции с папками ----

  const createFolder = useCallback(
    async (name: string, parentId: string | null = null, tracks: PlaylistTrack[] = []) => {
      const clean = normalizePlaylistName(name)
      if (!clean) return null
      const nextFolder: PlaylistFolder = {
        id: createPlaylistId(),
        name: clean,
        parentId: parentId ?? null,
        createdAt: Date.now(),
        tracks,
      }
      const next = sortFolders([...foldersRef.current, nextFolder])
      const saved = await savePlaylistFolders(next)
      const sorted = sortFolders(saved)
      foldersRef.current = sorted
      if (mountedRef.current) setFolders(sorted)
      return nextFolder
    },
    [],
  )

  const updateFolderTracks = useCallback(async (folderId: string, tracks: PlaylistTrack[]) => {
    const folder = foldersRef.current.find((f) => f.id === folderId)
    if (!folder) return null
    const updated: PlaylistFolder = { ...folder, tracks }
    const next = foldersRef.current.map((f) => (f.id === folderId ? updated : f))
    const saved = await savePlaylistFolders(next)
    const sorted = sortFolders(saved)
    foldersRef.current = sorted
    if (mountedRef.current) setFolders(sorted)
    return updated
  }, [])

  const appendTracksToFolder = useCallback(
    async (folderId: string, tracks: PlaylistTrack[]) => {
      const folder = foldersRef.current.find((f) => f.id === folderId)
      if (!folder) return null
      const existing = folder.tracks ?? []
      const existingPaths = new Set(existing.map((t) => t.inputPath.replace(/\\/g, '/').toLowerCase()))
      const toAdd = tracks.filter((t) => !existingPaths.has(t.inputPath.replace(/\\/g, '/').toLowerCase()))
      if (toAdd.length === 0) {
        return { saved: folder, addedCount: 0 }
      }
      const updated: PlaylistFolder = { ...folder, tracks: [...existing, ...toAdd] }
      const next = foldersRef.current.map((f) => (f.id === folderId ? updated : f))
      const saved = await savePlaylistFolders(next)
      const sorted = sortFolders(saved)
      foldersRef.current = sorted
      if (mountedRef.current) setFolders(sorted)
      return { saved: updated, addedCount: toAdd.length }
    },
    [],
  )

  const renameFolder = useCallback(async (id: string, name: string) => {
    const clean = normalizePlaylistName(name)
    if (!clean) return
    const next = foldersRef.current.map((f) => (f.id === id ? { ...f, name: clean } : f))
    const saved = await savePlaylistFolders(next)
    if (mountedRef.current) setFolders(sortFolders(saved))
  }, [])

  const deleteFolder = useCallback(
    async (id: string) => {
      const target = foldersRef.current.find((f) => f.id === id)
      if (!target) return
      const reparentTo = target.parentId ?? null
      const nextFolders = foldersRef.current
        .filter((f) => f.id !== id)
        .map((f) => (f.parentId === id ? { ...f, parentId: reparentTo } : f))
      const savedFolders = await savePlaylistFolders(nextFolders)
      if (mountedRef.current) setFolders(sortFolders(savedFolders))

      const affectedPlaylists = playlistsRef.current.filter((p) => (p.folderId ?? null) === id)
      for (const pl of affectedPlaylists) {
        const saved = await savePlaylistBackend({ ...pl, folderId: reparentTo })
        if (mountedRef.current) upsert(saved)
      }
    },
    [upsert],
  )

  const moveFolder = useCallback(async (folderId: string, targetParentId: string | null) => {
    const folder = foldersRef.current.find((f) => f.id === folderId)
    if (!folder) return
    const nextParent = targetParentId ?? null
    if ((folder.parentId ?? null) === nextParent) return
    if (nextParent && isDescendantFolder(foldersRef.current, nextParent, folderId)) return
    const next = foldersRef.current.map((f) => (f.id === folderId ? { ...f, parentId: nextParent } : f))
    const saved = await savePlaylistFolders(next)
    if (mountedRef.current) setFolders(sortFolders(saved))
  }, [])

  const clearLibrary = useCallback(async () => {
    await clearLibraryBackend()
    playlistsRef.current = []
    foldersRef.current = []
    if (mountedRef.current) {
      setPlaylists([])
      setFolders([])
    }
  }, [])

  return {
    playlists,
    folders,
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
    movePlaylistToFolder,
    appendTracksToPlaylist,
    createFolder,
    updateFolderTracks,
    appendTracksToFolder,
    renameFolder,
    deleteFolder,
    moveFolder,
    clearLibrary,
  }
}
