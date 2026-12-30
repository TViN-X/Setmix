import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Library,
  ListMusic,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import { cn } from '../../lib/cn'
import { useI18n } from '../../lib/i18n'
import { matchesWithLayout } from '../search/smart-search'
import type { Playlist, PlaylistFolder, PlaylistGroup } from './playlists'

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
  | { kind: 'group'; id: string; x: number; y: number }
  | { kind: 'playlist'; id: string; x: number; y: number }
  | { kind: 'empty'; x: number; y: number }

type DragPayload =
  | { kind: 'folder'; id: string }
  | { kind: 'playlist'; id: string }

type LibrarySidebarProps = {
  playlists: Playlist[]
  groups?: PlaylistGroup[]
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
  onCreateGroup?: (name: string) => void
  onRenameGroup?: (id: string, name: string) => void
  onDeleteGroup?: (id: string) => Promise<void>
  onCreateFolder: (name: string, parentId: string | null) => Promise<void>
  onRenameFolder: (id: string, name: string) => Promise<void>
  onDeleteFolder: (id: string) => Promise<void>
  onMoveFolder: (folderId: string, targetParentId: string | null) => Promise<void>
  /** Временно разворачивает боковую панель (например, во время тура по функциям). */
  forceExpand?: boolean
}

export function LibrarySidebar({
  playlists,
  groups = [],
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
  onCreateGroup,
  onRenameGroup,
  onDeleteGroup,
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
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})
  const [showFilter, setShowFilter] = useState(false)
  const [filterQuery, setFilterQuery] = useState('')

  const [editing, setEditing] = useState<{ kind: 'folder' | 'group' | 'playlist'; id: string; value: string } | null>(null)
  const [creatingFolderParent, setCreatingFolderParent] = useState<string | null | undefined>(undefined)
  const [newFolderName, setNewFolderName] = useState('')
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')
  const [creatingPlaylistParent, setCreatingPlaylistParent] = useState<string | null | undefined>(undefined)
  const [newPlaylistName, setNewPlaylistName] = useState('')
  const [dragOverTarget, setDragOverTarget] = useState<string | null>(null)
  const [dragGhost, setDragGhost] = useState<{ x: number; y: number; label: string; kind: 'playlist' | 'folder' } | null>(null)
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [pendingDelete, setPendingDelete] = useState<
    | { kind: 'playlist'; playlist: Playlist }
    | { kind: 'group'; group: PlaylistGroup }
    | { kind: 'folder'; folder: PlaylistFolder }
    | null
  >(null)
  const [deletingConfirmed, setDeletingConfirmed] = useState(false)

  const editInputRef = useRef<HTMLInputElement | null>(null)
  const newFolderInputRef = useRef<HTMLInputElement | null>(null)
  const newGroupInputRef = useRef<HTMLInputElement | null>(null)
  const newPlaylistInputRef = useRef<HTMLInputElement | null>(null)
  const filterInputRef = useRef<HTMLInputElement | null>(null)
  const draggingRef = useRef<DragPayload | null>(null)
  const didDragRef = useRef(false)
  const dragOverRef = useRef<string | null>(null)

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
    if (creatingGroup) {
      newGroupInputRef.current?.focus()
    }
  }, [creatingGroup])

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
      } else if (pendingDelete.kind === 'group') {
        await onDeleteGroup?.(pendingDelete.group.id)
      } else if (pendingDelete.kind === 'folder') {
        await onDeleteFolder(pendingDelete.folder.id)
      }
      setPendingDelete(null)
    } finally {
      setDeletingConfirmed(false)
    }
  }, [pendingDelete, deletingConfirmed, onDeletePlaylist, onDeleteGroup, onDeleteFolder])

  useEffect(() => {
    if (showFilter) {
      filterInputRef.current?.focus()
    }
  }, [showFilter])

  // Карты для быстрого рендера дерева
  const normalizedFilter = filterQuery.trim().toLowerCase()
  const visiblePlaylists = useMemo(() => {
    if (!normalizedFilter) return playlists
    return playlists.filter((p) => matchesWithLayout(p.name, normalizedFilter))
  }, [playlists, normalizedFilter])
  const visibleGroups = useMemo(() => {
    if (!normalizedFilter) return groups
    return groups.filter(
      (g) =>
        matchesWithLayout(g.name, normalizedFilter) ||
        playlists.some((p) => p.folderId === g.id && matchesWithLayout(p.name, normalizedFilter)),
    )
  }, [groups, playlists, normalizedFilter])
  const groupIds = useMemo(() => new Set(groups.map((g) => g.id)), [groups])
  const playlistsByGroup = useMemo(() => {
    const map = new Map<string, Playlist[]>()
    for (const p of visiblePlaylists) {
      const key = p.folderId && groupIds.has(p.folderId) ? p.folderId : '__ungrouped__'
      const arr = map.get(key) ?? []
      arr.push(p)
      map.set(key, arr)
    }
    return map
  }, [visiblePlaylists, groupIds])
  const ungroupedPlaylists = playlistsByGroup.get('__ungrouped__') ?? []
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

  const folderTotalTracks = useMemo(() => {
    const totals = new Map<string, number>()
    const visiting = new Set<string>()
    const compute = (id: string): number => {
      if (totals.has(id)) return totals.get(id)!
      if (visiting.has(id)) return 0
      visiting.add(id)
      const folder = folders.find((f) => f.id === id)
      let sum = folder?.tracks?.length ?? 0
      for (const child of foldersByParent.get(id) ?? []) {
        sum += compute(child.id)
      }
      visiting.delete(id)
      totals.set(id, sum)
      return sum
    }
    for (const f of folders) compute(f.id)
    return totals
  }, [folders, foldersByParent])

  const visibleFolderIds = useMemo(() => {
    if (!normalizedFilter) return null
    const kept = new Set<string>()
    const byId = new Map(folders.map((f) => [f.id, f]))
    for (const f of folders) {
      if (matchesWithLayout(f.name, normalizedFilter)) {
        kept.add(f.id)
        let parentId = f.parentId
        const seen = new Set<string>()
        while (parentId && byId.has(parentId) && !seen.has(parentId)) {
          seen.add(parentId)
          kept.add(parentId)
          parentId = byId.get(parentId)?.parentId
        }
      }
    }
    return kept
  }, [folders, normalizedFilter])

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

  const toggleGroup = useCallback((id: string) => {
    setExpandedGroups((prev) => ({ ...prev, [id]: !(prev[id] ?? true) }))
  }, [])

  const isAllExpanded = useMemo(() => {
    const allFoldersExpanded = folders.every((f) => expandedFolders[f.id] ?? true)
    const allGroupsExpanded = groups.every((g) => expandedGroups[g.id] ?? true)
    return rootExpanded && foldersExpanded && (folders.length === 0 || allFoldersExpanded) && (groups.length === 0 || allGroupsExpanded)
  }, [folders, groups, expandedFolders, expandedGroups, rootExpanded, foldersExpanded])

  const toggleExpandAll = useCallback(() => {
    const next = !isAllExpanded
    setRootExpanded(next)
    setFoldersExpanded(next)
    const nextMap: Record<string, boolean> = {}
    for (const f of folders) {
      nextMap[f.id] = next
    }
    setExpandedFolders(nextMap)
    const nextGroupMap: Record<string, boolean> = {}
    for (const g of groups) {
      nextGroupMap[g.id] = next
    }
    setExpandedGroups(nextGroupMap)
  }, [isAllExpanded, folders, groups])

  const startCreateFolder = useCallback((parentId: string | null) => {
    setFoldersExpanded(true)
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

  const startCreateGroup = useCallback(() => {
    setRootExpanded(true)
    setNewGroupName('')
    setCreatingGroup(true)
  }, [])

  const submitCreateGroup = useCallback(() => {
    if (!creatingGroup) return
    const name = newGroupName.trim()
    setCreatingGroup(false)
    setNewGroupName('')
    if (!name || !onCreateGroup) return
    onCreateGroup(name)
  }, [creatingGroup, newGroupName, onCreateGroup])

  const startCreateEmptyPlaylist = useCallback((parentId: string | null) => {
    setRootExpanded(true)
    if (parentId) {
      setExpandedGroups((prev) => ({ ...prev, [parentId]: true }))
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
    } else if (current.kind === 'group') {
      onRenameGroup?.(current.id, clean)
    } else {
      const pl = playlists.find((p) => p.id === current.id)
      if (pl && pl.name !== clean) {
        await onRenamePlaylist(pl, clean)
      }
    }
  }, [editing, onRenameFolder, onRenameGroup, onRenamePlaylist, playlists])

  const startTreeDrag = useCallback(
    (e: React.PointerEvent, payload: DragPayload, label: string) => {
      if (e.button !== 0 || busy) return
      const targetEl = e.target as HTMLElement | null
      if (targetEl?.closest('button, input')) return

      const startX = e.clientX
      const startY = e.clientY
      let active = false
      didDragRef.current = false
      dragOverRef.current = null

      const resolveDrop = (clientX: number, clientY: number): { targetKey: string | null; targetId: string | null } => {
        const el = document.elementFromPoint(clientX, clientY) as HTMLElement | null
        if (!el) return { targetKey: null, targetId: null }

        if (payload.kind === 'playlist') {
          const groupEl = el.closest('[data-group-drop-id]') as HTMLElement | null
          const gid = groupEl?.dataset.groupDropId ?? null
          if (gid) return { targetKey: `group:${gid}`, targetId: gid }
          const rootEl = el.closest('[data-playlist-root-drop="true"]')
          if (rootEl) return { targetKey: '__ungrouped__', targetId: null }
          return { targetKey: null, targetId: null }
        }

        const folderEl = el.closest('[data-folder-drop-id]') as HTMLElement | null
        const fid = folderEl?.dataset.folderDropId ?? null
        if (fid && fid !== payload.id) return { targetKey: fid, targetId: fid }
        const folderRootEl = el.closest('[data-folder-root-drop="true"]')
        if (folderRootEl) return { targetKey: '__root__', targetId: null }
        return { targetKey: null, targetId: null }
      }

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX
        const dy = ev.clientY - startY
        if (!active) {
          if (Math.hypot(dx, dy) < 6) return
          active = true
          didDragRef.current = true
          draggingRef.current = payload
        }
        const { targetKey } = resolveDrop(ev.clientX, ev.clientY)
        if (targetKey !== dragOverRef.current) {
          dragOverRef.current = targetKey
          setDragOverTarget(targetKey)
        }
        setDragGhost({ x: ev.clientX, y: ev.clientY, label, kind: payload.kind })
      }

      const onUp = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        const wasActive = active
        draggingRef.current = null
        dragOverRef.current = null
        setDragOverTarget(null)
        setDragGhost(null)
        if (!wasActive) return

        const { targetKey, targetId } = resolveDrop(ev.clientX, ev.clientY)
        if (!targetKey) return
        if (payload.kind === 'playlist') {
          void onMovePlaylistToFolder(payload.id, targetId)
        } else {
          void onMoveFolder(payload.id, targetId)
        }
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    },
    [busy, onMoveFolder, onMovePlaylistToFolder],
  )

  const renderPlaylistRow = (playlist: Playlist, depth: number) => {
    const isActive = activePlaylistId === playlist.id
    const isTrackDropTarget = trackDragOverPlaylistId === playlist.id || osDragOverPlaylistId === playlist.id
    const isEditing = editing?.kind === 'playlist' && editing.id === playlist.id

    return (
      <div
        key={playlist.id}
        data-playlist-drop-id={playlist.id}
        onPointerDown={(e) => {
          if (isEditing) return
          startTreeDrag(e, { kind: 'playlist', id: playlist.id }, playlist.name)
        }}
        onClick={() => {
          if (didDragRef.current) {
            didDragRef.current = false
            return
          }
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

  const renderNewGroupInput = () => {
    if (!creatingGroup) return null
    return (
      <div className="flex h-8 items-center gap-1.5 px-2">
        <Folder className="h-3.5 w-3.5 shrink-0 text-sky-300/80" />
        <input
          ref={newGroupInputRef}
          value={newGroupName}
          placeholder={tr('Название группы…', 'Group name…')}
          onChange={(e) => setNewGroupName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submitCreateGroup()
            if (e.key === 'Escape') {
              setCreatingGroup(false)
              setNewGroupName('')
            }
          }}
          onBlur={() => submitCreateGroup()}
          className="h-6 min-w-0 flex-1 rounded border border-sky-400/60 bg-black/60 px-1.5 text-[12px] text-white outline-none placeholder:text-white/30"
        />
      </div>
    )
  }

  const renderGroupBranch = (group: PlaylistGroup) => {
    const isExpanded = expandedGroups[group.id] ?? true
    const groupPlaylists = playlistsByGroup.get(group.id) ?? []
    const isEditing = editing?.kind === 'group' && editing.id === group.id
    const isDropOver = dragOverTarget === `group:${group.id}`

    return (
      <div key={group.id} data-group-drop-id={group.id} className="space-y-0.5">
        <div
          onClick={() => {
            if (!isEditing) toggleGroup(group.id)
          }}
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
            setContextMenu({ kind: 'group', id: group.id, x: e.clientX, y: e.clientY })
          }}
          className={cn(
            'group flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-[12px] transition-all duration-150',
            isDropOver
              ? 'bg-sky-500/20 text-white ring-1 ring-sky-400/70'
              : 'text-white/80 hover:bg-white/[0.06] hover:text-white',
          )}
          title={group.name}
        >
          <span className="grid h-4 w-4 shrink-0 place-items-center text-white/45">
            {isExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </span>
          {isExpanded ? (
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-sky-300/90" />
          ) : (
            <Folder className="h-3.5 w-3.5 shrink-0 text-sky-300/75" />
          )}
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
              <span className="min-w-0 flex-1 truncate font-medium">{group.name}</span>
              <span className="shrink-0 rounded-full bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-white/50 tabular-nums group-hover:hidden">
                {groupPlaylists.length}
              </span>
              <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    if (onCreateEmptyPlaylist) startCreateEmptyPlaylist(group.id)
                    else onNewPlaylist()
                  }}
                  className="grid h-6 w-6 place-items-center rounded-md text-white/50 transition hover:bg-white/10 hover:text-white"
                  title={tr('Новый плейлист в группе', 'New playlist in group')}
                >
                  <Plus className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    setEditing({ kind: 'group', id: group.id, value: group.name })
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
                    setPendingDelete({ kind: 'group', group })
                  }}
                  className="grid h-6 w-6 place-items-center rounded-md text-white/50 transition hover:bg-red-500/20 hover:text-red-300"
                  title={tr('Удалить группу', 'Delete group')}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            </>
          )}
        </div>

        {isExpanded || normalizedFilter ? (
          <div className="ml-4 mt-0.5 space-y-0.5 border-l border-white/[0.08] pl-1.5">
            {renderNewPlaylistInput(group.id, 1)}
            {groupPlaylists.map((p) => renderPlaylistRow(p, 0))}
            {groupPlaylists.length === 0 && creatingPlaylistParent !== group.id ? (
              <div className="py-1 pl-2 text-[10px] text-white/30">
                {tr('Перетащите плейлист сюда', 'Drop a playlist here')}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  const renderFolderBranch = (folder: PlaylistFolder, depth: number) => {
    if (visibleFolderIds && !visibleFolderIds.has(folder.id)) return null
    const isExpanded = Boolean(normalizedFilter) || (expandedFolders[folder.id] ?? true)
    const childFolders = (foldersByParent.get(folder.id) ?? []).filter(
      (cf) => !visibleFolderIds || visibleFolderIds.has(cf.id),
    )
    const hasChildren = childFolders.length > 0
    const directCount = folder.tracks?.length ?? 0
    const totalCount = folderTotalTracks.get(folder.id) ?? directCount
    const displayCount = directCount > 0 ? directCount : totalCount
    const isEditing = editing?.kind === 'folder' && editing.id === folder.id
    const isDropOver = dragOverTarget === folder.id || osDragOverFolderId === folder.id
    const isSelected = selectedFolderId === folder.id

    return (
      <div key={folder.id}>
        <div
          data-folder-drop-id={folder.id}
          onPointerDown={(e) => {
            if (isEditing) return
            startTreeDrag(e, { kind: 'folder', id: folder.id }, folder.name)
          }}
          onClick={() => {
            if (didDragRef.current) {
              didDragRef.current = false
              return
            }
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
              <span
                className={cn(
                  'shrink-0 rounded-full bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] tabular-nums group-hover:hidden',
                  directCount === 0 && totalCount > 0 ? 'text-white/35' : 'text-white/50',
                )}
                title={
                  totalCount > directCount
                    ? tr(`В папке: ${directCount}, всего с подпапками: ${totalCount}`, `In folder: ${directCount}, total with subfolders: ${totalCount}`)
                    : undefined
                }
              >
                {displayCount}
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
            onClick={() => {
              setShowFilter((v) => {
                if (v) setFilterQuery('')
                return !v
              })
            }}
            className={cn(
              'grid h-7 w-7 place-items-center rounded-lg transition',
              showFilter || filterQuery
                ? 'bg-sky-500/20 text-sky-200'
                : 'text-white/55 hover:bg-white/10 hover:text-white',
            )}
            title={tr('Фильтр по дереву', 'Filter library tree')}
            aria-label={tr('Фильтр по дереву', 'Filter library tree')}
          >
            <Search className="h-3.5 w-3.5" />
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

      {showFilter ? (
        <div className="shrink-0 border-b border-white/[0.06] px-2.5 py-1.5">
          <div className="flex h-8 items-center gap-1.5 rounded-lg border border-white/[0.1] bg-black/35 px-2 focus-within:border-sky-400/50">
            <Search className="h-3.5 w-3.5 shrink-0 text-white/40" />
            <input
              ref={filterInputRef}
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setFilterQuery('')
                  setShowFilter(false)
                }
              }}
              placeholder={tr('Фильтр папок и сетов…', 'Filter folders & sets…')}
              className="min-w-0 flex-1 bg-transparent text-xs text-white outline-none placeholder:text-white/35"
            />
            {filterQuery ? (
              <button
                type="button"
                onClick={() => setFilterQuery('')}
                className="grid h-5 w-5 shrink-0 place-items-center rounded text-white/45 hover:bg-white/10 hover:text-white"
                aria-label={tr('Очистить фильтр', 'Clear filter')}
              >
                <X className="h-3 w-3" />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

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
        className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2.5 py-2.5"
        onContextMenu={(e) => {
          e.preventDefault()
          setContextMenu({ kind: 'empty', x: e.clientX, y: e.clientY })
        }}
      >
        {/* Категория «Плейлисты» */}
        <section
          data-playlist-root-drop="true"
          className={cn(
            'rounded-xl transition-all duration-150',
            dragOverTarget === '__ungrouped__' && 'ring-1 ring-dashed ring-sky-400/70 bg-sky-500/[0.04]',
          )}
        >
          <div className="mb-1.5 flex h-8 items-center justify-between gap-2 rounded-xl border border-sky-400/20 bg-gradient-to-r from-sky-500/[0.12] to-indigo-500/[0.05] px-2.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]">
            <button
              type="button"
              onClick={() => setRootExpanded((v) => !v)}
              className="flex min-w-0 items-center gap-1.5 text-[10px] font-bold uppercase tracking-[0.1em] text-sky-200/95 transition hover:text-white"
            >
              {rootExpanded ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-sky-300/80" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-sky-300/80" />
              )}
              <ListMusic className="h-3.5 w-3.5 shrink-0 text-sky-300" />
              <span className="truncate">{tr('Плейлисты', 'Playlists')}</span>
              <span className="rounded-full bg-sky-500/20 px-1.5 py-px font-mono text-[9px] font-semibold text-sky-100/85 tabular-nums">
                {playlists.length}
              </span>
            </button>
            <div className="flex shrink-0 items-center gap-0.5">
              {onCreateGroup ? (
                <button
                  type="button"
                  onClick={startCreateGroup}
                  className="grid h-6 w-6 place-items-center rounded-md text-sky-200/70 transition hover:bg-sky-400/20 hover:text-white"
                  title={tr('Новая группа плейлистов', 'New playlist group')}
                  aria-label={tr('Новая группа плейлистов', 'New playlist group')}
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                </button>
              ) : null}
              <button
                type="button"
                data-tour="create-playlist"
                onClick={() => (onCreateEmptyPlaylist ? startCreateEmptyPlaylist(null) : onNewPlaylist())}
                className="grid h-6 w-6 place-items-center rounded-md text-sky-200/70 transition hover:bg-sky-400/20 hover:text-white"
                title={tr('Новый плейлист', 'New playlist')}
                aria-label={tr('Новый плейлист', 'New playlist')}
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {rootExpanded ? (
            <div className="space-y-1 px-0.5">
              {renderNewGroupInput()}
              {renderNewPlaylistInput(null, 0)}
              {visibleGroups.map((g) => renderGroupBranch(g))}
              {ungroupedPlaylists.map((p) => renderPlaylistRow(p, 0))}
              {visibleGroups.length === 0 &&
              ungroupedPlaylists.length === 0 &&
              !creatingGroup &&
              creatingPlaylistParent === undefined ? (
                <div className="rounded-xl border border-dashed border-white/[0.09] bg-white/[0.015] px-3 py-2.5 text-center text-[11px] text-white/35">
                  {normalizedFilter
                    ? tr('Ничего не найдено', 'Nothing found')
                    : tr('Нет сохранённых плейлистов', 'No saved playlists')}
                </div>
              ) : null}
            </div>
          ) : null}
        </section>

        <div className="h-px bg-white/[0.07]" />

        {/* Категория «Папки» */}
        <section
          data-folder-root-drop="true"
          className={cn(
            'rounded-xl transition-all duration-150',
            dragOverTarget === '__root__' && 'ring-1 ring-dashed ring-amber-400/70 bg-amber-500/[0.04]',
          )}
        >
          <div className="mb-1.5 flex h-8 items-center justify-between gap-2 rounded-xl border border-amber-400/20 bg-gradient-to-r from-amber-500/[0.12] to-orange-500/[0.04] px-2.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]">
            <button
              type="button"
              onClick={() => setFoldersExpanded((v) => !v)}
              className="flex min-w-0 items-center gap-1.5 text-[10px] font-bold uppercase tracking-[0.1em] text-amber-200/95 transition hover:text-white"
            >
              {foldersExpanded ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-amber-300/80" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-amber-300/80" />
              )}
              <Folder className="h-3.5 w-3.5 shrink-0 text-amber-300" />
              <span className="truncate">{tr('Папки', 'Folders')}</span>
              <span className="rounded-full bg-amber-500/20 px-1.5 py-px font-mono text-[9px] font-semibold text-amber-100/85 tabular-nums">
                {folders.length}
              </span>
            </button>
            <button
              type="button"
              data-tour="create-folder"
              onClick={() => startCreateFolder(null)}
              className="grid h-6 w-6 place-items-center rounded-md text-amber-200/70 transition hover:bg-amber-400/20 hover:text-white"
              title={tr('Новая папка', 'New folder')}
              aria-label={tr('Новая папка', 'New folder')}
            >
              <FolderPlus className="h-3.5 w-3.5" />
            </button>
          </div>

          {foldersExpanded ? (
            <div className="space-y-1 px-0.5">
              {renderNewFolderInput(null, 0)}
              {rootFolders.map((f) => renderFolderBranch(f, 0))}
              {rootFolders.length === 0 && creatingFolderParent === undefined ? (
                <div className="rounded-xl border border-dashed border-white/[0.09] bg-white/[0.015] px-3 py-2.5 text-center text-[11px] text-white/35">
                  {tr('Перетащите папку с ПК', 'Drop a folder from PC')}
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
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

      {/* Плавающий индикатор перетаскивания */}
      {dragGhost ? (
        <div
          style={{ left: dragGhost.x + 14, top: dragGhost.y + 10 }}
          className="pointer-events-none fixed z-[400] flex max-w-[220px] items-center gap-2 rounded-xl border border-sky-400/40 bg-[#0d1424]/95 px-2.5 py-1.5 text-xs font-medium text-white shadow-[0_12px_32px_rgba(0,0,0,0.65)] backdrop-blur-md"
        >
          {dragGhost.kind === 'playlist' ? (
            <ListMusic className="h-3.5 w-3.5 shrink-0 text-sky-300" />
          ) : (
            <Folder className="h-3.5 w-3.5 shrink-0 text-amber-300" />
          )}
          <span className="truncate">{dragGhost.label}</span>
        </div>
      ) : null}

      {/* Контекстное меню */}
      {contextMenu ? (
        <div
          style={{ left: Math.min(contextMenu.x, window.innerWidth - 196), top: Math.min(contextMenu.y, window.innerHeight - 230) }}
          onMouseDown={(e) => e.stopPropagation()}
          className="fixed z-[300] w-48 rounded-xl border border-white/12 bg-[#111622] p-1 text-xs text-white/85 shadow-[0_16px_40px_rgba(0,0,0,0.65)] backdrop-blur-md"
        >
          {contextMenu.kind === 'empty' ? (
            <>
              {onCreateGroup ? (
                <button
                  type="button"
                  onClick={() => {
                    setContextMenu(null)
                    startCreateGroup()
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10"
                >
                  <FolderPlus className="h-3.5 w-3.5 text-sky-300" />
                  {tr('Новая группа плейлистов', 'New playlist group')}
                </button>
              ) : null}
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
              <div className="my-1 h-px bg-white/[0.08]" />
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
            </>
          ) : contextMenu.kind === 'group' ? (
            (() => {
              const group = groups.find((g) => g.id === contextMenu.id)
              if (!group) return null
              return (
                <>
                  {onCreateEmptyPlaylist ? (
                    <button
                      type="button"
                      onClick={() => {
                        setContextMenu(null)
                        startCreateEmptyPlaylist(group.id)
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10"
                    >
                      <ListMusic className="h-3.5 w-3.5 text-sky-300" />
                      {tr('Новый плейлист', 'New playlist')}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null)
                      setEditing({ kind: 'group', id: group.id, value: group.name })
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10"
                  >
                    <Pencil className="h-3.5 w-3.5 text-white/60" />
                    {tr('Переименовать', 'Rename')}
                  </button>
                  <div className="my-1 h-px bg-white/[0.08]" />
                  <button
                    type="button"
                    onClick={() => {
                      setContextMenu(null)
                      setPendingDelete({ kind: 'group', group })
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-red-300 hover:bg-red-500/15"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {tr('Удалить группу', 'Delete group')}
                  </button>
                </>
              )
            })()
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
                  {groups.length > 0 ? (
                    <>
                      <div className="my-1 h-px bg-white/[0.08]" />
                      <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-white/40">
                        {tr('Переместить в группу', 'Move to group')}
                      </div>
                      {pl.folderId && groupIds.has(pl.folderId) ? (
                        <button
                          type="button"
                          onClick={() => {
                            setContextMenu(null)
                            void onMovePlaylistToFolder(pl.id, null)
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-white/75 hover:bg-white/10"
                        >
                          <FolderInput className="h-3.5 w-3.5 text-white/45" />
                          {tr('Без группы', 'No group')}
                        </button>
                      ) : null}
                      {groups
                        .filter((g) => g.id !== pl.folderId)
                        .map((g) => (
                          <button
                            key={g.id}
                            type="button"
                            onClick={() => {
                              setContextMenu(null)
                              void onMovePlaylistToFolder(pl.id, g.id)
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-white/80 hover:bg-white/10"
                          >
                            <Folder className="h-3.5 w-3.5 text-sky-300/80" />
                            <span className="truncate">{g.name}</span>
                          </button>
                        ))}
                    </>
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
                : pendingDelete.kind === 'group'
                  ? tr('Удалить группу?', 'Delete the group?')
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
              ) : pendingDelete.kind === 'group' ? (
                <>
                  {tr('Группа', 'Group')} <span className="font-medium text-white">«{pendingDelete.group.name}»</span>{' '}
                  {tr('будет удалена. Все плейлисты внутри останутся в разделе «Плейлисты» без группы.', 'will be deleted. All playlists inside will remain ungrouped under Playlists.')}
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
