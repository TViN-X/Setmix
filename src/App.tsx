import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react'
import { listen } from '@tauri-apps/api/event'
import { invoke } from '@tauri-apps/api/core'
import { FileAudio, X } from 'lucide-react'
import { Button } from './components/ui/button'
import { AppSelect } from './components/ui/select'
import { AppProgress } from './components/ui/progress'
import { AnalysisStatusBar } from './features/app/components/AnalysisStatusBar'
import { RightWorkspacePanel } from './features/app/components/RightWorkspacePanel'
import { ExportDialog } from './features/app/components/ExportDialog'
import { TagEditorModal } from './features/app/components/TagEditorModal'
import { BeatGridEditorModal } from './features/app/components/BeatGridEditorModal'
import { PlayerIsland } from './features/player/PlayerIsland'
import { TrackContextMenu } from './features/table/TrackContextMenu'
import { TrackTable } from './features/table/TrackTable'
import { orderJobsByCamelot } from './features/set/camelot-order'
import { cn } from './lib/cn'
import { formatDuration } from './lib/format'
import { basename } from './lib/path'
import { pickAudioFiles, pickOutputFolder } from './lib/tauri-dialog'
import { getFileInfos } from './lib/tauri-files'
import { getFallbackTagsForPath } from './lib/tauri-tags'
import { WindowMaximizeIcon, WindowMinimizeIcon, WindowRestoreIcon } from './features/app/components/WindowIcons'
import { OUTPUT_FORMATS, QUALITY_BY_FORMAT } from './features/app/constants'
import { createJobId, maxQualityForFormat } from './features/app/helpers'
import type { Job, TaskContextMenuState, WorkspaceMode } from './features/app/types'
import { usePlayer } from './features/app/hooks/usePlayer'
import { useWindowControls } from './features/app/hooks/useWindowControls'
import { useConversionQueue } from './features/app/hooks/useConversionQueue'
import { useTagEditor } from './features/app/hooks/useTagEditor'
import { useAudioAnalysis } from './features/app/hooks/useAudioAnalysis'
import { useTrackCovers } from './features/app/hooks/useTrackCovers'
import { useTrackWaves } from './features/app/hooks/useTrackWaves'
import { PlaylistLibraryModal } from './features/playlists/PlaylistLibraryModal'
import { PlaylistNameDialog } from './features/playlists/PlaylistNameDialog'
import { usePlaylists } from './features/playlists/usePlaylists'
import {
  grantPlaylistAssets,
  jobFromPlaylistTrack,
  playlistNameError,
  playlistTrackFromJob,
  resolvePlaylistTracks,
  samePlaylistSnapshot,
  suggestPlaylistName,
  type Playlist,
  type PlaylistTrack,
} from './features/playlists/playlists'

