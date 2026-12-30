import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Library,
  ListMusic,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
} from 'lucide-react'
import { cn } from '../../lib/cn'
import { useI18n } from '../../lib/i18n'
import type { Playlist, PlaylistFolder } from './playlists'

const SIDEBAR_WIDTH_KEY = 'setmix:library-sidebar-width:v1'
const SIDEBAR_COLLAPSED_KEY = 'setmix:library-sidebar-collapsed:v1'
const MIN_SIDEBAR_W = 280
const MAX_SIDEBAR_W = 420
const DEFAULT_SIDEBAR_W = 280

function readSidebarWidth(): number {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_KEY)
    const n = raw == null ? NaN : Number(raw)
    if (Number.isFinite(n)) return Math.min(MAX_SIDEBAR_W, Math.max(MIN_SIDEBAR_W, Math.round(n)))
  } catch {
    /* ignore */
  }
  return DEFAULT_SIDEBAR_W
}

function readSidebarCollapsed(): boolean {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY)
    if (raw === null) return true
    return raw === '1'
  } catch {
    return true
  }
}

type ContextMenuState =
  | { kind: 'folder'; id: string; x: number; y: number }
  | { kind: 'playlist'; id: string; x: number; y: number }
  | { kind: 'empty'; x: number; y: number }

type DragPayload =
  | { kind: 'folder'; id: string }
  | { kind: 'playlist'; id: string }

type LibrarySidebarProps = {
  playlists: Playlist[]
  folders: PlaylistFolder[]
  activePlaylistId: string | null
  activePlaylistDirty: boolean
  selectedFolderId: string | null
  draftTrackCount: number
  busy: boolean
  trackDragOverPlaylistId: string | null
  osDragOver?: boolean
  osDragOverFolderId?: string | null
  osDragOverPlaylistId?: string | null
  isAnalyzing?: boolean
  onAnalyzeLibrary?: () => void
  onAnalyzeFolder?: (folder: PlaylistFolder) => void
  onAnalyzePlaylist?: (playlist: Playlist) => void
  onSelectDraft: () => void
  onSelectFolder: (folder: PlaylistFolder) => void
  onOpenPlaylist: (playlist: Playlist) => void
  onNewPlaylist: () => void
  onCreateEmptyPlaylist?: (name: string, folderId: string | null) => Promise<void>
  onRenamePlaylist: (playlist: Playlist, name: string) => Promise<void>
  onDuplicatePlaylist: (playlist: Playlist) => Promise<void>
  onDeletePlaylist: (playlist: Playlist) => Promise<void>
  onMovePlaylistToFolder: (playlistId: string, folderId: string | null) => Promise<void>
  onCreateFolder: (name: string, parentId: string | null) => Promise<void>
  onRenameFolder: (id: string, name: string) => Promise<void>
  onDeleteFolder: (id: string) => Promise<void>
  onMoveFolder: (folderId: string, targetParentId: string | null) => Promise<void>
  /** Временно разворачивает боковую панель (например, во время тура по функциям). */
  forceExpand?: boolean
}

