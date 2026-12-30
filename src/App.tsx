import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { CheckCircle2, Coffee, Download, ExternalLink, FileAudio, FolderSearch, Keyboard, RefreshCw, Settings, X } from 'lucide-react'
import { SettingsModal } from './features/app/components/SettingsModal'
import { ShortcutsModal } from './features/app/components/ShortcutsModal'
import { SupportModal } from './features/app/components/SupportModal'
import { Button } from './components/ui/button'
import { AppSelect } from './components/ui/select'
import { AppProgress } from './components/ui/progress'
import { AnalysisStatusBar } from './features/app/components/AnalysisStatusBar'
import { BpmRangeSelector } from './features/app/components/BpmRangeSelector'
import { ExportDialog } from './features/app/components/ExportDialog'
import { TagEditorModal } from './features/app/components/TagEditorModal'
import { BeatGridEditorModal } from './features/app/components/BeatGridEditorModal'
import { PlayerIsland } from './features/player/PlayerIsland'
import { TrackContextMenu } from './features/table/TrackContextMenu'
import { TrackTable } from './features/table/TrackTable'
import { LibrarySidebar } from './features/playlists/LibrarySidebar'
import { orderJobsByCamelot } from './features/set/camelot-order'
import { SmartSearchBar } from './features/search/SmartSearchBar'
import type { SearchTrackItem } from './features/search/smart-search'
import { matchesWithLayout } from './features/search/smart-search'
import {
  buildSet,
  evaluateSetTransitions,
  type SetBuildOptions,
  type SetEvaluation,
  type SetVariant,
} from './lib/tauri-set-builder'
import { cn } from './lib/cn'
import { formatDuration } from './lib/format'
import { useI18n } from './lib/i18n'
import { basename } from './lib/path'
import {
  APP_VERSION,
  GITHUB_RELEASES_URL,
  cancelUpdateDownload,
  checkGithubUpdate,
  downloadAndOpenUpdate,
  listenUpdateProgress,
  openExternalUrl,
  type UpdateInfo,
} from './lib/tauri-updater'
import { pickAudioFiles, pickOutputFolder } from './lib/tauri-dialog'
import { getFileInfos, scanDroppedPaths, type DroppedFolderNode, type DroppedScanResult } from './lib/tauri-files'
import { getFallbackTagsForPath, getFileTags, setFileTags } from './lib/tauri-tags'
import { WindowMaximizeIcon, WindowMinimizeIcon, WindowRestoreIcon } from './features/app/components/WindowIcons'
import { OUTPUT_FORMATS, QUALITY_BY_FORMAT, STATIC_GENRES, qualityLabel } from './features/app/constants'
import { createJobId, maxQualityForFormat } from './features/app/helpers'
import type { Job, TaskContextMenuState } from './features/app/types'
import { usePlayer } from './features/app/hooks/usePlayer'
import { useWindowControls } from './features/app/hooks/useWindowControls'
import { useConversionQueue } from './features/app/hooks/useConversionQueue'
import { useTagEditor } from './features/app/hooks/useTagEditor'
import { isJobAnalyzed, isTrackFullyAnalyzed, useAudioAnalysis } from './features/app/hooks/useAudioAnalysis'
import { getTrackAnalysis } from './lib/tauri-track-analysis'
import { useTrackCovers } from './features/app/hooks/useTrackCovers'
import { useTrackWaves } from './features/app/hooks/useTrackWaves'
import { PlaylistLibraryModal } from './features/playlists/PlaylistLibraryModal'
import {
  OnboardingTour,
  readOnboardingState,
  writeOnboardingState,
  type OnboardingPhase,
  type OnboardingState,
} from './features/onboarding/OnboardingTour'
import { PlaylistNameDialog } from './features/playlists/PlaylistNameDialog'
import { usePlaylists } from './features/playlists/usePlaylists'
import {
  grantPlaylistAssets,
  jobFromPlaylistTrack,
  playlistNameError,
  playlistTrackFromJob,
  readPlaylistGroups,
  resolvePlaylistTracks,
  samePlaylistSnapshot,
  savePlaylistFolders,
  suggestPlaylistName,
  writePlaylistGroups,
  type Playlist,
  type PlaylistFolder,
  type PlaylistGroup,
  type PlaylistTrack,
} from './features/playlists/playlists'