function App() {
  const [workspaceMode] = useState<WorkspaceMode>('set')
  const [rightPanelCollapsed, setRightPanelCollapsed] = useState(false)
  const [jobs, setJobs] = useState<Job[]>([])
  const [outputFormat, setOutputFormat] = useState<string>('mp3')
  const [quality, setQuality] = useState<string>(() => maxQualityForFormat('mp3'))
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null)
  const [checkedJobIds, setCheckedJobIds] = useState<string[]>([])
  const [isDragOver, setIsDragOver] = useState(false)
  const [isCollectingFileInfo, setIsCollectingFileInfo] = useState(false)
  const [taskContextMenu, setTaskContextMenu] = useState<TaskContextMenuState | null>(null)

  const [convertDialogOpen, setConvertDialogOpen] = useState(false)
  const [convertDialogFormat, setConvertDialogFormat] = useState(outputFormat)
  const [convertDialogQuality, setConvertDialogQuality] = useState(quality)
  const [convertDialogOutputDir, setConvertDialogOutputDir] = useState<string | null>(null)
  const [convertDialogReplaceInTable, setConvertDialogReplaceInTable] = useState(true)

  const [exportSetDialogOpen, setExportSetDialogOpen] = useState(false)

  // Библиотека сохранённых сетов (плейлистов) и состояние активного сета.
  const playlistsStore = usePlaylists()
  const {
    playlists,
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
  } = playlistsStore
  const [activePlaylistId, setActivePlaylistId] = useState<string | null>(null)
  // Снимок треков, от которого считается «есть несохранённые изменения».
  const [activePlaylistBaseline, setActivePlaylistBaseline] = useState<PlaylistTrack[] | null>(null)
  const [playlistLibraryOpen, setPlaylistLibraryOpen] = useState(false)
  const [playlistNameDialogOpen, setPlaylistNameDialogOpen] = useState(false)
  const [beatGridJobId, setBeatGridJobId] = useState<string | null>(null)
  const [newPlaylistInitialName, setNewPlaylistInitialName] = useState('')
  const [isLoadingPlaylist, setIsLoadingPlaylist] = useState(false)
  const [playlistNotice, setPlaylistNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [playlistDuplicating, setPlaylistDuplicating] = useState(false)

  const activePlaylist = useMemo(
    () => (activePlaylistId ? playlists.find((p) => p.id === activePlaylistId) ?? null : null),
    [playlists, activePlaylistId],
  )
  const activePlaylistDirty =
    activePlaylist != null && !samePlaylistSnapshot(activePlaylistBaseline ?? [], jobs.map(playlistTrackFromJob))
  const playlistSaveBusy = playlistCreating || playlistSavingId != null || playlistDuplicating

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

  const player = usePlayer(jobs)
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
      setJobs((current) => {
        const existing = new Set(current.map((job) => job.inputPath))
        const nextJobs: Job[] = infos
          .filter((info) => !existing.has(info.path))
          .map((info) => {
            const fallback = getFallbackTagsForPath(info.path)
            return {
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
              status: 'queued',
              progressPercent: 0,
            }
          })
        return [...nextJobs, ...current]
      })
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
  const [analysisRevisions, setAnalysisRevisions] = useState<Record<string, number>>({})
  const bumpAnalysisRevision = useCallback((jobId: string) => {
    setAnalysisRevisions((cur) => ({ ...cur, [jobId]: (cur[jobId] ?? 0) + 1 }))
  }, [])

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
    analysisTargetCount,
    runAnalysisForJobIds,
    requestAnalyzeJobs,
    onAnalyzeFiles,
    cancelAnalysis,
  } = analysis

  const tag = useTagEditor({
    jobs,
    setJobs,
    playingJobId: playingJob?.jobId ?? null,
    stopPlayback,
    isConverting,
    isAnalyzingFiles,
  })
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
    return opts
  }, [convertDialogFormat])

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
        ? `${activePlaylist.name} (изменения)`
        : activePlaylist.name
    }
    if (checkedJobIds.length > 0) return 'Выборка из таблицы'
    return jobs.length > 0 ? suggestPlaylistName(playlists) : 'Setmix'
  }, [activePlaylist, activePlaylistDirty, checkedJobIds.length, jobs.length, playlists])

  function onRemoveJob(jobId: string) {
    if (playingJob?.jobId === jobId) stopPlayback()
    if (selectedJobId === jobId) setSelectedJobId(null)
    setJobs((current) => current.filter((job) => job.jobId !== jobId))
  }

  function onRemoveSelected(selectedIds: Set<string>, removeAll: boolean) {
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

  function toggleJobChecked(jobId: string) {
    setCheckedJobIds((current) =>
      current.includes(jobId) ? current.filter((id) => id !== jobId) : [...current, jobId],
    )
  }

  function onContextMenuRemoveChecked() {
    const selectedIds = new Set(checkedJobIds)
    if (playingJob != null && selectedIds.has(playingJob.jobId)) stopPlayback()
    setJobs((current) => current.filter((item) => !selectedIds.has(item.jobId)))
    if (selectedJobId != null && selectedIds.has(selectedJobId)) setSelectedJobId(null)
    setCheckedJobIds([])
  }

  // ── Библиотека сетов: сохранение / загрузка / переименование / удаление ──

  function playlistOpsBlockedReason(): string | null {
    if (isConverting) return 'Дождитесь окончания конвертации'
    if (isAnalyzingFiles) return 'Дождитесь окончания анализа файлов'
    return null
  }

  function openNewPlaylistDialog() {
    const blocked = playlistOpsBlockedReason()
    if (blocked) {
      setPlaylistNotice({ kind: 'error', text: blocked })
      return
    }
    if (jobs.length === 0) {
      setPlaylistNotice({ kind: 'error', text: 'В таблице нет треков — добавьте их перед сохранением сета' })
      return
    }
    setNewPlaylistInitialName(suggestPlaylistName(playlists))
    setPlaylistNameDialogOpen(true)
  }

  /** Записать текущую таблицу в существующий сет (id, имя и createdAt сохраняются). */
  async function saveJobsToPlaylist(playlist: Playlist): Promise<string | null> {
    const blocked = playlistOpsBlockedReason()
    if (blocked) return blocked
    if (jobs.length === 0) return 'В таблице нет треков — добавьте их перед сохранением сета'
    try {
      const saved = await saveExistingPlaylist(playlist, jobs.map(playlistTrackFromJob))
      setActivePlaylistId(saved.id)
      setActivePlaylistBaseline(saved.tracks)
      setPlaylistNotice({ kind: 'ok', text: `Сет «${saved.name}» сохранён` })
      return null
    } catch (e) {
      return String(e)
    }
  }

  async function persistActivePlaylist(): Promise<string | null> {
    if (!activePlaylist) return 'Сет не выбран'
    return saveJobsToPlaylist(activePlaylist)
  }

  async function createPlaylistFromCurrent(name: string): Promise<string | null> {
    const blocked = playlistOpsBlockedReason()
    if (blocked) return blocked
    if (jobs.length === 0) return 'В таблице нет треков — добавьте их перед сохранением сета'
    const err = playlistNameError(name, playlists)
    if (err) return err
    try {
      const saved = await saveNewPlaylist(name, jobs.map(playlistTrackFromJob))
      setActivePlaylistId(saved.id)
      setActivePlaylistBaseline(saved.tracks)
      setPlaylistNameDialogOpen(false)
      setPlaylistNotice({ kind: 'ok', text: `Сет «${saved.name}» сохранён в библиотеку` })
      return null
    } catch (e) {
      return String(e)
    }
  }

  /** Загрузить сет в таблицу: перечитать метаданные с диска и заменить текущие треки. */
  async function loadPlaylistIntoTable(playlist: Playlist): Promise<string | null> {
    const blocked = playlistOpsBlockedReason()
    if (blocked) return blocked
    if (tagEditorOpen) return 'Сначала закройте редактор тегов'
    if (isLoadingPlaylist) return 'Подождите, идёт загрузка сета'
    if (playlist.tracks.length === 0) {
      setActivePlaylistId(playlist.id)
      setActivePlaylistBaseline([])
      stopPlayback()
      setJobs([])
      setCheckedJobIds([])
      setSelectedJobId(null)
      setTaskContextMenu(null)
      setPlaylistLibraryOpen(false)
      setPlaylistNotice({ kind: 'ok', text: `Загружен пустой сет «${playlist.name}»` })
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
        return `Не удалось найти файлы (${missing.length} из ${playlist.tracks.length}): ${missing
          .slice(0, 3)
          .map((p) => basename(p))
          .join(', ')}${missing.length > 3 ? '…' : ''}. Верните файлы на место или сохраните сет заново.`
      }
      if (loadedJobs.length !== playlist.tracks.length) {
        return `Удалось прочитать только ${loadedJobs.length} из ${playlist.tracks.length} треков сета.`
      }
      // Плеер и анализ читают файлы через asset-протокол: после перезапуска приложения доступ нужно выдать заново.
      try {
        await grantPlaylistAssets(loadedJobs.map((j) => j.inputPath))
      } catch (e) {
        console.error('[playlists] grant assets failed', e)
      }
      stopPlayback()
      setJobs(loadedJobs)
      setCheckedJobIds([])
      setSelectedJobId(null)
      setTaskContextMenu(null)
      setActivePlaylistId(playlist.id)
      setActivePlaylistBaseline(loadedJobs.map(playlistTrackFromJob))
      setPlaylistLibraryOpen(false)
      setPlaylistNotice({
        kind: 'ok',
        text: `Загружен сет «${playlist.name}» · треков: ${loadedJobs.length}${fallbackUsed ? ' (метаданные из сохранённого снимка)' : ''}`,
      })
      return null
    } catch (e) {
      return String(e)
    } finally {
      setIsLoadingPlaylist(false)
    }
  }

  async function renamePlaylistItem(playlist: Playlist, name: string): Promise<string | null> {
    const err = playlistNameError(name, playlists, playlist.id)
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
      setPlaylistNotice({ kind: 'ok', text: `Создана копия сета «${saved.name}»` })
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
      setPlaylistNotice({ kind: 'ok', text: `Сет «${playlist.name}» удалён из библиотеки` })
      return null
    } catch (e) {
      return String(e)
    }
  }

  function onSavePlaylistClick() {
    if (activePlaylist && activePlaylistDirty) void persistActivePlaylist()
  }

  function detachActivePlaylist() {
    if (playlistOpsBlockedReason() || playlistSaveBusy || isLoadingPlaylist) return
    if (activePlaylist && activePlaylistDirty) {
      setPlaylistNotice({
        kind: 'ok',
        text: `Сет «${activePlaylist.name}» остался без изменений. Треки в таблице — черновик вне сета.`,
      })
    }
    setActivePlaylistId(null)
    setActivePlaylistBaseline(null)
  }

  useEffect(() => {
    const unlistenPromises = [
      listen('tauri://drag-enter', () => setIsDragOver(true)),
      listen('tauri://drag-leave', () => setIsDragOver(false)),
      listen<{ paths: string[] }>('tauri://drag-drop', (event) => {
        setIsDragOver(false)
        const paths = event.payload?.paths ?? (Array.isArray(event.payload) ? event.payload : [])
        if (paths.length) void addPaths(paths)
      }),
    ]

    return () => {
      void Promise.all(unlistenPromises).then((unlisteners) =>
        unlisteners.forEach((unlisten) => unlisten()),
      )
    }
  }, [addPaths])

  useEffect(() => {
    function closeMenu() {
      setTaskContextMenu(null)
    }
    function onPointerDown(e: MouseEvent) {
      const target = e.target as HTMLElement | null
      if (target?.closest('.task-context-menu')) return
      closeMenu()
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') closeMenu()
    }
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('scroll', closeMenu, true)
    window.addEventListener('blur', closeMenu)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('scroll', closeMenu, true)
      window.removeEventListener('blur', closeMenu)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])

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
      if (tagEditorOpen || isAnalyzingFiles || beatGridJobId != null) return
      if (playlistLibraryOpen || playlistNameDialogOpen) return
      if (taskContextMenu) return
      if (!playingJob || jobs.length === 0) return
      if (isTypingTarget(e.target)) return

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
      {isDragOver ? (
        <div
          className="drag-over-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
          role="presentation"
          aria-hidden
        >
          <div className="drag-over-card flex flex-col items-center gap-4 rounded-2xl border-2 border-dashed border-[rgb(var(--accent))] bg-[rgb(var(--card))]/95 px-12 py-10 shadow-xl">
            <div className="rounded-full bg-[rgb(var(--accent))]/20 p-4">
              <FileAudio className="h-12 w-12 text-[rgb(var(--accent))]" />
            </div>
            <p className="text-lg font-semibold text-[rgb(var(--fg))]">Отпустите файлы сюда</p>
            <p className="text-sm text-[rgb(var(--muted))]">Аудио будут добавлены в таблицу</p>
          </div>
        </div>
      ) : null}
      <audio ref={audioRef} className="hidden" />

      <div className="relative z-10 flex h-full w-full flex-col px-4 py-3">
        <header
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
            </div>
          </div>
        </header>

        <div className="absolute right-2 top-2 z-30 flex items-center gap-1">
          <button
            type="button"
            className="grid h-8 w-8 place-items-center rounded-md text-[rgb(var(--muted))] hover:bg-black/10 hover:text-[rgb(var(--fg))] dark:hover:bg-white/10"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => void onMinimizeWindow()}
            aria-label="Свернуть"
          >
            <WindowMinimizeIcon className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="grid h-8 w-8 place-items-center rounded-md text-[rgb(var(--muted))] hover:bg-black/10 hover:text-[rgb(var(--fg))] dark:hover:bg-white/10"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => void onToggleMaximizeWindow()}
            aria-label={isWindowMaximized ? 'Восстановить' : 'Развернуть'}
          >
            {isWindowMaximized ? <WindowRestoreIcon className="h-4 w-4" /> : <WindowMaximizeIcon className="h-4 w-4" />}
          </button>
          <button
            type="button"
            className="grid h-8 w-8 place-items-center rounded-md text-[rgb(var(--muted))] hover:bg-[rgb(var(--danger))]/20 hover:text-[rgb(var(--danger))]"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => void onCloseWindow()}
            aria-label="Закрыть"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {beatGridJobId != null ? (
          <div className="relative mt-3 min-h-0 flex-1 overflow-hidden rounded-2xl border border-white/10">
            <BeatGridEditorModal
              open
              job={jobs.find((j) => j.jobId === beatGridJobId) ?? null}
              onClose={() => setBeatGridJobId(null)}
              volume={volume}
              onVolumeChange={changeVolume}
              onToggleMute={onToggleMute}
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
          </div>
        ) : (
        <>
        <section
          style={
            jobs.length > 0
              ? ({ '--right-panel-w': rightPanelCollapsed ? '3.25rem' : '20rem' } as CSSProperties)
              : undefined
          }
          className={cn(
            'mt-3 grid min-h-0 flex-1 gap-4 overflow-hidden',
            jobs.length > 0 ? 'grid-cols-1 md:grid-cols-[minmax(0,1fr)_var(--right-panel-w)]' : 'grid-cols-1',
          )}
        >
          <TrackTable
            jobs={jobs}
            covers={covers}
            waves={waves}
            checkedJobIds={checkedJobIds}
            selectedJobId={selectedJobId}
            playingJobId={playingJob?.jobId ?? null}
            isAudioPaused={isAudioPaused}
            isConverting={isConverting}
            isAnalyzingFiles={isAnalyzingFiles}
            analysisTargetCount={analysisTargetCount}
            analysisProgressCurrent={analysisProgressCurrent}
            analysisProgressTotal={analysisProgressTotal}
            isCollectingFileInfo={isCollectingFileInfo}
            analysisError={analysisError}
            ratingBusyJobId={ratingBusyJobId}
            setJobs={setJobs}
            setCheckedJobIds={setCheckedJobIds}
            setSelectedJobId={setSelectedJobId}
            onPickFiles={onPickFiles}
            onAnalyzeFiles={onAnalyzeFiles}
            onRemoveJob={onRemoveJob}
            onToggleRowPlayback={onToggleRowPlayback}
            onPlayRow={onPlayRow}
            persistRatingForJob={persistRatingForJob}
            onRemoveSelected={onRemoveSelected}
            onOpenContextMenu={(jobId, x, y) => setTaskContextMenu({ x, y, jobId })}
            onOpenPlaylists={() => setPlaylistLibraryOpen(true)}
            playlistsCount={playlists.length}
          />

          {jobs.length > 0 ? (
            <RightWorkspacePanel
              workspaceMode={workspaceMode}
              jobs={jobs}
              onApplyCamelotOrder={() => setJobs((cur) => orderJobsByCamelot(cur))}
              onAnalyzeFiles={onAnalyzeFiles}
              collapsed={rightPanelCollapsed}
              onCollapsedChange={setRightPanelCollapsed}
              analysisError={analysisError}
              isConverting={isConverting}
              startableCount={startableCount}
              checkedJobIdsLength={checkedJobIds.length}
              onOpenConvertDialog={() => setConvertDialogOpen(true)}
              onOpenExportSetDialog={() => setExportSetDialogOpen(true)}
              activePlaylistName={activePlaylist?.name ?? null}
              activePlaylistDirty={activePlaylistDirty}
              playlistBusy={playlistSaveBusy || isLoadingPlaylist}
              playlistsCount={playlists.length}
              onOpenPlaylists={() => setPlaylistLibraryOpen(true)}
              onSavePlaylist={() => onSavePlaylistClick()}
              onNewPlaylist={() => openNewPlaylistDialog()}
              onDetachPlaylist={detachActivePlaylist}
            />
          ) : null}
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

        {playingJob != null && jobs.length > 0 ? (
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
        </>
        )}

        {/* Статусная строка анализа: внизу приложения, под плеером. */}
        {isAnalyzingFiles ? (
          <AnalysisStatusBar
            analysisProgressCurrent={analysisProgressCurrent}
            analysisProgressTotal={analysisProgressTotal}
            analysisCurrentStep={analysisCurrentStep}
            analysisCurrentFileName={analysisCurrentFileName}
            analysisError={analysisError}
            onCancel={cancelAnalysis}
          />
        ) : null}
        {/* footer removed (conversion status now in modal) */}
      </div>
      <TrackContextMenu
        menu={taskContextMenu}
        setMenu={setTaskContextMenu}
        contextJob={
          taskContextMenu ? jobs.find((job) => job.jobId === taskContextMenu.jobId) ?? null : null
        }
        checkedJobIds={checkedJobIds}
        playingJobId={playingJob?.jobId ?? null}
        isAudioPaused={isAudioPaused}
        onOpenTagEditor={openTagEditor}
        onOpenBeatGridEditor={(jobId) => {
          // Редактор заменяет основное окно и играет свой звук — фоновый плеер останавливаем.
          stopPlayback()
          setBeatGridJobId(jobId)
        }}
        onToggleRowPlayback={onToggleRowPlayback}
        onToggleJobChecked={toggleJobChecked}
        onAnalyzeJobs={(jobIds) => void requestAnalyzeJobs(jobIds)}
        onRemoveChecked={onContextMenuRemoveChecked}
        onRemoveJob={onRemoveJob}
      />
      {analysisConfirm ? (
        <div
          className="fixed inset-0 z-[240] grid place-items-center bg-black/55 backdrop-blur-sm"
          role="dialog"
          aria-modal
          onMouseDown={() => setAnalysisConfirm(null)}
        >
          <div
            className="w-[min(540px,92vw)] rounded-2xl border border-[rgb(var(--accent))]/35 bg-[linear-gradient(160deg,rgba(10,14,25,0.96),rgba(14,20,33,0.92))] p-5 shadow-[0_20px_60px_rgba(2,6,23,0.55)]"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="text-base font-semibold">Повторный анализ?</div>
            <div className="mt-2 text-sm text-[rgb(var(--muted))]">
              {analysisConfirm.unanalyzedCount > 0 ? (
                <>
                  Уже есть проанализированные треки. Анализировать только не проанализированные (
                  <span className="text-[rgb(var(--fg))]">{analysisConfirm.unanalyzedCount}</span>) или повторить всё (
                  <span className="text-[rgb(var(--fg))]">{analysisConfirm.total}</span>)?
                </>
              ) : (
                <>
                  Треки уже проанализированы. Провести повторный анализ для <span className="text-[rgb(var(--fg))]">{analysisConfirm.total}</span>?
                </>
              )}
            </div>

            <div className="mt-2 text-xs text-[rgb(var(--muted))]">
              Уже проанализировано: <span className="text-[rgb(var(--fg))]">{analysisConfirm.analyzedCount}</span>
            </div>

            <div className="mt-4 flex gap-2">
              <Button
                variant="secondary"
                className="flex-1"
                onClick={() => setAnalysisConfirm(null)}
              >
                Отмена
              </Button>
              {analysisConfirm.unanalyzedCount > 0 ? (
                <>
                  <Button
                    variant="secondary"
                    className="flex-1"
                    onClick={() => {
                      const jobIds = analysisConfirm.jobIds
                      setAnalysisConfirm(null)
                      void runAnalysisForJobIds(jobIds, 'missingOnly')
                    }}
                  >
                    Только не проанализированные
                  </Button>
                  <Button
                    className="flex-1 bg-[rgb(var(--accent))] text-white hover:brightness-110"
                    onClick={() => {
                      const jobIds = analysisConfirm.jobIds
                      setAnalysisConfirm(null)
                      void runAnalysisForJobIds(jobIds, 'all')
                    }}
                  >
                    Повторить всё
                  </Button>
                </>
              ) : (
                <Button
                  className="flex-1 bg-[rgb(var(--accent))] text-white hover:brightness-110"
                  onClick={() => {
                    const jobIds = analysisConfirm.jobIds
                    setAnalysisConfirm(null)
                    void runAnalysisForJobIds(jobIds, 'all')
                  }}
                >
                  Провести повторный анализ
                </Button>
              )}
            </div>
          </div>
        </div>
      ) : null}
      {convertDialogOpen ? (
        <div
          className="fixed inset-0 z-[242] grid place-items-center bg-black/55 backdrop-blur-sm"
          role="dialog"
          aria-modal
          onMouseDown={() => setConvertDialogOpen(false)}
        >
          <div
            className="w-[min(560px,92vw)] rounded-2xl border border-[rgb(var(--accent))]/35 bg-[linear-gradient(160deg,rgba(10,14,25,0.96),rgba(14,20,33,0.92))] p-5 shadow-[0_20px_60px_rgba(2,6,23,0.55)]"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="text-base font-semibold">Конвертация</div>
            <div className="mt-2 text-sm text-[rgb(var(--muted))]">
              {checkedJobIds.length > 0 ? `Будут конвертированы выбранные (${checkedJobIds.length})` : 'Будут конвертированы все треки'}
            </div>

            <div className="mt-4 grid gap-3">
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-[rgb(var(--muted))]">Формат</div>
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
                  <div className="text-xs font-medium text-[rgb(var(--muted))]">Качество</div>
                  <AppSelect
                    value={convertDialogQuality}
                    onValueChange={setConvertDialogQuality}
                    options={convertDialogQualityOptions}
                  />
                </div>
              )}

              <div className="rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-3">
                <div className="text-xs font-medium text-[rgb(var(--muted))]">Куда сохранить (необязательно)</div>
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
                    Выбрать папку
                  </Button>
                  <div className="min-w-0 flex-1 truncate text-xs text-[rgb(var(--muted))]">
                    {convertDialogOutputDir ? convertDialogOutputDir : 'По умолчанию (рядом с исходниками)'}
                  </div>
                  {convertDialogOutputDir ? (
                    <Button variant="ghost" size="sm" className="h-9" onClick={() => setConvertDialogOutputDir(null)}>
                      Сбросить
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
                  После конвертации подгрузить новые файлы в таблицу вместо исходных
                </span>
              </label>
            </div>

            <div className="mt-5 flex gap-2">
              <Button variant="secondary" className="flex-1" onClick={() => setConvertDialogOpen(false)}>
                Отмена
              </Button>
              <Button
                className="flex-1 bg-[rgb(var(--accent))] text-white hover:brightness-110"
                disabled={isConverting || startableCount === 0}
                onClick={() => {
                  setConvertDialogOpen(false)
                  void startConvertWithDialogOptions()
                }}
              >
                Конвертировать
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {exportSetDialogOpen ? (
        <ExportDialog
          jobs={exportSetTargetJobs}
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
        <div className="fixed inset-0 z-[243] grid place-items-center bg-black/55 backdrop-blur-sm" role="dialog" aria-modal>
          <div className="w-[min(560px,92vw)] rounded-2xl border border-[rgb(var(--accent))]/35 bg-[linear-gradient(160deg,rgba(10,14,25,0.96),rgba(14,20,33,0.92))] p-5 shadow-[0_20px_60px_rgba(2,6,23,0.55)]">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-base font-semibold">Конвертация</div>
                <div className="mt-1 text-sm text-[rgb(var(--muted))]">
                  {(() => {
                    const batch = convertingBatchIdsRef.current
                    const total = batch.size
                    if (total === 0) return 'Подготовка…'
                    const batchJobs = jobs.filter((j) => batch.has(j.jobId))
                    const done = batchJobs.filter((j) => j.status === 'done' || j.status === 'error').length
                    return `Готово: ${done}/${total}`
                  })()}
                </div>
              </div>
              <div className="text-right text-sm text-[rgb(var(--muted))] tabular-nums">
                {currentEtaSeconds != null && currentEtaSeconds > 0 ? (
                  <div>
                    Осталось: <span className="text-[rgb(var(--fg))]">~{formatDuration(currentEtaSeconds)}</span>
                  </div>
                ) : (
                  <div>Осталось: —</div>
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
                Отменить конвертацию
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
        title="Создать новый сет"
        description={`В новый сет войдут треки из таблицы (${jobs.length} шт.) с метаданными BPM, тональности и оценки. ${
          activePlaylist
            ? `Сет «${activePlaylist.name}» останется в прежней сохранённой версии.`
            : 'Пока сет не создан, треки в таблице остаются черновиком вне сета.'
        }`}
        initialName={newPlaylistInitialName}
        confirmLabel="Создать сет"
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
    </div>
  )
}

export default App