export function LibrarySidebar({
  playlists,
  folders,
  activePlaylistId,
  activePlaylistDirty,
  selectedFolderId,
  draftTrackCount,
  busy,
  trackDragOverPlaylistId,
  osDragOver = false,
  osDragOverFolderId = null,
  osDragOverPlaylistId = null,
  isAnalyzing = false,
  onAnalyzeLibrary,
  onAnalyzeFolder,
  onAnalyzePlaylist,
  onSelectDraft,
  onSelectFolder,
  onOpenPlaylist,
  onNewPlaylist,
  onCreateEmptyPlaylist,
  onRenamePlaylist,
  onDuplicatePlaylist,
  onDeletePlaylist,
  onMovePlaylistToFolder,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onMoveFolder,
  forceExpand = false,
}: LibrarySidebarProps) {
  const { tr } = useI18n()
  const [width, setWidth] = useState<number>(() => readSidebarWidth())
  const [collapsed, setCollapsed] = useState<boolean>(() => readSidebarCollapsed())
  const [rootExpanded, setRootExpanded] = useState(true)
  const [foldersExpanded, setFoldersExpanded] = useState(true)
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({})

  const [editing, setEditing] = useState<{ kind: 'folder' | 'playlist'; id: string; value: string } | null>(null)
  const [creatingFolderParent, setCreatingFolderParent] = useState<string | null | undefined>(undefined)
  const [newFolderName, setNewFolderName] = useState('')
  const [creatingPlaylistParent, setCreatingPlaylistParent] = useState<string | null | undefined>(undefined)
  const [newPlaylistName, setNewPlaylistName] = useState('')
  const [dragOverTarget, setDragOverTarget] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [pendingDelete, setPendingDelete] = useState<
    | { kind: 'playlist'; playlist: Playlist }
    | { kind: 'folder'; folder: PlaylistFolder }
    | null
  >(null)
  const [deletingConfirmed, setDeletingConfirmed] = useState(false)

  const editInputRef = useRef<HTMLInputElement | null>(null)
  const newFolderInputRef = useRef<HTMLInputElement | null>(null)
  const newPlaylistInputRef = useRef<HTMLInputElement | null>(null)
  const draggingRef = useRef<DragPayload | null>(null)

  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width))
    } catch {
      /* ignore */
    }
  }, [width])

  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0')
    } catch {
      /* ignore */
    }
  }, [collapsed])

  useEffect(() => {
    if (forceExpand && collapsed) {
      setCollapsed(false)
    }
  }, [forceExpand, collapsed])

  const editingKey = editing ? `${editing.kind}:${editing.id}` : null
  useEffect(() => {
    if (!editingKey) return
    const input = editInputRef.current
    if (!input) return
    input.focus()
    // Курсор в конец, без выделения: иначе первая же буква затирает всё имя.
    const end = input.value.length
    input.setSelectionRange(end, end)
  }, [editingKey])

  useEffect(() => {
    if (creatingFolderParent !== undefined) {
      newFolderInputRef.current?.focus()
    }
  }, [creatingFolderParent])

  useEffect(() => {
    if (creatingPlaylistParent !== undefined) {
      newPlaylistInputRef.current?.focus()
    }
  }, [creatingPlaylistParent])

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    window.addEventListener('mousedown', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [contextMenu])

  useEffect(() => {
    if (!pendingDelete) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !deletingConfirmed) setPendingDelete(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pendingDelete, deletingConfirmed])

  const confirmDelete = useCallback(async () => {
    if (!pendingDelete || deletingConfirmed) return
    setDeletingConfirmed(true)
    try {
      if (pendingDelete.kind === 'playlist') {
        await onDeletePlaylist(pendingDelete.playlist)
      } else if (pendingDelete.kind === 'folder') {
        await onDeleteFolder(pendingDelete.folder.id)
      }
      setPendingDelete(null)
    } finally {
      setDeletingConfirmed(false)
    }
  }, [pendingDelete, deletingConfirmed, onDeletePlaylist, onDeleteFolder])

  // Карты для быстрого рендера дерева
  const foldersByParent = useMemo(() => {
    const map = new Map<string, PlaylistFolder[]>()
    const validIds = new Set(folders.map((f) => f.id))
    for (const f of folders) {
      const key = f.parentId && validIds.has(f.parentId) ? f.parentId : '__root__'
      const arr = map.get(key) ?? []
      arr.push(f)
      map.set(key, arr)
    }
    return map
  }, [folders])

  const startResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (collapsed) return
      e.preventDefault()
      const startX = e.clientX
      const startW = width
      const onMove = (ev: PointerEvent) => {
        const next = Math.min(MAX_SIDEBAR_W, Math.max(MIN_SIDEBAR_W, Math.round(startW + ev.clientX - startX)))
        setWidth(next)
      }
      const onUp = () => {
        window.removeEventListener('pointermove', onMove)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp, { once: true })
    },
    [collapsed, width],
  )

  const toggleFolder = useCallback((id: string) => {
    setExpandedFolders((prev) => ({ ...prev, [id]: !(prev[id] ?? true) }))
  }, [])

  const isAllExpanded = useMemo(() => {
    const allFoldersExpanded = folders.every((f) => expandedFolders[f.id] ?? true)
    return rootExpanded && foldersExpanded && (folders.length === 0 || allFoldersExpanded)
  }, [folders, expandedFolders, rootExpanded, foldersExpanded])

  const toggleExpandAll = useCallback(() => {
    const next = !isAllExpanded
    setRootExpanded(next)
    setFoldersExpanded(next)
    const nextMap: Record<string, boolean> = {}
    for (const f of folders) {
      nextMap[f.id] = next
    }
    setExpandedFolders(nextMap)
  }, [isAllExpanded, folders])

  const startCreateFolder = useCallback((parentId: string | null) => {
    setRootExpanded(true)
    if (parentId) {
      setExpandedFolders((prev) => ({ ...prev, [parentId]: true }))
    }
    setNewFolderName('')
    setCreatingFolderParent(parentId)
  }, [])

  const submitCreateFolder = useCallback(async () => {
    if (creatingFolderParent === undefined) return
    const name = newFolderName.trim()
    const parentId = creatingFolderParent
    setCreatingFolderParent(undefined)
    setNewFolderName('')
    if (!name) return
    await onCreateFolder(name, parentId)
  }, [creatingFolderParent, newFolderName, onCreateFolder])

  const startCreateEmptyPlaylist = useCallback((parentId: string | null) => {
    setRootExpanded(true)
    if (parentId) {
      setExpandedFolders((prev) => ({ ...prev, [parentId]: true }))
    }
    setNewPlaylistName('')
    setCreatingPlaylistParent(parentId)
  }, [])

  const submitCreateEmptyPlaylist = useCallback(async () => {
    if (creatingPlaylistParent === undefined) return
    const name = newPlaylistName.trim()
    const parentId = creatingPlaylistParent
    setCreatingPlaylistParent(undefined)
    setNewPlaylistName('')
    if (!name || !onCreateEmptyPlaylist) return
    await onCreateEmptyPlaylist(name, parentId)
  }, [creatingPlaylistParent, newPlaylistName, onCreateEmptyPlaylist])

  const submitRename = useCallback(async () => {
    if (!editing) return
    const clean = editing.value.trim()
    const current = editing
    setEditing(null)
    if (!clean) return
    if (current.kind === 'folder') {
      await onRenameFolder(current.id, clean)
    } else {
      const pl = playlists.find((p) => p.id === current.id)
      if (pl && pl.name !== clean) {
        await onRenamePlaylist(pl, clean)
      }
    }
  }, [editing, onRenameFolder, onRenamePlaylist, playlists])

  const handleTreeDrop = useCallback(
    async (e: React.DragEvent, targetFolderId: string | null) => {
      e.preventDefault()
      e.stopPropagation()
      setDragOverTarget(null)
      const payload = draggingRef.current
      draggingRef.current = null
      if (!payload) return
      if (payload.kind === 'playlist') {
        await onMovePlaylistToFolder(payload.id, targetFolderId)
      } else {
        await onMoveFolder(payload.id, targetFolderId)
      }
    },
    [onMoveFolder, onMovePlaylistToFolder],
  )

  const renderPlaylistRow = (playlist: Playlist, depth: number) => {
    const isActive = activePlaylistId === playlist.id
    const isTrackDropTarget = trackDragOverPlaylistId === playlist.id || osDragOverPlaylistId === playlist.id
    const isEditing = editing?.kind === 'playlist' && editing.id === playlist.id

    return (
      <div
        key={playlist.id}
        data-playlist-drop-id={playlist.id}
        draggable={!isEditing}
        onDragStart={(e) => {
          draggingRef.current = { kind: 'playlist', id: playlist.id }
          e.dataTransfer.effectAllowed = 'move'
          try {
            e.dataTransfer.setData('text/plain', playlist.id)
          } catch {
            /* ignore */
          }
        }}
        onDragEnd={() => {
          draggingRef.current = null
          setDragOverTarget(null)
        }}
        onClick={() => {
          if (isEditing || busy) return
          onOpenPlaylist(playlist)
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          setContextMenu({ kind: 'playlist', id: playlist.id, x: e.clientX, y: e.clientY })
        }}
        style={{ paddingLeft: `${8 + depth * 12}px` }}
        className={cn(
          'group relative flex h-9 cursor-pointer items-center gap-2 rounded-xl pr-2 text-[12px] transition-all duration-150',
          isActive
            ? 'bg-sky-500/12 text-white ring-1 ring-sky-400/30 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
            : 'text-white/75 hover:bg-white/[0.06] hover:text-white',
          isTrackDropTarget && 'bg-emerald-500/20 text-white ring-2 ring-emerald-400/80',
        )}
        title={`${playlist.name} (${playlist.tracks.length})`}
      >
        {isActive ? (
          <span className="h-4 w-[3px] shrink-0 rounded-full bg-sky-400" aria-hidden />
        ) : null}
        <span
          className={cn(
            'grid h-6 w-6 shrink-0 place-items-center rounded-lg transition-colors',
            isTrackDropTarget
              ? 'bg-emerald-500/20 text-emerald-300'
              : isActive
                ? 'bg-sky-500/20 text-sky-300'
                : 'bg-white/[0.04] text-white/45 group-hover:bg-white/[0.08] group-hover:text-white/80',
          )}
        >
          <ListMusic className="h-3.5 w-3.5" />
        </span>
        {isEditing ? (
          <input
            ref={editInputRef}
            value={editing.value}
            onChange={(e) => setEditing({ ...editing, value: e.target.value })}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submitRename()
              if (e.key === 'Escape') setEditing(null)
            }}
            onBlur={() => void submitRename()}
            className="h-6 min-w-0 flex-1 rounded-md border border-sky-400/60 bg-black/60 px-1.5 text-[12px] text-white outline-none"
          />
        ) : (
          <>
            <span className={cn('min-w-0 flex-1 truncate', isActive ? 'font-semibold' : 'font-medium')}>{playlist.name}</span>
            {isActive && activePlaylistDirty ? (
              <span
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.8)]"
                title={tr('Есть несохранённые изменения', 'Has unsaved changes')}
              />
            ) : null}
            <span className="shrink-0 rounded-full bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-white/50 tabular-nums group-hover:hidden">
              {playlist.tracks.length}
            </span>
            <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  setEditing({ kind: 'playlist', id: playlist.id, value: playlist.name })
                }}
                className="grid h-6 w-6 place-items-center rounded-md text-white/50 transition hover:bg-white/10 hover:text-white"
                title={tr('Переименовать', 'Rename')}
              >
                <Pencil className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  setPendingDelete({ kind: 'playlist', playlist })
                }}
                className="grid h-6 w-6 place-items-center rounded-md text-white/50 transition hover:bg-red-500/20 hover:text-red-300"
                title={tr('Удалить', 'Delete')}
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
          </>
        )}
      </div>
    )
  }

  const renderNewFolderInput = (parentId: string | null, depth: number) => {
    if (creatingFolderParent !== parentId) return null
    return (
      <div
        style={{ paddingLeft: `${10 + depth * 14}px` }}
        className="flex h-8 items-center gap-1.5 pr-1.5"
      >
        <Folder className="h-3.5 w-3.5 shrink-0 text-amber-300/80" />
        <input
          ref={newFolderInputRef}
          value={newFolderName}
          placeholder={tr('Название папки…', 'Folder name…')}
          onChange={(e) => setNewFolderName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submitCreateFolder()
            if (e.key === 'Escape') {
              setCreatingFolderParent(undefined)
              setNewFolderName('')
            }
          }}
          onBlur={() => void submitCreateFolder()}
          className="h-6 min-w-0 flex-1 rounded border border-sky-400/60 bg-black/60 px-1.5 text-[12px] text-white outline-none placeholder:text-white/30"
        />
      </div>
    )
  }

  const renderNewPlaylistInput = (parentId: string | null, depth: number) => {
    if (creatingPlaylistParent !== parentId) return null
    return (
      <div
        style={{ paddingLeft: `${10 + depth * 14}px` }}
        className="flex h-8 items-center gap-1.5 pr-1.5"
      >
        <ListMusic className="h-3.5 w-3.5 shrink-0 text-sky-300/80" />
        <input
          ref={newPlaylistInputRef}
          value={newPlaylistName}
          placeholder={tr('Название сета…', 'Set name…')}
          onChange={(e) => setNewPlaylistName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submitCreateEmptyPlaylist()
            if (e.key === 'Escape') {
              setCreatingPlaylistParent(undefined)
              setNewPlaylistName('')
            }
          }}
          onBlur={() => void submitCreateEmptyPlaylist()}
          className="h-6 min-w-0 flex-1 rounded border border-sky-400/60 bg-black/60 px-1.5 text-[12px] text-white outline-none placeholder:text-white/30"
        />
      </div>
    )
  }

  const renderFolderBranch = (folder: PlaylistFolder, depth: number) => {
    const isExpanded = expandedFolders[folder.id] ?? true
    const childFolders = foldersByParent.get(folder.id) ?? []
    const hasChildren = childFolders.length > 0
    const isEditing = editing?.kind === 'folder' && editing.id === folder.id
    const isDropOver = dragOverTarget === folder.id || osDragOverFolderId === folder.id
    const isSelected = selectedFolderId === folder.id

    return (
      <div key={folder.id}>
        <div
          data-folder-drop-id={folder.id}
          draggable={!isEditing}
          onDragStart={(e) => {
            draggingRef.current = { kind: 'folder', id: folder.id }
            e.dataTransfer.effectAllowed = 'move'
            try {
              e.dataTransfer.setData('text/plain', folder.id)
            } catch {
              /* ignore */
            }
          }}
          onDragEnd={() => {
            draggingRef.current = null
            setDragOverTarget(null)
          }}
          onDragOver={(e) => {
            if (!draggingRef.current) return
            if (draggingRef.current.kind === 'folder' && draggingRef.current.id === folder.id) return
            e.preventDefault()
            e.stopPropagation()
            setDragOverTarget(folder.id)
          }}
          onDragLeave={(e) => {
            e.stopPropagation()
            if (dragOverTarget === folder.id) setDragOverTarget(null)
          }}
          onDrop={(e) => void handleTreeDrop(e, folder.id)}
          onClick={() => {
            if (!isEditing && !busy) onSelectFolder(folder)
          }}
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
            setContextMenu({ kind: 'folder', id: folder.id, x: e.clientX, y: e.clientY })
          }}
          style={{ paddingLeft: `${4 + depth * 4}px` }}
          className={cn(
            'group relative flex h-9 cursor-pointer items-center gap-1.5 rounded-xl pr-2 text-[12px] transition-all duration-150',
            isSelected
              ? 'bg-sky-500/12 text-white ring-1 ring-sky-400/30 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
              : 'text-white/80 hover:bg-white/[0.06] hover:text-white',
            isDropOver && 'bg-sky-500/20 ring-1 ring-sky-400/70',
          )}
        >
          {isSelected ? (
            <span className="h-4 w-[3px] shrink-0 rounded-full bg-sky-400" aria-hidden />
          ) : null}
          {hasChildren ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                toggleFolder(folder.id)
              }}
              className="grid h-5 w-5 shrink-0 place-items-center rounded-md text-white/45 transition hover:bg-white/10 hover:text-white"
              aria-label={isExpanded ? tr('Свернуть папку', 'Collapse folder') : tr('Развернуть папку', 'Expand folder')}
              title={isExpanded ? tr('Свернуть', 'Collapse') : tr('Развернуть', 'Expand')}
            >
              {isExpanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            </button>
          ) : (
            <span className="h-5 w-5 shrink-0" aria-hidden />
          )}
          <span
            className={cn(
              'grid h-6 w-6 shrink-0 place-items-center rounded-lg transition-colors',
              isSelected
                ? 'bg-amber-500/20 text-amber-300'
                : 'bg-amber-500/10 text-amber-300/80 group-hover:bg-amber-500/15',
            )}
          >
            {hasChildren && isExpanded ? <FolderOpen className="h-3.5 w-3.5" /> : <Folder className="h-3.5 w-3.5" />}
          </span>
          {isEditing ? (
            <input
              ref={editInputRef}
              value={editing.value}
              onChange={(e) => setEditing({ ...editing, value: e.target.value })}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void submitRename()
                if (e.key === 'Escape') setEditing(null)
              }}
              onBlur={() => void submitRename()}
              className="h-6 min-w-0 flex-1 rounded-md border border-sky-400/60 bg-black/60 px-1.5 text-[12px] text-white outline-none"
            />
          ) : (
            <>
              <span className={cn('min-w-0 flex-1 truncate', isSelected ? 'font-semibold' : 'font-medium')}>{folder.name}</span>
              <span className="shrink-0 rounded-full bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-white/45 tabular-nums group-hover:hidden">
                {folder.tracks?.length ?? 0}
              </span>
              <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    startCreateFolder(folder.id)
                  }}
                  className="grid h-6 w-6 place-items-center rounded-md text-white/50 transition hover:bg-white/10 hover:text-white"
                  title={tr('Новая подпапка', 'New subfolder')}
                >
                  <FolderPlus className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    setEditing({ kind: 'folder', id: folder.id, value: folder.name })
                  }}
                  className="grid h-6 w-6 place-items-center rounded-md text-white/50 transition hover:bg-white/10 hover:text-white"
                  title={tr('Переименовать', 'Rename')}
                >
                  <Pencil className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    setPendingDelete({ kind: 'folder', folder })
                  }}
                  className="grid h-6 w-6 place-items-center rounded-md text-white/50 transition hover:bg-red-500/20 hover:text-red-300"
                  title={tr('Удалить папку', 'Delete folder')}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            </>
          )}
        </div>
        {isExpanded && (childFolders.length > 0 || creatingFolderParent === folder.id) ? (
          <div className="ml-4 mt-0.5 space-y-0.5 border-l border-white/[0.08] pl-1.5">
            {renderNewFolderInput(folder.id, depth + 1)}
            {childFolders.map((cf) => renderFolderBranch(cf, depth + 1))}
          </div>
        ) : null}
      </div>
    )
  }

  const rootFolders = foldersByParent.get('__root__') ?? []

  if (collapsed) {
    return (
      <aside
        data-library-sidebar="true"
        className={cn(
          'flex w-[50px] shrink-0 flex-col items-center gap-2 rounded-2xl border bg-[#0b0f17] py-2.5 shadow-[0_10px_30px_rgba(2,6,23,0.18)] transition-colors',
          osDragOver ? 'border-sky-400 bg-sky-500/10 ring-1 ring-sky-400/50' : 'border-white/[0.08]',
        )}
      >
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="grid h-9 w-9 place-items-center rounded-xl text-white/65 transition hover:bg-white/10 hover:text-white"
          title={tr('Развернуть библиотеку', 'Expand library')}
          aria-label={tr('Развернуть библиотеку', 'Expand library')}
        >
          <PanelLeftOpen className="h-4 w-4" />
        </button>
        <div className="h-px w-6 bg-white/[0.08]" />
        <button
          type="button"
          data-playlist-drop-id="__draft__"
          onClick={onSelectDraft}
          className={cn(
            'relative grid h-9 w-9 place-items-center rounded-xl transition',
            activePlaylistId === null && selectedFolderId === null
              ? 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-400/35'
              : 'text-white/55 hover:bg-white/10 hover:text-white',
            trackDragOverPlaylistId === '__draft__' && 'bg-emerald-500/25 text-emerald-200 ring-2 ring-emerald-400/80',
          )}
          title={draftTrackCount > 0 ? tr(`Черновик (${draftTrackCount})`, `Draft (${draftTrackCount})`) : tr('Черновик', 'Draft')}
          aria-label={tr('Черновик', 'Draft')}
        >
          <FileText className="h-4 w-4" />
          {draftTrackCount > 0 ? (
            <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-sky-400" />
          ) : null}
        </button>
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="grid h-9 w-9 place-items-center rounded-xl text-white/55 transition hover:bg-white/10 hover:text-white"
          title={tr(`Мои сеты (${playlists.length})`, `My Sets (${playlists.length})`)}
          aria-label={tr('Мои сеты', 'My Sets')}
        >
          <ListMusic className="h-4 w-4" />
        </button>
        {onAnalyzeLibrary ? (
          <button
            type="button"
            disabled={isAnalyzing}
            onClick={onAnalyzeLibrary}
            className="grid h-9 w-9 place-items-center rounded-xl text-indigo-300/85 transition hover:bg-indigo-500/15 hover:text-indigo-200 disabled:opacity-40"
            title={tr('Анализ всей библиотеки', 'Analyze the entire library')}
            aria-label={tr('Анализ всей библиотеки', 'Analyze the entire library')}
          >
            <Sparkles className="h-4 w-4" />
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => {
            setCollapsed(false)
            startCreateFolder(null)
          }}
          className="mt-auto grid h-9 w-9 place-items-center rounded-xl text-white/50 transition hover:bg-white/10 hover:text-white"
          title={tr('Новая папка', 'New folder')}
          aria-label={tr('Новая папка', 'New folder')}
        >
          <FolderPlus className="h-4 w-4" />
        </button>
      </aside>
    )
  }

  return (
    <aside
      data-library-sidebar="true"
      style={{ width }}
      className={cn(
        'relative flex min-h-0 min-w-[280px] shrink-0 flex-col overflow-hidden rounded-2xl border bg-[#0b0f17] shadow-[0_10px_30px_rgba(2,6,23,0.18)] transition-colors',
        osDragOver ? 'border-sky-400/80 ring-1 ring-sky-400/40' : 'border-white/[0.08]',
      )}
    >
      {/* Заголовок панели */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/[0.07] px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid h-6 w-6 shrink-0 place-items-center rounded-lg bg-sky-500/15 text-sky-300 ring-1 ring-sky-400/25">
            <Library className="h-3.5 w-3.5" />
          </span>
          <span className="truncate text-[11px] font-bold uppercase tracking-[0.08em] text-white/80">
            {tr('Библиотека', 'Library')}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            data-tour="create-folder"
            onClick={() => startCreateFolder(null)}
            className="grid h-7 w-7 place-items-center rounded-lg text-white/55 transition hover:bg-white/10 hover:text-white"
            title={tr('Новая папка', 'New folder')}
            aria-label={tr('Новая папка', 'New folder')}
          >
            <FolderPlus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            data-tour="create-playlist"
            onClick={() => (onCreateEmptyPlaylist ? startCreateEmptyPlaylist(null) : onNewPlaylist())}
            className="grid h-7 w-7 place-items-center rounded-lg text-white/55 transition hover:bg-white/10 hover:text-white"
            title={onCreateEmptyPlaylist ? tr('Новый пустой сет', 'New empty set') : tr('Создать сет из текущих треков', 'Create a set from the current tracks')}
            aria-label={tr('Создать сет', 'Create set')}
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={toggleExpandAll}
            className="grid h-7 w-7 place-items-center rounded-lg text-white/55 transition hover:bg-white/10 hover:text-white"
            title={isAllExpanded ? tr('Свернуть все', 'Collapse all') : tr('Развернуть все', 'Expand all')}
            aria-label={isAllExpanded ? tr('Свернуть все', 'Collapse all') : tr('Развернуть все', 'Expand all')}
          >
            {isAllExpanded ? <ChevronsDownUp className="h-3.5 w-3.5" /> : <ChevronsUpDown className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            className="grid h-7 w-7 place-items-center rounded-lg text-white/55 transition hover:bg-white/10 hover:text-white"
            title={tr('Свернуть библиотеку', 'Collapse library')}
            aria-label={tr('Свернуть библиотеку', 'Collapse library')}
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Закреплённый «Черновик» (корзина подготовки) */}
      <div className="shrink-0 border-b border-white/[0.07] px-2.5 py-2">
        <button
          type="button"
          data-playlist-drop-id="__draft__"
          onClick={onSelectDraft}
          className={cn(
            'flex h-10 w-full items-center gap-2.5 rounded-xl px-2.5 text-left text-[12px] font-medium transition-all duration-150',
            activePlaylistId === null && selectedFolderId === null
              ? 'bg-gradient-to-r from-sky-500/15 to-indigo-500/10 text-white ring-1 ring-sky-400/35 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
              : 'bg-white/[0.03] text-white/75 ring-1 ring-white/[0.06] hover:bg-white/[0.06] hover:text-white',
            trackDragOverPlaylistId === '__draft__' && 'bg-emerald-500/20 text-white ring-2 ring-emerald-400/80',
          )}
        >
          {activePlaylistId === null && selectedFolderId === null ? (
            <span className="h-4 w-[3px] shrink-0 rounded-full bg-sky-400" aria-hidden />
          ) : null}
          <span
            className={cn(
              'grid h-6 w-6 shrink-0 place-items-center rounded-lg transition-colors',
              trackDragOverPlaylistId === '__draft__'
                ? 'bg-emerald-500/20 text-emerald-300'
                : activePlaylistId === null && selectedFolderId === null
                  ? 'bg-sky-500/20 text-sky-300'
                  : 'bg-white/[0.06] text-white/50',
            )}
          >
            <FileText className="h-3.5 w-3.5" />
          </span>
          <span className="min-w-0 flex-1 truncate font-semibold">{tr('Черновик', 'Draft')}</span>
          {draftTrackCount > 0 ? (
            <span className="rounded-full bg-white/[0.1] px-2 py-0.5 font-mono text-[10px] font-semibold text-white/85 tabular-nums">
              {draftTrackCount}
            </span>
          ) : null}
        </button>
      </div>

      {/* Дерево */}
      <div
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2.5 py-2.5"
        onContextMenu={(e) => {
          e.preventDefault()
          setContextMenu({ kind: 'empty', x: e.clientX, y: e.clientY })
        }}
      >

        {/* Корень «Плейлисты» */}
        <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-1.5">
          <div
            onClick={() => setRootExpanded((v) => !v)}
            className="group flex h-8 cursor-pointer items-center gap-2 rounded-lg px-2 text-[12px] font-semibold tracking-normal text-white/80 transition-colors hover:bg-white/[0.05] hover:text-white"
          >
            <span className="grid h-4 w-4 shrink-0 place-items-center text-white/50">
              {rootExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            </span>
            <ListMusic className="h-4 w-4 shrink-0 text-sky-300" />
            <span className="flex-1 truncate">{tr('Плейлисты', 'Playlists')}</span>
            <span className="rounded-full bg-white/[0.06] px-2 py-0.5 font-mono text-[11px] font-medium text-white/55 tabular-nums">
              {playlists.length}
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                if (onCreateEmptyPlaylist) startCreateEmptyPlaylist(null)
                else onNewPlaylist()
              }}
              className="grid h-6 w-6 place-items-center rounded-md text-white/50 opacity-0 transition hover:bg-white/10 hover:text-white group-hover:opacity-100"
              title={tr('Новый плейлист', 'New playlist')}
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>

          {rootExpanded ? (
            <div className="mt-1.5 space-y-1">
              {renderNewPlaylistInput(null, 0)}
              {playlists.map((p) => renderPlaylistRow(p, 0))}
              {playlists.length === 0 && creatingPlaylistParent === undefined ? (
                <div className="rounded-xl border border-dashed border-white/[0.1] bg-white/[0.02] px-3 py-3 text-center text-[11px] text-white/40">
                  {tr('Нет сохранённых плейлистов', 'No saved playlists')}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Корень «Папки» */}
        <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-1.5">
          <div
            onDragOver={(e) => {
              if (!draggingRef.current) return
              e.preventDefault()
              setDragOverTarget('__root__')
            }}
            onDragLeave={() => {
              if (dragOverTarget === '__root__') setDragOverTarget(null)
            }}
            onDrop={(e) => void handleTreeDrop(e, null)}
            onClick={() => setFoldersExpanded((v) => !v)}
            className={cn(
              'group flex h-8 cursor-pointer items-center gap-2 rounded-lg px-2 text-[12px] font-semibold tracking-normal text-white/80 transition-colors hover:bg-white/[0.05] hover:text-white',
              dragOverTarget === '__root__' && 'bg-sky-500/15 text-sky-200 ring-1 ring-sky-400/60',
            )}
          >
            <span className="grid h-4 w-4 shrink-0 place-items-center text-white/50">
              {foldersExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            </span>
            <Folder className="h-4 w-4 shrink-0 text-amber-300" />
            <span className="flex-1 truncate">{tr('Папки', 'Folders')}</span>
            <span className="rounded-full bg-white/[0.06] px-2 py-0.5 font-mono text-[11px] font-medium text-white/55 tabular-nums">
              {folders.length}
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                startCreateFolder(null)
              }}
              className="grid h-6 w-6 place-items-center rounded-md text-white/50 opacity-0 transition hover:bg-white/10 hover:text-white group-hover:opacity-100"
              title={tr('Новая папка', 'New folder')}
            >
              <FolderPlus className="h-3.5 w-3.5" />
            </button>
          </div>

          {foldersExpanded ? (
            <div className="mt-1.5 space-y-1">
              {renderNewFolderInput(null, 0)}
              {rootFolders.map((f) => renderFolderBranch(f, 0))}
              {rootFolders.length === 0 && creatingFolderParent === undefined ? (
                <div className="rounded-xl border border-dashed border-white/[0.1] bg-white/[0.02] px-3 py-3 text-center text-[11px] text-white/40">
                  {tr('Перетащите папку с ПК', 'Drop a folder from PC')}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {/* Кнопка анализа всей библиотеки + подсказка про drag-and-drop */}
      {onAnalyzeLibrary && (playlists.length > 0 || folders.length > 0) ? (
        <div className="shrink-0 border-t border-white/[0.06] px-2.5 py-2.5">
          <button
            type="button"
            disabled={isAnalyzing}
            onClick={onAnalyzeLibrary}
            className="flex h-9 w-full items-center justify-center gap-2 rounded-xl border border-indigo-400/30 bg-gradient-to-r from-indigo-500/15 via-sky-500/15 to-indigo-500/15 px-3 text-[11px] font-semibold text-indigo-200 transition hover:border-indigo-400/50 hover:from-indigo-500/25 hover:to-sky-500/25 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>{isAnalyzing ? tr('Анализ идёт…', 'Analyzing…') : tr('Анализ библиотеки', 'Analyze library')}</span>
          </button>
        </div>
      ) : null}
      <div
        className={cn(
          'shrink-0 border-t px-3 py-2 text-center text-[10px] transition-colors',
          osDragOver
            ? 'border-sky-400/40 bg-sky-500/15 font-medium text-sky-200'
            : 'border-white/[0.06] text-white/35',
        )}
      >
        {osDragOver ? tr('Отпустите папку, чтобы создать сет', 'Drop the folder to create a set') : tr('Перетащите трек на сет для добавления', 'Drag a track onto a set to add it')}
      </div>

      {/* Ручка изменения ширины */}
      <div
        onPointerDown={startResize}
        className="group absolute -right-1 top-0 z-20 h-full w-2 cursor-col-resize"
        title={tr('Изменить ширину панели', 'Resize the panel')}
      >
        <div className="mx-auto h-full w-px bg-transparent transition-colors group-hover:bg-sky-400/50" />
      </div>

      {/* Контекстное меню */}
      {contextMenu ? (
        <div
          style={{ left: Math.min(contextMenu.x, window.innerWidth - 196), top: Math.min(contextMenu.y, window.innerHeight - 230) }}
          onMouseDown={(e) => e.stopPropagation()}
          className="fixed z-[300] w-48 rounded-xl border border-white/12 bg-[#111622] p-1 text-xs text-white/85 shadow-[0_16px_40px_rgba(0,0,0,0.65)] backdrop-blur-md"
        >
          {contextMenu.kind === 'empty' ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setContextMenu(null)
                  startCreateFolder(null)
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10"
              >
                <FolderPlus className="h-3.5 w-3.5 text-amber-300" />
                {tr('Новая папка', 'New folder')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setContextMenu(null)
                  if (onCreateEmptyPlaylist) startCreateEmptyPlaylist(null)
                  else onNewPlaylist()
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10"
              >
                <ListMusic className="h-3.5 w-3.5 text-sky-300" />
                {onCreateEmptyPlaylist ? tr('Новый плейлист', 'New playlist') : tr('Создать сет', 'Create set')}
              </button>
            </>
          ) : contextMenu.kind === 'folder' ? (
            (() => {
              const folder = folders.find((f) => f.id === contextMenu.id)
              if (!folder) return null
              return (
                <>
                  {onCreateEmptyPlaylist ? (
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null)
                        startCreateEmptyPlaylist(folder.id)
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10"
                    >
                      <ListMusic className="h-3.5 w-3.5 text-sky-300" />
                      {tr('Новый пустой сет', 'New empty set')}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null)
                      startCreateFolder(folder.id)
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10"
                  >
                    <FolderPlus className="h-3.5 w-3.5 text-amber-300" />
                    {tr('Новая подпапка', 'New subfolder')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null)
                      setEditing({ kind: 'folder', id: folder.id, value: folder.name })
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10"
                  >
                    <Pencil className="h-3.5 w-3.5 text-white/60" />
                    {tr('Переименовать', 'Rename')}
                  </button>
                  {onAnalyzeFolder ? (
                    <button
                      type="button"
                      disabled={isAnalyzing}
                      onClick={() => {
                        setContextMenu(null)
                        onAnalyzeFolder(folder)
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10 disabled:opacity-40"
                    >
                      <Sparkles className="h-3.5 w-3.5 text-indigo-300" />
                      {tr('Анализировать папку', 'Analyze folder')}
                    </button>
                  ) : null}
                  <div className="my-1 h-px bg-white/[0.08]" />
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null)
                      setPendingDelete({ kind: 'folder', folder })
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-red-300 hover:bg-red-500/15"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {tr('Удалить папку', 'Delete folder')}
                  </button>
                </>
              )
            })()
          ) : (
            (() => {
              const pl = playlists.find((p) => p.id === contextMenu.id)
              if (!pl) return null
              return (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null)
                      onOpenPlaylist(pl)
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10"
                  >
                    <ListMusic className="h-3.5 w-3.5 text-sky-300" />
                    {tr('Открыть', 'Open')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null)
                      setEditing({ kind: 'playlist', id: pl.id, value: pl.name })
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10"
                  >
                    <Pencil className="h-3.5 w-3.5 text-white/60" />
                    {tr('Переименовать', 'Rename')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null)
                      void onDuplicatePlaylist(pl)
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10"
                  >
                    <Copy className="h-3.5 w-3.5 text-white/60" />
                    {tr('Дублировать', 'Duplicate')}
                  </button>
                  {onAnalyzePlaylist ? (
                    <button
                      type="button"
                      disabled={isAnalyzing}
                      onClick={() => {
                        setContextMenu(null)
                        onAnalyzePlaylist(pl)
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10 disabled:opacity-40"
                    >
                      <Sparkles className="h-3.5 w-3.5 text-indigo-300" />
                      {tr('Анализировать плейлист', 'Analyze playlist')}
                    </button>
                  ) : null}
                  <div className="my-1 h-px bg-white/[0.08]" />
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null)
                      setPendingDelete({ kind: 'playlist', playlist: pl })
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-red-300 hover:bg-red-500/15"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {tr('Удалить сет', 'Delete set')}
                  </button>
                </>
              )
            })()
          )}
        </div>
      ) : null}

      {/* Модальное окно подтверждения удаления */}
      {pendingDelete ? (
        <div
          className="fixed inset-0 z-[310] grid place-items-center bg-black/75 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
          onMouseDown={() => {
            if (!deletingConfirmed) setPendingDelete(null)
          }}
        >
          <div
            className="w-[min(420px,92vw)] rounded-2xl border border-white/[0.12] bg-[#0d111a]/[0.97] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="text-base font-semibold text-white">
              {pendingDelete.kind === 'playlist'
                ? tr('Удалить сет?', 'Delete the set?')
                : pendingDelete.kind === 'folder'
                  ? tr('Удалить папку?', 'Delete the folder?')
                  : tr('Очистить всю библиотеку?', 'Clear the entire library?')}
            </div>
            <div className="mt-2 text-sm leading-relaxed text-white/65">
              {pendingDelete.kind === 'playlist' ? (
                <>
                  {tr('Сет', 'Set')} <span className="font-medium text-white">«{pendingDelete.playlist.name}»</span>{' '}
                  {tr(`(${pendingDelete.playlist.tracks.length} треков) будет удалён из библиотеки. Аудиофайлы на диске останутся на месте.`, `(${pendingDelete.playlist.tracks.length} tracks) will be removed from the library. Audio files on disk will stay in place.`)}
                </>
              ) : pendingDelete.kind === 'folder' ? (
                <>
                  {tr('Папка', 'Folder')} <span className="font-medium text-white">«{pendingDelete.folder.name}»</span> {tr('будет удалена. Вложенные сеты и подпапки переместятся уровнем выше.', 'will be deleted. Nested sets and subfolders will move up one level.')}
                </>
              ) : (
                <>
                  {tr('Все сеты, папки и база данных анализа треков будут полностью удалены. Аудиофайлы на диске останутся на месте.', 'All sets, folders, and the track analysis database will be permanently deleted. Audio files on disk will stay in place.')}
                </>
              )}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                disabled={deletingConfirmed}
                onClick={() => setPendingDelete(null)}
                className="h-9 rounded-lg border border-white/12 bg-white/[0.04] px-3.5 text-xs font-medium text-white/80 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
              >
                {tr('Отмена', 'Cancel')}
              </button>
              <button
                type="button"
                disabled={deletingConfirmed}
                onClick={() => void confirmDelete()}
                className="h-9 rounded-lg bg-red-600 px-3.5 text-xs font-semibold text-white transition hover:bg-red-500 disabled:opacity-50"
              >
                {deletingConfirmed ? tr('Удаление…', 'Deleting…') : tr('Удалить', 'Delete')}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </aside>
  )
}