function App() {
  const { locale, tr } = useI18n()
  const [jobs, setJobs] = useState<Job[]>([])
  const [outputFormat, setOutputFormat] = useState<string>('mp3')
  const [quality, setQuality] = useState<string>(() => maxQualityForFormat('mp3'))
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null)
  const [checkedJobIds, setCheckedJobIds] = useState<string[]>([])
  const [osDragTarget, setOsDragTarget] = useState<'none' | 'table' | 'sidebar'>('none')
  const [osDragFolderId, setOsDragFolderId] = useState<string | null>(null)
  const [osDragPlaylistId, setOsDragPlaylistId] = useState<string | null>(null)
  const [isCollectingFileInfo, setIsCollectingFileInfo] = useState(false)
  const [taskContextMenu, setTaskContextMenu] = useState<TaskContextMenuState | null>(null)

  const [convertDialogOpen, setConvertDialogOpen] = useState(false)
  const [convertDialogFormat, setConvertDialogFormat] = useState(outputFormat)
  const [convertDialogQuality, setConvertDialogQuality] = useState(quality)
  const [convertDialogOutputDir, setConvertDialogOutputDir] = useState<string | null>(null)
  const [convertDialogReplaceInTable, setConvertDialogReplaceInTable] = useState(true)

  const [exportSetDialogOpen, setExportSetDialogOpen] = useState(false)

  // Автообновление с GitHub Releases
  const [updateModalOpen, setUpdateModalOpen] = useState(false)
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null)
  const [updateChecking, setUpdateChecking] = useState(false)
  const [updateError, setUpdateError] = useState<string | null>(null)
  const [updateDownloading, setUpdateDownloading] = useState(false)
  const [updateProgress, setUpdateProgress] = useState<{ downloaded: number; total: number | null; percent: number } | null>(null)
  const [updateDownloadedPath, setUpdateDownloadedPath] = useState<string | null>(null)

  const handleCheckUpdate = useCallback(async (silent = false) => {
    setUpdateChecking(true)
    if (!silent) setUpdateError(null)
    try {
      const info = await checkGithubUpdate()
      setUpdateInfo(info)
      setUpdateError(null)
    } catch (e) {
      if (!silent) setUpdateError(e instanceof Error ? e.message : String(e))
    } finally {
      setUpdateChecking(false)
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void handleCheckUpdate(true)
    }, 2500)
    return () => window.clearTimeout(timer)
  }, [handleCheckUpdate])

  useEffect(() => {
    if (!updateDownloading) return
    let unlisten: (() => void) | null = null
    void listenUpdateProgress((ev) => setUpdateProgress(ev)).then((fn) => {
      unlisten = fn
    })
    return () => {
      if (unlisten) unlisten()
    }
  }, [updateDownloading])

  const updateCancelSeqRef = useRef(0)
  const handleCancelUpdateDownload = useCallback(() => {
    updateCancelSeqRef.current += 1
    void cancelUpdateDownload().catch(() => {})
    setUpdateDownloading(false)
    setUpdateProgress(null)
    setUpdateError(tr('Загрузка обновления отменена', 'Update download cancelled'))
  }, [tr])

  const handleDownloadUpdate = useCallback(async () => {
    if (!updateInfo?.downloadUrl || !updateInfo.assetName || updateDownloading) return
    const seq = ++updateCancelSeqRef.current
    setUpdateDownloading(true)
    setUpdateError(null)
    setUpdateDownloadedPath(null)
    setUpdateProgress({ downloaded: 0, total: updateInfo.assetSize, percent: 0 })
    try {
      const path = await downloadAndOpenUpdate(updateInfo.downloadUrl, updateInfo.assetName)
      if (seq !== updateCancelSeqRef.current) return
      setUpdateDownloadedPath(path)
    } catch (e) {
      if (seq !== updateCancelSeqRef.current) return
      setUpdateError(e instanceof Error ? e.message : String(e))
    } finally {
      if (seq === updateCancelSeqRef.current) {
        setUpdateDownloading(false)
      }
    }
  }, [updateInfo, updateDownloading])

  // Библиотека сохранённых сетов (плейлистов) и состояние активного сета.
  const playlistsStore = usePlaylists()
  const {
    playlists,
    folders,
    loading: playlistsLoading,
    error: playlistsError,
    creating: playlistCreating,
    savingId: playlistSavingId,
    deletingId: playlistDeletingId,
    refresh: refreshPlaylists,
    saveNew: saveNewPlaylist,
    saveExisting: saveExistingPlaylist,
    rename: renamePlaylist,
    remove: removePlaylist,
    duplicate: duplicatePlaylist,
    movePlaylistToFolder,
    appendTracksToPlaylist,
    createFolder,
    updateFolderTracks,
    appendTracksToFolder,
    renameFolder,
    deleteFolder,
    moveFolder,
    clearLibrary,
  } = playlistsStore
  const [trackDragOverPlaylistId, setTrackDragOverPlaylistId] = useState<string | null>(null)
  const [newTracksAnalyzePrompt, setNewTracksAnalyzePrompt] = useState<{ jobIds: string[]; count: number } | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [supportOpen, setSupportOpen] = useState(false)
  const [onboardingState, setOnboardingState] = useState<OnboardingState>(() => readOnboardingState())
  const [onboardingPhase, setOnboardingPhase] = useState<OnboardingPhase | null>(null)
  const completeOnboardingPhase = useCallback((phase: OnboardingPhase) => {
    setOnboardingState((prev) => {
      const next: OnboardingState =
        phase === 'welcome' ? { ...prev, phase1Done: true } : { ...prev, phase2Done: true }
      writeOnboardingState(next)
      return next
    })
    setOnboardingPhase(null)
  }, [])
  const restartOnboardingTour = useCallback(() => {
    const next: OnboardingState = { phase1Done: false, phase2Done: false }
    writeOnboardingState(next)
    setOnboardingState(next)
    setOnboardingPhase('welcome')
  }, [])
  const [analyzeScope, setAnalyzeScope] = useState<
    | { kind: 'all' }
    | { kind: 'playlist'; playlist: Playlist }
    | { kind: 'folder'; folder: PlaylistFolder }
    | null
  >(null)
  const [analyzeScopeManual, setAnalyzeScopeManual] = useState<{ checked: boolean; manualCount: number; loading: boolean }>({
    checked: false,
    manualCount: 0,
    loading: false,
  })
  const [analyzeScopeIncludeSubfolders, setAnalyzeScopeIncludeSubfolders] = useState(false)
  const analyzeScopeRef = useRef(analyzeScope)
  analyzeScopeRef.current = analyzeScope
  const analyzeScopeTokenRef = useRef(0)

  useEffect(() => {
    setAnalyzeScopeIncludeSubfolders(false)
  }, [analyzeScope])

  // Подсчёт треков с ручной разметкой в выбранной области анализа (папка/плейлист/вся библиотека).
  useEffect(() => {
    const scope = analyzeScope
    const token = ++analyzeScopeTokenRef.current
    setAnalyzeScopeManual((prev) => ({ checked: prev.checked && scope != null, manualCount: 0, loading: scope != null }))
    if (!scope) return
    let cancelled = false
    void (async () => {
      const paths = new Set<string>()
      const addPath = (p: string | null | undefined) => {
        if (p) paths.add(p.replace(/\\/g, '/').toLowerCase())
      }
      if (scope.kind === 'playlist') {
        for (const t of scope.playlist.tracks) addPath(t.inputPath)
      } else if (scope.kind === 'folder') {
        if (analyzeScopeIncludeSubfolders) {
          const ids = new Set<string>([scope.folder.id])
          let added = true
          while (added) {
            added = false
            for (const f of folders) {
              if (f.parentId && ids.has(f.parentId) && !ids.has(f.id)) {
                ids.add(f.id)
                added = true
              }
            }
          }
          for (const f of folders) {
            if (ids.has(f.id)) for (const t of f.tracks ?? []) addPath(t.inputPath)
          }
        } else {
          for (const t of scope.folder.tracks ?? []) addPath(t.inputPath)
        }
      } else {
        for (const pl of playlists) for (const t of pl.tracks) addPath(t.inputPath)
        for (const f of folders) for (const t of f.tracks ?? []) addPath(t.inputPath)
        for (const j of jobs) addPath(j.inputPath)
      }
      const list = Array.from(paths)
      let manual = 0
      for (let i = 0; i < list.length; i += 16) {
        const chunk = list.slice(i, i + 16)
        const res = await Promise.all(chunk.map((p) => getTrackAnalysis(p).catch(() => null)))
        manual += res.filter((a) => a?.manualEdited).length
        if (cancelled || token !== analyzeScopeTokenRef.current) return
        // Отдаём управление UI между пачками IPC, чтобы окно не подвисало.
        await new Promise((r) => window.setTimeout(r, 0))
      }
      if (cancelled || token !== analyzeScopeTokenRef.current) return
      setAnalyzeScopeManual((prev) => ({ ...prev, manualCount: manual, loading: false }))
    })()
    return () => {
      cancelled = true
    }
  }, [analyzeScope, analyzeScopeIncludeSubfolders, playlists, folders, jobs])
  const [bulkGenreJobs, setBulkGenreJobs] = useState<Job[] | null>(null)
  const [bulkGenreValue, setBulkGenreValue] = useState('')
  const [bulkGenreSaving, setBulkGenreSaving] = useState(false)
  const [bulkGenreProgress, setBulkGenreProgress] = useState<{ current: number; total: number } | null>(null)
  const [bulkGenreDropdownOpen, setBulkGenreDropdownOpen] = useState(false)
  const [pendingTrackRemove, setPendingTrackRemove] = useState<
    | { kind: 'single'; jobId: string; label: string }
    | { kind: 'batch'; selectedIds: Set<string>; removeAll: boolean; count: number }
    | null
  >(null)

  useEffect(() => {
    if (!pendingTrackRemove) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPendingTrackRemove(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pendingTrackRemove])
  const [activePlaylistId, setActivePlaylistId] = useState<string | null>(null)
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null)
  const [relinkTargets, setRelinkTargets] = useState<Job[] | null>(null)
  const [relinkBusy, setRelinkBusy] = useState(false)
  const pendingScrollPathRef = useRef<string | null>(null)
  useEffect(() => {
    const targetKey = pendingScrollPathRef.current
    if (!targetKey) return
    const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase()
    const match = jobs.find((j) => norm(j.inputPath) === targetKey)
    if (!match) return
    pendingScrollPathRef.current = null
    setSelectedJobId(match.jobId)
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const el = document.querySelector(`tr[data-job-id="${match.jobId}"]`) as HTMLElement | null
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
    })
  }, [jobs, setSelectedJobId])
  const [playlistGroups, setPlaylistGroups] = useState<PlaylistGroup[]>(() => readPlaylistGroups())
  const createPlaylistGroup = useCallback((name: string) => {
    const clean = name.trim()
    if (!clean) return
    const nextGroup: PlaylistGroup = {
      id: crypto.randomUUID(),
      name: clean,
      createdAt: Date.now(),
    }
    setPlaylistGroups((prev) => {
      const next = [...prev, nextGroup].sort((a, b) => a.name.localeCompare(b.name, 'ru'))
      writePlaylistGroups(next)
      return next
    })
  }, [])
  const renamePlaylistGroup = useCallback((id: string, name: string) => {
    const clean = name.trim()
    if (!clean) return
    setPlaylistGroups((prev) => {
      const next = prev
        .map((g) => (g.id === id ? { ...g, name: clean } : g))
        .sort((a, b) => a.name.localeCompare(b.name, 'ru'))
      writePlaylistGroups(next)
      return next
    })
  }, [])
  const deletePlaylistGroup = useCallback(
    async (id: string) => {
      setPlaylistGroups((prev) => {
        const next = prev.filter((g) => g.id !== id)
        writePlaylistGroups(next)
        return next
      })
      const affected = playlists.filter((p) => p.folderId === id)
      for (const pl of affected) {
        try {
          await movePlaylistToFolder(pl.id, null)
        } catch {
          /* ignore */
        }
      }
    },
    [playlists, movePlaylistToFolder],
  )
  const [draftJobs, setDraftJobs] = useState<Job[]>([])
  const [playlistNameTargetJobs, setPlaylistNameTargetJobs] = useState<Job[] | null>(null)
  // Снимок треков, от которого считается «есть несохранённые изменения».
  const [activePlaylistBaseline, setActivePlaylistBaseline] = useState<PlaylistTrack[] | null>(null)
  const [playlistLibraryOpen, setPlaylistLibraryOpen] = useState(false)
  const [playlistNameDialogOpen, setPlaylistNameDialogOpen] = useState(false)
  const [beatGridJobId, setBeatGridJobId] = useState<string | null>(null)
  const [beatGridHandoff, setBeatGridHandoff] = useState<{ timeMs: number; playing: boolean }>({ timeMs: 0, playing: false })
  const [newPlaylistInitialName, setNewPlaylistInitialName] = useState('')
  const [isLoadingPlaylist, setIsLoadingPlaylist] = useState(false)
  const [playlistNotice, setPlaylistNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [playlistDuplicating, setPlaylistDuplicating] = useState(false)

  // Интеллектуальная сборка сета и диагностика переходов
  const [setEvaluation, setSetEvaluation] = useState<SetEvaluation | null>(null)
  const [smartSetOpen, setSmartSetOpen] = useState(false)
  const [smartSetOptions, setSmartSetOptions] = useState<SetBuildOptions>({
    arc: 'peak_wave',
    lockFirst: false,
    lockLast: false,
    avoidSameArtist: true,
    variants: 3,
  })
  const [smartSetBuilding, setSmartSetBuilding] = useState(false)
  const [smartSetVariants, setSmartSetVariants] = useState<SetVariant[]>([])
  const [smartSetActiveVariantIndex, setSmartSetActiveVariantIndex] = useState(0)
  const [smartSetUndoJobs, setSmartSetUndoJobs] = useState<Job[] | null>(null)
  const [analysisRevisions, setAnalysisRevisions] = useState<Record<string, number>>({})
  const bumpAnalysisRevision = useCallback((jobId: string) => {
    setAnalysisRevisions((cur) => ({ ...cur, [jobId]: (cur[jobId] ?? 0) + 1 }))
  }, [])

  // Ленивая подгрузка жанров для умного поиска по всей базе
  const [genresByPath, setGenresByPath] = useState<Record<string, string>>({})
  const genresHydratedRef = useState(() => ({ count: -1 }))[0]

  const hydrateGenres = useCallback(() => {
    const uniquePaths = new Set<string>()
    for (const pl of playlists) {
      for (const t of pl.tracks) {
        if (!t.genre && t.inputPath) uniquePaths.add(t.inputPath)
      }
    }
    for (const j of draftJobs) {
      if (!j.genre && j.inputPath) uniquePaths.add(j.inputPath)
    }
    const list = Array.from(uniquePaths).filter((p) => genresByPath[p] === undefined)
    if (list.length === 0 || list.length === genresHydratedRef.count) return
    genresHydratedRef.count = list.length
    void invoke<Record<string, string>>('get_genres_for_paths', { paths: list })
      .then((res) => {
        if (res && Object.keys(res).length > 0) {
          setGenresByPath((cur) => ({ ...cur, ...res }))
        }
      })
      .catch(() => {})
  }, [playlists, draftJobs, genresByPath, genresHydratedRef])

  useEffect(() => {
    if (jobs.length < 2) {
      setSetEvaluation(null)
      setSmartSetOpen(false)
      setSmartSetVariants([])
      setSmartSetActiveVariantIndex(0)
      setSmartSetUndoJobs(null)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      void evaluateSetTransitions(jobs, smartSetOptions)
        .then((res) => {
          if (!cancelled) setSetEvaluation(res)
        })
        .catch(() => {})
    }, 180)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [jobs, smartSetOptions.avoidSameArtist, analysisRevisions])

  const handleBuildSmartSet = useCallback(async () => {
    if (jobs.length < 2 || smartSetBuilding) return
    setSmartSetBuilding(true)
    try {
      const res = await buildSet(jobs, smartSetOptions)
      if (res.variants.length > 0) {
        if (!smartSetUndoJobs) setSmartSetUndoJobs(jobs)
        setSmartSetVariants(res.variants)
        setSmartSetActiveVariantIndex(0)
        const byId = new Map(jobs.map((j) => [j.jobId, j]))
        const ordered = res.variants[0]!.orderIds
          .map((id) => byId.get(id))
          .filter((j): j is Job => Boolean(j))
        if (ordered.length > 0) {
          setJobs(ordered)
          setSetEvaluation(res.variants[0]!.evaluation)
        }
      }
    } catch (e) {
      setPlaylistNotice({ kind: 'error', text: String(e) })
    } finally {
      setSmartSetBuilding(false)
    }
  }, [jobs, smartSetBuilding, smartSetOptions, smartSetUndoJobs])

  const handleSelectSmartSetVariant = useCallback(
    (idx: number) => {
      const variant = smartSetVariants[idx]
      if (!variant) return
      setSmartSetActiveVariantIndex(idx)
      const byId = new Map(jobs.map((j) => [j.jobId, j]))
      const ordered = variant.orderIds
        .map((id) => byId.get(id))
        .filter((j): j is Job => Boolean(j))
      if (ordered.length > 0) {
        setJobs(ordered)
        setSetEvaluation(variant.evaluation)
      }
    },
    [jobs, smartSetVariants],
  )

  const handleUndoSmartSet = useCallback(() => {
    if (!smartSetUndoJobs) return
    setJobs(smartSetUndoJobs)
    setSmartSetUndoJobs(null)
    setSmartSetVariants([])
    setSmartSetActiveVariantIndex(0)
  }, [smartSetUndoJobs])

  const activePlaylist = useMemo(
    () => (activePlaylistId ? playlists.find((p) => p.id === activePlaylistId) ?? null : null),
    [playlists, activePlaylistId],
  )
  const selectedFolder = useMemo(
    () => (selectedFolderId ? folders.find((f) => f.id === selectedFolderId) ?? null : null),
    [folders, selectedFolderId],
  )
  const activePlaylistDirty =
    activePlaylist != null && !samePlaylistSnapshot(activePlaylistBaseline ?? [], jobs.map(playlistTrackFromJob))
  const isDraftView = activePlaylistId === null && selectedFolderId === null
  const draftPathSet = useMemo(
    () => new Set(draftJobs.map((j) => j.inputPath.replace(/\\/g, '/').toLowerCase())),
    [draftJobs],
  )
  const playlistSaveBusy = playlistCreating || playlistSavingId != null || playlistDuplicating

  // Синхронизируем корзину «Черновик», пока пользователь находится в ней.
  useEffect(() => {
    if (activePlaylistId === null && selectedFolderId === null) {
      setDraftJobs(jobs)
    }
  }, [jobs, activePlaylistId, selectedFolderId])

  // Автосохранение изменений (добавление, удаление, порядок, анализ) в открытой папке.
  useEffect(() => {
    if (!selectedFolderId || activePlaylistId !== null || isLoadingPlaylist) return
    const folder = folders.find((f) => f.id === selectedFolderId)
    if (!folder) return
    const nextTracks = jobs.map(playlistTrackFromJob)
    if (samePlaylistSnapshot(folder.tracks ?? [], nextTracks)) return
    void updateFolderTracks(selectedFolderId, nextTracks).catch((e) => {
      console.error('[folders] autosave failed', e)
    })
  }, [jobs, selectedFolderId, activePlaylistId, isLoadingPlaylist, folders, updateFolderTracks])

  useEffect(() => {
    if (!playlistNotice) return
    const timer = window.setTimeout(() => setPlaylistNotice(null), 4000)
    return () => window.clearTimeout(timer)
  }, [playlistNotice])

  // Активный сет удалили из библиотеки — таблица остаётся, но сет больше не «открыт».
  useEffect(() => {
    if (activePlaylistId != null && !playlistsLoading && playlistsError == null && !activePlaylist) {
      setActivePlaylistId(null)
      setActivePlaylistBaseline(null)
    }
  }, [activePlaylistId, activePlaylist, playlistsLoading, playlistsError])

  // Этап 1 обучения: показываем тур при первом открытии приложения.
  useEffect(() => {
    if (onboardingState.phase1Done || onboardingPhase !== null) return
    if (beatGridJobId != null || settingsOpen || updateModalOpen) return
    const timer = window.setTimeout(() => {
      setOnboardingPhase('welcome')
    }, 650)
    return () => window.clearTimeout(timer)
  }, [onboardingState.phase1Done, onboardingPhase, beatGridJobId, settingsOpen, updateModalOpen])

  // Этап 2 обучения: когда пользователь впервые открыл плейлист или папку с треками.
  useEffect(() => {
    if (!onboardingState.phase1Done || onboardingState.phase2Done || onboardingPhase !== null) return
    if (beatGridJobId != null || settingsOpen || updateModalOpen) return
    const hasOpenContainer = activePlaylist != null || selectedFolderId != null
    if (!hasOpenContainer || jobs.length === 0) return
    const timer = window.setTimeout(() => {
      setOnboardingPhase('workspace')
    }, 350)
    return () => window.clearTimeout(timer)
  }, [
    onboardingState.phase1Done,
    onboardingState.phase2Done,
    onboardingPhase,
    activePlaylist,
    selectedFolderId,
    jobs.length,
    beatGridJobId,
    settingsOpen,
    updateModalOpen,
  ])

  useEffect(() => {
    // Ждём 2 кадра, чтобы UI успел отрисоваться перед показом main окна.
    let frame1 = 0
    let frame2 = 0
    frame1 = window.requestAnimationFrame(() => {
      frame2 = window.requestAnimationFrame(() => {
        void invoke('notify_main_ready').catch(() => {})
      })
    })
    return () => {
      if (frame1) window.cancelAnimationFrame(frame1)
      if (frame2) window.cancelAnimationFrame(frame2)
    }
  }, [])

  const player = usePlayer(jobs, { disableAutoAdvance: beatGridJobId != null })
  const {
    audioRef,
    playingJob,
    playingJobRef,
    isAudioPaused,
    audioCurrentTime,
    volume,
    playerSrcUrl,
    playerWaveDuration,
    playingQueueIndex,
    onPlayRow,
    playPrevTrack,
    playNextTrack,
    onToggleRowPlayback,
    onToggleMute,
    changeVolume,
    bumpVolume,
    stopPlayback,
    seek,
    togglePause,
    auditionTransition,
    resumeJobAt,
    prepareJobPaused,
    auditioningPairId,
  } = player

  const {
    isWindowMaximized,
    onMinimizeWindow,
    onToggleMaximizeWindow,
    onCloseWindow,
  } = useWindowControls()

  const selectedJob = useMemo(
    () => (selectedJobId ? jobs.find((j) => j.jobId === selectedJobId) ?? null : null),
    [jobs, selectedJobId],
  )
  useEffect(() => {
    if (selectedJobId != null && selectedJob == null) setSelectedJobId(null)
  }, [selectedJobId, selectedJob])

  useEffect(() => {
    setCheckedJobIds((current) => {
      if (current.length === 0) return current
      const existing = new Set(jobs.map((job) => job.jobId))
      const next = current.filter((id) => existing.has(id))
      return next.length === current.length ? current : next
    })
  }, [jobs])

  useEffect(() => {
    const opts = QUALITY_BY_FORMAT[outputFormat] ?? QUALITY_BY_FORMAT.mp3
    const values = opts.map((o) => o.value)
    if (!values.includes(quality)) setQuality(maxQualityForFormat(outputFormat))
  }, [outputFormat, quality])

  const addPaths = useCallback(async (paths: string[]) => {
    const deduped = Array.from(new Set(paths)).filter(Boolean)
    if (deduped.length === 0) return

    setIsCollectingFileInfo(true)
    try {
      const infos = await getFileInfos(deduped)
      const addedUnanalyzedIds: string[] = []
      setJobs((current) => {
        const existing = new Set(current.map((job) => job.inputPath))
        const nextJobs: Job[] = infos
          .filter((info) => !existing.has(info.path))
          .map((info) => {
            const fallback = getFallbackTagsForPath(info.path)
            const job: Job = {
              jobId: createJobId(),
              inputPath: info.path,
              inputName: info.name || basename(info.path),
              inputBytes: info.bytes,
              inputDurationSeconds: info.durationSeconds ?? null,
              artist: info.artist ?? fallback?.artist ?? null,
              title: info.title ?? fallback?.title ?? null,
              analysisBpm: info.tagBpm ?? fallback?.bpm ?? null,
              analysisCamelotKey: info.tagCamelotKey ?? fallback?.initialKey ?? null,
              rating: info.tagRating ?? fallback?.rating ?? null,
              genre: info.tagGenre ?? null,
              status: 'queued',
              progressPercent: 0,
            }
            if (!isJobAnalyzed(job)) addedUnanalyzedIds.push(job.jobId)
            return job
          })
        return [...nextJobs, ...current]
      })
      if (addedUnanalyzedIds.length > 0 && !isAnalyzingFiles && !isConverting) {
        setNewTracksAnalyzePrompt({ jobIds: addedUnanalyzedIds, count: addedUnanalyzedIds.length })
      }
    } finally {
      setIsCollectingFileInfo(false)
    }
  }, [])

  const onReplaceFinished = useCallback(
    (replacedIds: Set<string>, outputPaths: string[]) => {
      void (async () => {
        await addPaths(outputPaths)
        const current = playingJobRef.current
        if (current != null && replacedIds.has(current.jobId)) stopPlayback()
        setJobs((cur) => cur.filter((j) => !replacedIds.has(j.jobId)))
        setCheckedJobIds([])
        setSelectedJobId((cur) => (cur != null && replacedIds.has(cur) ? null : cur))
      })()
    },
    [addPaths, playingJobRef, setJobs, stopPlayback],
  )

  const {
    isConverting,
    currentEtaSeconds,
    convertingBatchIdsRef,
    startConvertBatch,
    cancelConversions,
  } = useConversionQueue({ jobs, setJobs, onReplaceFinished })

  // Ревизии анализа: увеличиваются, когда трек проанализирован/сохранён
  // (в таблице или в редакторе) — мини-волны таблицы перечитываются.

  const analysis = useAudioAnalysis({
    jobs,
    setJobs,
    checkedJobIds,
    isConverting,
    stopPlayback,
    playingJobId: playingJob?.jobId ?? null,
    onAnalysisSaved: bumpAnalysisRevision,
  })
  const {
    isAnalyzingFiles,
    analysisProgressCurrent,
    analysisProgressTotal,
    analysisError,
    analysisCurrentFileName,
    analysisCurrentStep,
    analysisConfirm,
    setAnalysisConfirm,
    bpmRange,
    setBpmRange,
    analysisTargetCount,
    runAnalysisForJobIds,
    analyzeLibraryPaths,
    requestAnalyzeJobs,
    onAnalyzeFiles,
    cancelAnalysis,
  } = analysis
  const [overwriteManualAnalysis, setOverwriteManualAnalysis] = useState(false)

  const tag = useTagEditor({
    jobs,
    setJobs,
    playingJobId: playingJob?.jobId ?? null,
    stopPlayback,
    isConverting,
    isAnalyzingFiles,
  })
  const autoAnalyzingPathsRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const currentPath = playingJob?.inputPath
    if (!currentPath || isConverting || isAnalyzingFiles) return
    const key = currentPath.replace(/\\/g, '/').toLowerCase()
    if (autoAnalyzingPathsRef.current.has(key)) return
    let cancelled = false
    void (async () => {
      const fully = await isTrackFullyAnalyzed(currentPath)
      if (cancelled || fully || autoAnalyzingPathsRef.current.has(key)) return
      autoAnalyzingPathsRef.current.add(key)
      try {
        await analyzeLibraryPaths(
          [{ inputPath: currentPath, inputName: playingJob.inputName || basename(currentPath) }],
          (inputPath, bpm, camelotKey) => {
            const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase()
            const k = norm(inputPath)
            setJobs((cur) =>
              cur.map((j) =>
                norm(j.inputPath) === k
                  ? { ...j, analysisBpm: bpm ?? j.analysisBpm, analysisCamelotKey: camelotKey ?? j.analysisCamelotKey }
                  : j,
              ),
            )
            bumpAnalysisRevision(playingJob.jobId)
          },
        )
      } finally {
        autoAnalyzingPathsRef.current.delete(key)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [playingJob?.inputPath, playingJob?.inputName, playingJob?.jobId, isConverting, isAnalyzingFiles, analyzeLibraryPaths, bumpAnalysisRevision])

  const {
    tagEditorOpen,
    tagEditorLoading,
    tagEditorSaving,
    tagEditorError,
    tagForm,
    setTagForm,
    genreFilterActive,
    setGenreFilterActive,
    genreDropdownOpen,
    setGenreDropdownOpen,
    ratingBusyJobId,
    coverRevisions: tagCoverRevisions,
    persistRatingForJob,
    openTagEditor,
    onSaveTags,
    closeTagEditor,
  } = tag

  // Обложки альбомов: ключ — путь к треку, значение — путь к файлу обложки или null.
  const coverPaths = useMemo(() => jobs.map((job) => job.inputPath), [jobs])
  const covers = useTrackCovers(coverPaths, tagCoverRevisions)

  // Мини-волны в таблице: читаются из того же кэша анализа, что и редактор.
  const waveRevisions = useMemo(() => {
    const out: Record<string, number> = {}
    for (const job of jobs) {
      const rev =
        (analysisRevisions[job.jobId] ?? 0) +
        (tagCoverRevisions[job.inputPath] ?? 0)
      if (rev > 0) out[job.inputPath] = rev
    }
    return out
  }, [jobs, analysisRevisions, tagCoverRevisions])
  const waves = useTrackWaves(coverPaths, waveRevisions)

  useEffect(() => {
    if (!convertDialogOpen) return
    setConvertDialogFormat(outputFormat)
    setConvertDialogQuality(maxQualityForFormat(outputFormat))
  }, [convertDialogOpen, outputFormat, quality])

  const convertDialogQualityOptions = useMemo(() => {
    const opts = QUALITY_BY_FORMAT[convertDialogFormat] ?? QUALITY_BY_FORMAT.mp3
    return opts.map((o) => ({ value: o.value, label: qualityLabel(o, locale) }))
  }, [convertDialogFormat, locale])

  useEffect(() => {
    if (!convertDialogOpen) return
    if (convertDialogFormat === 'wav') {
      setConvertDialogQuality('max')
      return
    }
    const values = convertDialogQualityOptions.map((o) => o.value)
    if (!values.includes(convertDialogQuality)) setConvertDialogQuality(maxQualityForFormat(convertDialogFormat))
  }, [convertDialogOpen, convertDialogFormat, convertDialogQuality, convertDialogQualityOptions])

  const startableCount = useMemo(() => jobs.filter((job) => job.status !== 'running').length, [jobs])

  async function onPickFiles() {
    const paths = await pickAudioFiles()
    await addPaths(paths)
  }

  async function startConvertWithDialogOptions() {
    if (isConverting) return
    const runnableAll = jobs.filter((job) => job.status !== 'running')
    const hasSelection = checkedJobIds.length > 0
    const runnable = hasSelection ? runnableAll.filter((job) => checkedJobIds.includes(job.jobId)) : runnableAll
    if (runnable.length === 0) return

    setOutputFormat(convertDialogFormat)
    setQuality(convertDialogQuality)

    await startConvertBatch({
      jobIds: runnable.map((job) => job.jobId),
      outputFormat: convertDialogFormat,
      quality: convertDialogQuality,
      outputDir: convertDialogOutputDir,
      replaceInTable: convertDialogReplaceInTable,
    })
  }

  const exportSetTargetJobs = useMemo(() => {
    const hasSelection = checkedJobIds.length > 0
    return hasSelection ? jobs.filter((j) => checkedJobIds.includes(j.jobId)) : jobs
  }, [jobs, checkedJobIds])

  const exportDefaultName = useMemo(() => {
    if (activePlaylist) {
      return activePlaylistDirty
        ? `${activePlaylist.name} ${tr('(изменения)', '(modified)')}`
        : activePlaylist.name
    }
    if (checkedJobIds.length > 0) return tr('Выборка из таблицы', 'Table selection')
    return jobs.length > 0 ? suggestPlaylistName(playlists) : 'Setmix'
  }, [activePlaylist, activePlaylistDirty, checkedJobIds.length, jobs.length, playlists, tr])

  function executeRemoveJob(jobId: string) {
    if (playingJob?.jobId === jobId) stopPlayback()
    if (selectedJobId === jobId) setSelectedJobId(null)
    setCheckedJobIds((current) => current.filter((id) => id !== jobId))
    setJobs((current) => current.filter((job) => job.jobId !== jobId))
  }

  function executeRemoveSelected(selectedIds: Set<string>, removeAll: boolean) {
    const removingPlaying =
      playingJob != null &&
      (removeAll || selectedIds.has(playingJob.jobId))
    if (removingPlaying) stopPlayback()
    if (removeAll) {
      setJobs([])
      setSelectedJobId(null)
      setCheckedJobIds([])
      return
    }
    setJobs((current) => current.filter((job) => !selectedIds.has(job.jobId)))
    if (selectedJobId != null && selectedIds.has(selectedJobId)) setSelectedJobId(null)
    setCheckedJobIds([])
  }

  function onRemoveJob(jobId: string) {
    const job = jobs.find((j) => j.jobId === jobId)
    const label = job
      ? [(job.artist ?? '').trim(), (job.title ?? '').trim()].filter(Boolean).join(' — ') ||
        job.inputName ||
        basename(job.inputPath)
      : tr('трек', 'track')
    setPendingTrackRemove({ kind: 'single', jobId, label })
  }

  function onRemoveSelected(selectedIds: Set<string>, removeAll: boolean) {
    const count = removeAll ? jobs.length : jobs.filter((j) => selectedIds.has(j.jobId)).length
    if (count === 0) return
    setPendingTrackRemove({ kind: 'batch', selectedIds, removeAll, count })
  }

  function confirmTrackRemove() {
    if (!pendingTrackRemove) return
    const pending = pendingTrackRemove
    setPendingTrackRemove(null)
    if (pending.kind === 'single') {
      executeRemoveJob(pending.jobId)
    } else {
      executeRemoveSelected(pending.selectedIds, pending.removeAll)
    }
  }

  function toggleJobChecked(jobId: string) {
    setCheckedJobIds((current) =>
      current.includes(jobId) ? current.filter((id) => id !== jobId) : [...current, jobId],
    )
  }

  function onContextMenuRemoveChecked() {
    const selectedIds = new Set(checkedJobIds)
    const count = jobs.filter((j) => selectedIds.has(j.jobId)).length
    if (count === 0) return
    setPendingTrackRemove({ kind: 'batch', selectedIds, removeAll: false, count })
  }

  // ── Библиотека сетов: сохранение / загрузка / переименование / удаление ──

  function playlistOpsBlockedReason(): string | null {
    if (isConverting) return tr('Дождитесь окончания конвертации', 'Wait for conversion to finish')
    if (isAnalyzingFiles) return tr('Дождитесь окончания анализа файлов', 'Wait for file analysis to finish')
    return null
  }

  function openNewPlaylistDialog(subset?: Job[]) {
    const blocked = playlistOpsBlockedReason()
    if (blocked) {
      setPlaylistNotice({ kind: 'error', text: blocked })
      return
    }
    const targetJobs = subset ?? jobs
    if (targetJobs.length === 0) {
      setPlaylistNotice({ kind: 'error', text: tr('В таблице нет треков — добавьте их перед сохранением сета', 'There are no tracks in the table — add some before saving a set') })
      return
    }
    setPlaylistNameTargetJobs(subset ? subset : null)
    setNewPlaylistInitialName(suggestPlaylistName(playlists))
    setPlaylistNameDialogOpen(true)
  }

  /** Записать текущую таблицу в существующий сет (id, имя и createdAt сохраняются). */
  async function saveJobsToPlaylist(playlist: Playlist): Promise<string | null> {
    const blocked = playlistOpsBlockedReason()
    if (blocked) return blocked
    if (jobs.length === 0) return tr('В таблице нет треков — добавьте их перед сохранением сета', 'There are no tracks in the table — add some before saving a set')
    try {
      const saved = await saveExistingPlaylist(playlist, jobs.map(playlistTrackFromJob))
      setActivePlaylistId(saved.id)
      setActivePlaylistBaseline(saved.tracks)
      setPlaylistNotice({ kind: 'ok', text: tr(`Сет «${saved.name}» сохранён`, `Set «${saved.name}» saved`) })
      return null
    } catch (e) {
      return String(e)
    }
  }

  async function persistActivePlaylist(): Promise<string | null> {
    if (!activePlaylist) return tr('Сет не выбран', 'No set selected')
    return saveJobsToPlaylist(activePlaylist)
  }

  async function createPlaylistFromCurrent(name: string, groupId: string | null = null): Promise<string | null> {
    const blocked = playlistOpsBlockedReason()
    if (blocked) return blocked
    const targetJobs = playlistNameTargetJobs ?? jobs
    if (targetJobs.length === 0) return tr('В таблице нет треков — добавьте их перед сохранением сета', 'There are no tracks in the table — add some before saving a set')
    const err = playlistNameError(name, playlists, undefined, locale)
    if (err) return err
    try {
      const saved = await saveNewPlaylist(name, targetJobs.map(playlistTrackFromJob), groupId)
      if (!playlistNameTargetJobs) {
        setActivePlaylistId(saved.id)
        setSelectedFolderId(null)
        setActivePlaylistBaseline(saved.tracks)
      }
      setPlaylistNameTargetJobs(null)
      setPlaylistNameDialogOpen(false)
      setPlaylistNotice({
        kind: 'ok',
        text: tr(`Сет «${saved.name}» сохранён в библиотеку (${saved.tracks.length})`, `Set «${saved.name}» saved to the library (${saved.tracks.length})`),
      })
      return null
    } catch (e) {
      return String(e)
    }
  }

  async function createEmptyPlaylistInFolder(name: string, folderId: string | null) {
    const err = playlistNameError(name, playlists, undefined, locale)
    if (err) {
      setPlaylistNotice({ kind: 'error', text: err })
      return
    }
    try {
      const saved = await saveNewPlaylist(name, [], folderId)
      setPlaylistNotice({ kind: 'ok', text: tr(`Создан пустой сет «${saved.name}»`, `Empty set «${saved.name}» created`) })
    } catch (e) {
      setPlaylistNotice({ kind: 'error', text: String(e) })
    }
  }

  function addJobsToDraft(targetJobs: Job[]) {
    if (targetJobs.length === 0) return
    const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase()
    const existing = new Set(draftJobs.map((j) => norm(j.inputPath)))
    const toAdd: Job[] = []
    for (const j of targetJobs) {
      const key = norm(j.inputPath)
      if (existing.has(key)) continue
      existing.add(key)
      toAdd.push({ ...j, jobId: createJobId() })
    }
    if (toAdd.length === 0) {
      setPlaylistNotice({ kind: 'ok', text: tr('Выбранные треки уже есть в черновике', 'The selected tracks are already in the draft') })
      return
    }
    const nextDraft = [...draftJobs, ...toAdd]
    setDraftJobs(nextDraft)
    if (isDraftView) {
      setJobs(nextDraft)
    }
    setPlaylistNotice({ kind: 'ok', text: tr(`Добавлено в черновик: ${toAdd.length}`, `Added to draft: ${toAdd.length}`) })
  }

  /** Загрузить сет в таблицу: перечитать метаданные с диска и заменить текущие треки. */
  async function loadPlaylistIntoTable(playlist: Playlist): Promise<string | null> {
    if (isConverting) return tr('Дождитесь окончания конвертации', 'Wait for conversion to finish')
    if (tagEditorOpen) return tr('Сначала закройте редактор тегов', 'Close the tag editor first')
    if (isLoadingPlaylist) return tr('Подождите, идёт загрузка сета', 'Please wait, the set is loading')
    if (playlist.tracks.length === 0) {
      setActivePlaylistId(playlist.id)
      setSelectedFolderId(null)
      setActivePlaylistBaseline([])
      setJobs([])
      setCheckedJobIds([])
      setSelectedJobId(null)
      setTaskContextMenu(null)
      setPlaylistLibraryOpen(false)
      setSmartSetOpen(false)
      setSmartSetVariants([])
      setSmartSetActiveVariantIndex(0)
      setSmartSetUndoJobs(null)
      return null
    }
    setIsLoadingPlaylist(true)
    try {
      let loadedJobs: Job[] = []
      let missing: string[] = []
      let fallbackUsed = false
      try {
        const resolved = await resolvePlaylistTracks(playlist.tracks)
        loadedJobs = resolved.jobs
        missing = resolved.missing
      } catch (e) {
        // Не удалось перечитать файлы (например, ffprobe недоступен): используем снимок как есть.
        console.error('[playlists] resolve failed, using snapshot', e)
        fallbackUsed = true
        loadedJobs = playlist.tracks.map(jobFromPlaylistTrack)
      }
      if (!fallbackUsed && missing.length > 0) {
        setPlaylistNotice({
          kind: 'error',
          text: tr(
            `Не найдено файлов: ${missing.length} из ${playlist.tracks.length}. Нажмите «Найти» в таблице, чтобы указать новое расположение.`,
            `Missing files: ${missing.length} of ${playlist.tracks.length}. Click “Locate” in the table to specify their new location.`,
          ),
        })
      }
      // Плеер и анализ читают файлы через asset-протокол: после перезапуска приложения доступ нужно выдать заново.
      try {
        await grantPlaylistAssets(loadedJobs.map((j) => j.inputPath))
      } catch (e) {
        console.error('[playlists] grant assets failed', e)
      }
      setJobs(loadedJobs)
      setCheckedJobIds([])
      setSelectedJobId(null)
      setTaskContextMenu(null)
      setActivePlaylistId(playlist.id)
      setSelectedFolderId(null)
      setActivePlaylistBaseline(loadedJobs.map(playlistTrackFromJob))
      setPlaylistLibraryOpen(false)
      setSmartSetVariants([])
      setSmartSetActiveVariantIndex(0)
      setSmartSetUndoJobs(null)
      return null
    } catch (e) {
      return String(e)
    } finally {
      setIsLoadingPlaylist(false)
    }
  }

  async function renamePlaylistItem(playlist: Playlist, name: string): Promise<string | null> {
    const err = playlistNameError(name, playlists, playlist.id, locale)
    if (err) return err
    try {
      await renamePlaylist(playlist, name)
      return null
    } catch (e) {
      return String(e)
    }
  }

  async function duplicatePlaylistItem(playlist: Playlist): Promise<string | null> {
    setPlaylistDuplicating(true)
    try {
      const saved = await duplicatePlaylist(playlist)
      setPlaylistNotice({ kind: 'ok', text: tr(`Создана копия сета «${saved.name}»`, `Copy of set «${saved.name}» created`) })
      return null
    } catch (e) {
      return String(e)
    } finally {
      setPlaylistDuplicating(false)
    }
  }

  async function deletePlaylistItem(playlist: Playlist): Promise<string | null> {
    try {
      await removePlaylist(playlist.id)
      if (activePlaylistId === playlist.id) {
        setActivePlaylistId(null)
        setActivePlaylistBaseline(null)
      }
      setPlaylistNotice({ kind: 'ok', text: tr(`Сет «${playlist.name}» удалён из библиотеки`, `Set «${playlist.name}» deleted from the library`) })
      return null
    } catch (e) {
      return String(e)
    }
  }

  function onSavePlaylistClick() {
    if (activePlaylist && activePlaylistDirty) void persistActivePlaylist()
  }

  async function handleDropTracksToPlaylist(playlistId: string, draggedJobs: Job[]) {
    if (playlistId === '__draft__') {
      addJobsToDraft(draggedJobs)
      return
    }
    try {
      const result = await appendTracksToPlaylist(
        playlistId,
        draggedJobs.map(playlistTrackFromJob),
      )
      if (!result) return
      const targetName = result.saved.name
      if (result.addedCount === 0) {
        setPlaylistNotice({ kind: 'ok', text: tr(`Эти треки уже есть в сете «${targetName}»`, `These tracks are already in set «${targetName}»`) })
      } else {
        setPlaylistNotice({
          kind: 'ok',
          text: tr(`Добавлено в сет «${targetName}»: ${result.addedCount}`, `Added to set «${targetName}»: ${result.addedCount}`),
        })
        if (activePlaylistId === playlistId) {
          setActivePlaylistBaseline(result.saved.tracks)
        }
      }
    } catch (e) {
      setPlaylistNotice({ kind: 'error', text: String(e) })
    }
  }

  async function loadFolderIntoTable(folder: PlaylistFolder) {
    if (isConverting || playlistSaveBusy || isLoadingPlaylist) return
    setIsLoadingPlaylist(true)
    try {
      const collectedTracks: PlaylistTrack[] = folder.tracks ?? []

      let loadedJobs: Job[] = []
      if (collectedTracks.length > 0) {
        let missingCount = 0
        try {
          const resolved = await resolvePlaylistTracks(collectedTracks)
          loadedJobs = resolved.jobs
          missingCount = resolved.missing.length
        } catch {
          loadedJobs = collectedTracks.map(jobFromPlaylistTrack)
        }
        if (missingCount > 0) {
          setPlaylistNotice({
            kind: 'error',
            text: tr(
              `Не найдено файлов в папке: ${missingCount}. Нажмите «Найти» в таблице для перепривязки.`,
              `Missing files in folder: ${missingCount}. Click “Locate” in the table to relink.`,
            ),
          })
        }
        try {
          await grantPlaylistAssets(loadedJobs.filter((j) => !j.missing).map((j) => j.inputPath))
        } catch (e) {
          console.error('[playlists] grant folder assets failed', e)
        }
      }

      setJobs(loadedJobs)
      setCheckedJobIds([])
      setSelectedJobId(null)
      setTaskContextMenu(null)
      setActivePlaylistId(null)
      setActivePlaylistBaseline(null)
      setSelectedFolderId(folder.id)
      setSmartSetVariants([])
      setSmartSetActiveVariantIndex(0)
      setSmartSetUndoJobs(null)
      if (loadedJobs.length < 2) setSmartSetOpen(false)
    } finally {
      setIsLoadingPlaylist(false)
    }
  }

  const applyRelinkMatches = useCallback(
    async (matches: Map<string, string>, totalTargets: number) => {
      if (matches.size === 0) {
        setPlaylistNotice({
          kind: 'error',
          text: tr('Совпадений в выбранном месте не найдено', 'No matching files found in the selected location'),
        })
        return
      }
      const newPaths = Array.from(matches.values())
      try {
        await grantPlaylistAssets(newPaths)
      } catch {
        /* ignore */
      }
      const updatedJobs = jobs.map((j) => {
        const nextPath = matches.get(j.jobId)
        if (!nextPath) return j
        return {
          ...j,
          inputPath: nextPath,
          inputName: basename(nextPath),
          missing: false,
          errorMessage: undefined,
        }
      })
      setJobs(updatedJobs)

      if (selectedFolderId) {
        const nextFolders = folders.map((f) => {
          if (f.id !== selectedFolderId) return f
          const byOld = new Map<string, string>()
          for (const j of jobs) {
            const np = matches.get(j.jobId)
            if (np) byOld.set(j.inputPath.replace(/\\/g, '/').toLowerCase(), np)
          }
          return {
            ...f,
            tracks: (f.tracks ?? []).map((t) => {
              const np = byOld.get(t.inputPath.replace(/\\/g, '/').toLowerCase())
              return np ? { ...t, inputPath: np, inputName: basename(np) } : t
            }),
          }
        })
        try {
          await savePlaylistFolders(nextFolders)
          await refreshPlaylists()
        } catch {
          /* ignore */
        }
      }

      setPlaylistNotice({
        kind: 'ok',
        text: tr(
          `Найдено и перепривязано: ${matches.size} из ${totalTargets}`,
          `Found and relinked: ${matches.size} of ${totalTargets}`,
        ),
      })
    },
    [jobs, selectedFolderId, folders, refreshPlaylists, tr],
  )

  const handleRelinkSingleFile = useCallback(
    async (target: Job) => {
      setRelinkBusy(true)
      try {
        const picked = await pickAudioFiles()
        const file = picked[0]
        if (!file) return
        const m = new Map<string, string>([[target.jobId, file]])
        setRelinkTargets(null)
        await applyRelinkMatches(m, 1)
      } catch (e) {
        setPlaylistNotice({ kind: 'error', text: String(e) })
      } finally {
        setRelinkBusy(false)
      }
    },
    [applyRelinkMatches],
  )

  const handleRelinkFolderScan = useCallback(
    async (targets: Job[]) => {
      setRelinkBusy(true)
      try {
        const dir = await pickOutputFolder()
        if (!dir) return
        const scan = await scanDroppedPaths([dir])
        const allFiles: string[] = [...scan.audioFiles]
        const walk = (node: DroppedFolderNode) => {
          allFiles.push(...node.audioFiles)
          for (const sub of node.subfolders) walk(sub)
        }
        for (const f of scan.folders) walk(f)

        const byName = new Map<string, string>()
        for (const p of allFiles) {
          const key = basename(p).toLowerCase()
          if (!byName.has(key)) byName.set(key, p)
        }

        const matches = new Map<string, string>()
        for (const t of targets) {
          const nameKey = basename(t.inputPath || t.inputName).toLowerCase()
          const found = byName.get(nameKey)
          if (found) matches.set(t.jobId, found)
        }
        setRelinkTargets(null)
        await applyRelinkMatches(matches, targets.length)
      } catch (e) {
        setPlaylistNotice({ kind: 'error', text: String(e) })
      } finally {
        setRelinkBusy(false)
      }
    },
    [applyRelinkMatches],
  )

  function openBulkGenreModal(targetJobs: Job[]) {
    if (targetJobs.length === 0) return
    setBulkGenreJobs(targetJobs)
    setBulkGenreValue('')
    setBulkGenreProgress(null)
    setBulkGenreDropdownOpen(false)
  }

  async function saveBulkGenre() {
    if (!bulkGenreJobs || bulkGenreJobs.length === 0 || bulkGenreSaving) return
    const cleanGenre = bulkGenreValue.trim() || null
    setBulkGenreSaving(true)
    setBulkGenreDropdownOpen(false)
    setBulkGenreProgress({ current: 0, total: bulkGenreJobs.length })
    let okCount = 0
    let failCount = 0
    try {
      for (let i = 0; i < bulkGenreJobs.length; i++) {
        const job = bulkGenreJobs[i]!
        try {
          const existing = await getFileTags(job.inputPath)
          await setFileTags(job.inputPath, {
            title: existing.title ?? null,
            artist: existing.artist ?? null,
            album: existing.album ?? null,
            genre: cleanGenre,
            rating: existing.rating ?? null,
            bpm: existing.bpm ?? null,
            initialKey: existing.initialKey ?? null,
          })
          okCount += 1
        } catch {
          failCount += 1
        }
        setBulkGenreProgress({ current: i + 1, total: bulkGenreJobs.length })
      }
      setBulkGenreJobs(null)
      setBulkGenreValue('')
      if (failCount === 0) {
        setPlaylistNotice({
          kind: 'ok',
          text: cleanGenre
            ? tr(`Стиль «${cleanGenre}» записан: ${okCount}`, `Genre «${cleanGenre}» written: ${okCount}`)
            : tr(`Стиль очищен: ${okCount}`, `Genre cleared: ${okCount}`),
        })
      } else {
        setPlaylistNotice({
          kind: 'error',
          text: tr(`Стиль обновлён: ${okCount}, ошибок: ${failCount} (возможно, файл занят плеером)`, `Genre updated: ${okCount}, errors: ${failCount} (the file may be busy in the player)`),
        })
      }
    } finally {
      setBulkGenreSaving(false)
      setBulkGenreProgress(null)
    }
  }

  function detachActivePlaylist() {
    if (isConverting || playlistSaveBusy || isLoadingPlaylist) return
    if (activePlaylist && activePlaylistDirty) {
      setPlaylistNotice({
        kind: 'ok',
        text: tr(`Сет «${activePlaylist.name}» остался без изменений. Открыт черновик.`, `Set «${activePlaylist.name}» was left unchanged. Draft opened.`),
      })
    }
    setActivePlaylistId(null)
    setSelectedFolderId(null)
    setActivePlaylistBaseline(null)
    setJobs(draftJobs)
    setCheckedJobIds([])
    setSelectedJobId(null)
    setTaskContextMenu(null)
  }

  const importDroppedToLibrary = useCallback(
    async (scan: DroppedScanResult, targetFolderId: string | null, targetPlaylistId: string | null) => {
      const collectAudioFiles = (node: DroppedFolderNode, out: string[]) => {
        for (const f of node.audioFiles) out.push(f)
        for (const sub of node.subfolders) collectAudioFiles(sub, out)
      }

      const allPaths: string[] = [...scan.audioFiles]
      for (const f of scan.folders) collectAudioFiles(f, allPaths)
      if (allPaths.length === 0) {
        setPlaylistNotice({ kind: 'error', text: tr('В перетащенных элементах не найдено аудиофайлов', 'No audio files found in the dropped items') })
        return
      }

      setIsCollectingFileInfo(true)
      try {
        const infos = await getFileInfos(Array.from(new Set(allPaths)))
        const infoByPath = new Map(infos.map((info) => [info.path, info]))
        const toTrack = (p: string): PlaylistTrack | null => {
          const info = infoByPath.get(p)
          if (!info) return null
          const fallback = getFallbackTagsForPath(info.path)
          return {
            inputPath: info.path,
            inputName: info.name || basename(info.path),
            inputBytes: info.bytes,
            inputDurationSeconds: info.durationSeconds ?? null,
            artist: info.artist ?? fallback?.artist ?? null,
            title: info.title ?? fallback?.title ?? null,
            analysisBpm: info.tagBpm ?? fallback?.bpm ?? null,
            analysisCamelotKey: info.tagCamelotKey ?? fallback?.initialKey ?? null,
            rating: info.tagRating ?? fallback?.rating ?? null,
          }
        }

        let createdFoldersCount = 0
        let createdSetsCount = 0
        let appendedTracksCount = 0

        const uniqueSetName = (baseName: string, taken: Set<string>) => {
          let name = baseName.trim() || tr('Новый сет', 'New set')
          if (!taken.has(name.toLocaleLowerCase('ru'))) {
            taken.add(name.toLocaleLowerCase('ru'))
            return name
          }
          for (let i = 2; i < 1000; i++) {
            const candidate = `${name} (${i})`
            if (!taken.has(candidate.toLocaleLowerCase('ru'))) {
              taken.add(candidate.toLocaleLowerCase('ru'))
              return candidate
            }
          }
          return `${name} (${Date.now()})`
        }

        const takenNames = new Set(playlists.map((p) => p.name.trim().toLocaleLowerCase('ru')))

        const importNode = async (node: DroppedFolderNode, parentFolderId: string | null) => {
          const tracks = node.audioFiles.map(toTrack).filter((t): t is PlaylistTrack => t != null)
          const createdFolder = await createFolder(node.name, parentFolderId, tracks)
          if (createdFolder) createdFoldersCount += 1
          const nextParentId = createdFolder?.id ?? parentFolderId
          for (const sub of node.subfolders) {
            await importNode(sub, nextParentId)
          }
        }

        for (const folder of scan.folders) {
          await importNode(folder, targetFolderId)
        }

        if (scan.audioFiles.length > 0) {
          const tracks = scan.audioFiles.map(toTrack).filter((t): t is PlaylistTrack => t != null)
          if (tracks.length > 0) {
            if (targetPlaylistId) {
              const res = await appendTracksToPlaylist(targetPlaylistId, tracks)
              if (res) {
                appendedTracksCount += res.addedCount
                if (activePlaylistId === targetPlaylistId) {
                  setActivePlaylistBaseline(res.saved.tracks)
                }
              }
            } else if (targetFolderId) {
              const res = await appendTracksToFolder(targetFolderId, tracks)
              if (res) appendedTracksCount += res.addedCount
            } else if (scan.folders.length === 0) {
              const suggested = suggestPlaylistName(playlists)
              await saveNewPlaylist(uniqueSetName(suggested, takenNames), tracks, null)
              createdSetsCount += 1
            } else {
              await addPaths(scan.audioFiles)
            }
          }
        }

        const parts: string[] = []
        if (createdSetsCount > 0) parts.push(tr(`сетов: ${createdSetsCount}`, `sets: ${createdSetsCount}`))
        if (createdFoldersCount > 0) parts.push(tr(`папок: ${createdFoldersCount}`, `folders: ${createdFoldersCount}`))
        if (appendedTracksCount > 0) parts.push(tr(`добавлено треков: ${appendedTracksCount}`, `tracks added: ${appendedTracksCount}`))
        if (parts.length > 0) {
          setPlaylistNotice({ kind: 'ok', text: tr(`Импортировано в библиотеку (${parts.join(', ')})`, `Imported into library (${parts.join(', ')})`) })
        }
      } catch (e) {
        setPlaylistNotice({ kind: 'error', text: String(e) })
      } finally {
        setIsCollectingFileInfo(false)
      }
    },
    [activePlaylistId, addPaths, appendTracksToPlaylist, createFolder, playlists, saveNewPlaylist, tr],
  )

  useEffect(() => {
    const clearOsDrag = () => {
      setOsDragTarget('none')
      setOsDragFolderId(null)
      setOsDragPlaylistId(null)
    }

    const hitTestOsDrag = (pos: { x: number; y: number } | undefined) => {
      if (!pos) return { target: 'table' as const, folderId: null, playlistId: null }
      const dpr = window.devicePixelRatio || 1
      const cx = pos.x / dpr
      const cy = pos.y / dpr
      const el = document.elementFromPoint(cx, cy) as HTMLElement | null
      const sidebar = el?.closest('[data-library-sidebar]')
      if (!sidebar) return { target: 'table' as const, folderId: null, playlistId: null }
      const folderEl = el?.closest('[data-folder-drop-id]') as HTMLElement | null
      const playlistEl = el?.closest('[data-playlist-drop-id]') as HTMLElement | null
      return {
        target: 'sidebar' as const,
        folderId: folderEl?.dataset.folderDropId ?? null,
        playlistId: playlistEl?.dataset.playlistDropId ?? null,
      }
    }

    let unlisten: (() => void) | null = null
    let cancelled = false

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const p = event.payload
        if (p.type === 'enter' || p.type === 'over') {
          const hit = hitTestOsDrag(p.position)
          setOsDragTarget(hit.target)
          setOsDragFolderId(hit.folderId)
          setOsDragPlaylistId(hit.playlistId)
        } else if (p.type === 'leave') {
          clearOsDrag()
        } else if (p.type === 'drop') {
          const hit = hitTestOsDrag(p.position)
          clearOsDrag()
          const paths = p.paths ?? []
          if (paths.length === 0) return
          void (async () => {
            try {
              const scan = await scanDroppedPaths(paths)
              if (hit.target === 'sidebar') {
                await importDroppedToLibrary(scan, hit.folderId, hit.playlistId)
              } else {
                const flat: string[] = [...scan.audioFiles]
                const collect = (node: DroppedFolderNode) => {
                  flat.push(...node.audioFiles)
                  for (const sub of node.subfolders) collect(sub)
                }
                for (const folder of scan.folders) collect(folder)
                if (flat.length === 0) {
                  setPlaylistNotice({ kind: 'error', text: tr('В перетащенных элементах не найдено аудиофайлов', 'No audio files found in the dropped items') })
                  return
                }
                await addPaths(flat)
              }
            } catch (e) {
              setPlaylistNotice({ kind: 'error', text: String(e) })
            }
          })()
        }
      })
      .then((fn) => {
        if (cancelled) fn()
        else unlisten = fn
      })

    return () => {
      cancelled = true
      if (unlisten) unlisten()
    }
  }, [addPaths, importDroppedToLibrary])

  useEffect(() => {
    let cancelled = false
    let unlisten: (() => void) | undefined

    void invoke<{ mode: string; paths: string[] } | null>('take_cli_launch_paths')
      .then((req) => {
        if (cancelled || !req || req.mode !== 'open' || !req.paths.length) return
        void addPaths(req.paths)
      })
      .catch(() => {})

    void listen<string[]>('cli://open-files', (ev) => {
      const paths = ev.payload ?? []
      if (paths.length > 0) void addPaths(paths)
    }).then((fn) => {
      if (cancelled) fn()
      else unlisten = fn
    })

    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [addPaths])

  useEffect(() => {
    const isTypingTarget = (target: EventTarget | null) => {
      const el = target as HTMLElement | null
      if (!el) return false
      const tag = el.tagName?.toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return true
      if (el.isContentEditable) return true
      return false
    }

    function onKeyDown(e: KeyboardEvent) {
      if (tagEditorOpen || beatGridJobId != null) return
      if (playlistLibraryOpen || playlistNameDialogOpen) return
      if (taskContextMenu) return
      if (isTypingTarget(e.target)) return
      if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (!settingsOpen && !updateModalOpen) {
          e.preventDefault()
          setShortcutsOpen((v) => !v)
        }
        return
      }
      if (!playingJob || jobs.length === 0) return

      // Чтобы пробел не скроллил страницу и не триггерил "клик по фокусу".
      if (e.code === 'Space' || e.key === ' ') {
        if (e.repeat) return
        e.stopImmediatePropagation()
        e.stopPropagation()
        e.preventDefault()
        togglePause()
        return
      }

      if (e.key === 'ArrowLeft') {
        e.stopImmediatePropagation()
        e.stopPropagation()
        e.preventDefault()
        playPrevTrack()
        return
      }
      if (e.key === 'ArrowRight') {
        e.stopImmediatePropagation()
        e.stopPropagation()
        e.preventDefault()
        playNextTrack()
        return
      }

      const step = 0.05
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.stopImmediatePropagation()
        e.stopPropagation()
        e.preventDefault()
        const dir = e.key === 'ArrowUp' ? 1 : -1
        bumpVolume(dir, step)
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    tagEditorOpen,
    isAnalyzingFiles,
    beatGridJobId,
    playlistLibraryOpen,
    playlistNameDialogOpen,
    taskContextMenu,
    playingJob,
    jobs.length,
    playPrevTrack,
    playNextTrack,
    togglePause,
    bumpVolume,
  ])

  return (
    <div
      className="app-main-bg relative h-screen overflow-hidden"
      onContextMenu={(e) => {
        e.preventDefault()
      }}
    >
      <div className="app-aurora app-aurora-one" />
      <div className="app-aurora app-aurora-two" />
      {osDragTarget === 'table' ? (
        <div
          className="drag-over-backdrop pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
          role="presentation"
          aria-hidden
        >
          <div className="drag-over-card flex flex-col items-center gap-4 rounded-2xl border-2 border-dashed border-[rgb(var(--accent))] bg-[rgb(var(--card))]/95 px-12 py-10 shadow-xl">
            <div className="rounded-full bg-[rgb(var(--accent))]/20 p-4">
              <FileAudio className="h-12 w-12 text-[rgb(var(--accent))]" />
            </div>
            <p className="text-lg font-semibold text-[rgb(var(--fg))]">{tr('Отпустите файлы или папки сюда', 'Drop files or folders here')}</p>
            <p className="text-sm text-[rgb(var(--muted))]">{tr('Аудио будут добавлены в таблицу (папки сканируются рекурсивно)', 'Audio files will be added to the table (folders are scanned recursively)')}</p>
          </div>
        </div>
      ) : null}
      <audio ref={audioRef} className="hidden" />

      <div className="relative z-10 flex h-full w-full flex-col px-4 py-3">
        <header
          data-window-drag-region
          className="relative shrink-0 select-none"
          onDoubleClick={(e) => {
            const target = e.target as HTMLElement
            if (target.closest('button, input, select, textarea, [role="button"]')) return
            void onToggleMaximizeWindow()
          }}
        >
          <div className="space-y-1">
            <div className="relative flex items-center gap-3">
              <div className="relative">
                <div
                  aria-hidden
                  className="pointer-events-none absolute -inset-3 rounded-[22px] bg-[conic-gradient(from_180deg,rgba(79,209,255,0.0),rgba(79,209,255,0.55),rgba(124,131,255,0.50),rgba(236,72,153,0.38),rgba(79,209,255,0.0))] opacity-35 blur-[7px]"
                />
                <div
                  aria-hidden
                  className="pointer-events-none absolute -inset-1 rounded-[22px] bg-[radial-gradient(circle_at_50%_35%,rgba(255,255,255,0.12),transparent_56%)] opacity-30"
                />
                <div className="relative grid h-16 w-16 place-items-center overflow-hidden rounded-2xl bg-[linear-gradient(160deg,rgba(8,12,22,0.85),rgba(12,18,30,0.75))] shadow-[0_10px_30px_rgba(2,6,23,0.30),inset_0_0_0_1px_rgba(var(--accent),0.10)]">
                  <img
                    src="/app-icon.png"
                    alt=""
                    className="h-13 w-13 select-none object-contain"
                    draggable={false}
                  />
                </div>
              </div>
              <div>
                <h1 className="bg-gradient-to-r from-[rgb(var(--fg))] via-[rgb(var(--accent))] to-[rgb(var(--fg))] bg-clip-text text-2xl font-semibold tracking-tight text-transparent">
                  Setmix
                </h1>
                <div className="text-xs text-[rgb(var(--muted))]">dj set &amp; converter tool</div>
              </div>
              <div className="pointer-events-none absolute inset-x-0 top-1/2 z-30 hidden -translate-y-1/2 justify-center md:flex">
                <div className="pointer-events-auto">
                  <SmartSearchBar
                    playlists={playlists}
                    folders={folders}
                    draftJobs={draftJobs}
                    currentJobs={jobs}
                    genresByPath={genresByPath}
                    onRequestHydrateGenres={hydrateGenres}
                    onOpenPlaylist={(pl) => {
                      void loadPlaylistIntoTable(pl).then((err) => {
                        if (err) setPlaylistNotice({ kind: 'error', text: err })
                      })
                    }}
                    onSelectFolder={(folder) => void loadFolderIntoTable(folder)}
                    onOpenTrackInContext={(track: SearchTrackItem) => {
                      const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase()
                      const foundInCurrent = jobs.find((j) => norm(j.inputPath) === track.key)
                      if (foundInCurrent) {
                        setSelectedJobId(foundInCurrent.jobId)
                        window.requestAnimationFrame(() => {
                          const el = document.querySelector(`tr[data-job-id="${foundInCurrent.jobId}"]`) as HTMLElement | null
                          el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
                        })
                        return
                      }
                      const folder = folders.find((f) =>
                        (f.tracks ?? []).some((t) => norm(t.inputPath) === track.key),
                      )
                      if (folder) {
                        pendingScrollPathRef.current = track.key
                        void loadFolderIntoTable(folder)
                        return
                      }
                      if (track.playlistIds[0]) {
                        const pl = playlists.find((p) => p.id === track.playlistIds[0])
                        if (pl) {
                          pendingScrollPathRef.current = track.key
                          void loadPlaylistIntoTable(pl).then((err) => {
                            if (err) {
                              pendingScrollPathRef.current = null
                              setPlaylistNotice({ kind: 'error', text: err })
                            }
                          })
                          return
                        }
                      }
                      if (track.inDraft) {
                        pendingScrollPathRef.current = track.key
                        detachActivePlaylist()
                      }
                    }}
                    onPlayTrack={(track: SearchTrackItem) => {
                      const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase()
                      const existing = jobs.find((j) => norm(j.inputPath) === track.key)
                      if (existing) {
                        onPlayRow(existing)
                      } else {
                        const j = jobFromPlaylistTrack(track.trackSnapshot)
                        addJobsToDraft([j])
                        onPlayRow(j)
                      }
                    }}
                    onAddTrackToDraft={(track: SearchTrackItem) => {
                      addJobsToDraft([jobFromPlaylistTrack(track.trackSnapshot)])
                    }}
                  />
                </div>
              </div>

              <div className="relative z-30 ml-auto flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => setSupportOpen(true)}
                  className="mr-0.5 grid h-7 w-7 place-items-center rounded-lg border border-amber-400/20 bg-amber-500/[0.06] text-amber-300/80 transition hover:border-amber-400/45 hover:bg-amber-500/15 hover:text-amber-200"
                  title={tr('Угостить автора кофе', 'Buy me a coffee')}
                  aria-label={tr('Поддержать проект', 'Support the project')}
                >
                  <Coffee className="h-3.5 w-3.5" />
                </button>

                <button
                  type="button"
                  data-tour="updates"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => {
                    setUpdateModalOpen(true)
                    if (!updateInfo && !updateChecking) void handleCheckUpdate(false)
                  }}
                  className={cn(
                    'mr-1 flex h-7 items-center gap-1.5 rounded-lg border px-2 font-mono text-[11px] font-medium transition',
                    updateInfo?.hasUpdate
                      ? 'border-emerald-400/50 bg-emerald-500/15 text-emerald-200 shadow-[0_0_12px_rgba(16,185,129,0.2)] hover:bg-emerald-500/25'
                      : 'border-white/10 bg-white/[0.04] text-white/60 hover:bg-white/10 hover:text-white',
                  )}
                  title={
                    updateInfo?.hasUpdate
                      ? tr(`Доступно обновление v${updateInfo.latestVersion}`, `Update available: v${updateInfo.latestVersion}`)
                      : tr('Проверить обновления с GitHub', 'Check for updates on GitHub')
                  }
                >
                  {updateInfo?.hasUpdate ? (
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                  ) : null}
                  <span>v{APP_VERSION}</span>
                  {updateInfo?.hasUpdate ? (
                    <span className="hidden text-[10px] font-sans font-semibold sm:inline">
                      → v{updateInfo.latestVersion}
                    </span>
                  ) : null}
                </button>

                <button
                  type="button"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => setShortcutsOpen(true)}
                  className="mr-0.5 grid h-7 w-7 place-items-center rounded-lg border border-white/10 bg-white/[0.04] text-white/65 transition hover:bg-white/10 hover:text-white"
                  title={tr('Горячие клавиши (?)', 'Keyboard shortcuts (?)')}
                  aria-label={tr('Горячие клавиши', 'Keyboard shortcuts')}
                >
                  <Keyboard className="h-3.5 w-3.5" />
                </button>

                <button
                  type="button"
                  data-tour="settings"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => setSettingsOpen(true)}
                  className="mr-1.5 grid h-7 w-7 place-items-center rounded-lg border border-white/10 bg-white/[0.04] text-white/65 transition hover:bg-white/10 hover:text-white"
                  title={tr('Настройки', 'Settings')}
                  aria-label={tr('Настройки', 'Settings')}
                >
                  <Settings className="h-3.5 w-3.5" />
                </button>

                <button
                  type="button"
                  className="grid h-8 w-8 place-items-center rounded-md text-[rgb(var(--muted))] hover:bg-black/10 hover:text-[rgb(var(--fg))] dark:hover:bg-white/10"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => void onMinimizeWindow()}
                  aria-label={tr('Свернуть', 'Minimize')}
                >
                  <WindowMinimizeIcon className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  className="grid h-8 w-8 place-items-center rounded-md text-[rgb(var(--muted))] hover:bg-black/10 hover:text-[rgb(var(--fg))] dark:hover:bg-white/10"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => void onToggleMaximizeWindow()}
                  aria-label={isWindowMaximized ? tr('Восстановить', 'Restore') : tr('Развернуть', 'Maximize')}
                >
                  {isWindowMaximized ? <WindowRestoreIcon className="h-4 w-4" /> : <WindowMaximizeIcon className="h-4 w-4" />}
                </button>
                <button
                  type="button"
                  className="grid h-8 w-8 place-items-center rounded-md text-[rgb(var(--muted))] hover:bg-[rgb(var(--danger))]/20 hover:text-[rgb(var(--danger))]"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => void onCloseWindow()}
                  aria-label={tr('Закрыть', 'Close')}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        </header>

        <section className="mt-3 flex min-h-0 flex-1 gap-3 overflow-hidden">
          <LibrarySidebar
            forceExpand={onboardingPhase === 'welcome'}
            playlists={playlists}
            groups={playlistGroups}
            folders={folders}
            activePlaylistId={activePlaylist?.id ?? null}
            activePlaylistDirty={activePlaylistDirty}
            selectedFolderId={selectedFolderId}
            draftTrackCount={draftJobs.length}
            busy={playlistSaveBusy || isLoadingPlaylist || isConverting}
            trackDragOverPlaylistId={trackDragOverPlaylistId}
            osDragOver={osDragTarget === 'sidebar'}
            osDragOverFolderId={osDragFolderId}
            osDragOverPlaylistId={osDragPlaylistId}
            isAnalyzing={isAnalyzingFiles}
            onAnalyzeLibrary={() => setAnalyzeScope({ kind: 'all' })}
            onAnalyzePlaylist={(pl) => setAnalyzeScope({ kind: 'playlist', playlist: pl })}
            onAnalyzeFolder={(folder) => setAnalyzeScope({ kind: 'folder', folder })}
            onSelectDraft={detachActivePlaylist}
            onSelectFolder={(folder) => void loadFolderIntoTable(folder)}
            onOpenPlaylist={(playlist) => {
              void loadPlaylistIntoTable(playlist).then((err) => {
                if (err) setPlaylistNotice({ kind: 'error', text: err })
              })
            }}
            onNewPlaylist={() => openNewPlaylistDialog()}
            onCreateEmptyPlaylist={createEmptyPlaylistInFolder}
            onRenamePlaylist={async (playlist, name) => {
              const err = await renamePlaylistItem(playlist, name)
              if (err) setPlaylistNotice({ kind: 'error', text: err })
            }}
            onDuplicatePlaylist={async (playlist) => {
              const err = await duplicatePlaylistItem(playlist)
              if (err) setPlaylistNotice({ kind: 'error', text: err })
            }}
            onDeletePlaylist={async (playlist) => {
              const err = await deletePlaylistItem(playlist)
              if (err) setPlaylistNotice({ kind: 'error', text: err })
            }}
            onMovePlaylistToFolder={async (playlistId, folderId) => {
              try {
                await movePlaylistToFolder(playlistId, folderId)
              } catch (e) {
                setPlaylistNotice({ kind: 'error', text: String(e) })
              }
            }}
            onCreateGroup={createPlaylistGroup}
            onRenameGroup={renamePlaylistGroup}
            onDeleteGroup={deletePlaylistGroup}
            onCreateFolder={async (name, parentId) => {
              try {
                await createFolder(name, parentId)
              } catch (e) {
                setPlaylistNotice({ kind: 'error', text: String(e) })
              }
            }}
            onRenameFolder={async (id, name) => {
              try {
                await renameFolder(id, name)
              } catch (e) {
                setPlaylistNotice({ kind: 'error', text: String(e) })
              }
            }}
            onDeleteFolder={async (id) => {
              try {
                await deleteFolder(id)
                if (selectedFolderId === id) setSelectedFolderId(null)
              } catch (e) {
                setPlaylistNotice({ kind: 'error', text: String(e) })
              }
            }}
            onMoveFolder={async (folderId, targetParentId) => {
              try {
                await moveFolder(folderId, targetParentId)
              } catch (e) {
                setPlaylistNotice({ kind: 'error', text: String(e) })
              }
            }}
          />

          <TrackTable
            jobs={jobs}
            covers={covers}
            waves={waves}
            checkedJobIds={checkedJobIds}
            selectedJobId={selectedJobId}
            playingJobId={playingJob?.jobId ?? null}
            playingInputPath={playingJob?.inputPath ?? null}
            isAudioPaused={isAudioPaused}
            isConverting={isConverting}
            isAnalyzingFiles={isAnalyzingFiles}
            analysisTargetCount={analysisTargetCount}
            analysisProgressCurrent={analysisProgressCurrent}
            analysisProgressTotal={analysisProgressTotal}
            isCollectingFileInfo={isCollectingFileInfo}
            analysisError={analysisError}
            ratingBusyJobId={ratingBusyJobId}
            startableCount={startableCount}
            activePlaylistName={activePlaylist?.name ?? null}
            activePlaylistDirty={activePlaylistDirty}
            activeFolderName={selectedFolder?.name ?? null}
            isDraftView={isDraftView}
            draftPathSet={draftPathSet}
            playlistBusy={playlistSaveBusy || isLoadingPlaylist}
            setJobs={setJobs}
            setCheckedJobIds={setCheckedJobIds}
            setSelectedJobId={setSelectedJobId}
            onPickFiles={onPickFiles}
            onAnalyzeFiles={onAnalyzeFiles}
            onApplyCamelotOrder={() => setJobs((cur) => orderJobsByCamelot(cur))}
            onOpenConvertDialog={() => setConvertDialogOpen(true)}
            onOpenExportSetDialog={() => setExportSetDialogOpen(true)}
            onSavePlaylist={() => onSavePlaylistClick()}
            onNewPlaylist={() => openNewPlaylistDialog()}
            onAddJobsToDraft={addJobsToDraft}
            onCreateSetFromJobs={(subset) => openNewPlaylistDialog(subset)}
            onEditGenreForJobs={openBulkGenreModal}
            onRemoveJob={onRemoveJob}
            onRelinkTracks={(targets) => setRelinkTargets(targets)}
            onToggleRowPlayback={onToggleRowPlayback}
            onPlayRow={onPlayRow}
            persistRatingForJob={persistRatingForJob}
            onRemoveSelected={onRemoveSelected}
            onOpenContextMenu={(jobId, x, y) => setTaskContextMenu({ x, y, jobId })}
            onOpenBeatGridEditor={(jobId) => {
              const target = jobs.find((j) => j.jobId === jobId)
              if (target) prepareJobPaused(target)
              setBeatGridHandoff({ timeMs: 0, playing: false })
              setBeatGridJobId(jobId)
            }}
            onTrackDragOverPlaylist={setTrackDragOverPlaylistId}
            onDropTracksToPlaylist={(playlistId, draggedJobs) => {
              void handleDropTracksToPlaylist(playlistId, draggedJobs)
            }}
            setEvaluation={setEvaluation}
            smartSetOpen={smartSetOpen}
            onToggleSmartSet={() => setSmartSetOpen((v) => !v)}
            smartSetOptions={smartSetOptions}
            onChangeSmartSetOptions={setSmartSetOptions}
            onBuildSmartSet={() => void handleBuildSmartSet()}
            smartSetBuilding={smartSetBuilding}
            smartSetVariants={smartSetVariants}
            smartSetActiveVariantIndex={smartSetActiveVariantIndex}
            onSelectSmartSetVariant={handleSelectSmartSetVariant}
            canUndoSmartSet={smartSetUndoJobs != null}
            onUndoSmartSet={handleUndoSmartSet}
            onAuditionTransition={auditionTransition}
            auditioningPairId={auditioningPairId}
          />
        </section>

        {playlistNotice ? (
          <div
            role="status"
            className={cn(
              'setmix-pop-in pointer-events-none fixed bottom-24 left-1/2 z-[246] max-w-[min(620px,86vw)] -translate-x-1/2 rounded-xl border px-4 py-2 text-xs shadow-[0_16px_40px_rgba(2,6,23,0.5)] backdrop-blur-md',
              playlistNotice.kind === 'ok'
                ? 'border-emerald-400/40 bg-[rgba(8,26,24,0.92)] text-emerald-200'
                : 'border-[rgb(var(--danger))]/50 bg-[rgba(34,10,16,0.94)] text-[rgb(var(--danger))]',
            )}
          >
            {playlistNotice.text}
          </div>
        ) : null}

        {playingJob != null ? (
          <PlayerIsland
            playingJob={playingJob}
            coverPath={covers[playingJob.inputPath] ?? null}
            jobsLength={jobs.length}
            playerSrcUrl={playerSrcUrl}
            playerWaveDuration={playerWaveDuration}
            audioCurrentTime={audioCurrentTime}
            isAudioPaused={isAudioPaused}
            volume={volume}
            playingQueueIndex={playingQueueIndex}
            onSeek={seek}
            onTogglePause={togglePause}
            onPrev={playPrevTrack}
            onNext={playNextTrack}
            onToggleMute={onToggleMute}
            onVolumeChange={changeVolume}
            onClose={stopPlayback}
          />
        ) : null}

        {beatGridJobId != null ? (
          <BeatGridEditorModal
            open
            job={jobs.find((j) => j.jobId === beatGridJobId) ?? null}
            sharedAudioRef={audioRef}
            onClose={(handoff) => {
              const closingJob = jobs.find((j) => j.jobId === beatGridJobId) ?? null
              setBeatGridJobId(null)
              setBeatGridHandoff({ timeMs: 0, playing: false })
              if (closingJob && handoff) {
                resumeJobAt(closingJob, handoff.timeMs, handoff.playing, handoff.blobUrl)
              }
            }}
            volume={volume}
            onVolumeChange={changeVolume}
            onToggleMute={onToggleMute}
            initialTimeMs={beatGridHandoff.timeMs}
            initialPlaying={beatGridHandoff.playing}
            onAnalysisSynced={(jobId, bpm) => {
              // Единая система анализа: BPM, посчитанный/прочитанный в
              // редакторе, уходит в таблицу, если там его нет или он иной.
              setJobs((cur) =>
                cur.map((j) => {
                  if (j.jobId !== jobId) return j
                  const curNum = Number((j.analysisBpm ?? '').trim().replace(',', '.'))
                  if (Number.isFinite(curNum) && Math.abs(curNum - bpm) < 0.005) return j
                  return { ...j, analysisBpm: String(Math.round(bpm * 100) / 100) }
                }),
              )
              bumpAnalysisRevision(jobId)
            }}
          />
        ) : null}

        {/* Фиксированная компактная статусная строка внизу приложения. */}
        <AnalysisStatusBar
          isAnalyzing={isAnalyzingFiles}
          analysisProgressCurrent={analysisProgressCurrent}
          analysisProgressTotal={analysisProgressTotal}
          analysisCurrentStep={analysisCurrentStep}
          analysisCurrentFileName={analysisCurrentFileName}
          analysisError={analysisError}
          onCancel={cancelAnalysis}
        />
        {/* footer removed (conversion status now in modal) */}
      </div>
      <TrackContextMenu
        menu={taskContextMenu}
        setMenu={setTaskContextMenu}
        jobs={jobs}
        contextJob={
          taskContextMenu ? jobs.find((job) => job.jobId === taskContextMenu.jobId) ?? null : null
        }
        checkedJobIds={checkedJobIds}
        playingJobId={playingJob?.jobId ?? null}
        playingInputPath={playingJob?.inputPath ?? null}
        isAudioPaused={isAudioPaused}
        playlists={playlists}
        isDraftView={isDraftView}
        onOpenTagEditor={openTagEditor}
        onOpenBeatGridEditor={(jobId) => {
          const target = jobs.find((j) => j.jobId === jobId)
          if (target) prepareJobPaused(target)
          setBeatGridHandoff({ timeMs: 0, playing: false })
          setBeatGridJobId(jobId)
        }}
        onToggleRowPlayback={onToggleRowPlayback}
        onToggleJobChecked={toggleJobChecked}
        onAnalyzeJobs={(jobIds) => void requestAnalyzeJobs(jobIds)}
        onAddJobsToDraft={addJobsToDraft}
        onAddJobsToPlaylist={(playlistId, targetJobs) => {
          void handleDropTracksToPlaylist(playlistId, targetJobs)
        }}
        onCreateSetFromJobs={(subset) => openNewPlaylistDialog(subset)}
        onEditGenreForJobs={openBulkGenreModal}
        onRemoveChecked={onContextMenuRemoveChecked}
        onRemoveJob={onRemoveJob}
      />
      {analysisConfirm ? (
        <div
          className="fixed inset-0 z-[240] grid place-items-center bg-black/75 backdrop-blur-md"
          role="dialog"
          aria-modal
          onMouseDown={() => {
            setAnalysisConfirm(null)
            setOverwriteManualAnalysis(false)
          }}
        >
          <div
            className="w-[min(640px,94vw)] rounded-2xl border border-white/[0.12] bg-[#0d111a]/[0.97] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="text-base font-semibold">
              {analysisConfirm.analyzedCount === 0
                ? tr('Анализ треков', 'Analyze tracks')
                : tr('Повторный анализ?', 'Re-analyze tracks?')}
            </div>
            <div className="mt-2 text-sm text-[rgb(var(--muted))]">
              {analysisConfirm.analyzedCount === 0 ? (
                <>
                  {tr('Будет проанализировано треков:', 'Tracks to analyze:')}{' '}
                  <span className="text-[rgb(var(--fg))]">{analysisConfirm.total}</span>.{' '}
                  {tr('Определим BPM, тональность, сетку и волну.', 'We will detect BPM, key, beatgrid and waveform.')}
                </>
              ) : analysisConfirm.unanalyzedCount > 0 ? (
                <>
                  {tr('Уже есть проанализированные треки. Анализировать только не проанализированные', 'Some tracks are already analyzed. Analyze only missing')}{' '}
                  (<span className="text-[rgb(var(--fg))]">{analysisConfirm.unanalyzedCount}</span>) {tr('или повторить всё', 'or re-analyze all')} (
                  <span className="text-[rgb(var(--fg))]">{analysisConfirm.total}</span>)?
                </>
              ) : (
                <>
                  {tr('Треки уже проанализированы. Провести повторный анализ для', 'Tracks are already analyzed. Re-analyze')}{' '}
                  <span className="text-[rgb(var(--fg))]">{analysisConfirm.total}</span>?
                </>
              )}
            </div>

            {analysisConfirm.analyzedCount > 0 ? (
              <div className="mt-2 text-xs text-[rgb(var(--muted))]">
                {tr('Уже проанализировано:', 'Already analyzed:')} <span className="text-[rgb(var(--fg))]">{analysisConfirm.analyzedCount}</span>
              </div>
            ) : null}

            {analysisConfirm.manualCount > 0 ? (
              <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-xl border border-amber-400/25 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-100">
                <input
                  type="checkbox"
                  className="mt-0.5 accent-amber-400"
                  checked={overwriteManualAnalysis}
                  onChange={(e) => setOverwriteManualAnalysis(e.target.checked)}
                />
                <span>
                  {tr(
                    `Затирать вручную расставленные данные (найдено треков с ручной разметкой: ${analysisConfirm.manualCount})`,
                    `Overwrite manually edited data (tracks with manual markup: ${analysisConfirm.manualCount})`,
                  )}
                  {!overwriteManualAnalysis ? (
                    <span className="mt-1 block text-amber-200/70">
                      {tr(
                        'Без галочки треки с ручной разметкой будут пропущены.',
                        'Without the checkbox, manually edited tracks will be skipped.',
                      )}
                    </span>
                  ) : null}
                </span>
              </label>
            ) : null}

            <BpmRangeSelector value={bpmRange} onChange={setBpmRange} />

            <div className="mt-4 flex flex-nowrap items-center justify-end gap-2">
              <Button
                variant="secondary"
                className="shrink-0 whitespace-nowrap"
                onClick={() => {
                  setAnalysisConfirm(null)
                  setOverwriteManualAnalysis(false)
                }}
              >
                {tr('Отмена', 'Cancel')}
              </Button>
              {analysisConfirm.analyzedCount === 0 ? (
                <Button
                  className="shrink-0 whitespace-nowrap bg-[rgb(var(--accent))] text-white hover:brightness-110"
                  onClick={() => {
                    const jobIds = analysisConfirm.jobIds
                    const overwrite = overwriteManualAnalysis
                    setAnalysisConfirm(null)
                    setOverwriteManualAnalysis(false)
                    void runAnalysisForJobIds(jobIds, 'missingOnly', overwrite)
                  }}
                >
                  {tr(`Анализировать (${analysisConfirm.total})`, `Analyze (${analysisConfirm.total})`)}
                </Button>
              ) : analysisConfirm.unanalyzedCount > 0 ? (
                <>
                  <Button
                    variant="secondary"
                    className="shrink-0 whitespace-nowrap"
                    onClick={() => {
                      const jobIds = analysisConfirm.jobIds
                      const overwrite = overwriteManualAnalysis
                      setAnalysisConfirm(null)
                      setOverwriteManualAnalysis(false)
                      void runAnalysisForJobIds(jobIds, 'missingOnly', overwrite)
                    }}
                  >
                    {tr('Только не проанализированные', 'Missing only')}
                  </Button>
                  <Button
                    className="shrink-0 whitespace-nowrap bg-[rgb(var(--accent))] text-white hover:brightness-110"
                    onClick={() => {
                      const jobIds = analysisConfirm.jobIds
                      const overwrite = overwriteManualAnalysis
                      setAnalysisConfirm(null)
                      setOverwriteManualAnalysis(false)
                      void runAnalysisForJobIds(jobIds, 'all', overwrite)
                    }}
                  >
                    {tr('Повторить всё', 'Re-analyze all')}
                  </Button>
                </>
              ) : (
                <Button
                  className="shrink-0 whitespace-nowrap bg-[rgb(var(--accent))] text-white hover:brightness-110"
                  onClick={() => {
                    const jobIds = analysisConfirm.jobIds
                    const overwrite = overwriteManualAnalysis
                    setAnalysisConfirm(null)
                    setOverwriteManualAnalysis(false)
                    void runAnalysisForJobIds(jobIds, 'all', overwrite)
                  }}
                >
                  {tr('Провести повторный анализ', 'Re-analyze')}
                </Button>
              )}
            </div>
          </div>
        </div>
      ) : null}
      {convertDialogOpen ? (
        <div
          className="fixed inset-0 z-[242] grid place-items-center bg-black/75 backdrop-blur-md"
          role="dialog"
          aria-modal
          onMouseDown={() => setConvertDialogOpen(false)}
        >
          <div
            className="w-[min(560px,92vw)] rounded-2xl border border-white/[0.12] bg-[#0d111a]/[0.97] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="text-base font-semibold">{tr('Конвертация', 'Convert')}</div>
            <div className="mt-2 text-sm text-[rgb(var(--muted))]">
              {checkedJobIds.length > 0
                ? tr(`Будут конвертированы выбранные (${checkedJobIds.length})`, `Selected tracks will be converted (${checkedJobIds.length})`)
                : tr('Будут конвертированы все треки', 'All tracks will be converted')}
            </div>

            <div className="mt-4 grid gap-3">
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-[rgb(var(--muted))]">{tr('Формат', 'Format')}</div>
                <AppSelect
                  value={convertDialogFormat}
                  onValueChange={(v: string) => {
                    setConvertDialogFormat(v)
                    if (v === 'wav') {
                      setConvertDialogQuality('max')
                      return
                    }
                    setConvertDialogQuality(maxQualityForFormat(v))
                  }}
                  options={OUTPUT_FORMATS.map((f) => ({ value: f.value, label: f.label }))}
                />
              </div>

              {convertDialogFormat === 'wav' ? null : (
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-[rgb(var(--muted))]">{tr('Качество', 'Quality')}</div>
                  <AppSelect
                    value={convertDialogQuality}
                    onValueChange={setConvertDialogQuality}
                    options={convertDialogQualityOptions}
                  />
                </div>
              )}

              <div className="rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-3">
                <div className="text-xs font-medium text-[rgb(var(--muted))]">{tr('Куда сохранить (необязательно)', 'Output folder (optional)')}</div>
                <div className="mt-2 flex items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    className="h-9"
                    onClick={() => {
                      void (async () => {
                        const dir = await pickOutputFolder()
                        if (dir) setConvertDialogOutputDir(dir)
                      })()
                    }}
                  >
                    {tr('Выбрать папку', 'Choose folder')}
                  </Button>
                  <div className="min-w-0 flex-1 truncate text-xs text-[rgb(var(--muted))]">
                    {convertDialogOutputDir ? convertDialogOutputDir : tr('По умолчанию (рядом с исходниками)', 'Default (next to source files)')}
                  </div>
                  {convertDialogOutputDir ? (
                    <Button variant="ghost" size="sm" className="h-9" onClick={() => setConvertDialogOutputDir(null)}>
                      {tr('Сбросить', 'Reset')}
                    </Button>
                  ) : null}
                </div>
              </div>

              <label className="flex items-center gap-2 rounded-lg border border-[rgb(var(--border))]/70 bg-black/10 px-3 py-2 text-sm text-[rgb(var(--fg))]">
                <input
                  type="checkbox"
                  className="app-checkbox cursor-pointer"
                  checked={convertDialogReplaceInTable}
                  onChange={(e) => setConvertDialogReplaceInTable(e.target.checked)}
                />
                <span className="text-sm">
                  {tr('После конвертации подгрузить новые файлы в таблицу вместо исходных', 'Replace source rows with converted files after completion')}
                </span>
              </label>
            </div>

            <div className="mt-5 flex gap-2">
              <Button variant="secondary" className="flex-1" onClick={() => setConvertDialogOpen(false)}>
                {tr('Отмена', 'Cancel')}
              </Button>
              <Button
                className="flex-1 bg-[rgb(var(--accent))] text-white hover:brightness-110"
                disabled={isConverting || startableCount === 0}
                onClick={() => {
                  setConvertDialogOpen(false)
                  void startConvertWithDialogOptions()
                }}
              >
                {tr('Конвертировать', 'Convert')}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {exportSetDialogOpen ? (
        <ExportDialog
          jobs={exportSetTargetJobs}
          playlists={playlists}
          activePlaylistId={activePlaylistId}
          activePlaylistName={activePlaylist?.name ?? null}
          activePlaylistDirty={activePlaylistDirty}
          defaultPlaylistName={exportDefaultName}
          onClose={() => setExportSetDialogOpen(false)}
          onAnalyze={(ids) => {
            setExportSetDialogOpen(false)
            void requestAnalyzeJobs(ids)
          }}
        />
      ) : null}
      {isConverting ? (
        <div className="fixed inset-0 z-[243] grid place-items-center bg-black/75 backdrop-blur-md" role="dialog" aria-modal>
          <div className="w-[min(560px,92vw)] rounded-2xl border border-white/[0.12] bg-[#0d111a]/[0.97] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-base font-semibold">{tr('Конвертация', 'Conversion')}</div>
                <div className="mt-1 text-sm text-[rgb(var(--muted))]">
                  {(() => {
                    const batch = convertingBatchIdsRef.current
                    const total = batch.size
                    if (total === 0) return tr('Подготовка…', 'Preparing…')
                    const batchJobs = jobs.filter((j) => batch.has(j.jobId))
                    const done = batchJobs.filter((j) => j.status === 'done' || j.status === 'error').length
                    return tr(`Готово: ${done}/${total}`, `Done: ${done}/${total}`)
                  })()}
                </div>
              </div>
              <div className="text-right text-sm text-[rgb(var(--muted))] tabular-nums">
                {currentEtaSeconds != null && currentEtaSeconds > 0 ? (
                  <div>
                    {tr('Осталось:', 'Remaining:')} <span className="text-[rgb(var(--fg))]">~{formatDuration(currentEtaSeconds)}</span>
                  </div>
                ) : (
                  <div>{tr('Осталось: —', 'Remaining: —')}</div>
                )}
              </div>
            </div>

            <div className="mt-4">
              {(() => {
                const batch = convertingBatchIdsRef.current
                const total = batch.size
                if (total === 0) return <AppProgress value={0} />
                const batchJobs = jobs.filter((j) => batch.has(j.jobId))
                const sum = batchJobs.reduce((s, j) => s + (j.status === 'queued' ? 0 : j.status === 'running' ? j.progressPercent : 100), 0)
                const pct = Math.max(0, Math.min(100, sum / Math.max(1, total)))
                return <AppProgress value={pct} />
              })()}
            </div>

            <div className="mt-4 flex justify-end">
              <Button variant="secondary" size="sm" onClick={() => void cancelConversions()}>
                {tr('Отменить конвертацию', 'Cancel conversion')}
              </Button>
            </div>
            {/* текущий файл скрыт по просьбе */}
          </div>
        </div>
      ) : null}
      <PlaylistLibraryModal
        open={playlistLibraryOpen}
        playlists={playlists}
        loading={playlistsLoading || isLoadingPlaylist}
        loadError={playlistsError}
        activePlaylistId={activePlaylistId}
        activeIsDirty={activePlaylistDirty}
        jobsCount={jobs.length}
        savingId={playlistSavingId}
        deletingId={playlistDeletingId}
        duplicating={playlistDuplicating}
        onClose={() => setPlaylistLibraryOpen(false)}
        onRefresh={() => void refreshPlaylists()}
        onLoad={loadPlaylistIntoTable}
        onSaveCurrent={saveJobsToPlaylist}
        onRename={renamePlaylistItem}
        onDuplicate={duplicatePlaylistItem}
        onDelete={deletePlaylistItem}
      />
      <PlaylistNameDialog
        open={playlistNameDialogOpen}
        title={tr('Создать новый сет', 'Create a new set')}
        description={tr(
          `В новый сет войдут треки из таблицы (${jobs.length} шт.) с метаданными BPM, тональности и оценки. ${
            activePlaylist
              ? `Сет «${activePlaylist.name}» останется в прежней сохранённой версии.`
              : 'Пока сет не создан, треки в таблице остаются черновиком вне сета.'
          }`,
          `The new set will include the table tracks (${jobs.length}) with their BPM, key and rating metadata. ${
            activePlaylist
              ? `Set «${activePlaylist.name}» stays in its previously saved version.`
              : 'Until the set is created, table tracks remain a draft outside any set.'
          }`,
        )}
        initialName={newPlaylistInitialName}
        confirmLabel={tr('Создать сет', 'Create set')}
        groups={playlistGroups}
        onCancel={() => setPlaylistNameDialogOpen(false)}
        onSubmit={createPlaylistFromCurrent}
      />
      <TagEditorModal
        open={tagEditorOpen}
        tagForm={tagForm}
        setTagForm={setTagForm}
        loading={tagEditorLoading}
        saving={tagEditorSaving}
        error={tagEditorError}
        genreFilterActive={genreFilterActive}
        setGenreFilterActive={setGenreFilterActive}
        genreDropdownOpen={genreDropdownOpen}
        setGenreDropdownOpen={setGenreDropdownOpen}
        onBackdropClose={closeTagEditor}
        onDismiss={closeTagEditor}
        onSave={() => void onSaveTags()}
      />

      {/* Массовое изменение стиля (Genre) у выбранных треков */}
      {bulkGenreJobs ? (() => {
        const query = bulkGenreValue.trim().toLowerCase()
        const filteredGenres = query
          ? STATIC_GENRES.filter((g) => matchesWithLayout(g, query)).slice(0, 60)
          : STATIC_GENRES.slice(0, 60)
        return (
          <div
            className="fixed inset-0 z-[270] grid place-items-center bg-black/75 backdrop-blur-md"
            role="dialog"
            aria-modal="true"
            onMouseDown={() => {
              if (!bulkGenreSaving) {
                setBulkGenreJobs(null)
                setBulkGenreDropdownOpen(false)
              }
            }}
          >
            <div
              className="w-[min(440px,92vw)] rounded-2xl border border-white/[0.12] bg-[#0d111a]/[0.97] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <div className="text-base font-semibold text-white">{tr('Изменить стиль (Genre)', 'Change genre')}</div>
              <div className="mt-1.5 text-xs text-white/55">
                {tr('Выбрано треков:', 'Selected tracks:')}{' '}
                <span className="font-mono font-semibold text-sky-300">{bulkGenreJobs.length}</span>.{' '}
                {tr('Оставьте поле пустым, чтобы очистить тег.', 'Leave empty to clear the tag.')}
              </div>

              <div className="relative mt-4">
                <input
                  type="text"
                  autoFocus
                  disabled={bulkGenreSaving}
                  value={bulkGenreValue}
                  placeholder={tr('Например: Melodic Techno, House, Trance…', 'For example: Melodic Techno, House, Trance…')}
                  onFocus={() => setBulkGenreDropdownOpen(true)}
                  onChange={(e) => {
                    setBulkGenreValue(e.target.value)
                    setBulkGenreDropdownOpen(true)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !bulkGenreSaving) {
                      e.preventDefault()
                      void saveBulkGenre()
                    } else if (e.key === 'Escape' && !bulkGenreSaving) {
                      setBulkGenreJobs(null)
                      setBulkGenreDropdownOpen(false)
                    }
                  }}
                  className="h-9 w-full rounded-lg border border-white/15 bg-black/45 px-3 text-sm text-white outline-none transition placeholder:text-white/30 focus:border-sky-400"
                />
                {bulkGenreDropdownOpen && filteredGenres.length > 0 && !bulkGenreSaving ? (
                  <div className="absolute left-0 right-0 top-10 z-20 max-h-52 overflow-y-auto overscroll-contain rounded-lg border border-white/12 bg-[#101521] p-1 shadow-[0_18px_44px_rgba(0,0,0,0.75)]">
                    {filteredGenres.map((genre) => (
                      <button
                        key={genre}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault()
                          setBulkGenreValue(genre)
                          setBulkGenreDropdownOpen(false)
                        }}
                        className="block w-full rounded-md px-2.5 py-1.5 text-left text-xs text-white/85 transition hover:bg-white/10 hover:text-white"
                      >
                        {genre}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              {bulkGenreProgress ? (
                <div className="mt-3 font-mono text-[11px] text-white/55 tabular-nums">
                  {tr('Запись тегов:', 'Writing tags:')} {bulkGenreProgress.current} / {bulkGenreProgress.total}
                </div>
              ) : null}

              <div className="mt-4 flex justify-end gap-2">
                <button
                  type="button"
                  disabled={bulkGenreSaving}
                  onClick={() => {
                    setBulkGenreJobs(null)
                    setBulkGenreDropdownOpen(false)
                  }}
                  className="h-9 rounded-lg border border-white/12 bg-white/[0.04] px-3.5 text-xs font-medium text-white/80 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
                >
                  {tr('Отмена', 'Cancel')}
                </button>
                <button
                  type="button"
                  disabled={bulkGenreSaving}
                  onClick={() => void saveBulkGenre()}
                  className="h-9 rounded-lg bg-gradient-to-r from-sky-500 to-indigo-500 px-3.5 text-xs font-semibold text-white transition hover:from-sky-400 hover:to-indigo-400 disabled:opacity-50"
                >
                  {bulkGenreSaving ? tr('Сохранение…', 'Saving…') : tr('Применить', 'Apply')}
                </button>
              </div>
            </div>
          </div>
        )
      })() : null}

      {/* Подтверждение удаления треков из плейлиста / черновика */}
      {pendingTrackRemove ? (() => {
        const whereLabel = isDraftView
          ? tr('из черновика', 'from the draft')
          : activePlaylist
            ? tr(`из сета «${activePlaylist.name}»`, `from set «${activePlaylist.name}»`)
            : tr('из текущего списка', 'from the current list')
        const nounLabel = isDraftView ? tr('черновика', 'draft') : tr('плейлиста', 'playlist')
        return (
          <div
            className="fixed inset-0 z-[275] grid place-items-center bg-black/75 backdrop-blur-md"
            role="dialog"
            aria-modal="true"
            onMouseDown={() => setPendingTrackRemove(null)}
          >
            <div
              className="w-[min(430px,92vw)] rounded-2xl border border-white/[0.12] bg-[#0d111a]/[0.97] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <div className="text-base font-semibold text-white">
                {pendingTrackRemove.kind === 'single'
                  ? tr('Убрать трек?', 'Remove track?')
                  : pendingTrackRemove.removeAll
                    ? tr(`Очистить список (${pendingTrackRemove.count})?`, `Clear the list (${pendingTrackRemove.count})?`)
                    : tr(`Убрать выбранные треки (${pendingTrackRemove.count})?`, `Remove selected tracks (${pendingTrackRemove.count})?`)}
              </div>
              <div className="mt-2 text-sm leading-relaxed text-white/65">
                {pendingTrackRemove.kind === 'single' ? (
                  <>
                    {tr('Трек', 'Track')} <span className="font-medium text-white">«{pendingTrackRemove.label}»</span>{' '}
                    {tr(`будет убран ${whereLabel}.`, `will be removed ${whereLabel}.`)}
                  </>
                ) : (
                  <>
                    {pendingTrackRemove.removeAll ? tr('Все треки', 'All tracks') : tr('Выбранные треки', 'Selected tracks')} (
                    <span className="font-mono font-semibold text-white">{pendingTrackRemove.count}</span>){' '}
                    {tr(`будут убраны ${whereLabel}.`, `will be removed ${whereLabel}.`)}
                  </>
                )}
                <div className="mt-1.5 text-xs text-white/45">
                  {tr(`Удаление происходит только из ${nounLabel} — сами аудиофайлы на диске останутся на месте.`, `This only removes tracks from the ${nounLabel} — the audio files on disk remain in place.`)}
                </div>
              </div>
              <div className="mt-4 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPendingTrackRemove(null)}
                  className="h-9 rounded-lg border border-white/12 bg-white/[0.04] px-3.5 text-xs font-medium text-white/80 transition hover:bg-white/10 hover:text-white"
                >
                  {tr('Отмена', 'Cancel')}
                </button>
                <button
                  type="button"
                  onClick={confirmTrackRemove}
                  className="h-9 rounded-lg bg-red-600 px-3.5 text-xs font-semibold text-white transition hover:bg-red-500"
                >
                  {tr('Убрать', 'Remove')}
                </button>
              </div>
            </div>
          </div>
        )
      })() : null}

      {/* Запрос на анализ новых добавленных треков */}
      {newTracksAnalyzePrompt ? (
        <div
          className="fixed inset-0 z-[260] grid place-items-center bg-black/75 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
          onMouseDown={() => setNewTracksAnalyzePrompt(null)}
        >
          <div
            className="w-[min(430px,92vw)] rounded-2xl border border-white/[0.12] bg-[#0d111a]/[0.97] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="text-base font-semibold text-white">{tr('Провести анализ новых треков?', 'Analyze newly added tracks?')}</div>
            <div className="mt-2 text-sm leading-relaxed text-white/60">
              {tr('Добавлено новых треков без анализа:', 'Newly added unanalyzed tracks:')}{' '}
              <span className="font-mono font-semibold text-sky-300">{newTracksAnalyzePrompt.count}</span>.{' '}
              {tr(
                'Анализ определит BPM, тональность (Key), сетку и волну. Воспроизведение не остановится.',
                'Analysis detects BPM, Camelot key, beatgrid and waveform. Playback will continue.',
              )}
            </div>
            <BpmRangeSelector value={bpmRange} onChange={setBpmRange} />
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setNewTracksAnalyzePrompt(null)}
                className="h-9 rounded-lg border border-white/12 bg-white/[0.04] px-3.5 text-xs font-medium text-white/80 transition hover:bg-white/10 hover:text-white"
              >
                {tr('Позже', 'Later')}
              </button>
              <button
                type="button"
                onClick={() => {
                  const ids = newTracksAnalyzePrompt.jobIds
                  setNewTracksAnalyzePrompt(null)
                  void runAnalysisForJobIds(ids, 'missingOnly')
                }}
                className="h-9 rounded-lg bg-gradient-to-r from-sky-500 to-indigo-500 px-3.5 text-xs font-semibold text-white transition hover:from-sky-400 hover:to-indigo-400"
              >
                {tr(`Анализировать (${newTracksAnalyzePrompt.count})`, `Analyze (${newTracksAnalyzePrompt.count})`)}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Модальное окно анализа библиотеки / плейлиста / папки */}
      {analyzeScope
        ? (() => {
            const normKey = (p: string) => p.replace(/\\/g, '/').toLowerCase()
            const uniqueByPath = new Map<string, { inputPath: string; inputName: string; analyzed: boolean }>()
            const addUnique = (t: {
              inputPath: string
              inputName?: string | null
              analysisBpm?: string | null
              analysisCamelotKey?: string | null
            }) => {
              const key = normKey(t.inputPath)
              const analyzed = isJobAnalyzed(t)
              const existing = uniqueByPath.get(key)
              if (!existing) {
                uniqueByPath.set(key, {
                  inputPath: t.inputPath,
                  inputName: t.inputName || basename(t.inputPath),
                  analyzed,
                })
              } else if (analyzed && !existing.analyzed) {
                existing.analyzed = true
              }
            }
            if (analyzeScope.kind === 'playlist') {
              for (const t of analyzeScope.playlist.tracks) addUnique(t)
            } else if (analyzeScope.kind === 'folder') {
              if (analyzeScopeIncludeSubfolders) {
                const collectFolderIds = (rootId: string): Set<string> => {
                  const ids = new Set<string>([rootId])
                  let added = true
                  while (added) {
                    added = false
                    for (const f of folders) {
                      if (f.parentId && ids.has(f.parentId) && !ids.has(f.id)) {
                        ids.add(f.id)
                        added = true
                      }
                    }
                  }
                  return ids
                }
                const targetIds = collectFolderIds(analyzeScope.folder.id)
                for (const folder of folders) {
                  if (targetIds.has(folder.id)) {
                    for (const t of folder.tracks ?? []) addUnique(t)
                  }
                }
              } else {
                for (const t of analyzeScope.folder.tracks ?? []) addUnique(t)
              }
            } else {
              for (const pl of playlists) {
                for (const t of pl.tracks) addUnique(t)
              }
              for (const folder of folders) {
                for (const t of folder.tracks ?? []) addUnique(t)
              }
              for (const j of jobs) addUnique(j)
            }
            const allItems = Array.from(uniqueByPath.values())
            const missingItems = allItems.filter((it) => !it.analyzed)
            const scopeTitle =
              analyzeScope.kind === 'playlist'
                ? tr(`Анализ плейлиста «${analyzeScope.playlist.name}»`, `Analyze playlist “${analyzeScope.playlist.name}”`)
                : analyzeScope.kind === 'folder'
                  ? tr(`Анализ папки «${analyzeScope.folder.name}»`, `Analyze folder “${analyzeScope.folder.name}”`)
                  : tr('Анализ всей библиотеки', 'Analyze entire library')
            const scopeLabel =
              analyzeScope.kind === 'playlist'
                ? tr('в плейлисте', 'in playlist')
                : analyzeScope.kind === 'folder'
                  ? tr('в папке', 'in folder')
                  : tr('в библиотеке', 'in library')

            const runLib = (items: Array<{ inputPath: string; inputName: string }>, overwriteManual = false) => {
              setAnalyzeScope(null)
              if (items.length === 0) return
              const updates = new Map<string, { bpm: string | null; key: string | null }>()
              void (async () => {
                await analyzeLibraryPaths(items, (inputPath, bpm, camelotKey) => {
                  const key = normKey(inputPath)
                  updates.set(key, { bpm, key: camelotKey })
                  setJobs((cur) =>
                    cur.map((j) =>
                      normKey(j.inputPath) === key
                        ? { ...j, analysisBpm: bpm, analysisCamelotKey: camelotKey }
                        : j,
                    ),
                  )
                  const matchingJob = jobs.find((j) => normKey(j.inputPath) === key)
                  if (matchingJob) bumpAnalysisRevision(matchingJob.jobId)
                }, overwriteManual)
                if (updates.size === 0) return
                for (const pl of playlists) {
                  let changed = false
                  const nextTracks = pl.tracks.map((t) => {
                    const u = updates.get(normKey(t.inputPath))
                    if (!u) return t
                    if (t.analysisBpm === u.bpm && t.analysisCamelotKey === u.key) return t
                    changed = true
                    return { ...t, analysisBpm: u.bpm, analysisCamelotKey: u.key }
                  })
                  if (changed) {
                    try {
                      await saveExistingPlaylist(pl, nextTracks)
                    } catch {
                      /* ignore */
                    }
                  }
                }
                for (const folder of folders) {
                  const fTracks = folder.tracks ?? []
                  if (fTracks.length === 0) continue
                  let changed = false
                  const nextTracks = fTracks.map((t) => {
                    const u = updates.get(normKey(t.inputPath))
                    if (!u) return t
                    if (t.analysisBpm === u.bpm && t.analysisCamelotKey === u.key) return t
                    changed = true
                    return { ...t, analysisBpm: u.bpm, analysisCamelotKey: u.key }
                  })
                  if (changed) {
                    try {
                      await updateFolderTracks(folder.id, nextTracks)
                    } catch {
                      /* ignore */
                    }
                  }
                }
                setPlaylistNotice({ kind: 'ok', text: tr(`Анализ библиотеки завершён · треков: ${updates.size}`, `Library analysis complete · tracks: ${updates.size}`) })
              })()
            }

            const manualCount = analyzeScopeManual.manualCount
            const manualBlocked = analyzeScopeManual.loading

            return (
              <div
                className="fixed inset-0 z-[265] grid place-items-center bg-black/75 backdrop-blur-md"
                role="dialog"
                aria-modal="true"
                onMouseDown={() => setAnalyzeScope(null)}
              >
                <div
                  className="w-[min(640px,94vw)] rounded-2xl border border-white/[0.12] bg-[#0d111a]/[0.97] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl"
                  onMouseDown={(e) => e.stopPropagation()}
                >
                  <div className="text-base font-semibold text-white">{scopeTitle}</div>
                  <div className="mt-2 text-sm leading-relaxed text-white/60">
                    {tr(`Всего уникальных треков ${scopeLabel}:`, `Total unique tracks ${scopeLabel}:`)}{' '}
                    <span className="font-mono font-semibold text-white">{allItems.length}</span>.
                    <br />
                    {tr('Без анализа:', 'Not analyzed:')}{' '}
                    <span className="font-mono font-semibold text-sky-300">{missingItems.length}</span>.
                    <br />
                    <span className="text-xs text-white/40">
                      {tr(
                        'Воспроизведение продолжится без пауз; BPM и тональность обновятся во всех сетах.',
                        'Playback continues uninterrupted; BPM and key update across all sets.',
                      )}
                    </span>
                  </div>
                  {analyzeScope.kind === 'folder' ? (
                    <label className="mt-3 flex cursor-pointer items-center gap-2.5 rounded-xl border border-white/[0.1] bg-white/[0.04] px-3 py-2 text-xs text-white/85 transition hover:bg-white/[0.07]">
                      <input
                        type="checkbox"
                        className="app-checkbox shrink-0 cursor-pointer"
                        checked={analyzeScopeIncludeSubfolders}
                        onChange={(e) => setAnalyzeScopeIncludeSubfolders(e.target.checked)}
                      />
                      <span>
                        {tr('Включая подпапки', 'Include subfolders')}
                      </span>
                    </label>
                  ) : null}
                  {manualCount > 0 ? (
                    <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-xl border border-amber-400/25 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-100">
                      <input
                        type="checkbox"
                        className="mt-0.5 accent-amber-400"
                        checked={analyzeScopeManual.checked}
                        onChange={(e) => setAnalyzeScopeManual((s) => ({ ...s, checked: e.target.checked }))}
                      />
                      <span>
                        {tr(
                          `Затирать вручную расставленные данные (найдено треков с ручной разметкой: ${manualCount})`,
                          `Overwrite manually edited data (tracks with manual markup: ${manualCount})`,
                        )}
                        {!analyzeScopeManual.checked ? (
                          <span className="mt-1 block text-amber-200/70">
                            {tr(
                              'Без галочки треки с ручной разметкой будут пропущены.',
                              'Without the checkbox, manually edited tracks will be skipped.',
                            )}
                          </span>
                        ) : null}
                      </span>
                    </label>
                  ) : null}
                  <BpmRangeSelector value={bpmRange} onChange={setBpmRange} />
                  <div className="mt-4 flex flex-nowrap items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setAnalyzeScope(null)}
                      className="h-9 shrink-0 whitespace-nowrap rounded-lg border border-white/12 bg-white/[0.04] px-3.5 text-xs font-medium text-white/80 transition hover:bg-white/10 hover:text-white"
                    >
                      {tr('Отмена', 'Cancel')}
                    </button>
                    {allItems.length > 0 ? (
                      <button
                        type="button"
                        disabled={manualBlocked}
                        onClick={() => runLib(allItems, analyzeScopeManual.checked)}
                        className="h-9 shrink-0 whitespace-nowrap rounded-lg border border-white/15 bg-white/[0.08] px-3.5 text-xs font-medium text-white transition hover:bg-white/15 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {tr(`Пересчитать все (${allItems.length})`, `Re-analyze all (${allItems.length})`)}
                      </button>
                    ) : null}
                    {missingItems.length > 0 ? (
                      <button
                        type="button"
                        disabled={manualBlocked}
                        onClick={() => runLib(missingItems, analyzeScopeManual.checked)}
                        className="h-9 shrink-0 whitespace-nowrap rounded-lg bg-gradient-to-r from-sky-500 to-indigo-500 px-3.5 text-xs font-semibold text-white transition hover:from-sky-400 hover:to-indigo-400 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {tr(`Анализировать новые (${missingItems.length})`, `Analyze new (${missingItems.length})`)}
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            )
          })()
        : null}
      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onRestartTour={restartOnboardingTour}
        onOpenSupport={() => setSupportOpen(true)}
        hasUpdate={Boolean(updateInfo?.hasUpdate)}
        latestVersion={updateInfo?.latestVersion ?? null}
        onCheckUpdates={() => {
          setUpdateModalOpen(true)
          if (!updateInfo && !updateChecking) void handleCheckUpdate(false)
        }}
        canClearLibrary={playlists.length > 0 || folders.length > 0}
        busy={playlistSaveBusy || isLoadingPlaylist || isConverting || isAnalyzingFiles}
        onDatabaseRestored={async () => {
          setActivePlaylistId(null)
          setSelectedFolderId(null)
          setActivePlaylistBaseline(null)
          setJobs([])
          setCheckedJobIds([])
          setSelectedJobId(null)
          await refreshPlaylists()
        }}
        onClearLibrary={async () => {
          try {
            await clearLibrary()
            setActivePlaylistId(null)
            setSelectedFolderId(null)
            setActivePlaylistBaseline(null)
            setJobs([])
            setCheckedJobIds([])
            setSelectedJobId(null)
            setSettingsOpen(false)
            setPlaylistNotice({ kind: 'ok', text: tr('Библиотека и база анализа очищены', 'Library and analysis database cleared') })
          } catch (e) {
            setPlaylistNotice({ kind: 'error', text: String(e) })
          }
        }}
      />

      {/* Модальное окно обновлений с GitHub */}
      {updateModalOpen ? (
        <div
          className="fixed inset-0 z-[280] grid place-items-center bg-black/75 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
          onMouseDown={() => {
            if (updateDownloading) handleCancelUpdateDownload()
            setUpdateModalOpen(false)
          }}
        >
          <div
            className="w-[min(560px,94vw)] rounded-2xl border border-white/[0.12] bg-[#0d111a]/[0.97] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-base font-semibold text-white">
                  {tr('Обновления Setmix', 'Setmix Updates')}
                </div>
                <div className="mt-0.5 font-mono text-xs text-white/45">
                  {tr('Текущая версия:', 'Current version:')} v{APP_VERSION}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (updateDownloading) handleCancelUpdateDownload()
                  setUpdateModalOpen(false)
                }}
                className="grid h-7 w-7 place-items-center rounded-lg text-white/50 transition hover:bg-white/10 hover:text-white"
                aria-label={tr('Закрыть', 'Close')}
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 rounded-lg border border-white/[0.08] bg-black/30 p-3.5 text-sm">
              {updateChecking ? (
                <div className="flex items-center gap-2 text-white/70">
                  <RefreshCw className="h-4 w-4 animate-spin text-sky-400" />
                  <span>{tr('Проверка релизов на GitHub…', 'Checking GitHub releases…')}</span>
                </div>
              ) : updateError ? (
                <div className="text-xs leading-relaxed text-red-300">{updateError}</div>
              ) : updateInfo?.hasUpdate ? (
                <div className="space-y-2">
                  <div className="flex items-center gap-2 font-semibold text-emerald-300">
                    <Download className="h-4 w-4" />
                    <span>
                      {tr('Доступна новая версия', 'New version available')}: v{updateInfo.latestVersion}
                    </span>
                  </div>
                  {updateInfo.assetName ? (
                    <div className="font-mono text-[11px] text-white/50">
                      {updateInfo.assetName}
                      {updateInfo.assetSize ? ` · ${(updateInfo.assetSize / (1024 * 1024)).toFixed(1)} MB` : ''}
                    </div>
                  ) : null}
                  {updateInfo.releaseNotes ? (
                    <div className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-md border border-white/[0.06] bg-black/35 p-2.5 text-xs leading-relaxed text-white/70">
                      {updateInfo.releaseNotes}
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="flex items-center gap-2 text-sky-200">
                  <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                  <span>
                    {tr('У вас установлена актуальная версия', 'You are on the latest version')} (v{APP_VERSION})
                  </span>
                </div>
              )}

              {updateDownloading && updateProgress ? (
                <div className="mt-3 space-y-1.5">
                  <AppProgress value={updateProgress.percent} />
                  <div className="flex justify-between font-mono text-[11px] text-white/55 tabular-nums">
                    <span>
                      {(updateProgress.downloaded / (1024 * 1024)).toFixed(1)} MB
                      {updateProgress.total ? ` / ${(updateProgress.total / (1024 * 1024)).toFixed(1)} MB` : ''}
                    </span>
                    <span>{Math.round(updateProgress.percent)}%</span>
                  </div>
                </div>
              ) : null}

              {updateDownloadedPath ? (
                <div className="mt-3 rounded-md border border-emerald-400/25 bg-emerald-500/10 p-2 text-xs text-emerald-200">
                  {tr('Обновление загружено. Приложение обновится и перезапустится автоматически…', 'Update downloaded. The app will install and restart automatically…')}
                </div>
              ) : null}
            </div>

            <div className="mt-4 flex flex-nowrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => void openExternalUrl(updateInfo?.releaseUrl || GITHUB_RELEASES_URL)}
                className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-white/12 bg-white/[0.04] px-3 text-xs font-medium text-white/75 transition hover:bg-white/10 hover:text-white"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {tr('Открыть GitHub', 'Open GitHub')}
              </button>

              <div className="flex shrink-0 flex-nowrap items-center gap-2">
                <button
                  type="button"
                  disabled={updateChecking || updateDownloading}
                  onClick={() => void handleCheckUpdate(false)}
                  className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-white/12 bg-white/[0.04] px-3 text-xs font-medium text-white/80 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
                >
                  <RefreshCw className={cn('h-3.5 w-3.5', updateChecking && 'animate-spin')} />
                  {tr('Проверить', 'Check')}
                </button>
                {updateDownloading ? (
                  <button
                    type="button"
                    onClick={handleCancelUpdateDownload}
                    className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-red-400/40 bg-red-500/15 px-3.5 text-xs font-semibold text-red-200 transition hover:bg-red-500/25"
                  >
                    <X className="h-3.5 w-3.5" />
                    {tr('Отменить', 'Cancel')}
                  </button>
                ) : updateInfo?.hasUpdate && updateInfo.downloadUrl && updateInfo.assetName ? (
                  <button
                    type="button"
                    onClick={() => void handleDownloadUpdate()}
                    className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-gradient-to-r from-emerald-500 to-sky-500 px-3.5 text-xs font-semibold text-white transition hover:brightness-110"
                  >
                    <Download className="h-3.5 w-3.5" />
                    {tr('Обновить и перезапустить', 'Update & restart')}
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      ) : null}

      <ShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

      <SupportModal open={supportOpen} onClose={() => setSupportOpen(false)} />

      {relinkTargets ? (
        <div
          className="fixed inset-0 z-[265] grid place-items-center bg-black/70 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          onMouseDown={() => {
            if (!relinkBusy) setRelinkTargets(null)
          }}
        >
          <div
            className="setmix-pop-in w-[min(440px,92vw)] rounded-2xl border border-white/[0.12] bg-[#0d1424]/95 p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)]"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/30">
                  <FolderSearch className="h-4 w-4" />
                </span>
                <div>
                  <div className="text-sm font-semibold text-white">
                    {relinkTargets.length === 1
                      ? tr('Найти перемещённый трек', 'Locate moved track')
                      : tr(`Массовый поиск треков (${relinkTargets.length})`, `Bulk locate tracks (${relinkTargets.length})`)}
                  </div>
                  <div className="text-[11px] text-white/45">
                    {relinkTargets.length === 1
                      ? relinkTargets[0]!.inputName || basename(relinkTargets[0]!.inputPath)
                      : tr('Укажите папку, в которой нужно найти файлы', 'Choose a folder to search for missing files')}
                  </div>
                </div>
              </div>
              <button
                type="button"
                disabled={relinkBusy}
                onClick={() => setRelinkTargets(null)}
                className="grid h-7 w-7 place-items-center rounded-lg text-white/45 hover:bg-white/10 hover:text-white disabled:opacity-40"
                aria-label={tr('Закрыть', 'Close')}
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="mt-3 text-xs leading-relaxed text-white/60">
              {relinkTargets.length === 1
                ? tr(
                    'Можно выбрать конкретный файл вручную или указать папку — Setmix найдёт трек рекурсивно по имени файла.',
                    'You can pick the exact file manually or select a folder — Setmix will scan it recursively by filename.',
                  )
                : tr(
                    'Setmix рекурсивно просканирует выбранную папку и автоматически перепривяжет все найденные треки по имени файла.',
                    'Setmix will scan the selected folder recursively and automatically relink all matching tracks by filename.',
                  )}
            </p>

            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                disabled={relinkBusy}
                onClick={() => setRelinkTargets(null)}
                className="h-9 rounded-lg border border-white/12 bg-white/[0.04] px-3 text-xs font-medium text-white/80 transition hover:bg-white/10 disabled:opacity-40"
              >
                {tr('Отмена', 'Cancel')}
              </button>
              {relinkTargets.length === 1 ? (
                <button
                  type="button"
                  disabled={relinkBusy}
                  onClick={() => void handleRelinkSingleFile(relinkTargets[0]!)}
                  className="h-9 rounded-lg border border-white/15 bg-white/[0.08] px-3.5 text-xs font-semibold text-white transition hover:bg-white/15 disabled:opacity-40"
                >
                  {tr('Выбрать файл…', 'Pick file…')}
                </button>
              ) : null}
              <button
                type="button"
                disabled={relinkBusy}
                onClick={() => void handleRelinkFolderScan(relinkTargets)}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-gradient-to-r from-amber-500 to-orange-500 px-3.5 text-xs font-semibold text-slate-950 transition hover:brightness-110 disabled:opacity-40"
              >
                <FolderSearch className="h-3.5 w-3.5" />
                {relinkBusy
                  ? tr('Поиск…', 'Searching…')
                  : relinkTargets.length === 1
                    ? tr('Найти в папке…', 'Search folder…')
                    : tr('Найти все в папке…', 'Search all in folder…')}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <OnboardingTour
        open={onboardingPhase !== null && beatGridJobId == null && !settingsOpen && !updateModalOpen}
        phase={onboardingPhase ?? 'welcome'}
        onFinish={completeOnboardingPhase}
        onSkip={completeOnboardingPhase}
      />
    </div>
  )
}

export default App
