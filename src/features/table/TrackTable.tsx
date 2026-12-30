import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  ArrowDown,
  ArrowUp,
  Check,
  FilePlus2,
  FolderOpen,
  FolderSearch,
  HardDriveDownload,
  ListMusic,
  ListPlus,
  LoaderCircle,
  Pause,
  Play,
  RefreshCw,
  Save,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  Tag,
  Trash2,
  Wand2,
  X,
} from 'lucide-react'
import { Button } from '../../components/ui/button'
import { useAppearance } from '../../lib/appearance'
import { matchesWithLayout } from '../search/smart-search'
import { cn } from '../../lib/cn'
import { formatBytes, formatDuration } from '../../lib/format'
import { useI18n } from '../../lib/i18n'
import { basename } from '../../lib/path'
import type { SetBuildOptions, SetEvaluation, SetVariant } from '../../lib/tauri-set-builder'
import { HoverCellText } from '../app/components/HoverCellText'
import { TrackCover } from '../app/components/TrackCover'
import { SmartSetPanel } from '../set/SmartSetPanel'
import { TrackMiniWave } from './TrackMiniWave'
import { camelotKeyColors, camelotToMusicalKey, fileExt, typeBadgeClass } from '../app/helpers'
import type { Job } from '../app/types'

type TrackTableProps = {
  jobs: Job[]
  covers: Record<string, string | null>
  waves: Record<string, Uint8Array | null>
  checkedJobIds: string[]
  selectedJobId: string | null
  playingJobId: string | null
  playingInputPath?: string | null
  isAudioPaused: boolean
  isConverting: boolean
  isAnalyzingFiles: boolean
  analysisTargetCount: number
  analysisProgressCurrent: number
  analysisProgressTotal: number
  isCollectingFileInfo: boolean
  analysisError: string | null
  ratingBusyJobId: string | null
  startableCount: number
  activePlaylistName: string | null
  activePlaylistDirty: boolean
  activeFolderName?: string | null
  isDraftView?: boolean
  draftPathSet?: Set<string>
  playlistBusy: boolean
  setJobs: React.Dispatch<React.SetStateAction<Job[]>>
  setCheckedJobIds: React.Dispatch<React.SetStateAction<string[]>>
  setSelectedJobId: React.Dispatch<React.SetStateAction<string | null>>
  onPickFiles: () => void
  onAnalyzeFiles: () => Promise<void>
  onApplyCamelotOrder: () => void
  onOpenConvertDialog: () => void
  onOpenExportSetDialog: () => void
  onSavePlaylist: () => void
  onNewPlaylist: () => void
  onAddJobsToDraft?: (jobs: Job[]) => void
  onCreateSetFromJobs?: (jobs: Job[]) => void
  onEditGenreForJobs?: (jobs: Job[]) => void
  onRemoveJob: (jobId: string) => void
  onRelinkTracks?: (targets: Job[]) => void
  onToggleRowPlayback: (job: Job) => void
  onPlayRow: (job: Job) => void
  persistRatingForJob: (job: Job, star: number, e: React.MouseEvent) => Promise<void>
  onRemoveSelected: (selectedIds: Set<string>, removeAll: boolean) => void
  onOpenContextMenu: (jobId: string, x: number, y: number) => void
  onTrackDragOverPlaylist?: (playlistId: string | null) => void
  onDropTracksToPlaylist?: (playlistId: string, jobs: Job[]) => void
  setEvaluation?: SetEvaluation | null
  smartSetOpen?: boolean
  onToggleSmartSet?: () => void
  smartSetOptions?: SetBuildOptions
  onChangeSmartSetOptions?: (next: SetBuildOptions) => void
  onBuildSmartSet?: () => void
  smartSetBuilding?: boolean
  smartSetVariants?: SetVariant[]
  smartSetActiveVariantIndex?: number
  onSelectSmartSetVariant?: (idx: number) => void
  canUndoSmartSet?: boolean
  onUndoSmartSet?: () => void
  onAuditionTransition?: (fromJob: Job, toJob: Job) => void
  auditioningPairId?: string | null
  onOpenBeatGridEditor?: (jobId: string) => void
}

export function TrackTable({
  jobs,
  covers,
  waves,
  checkedJobIds,
  selectedJobId,
  playingJobId,
  playingInputPath = null,
  isAudioPaused,
  isConverting,
  isAnalyzingFiles,
  analysisTargetCount,
  analysisProgressCurrent,
  analysisProgressTotal,
  isCollectingFileInfo,
  analysisError,
  ratingBusyJobId,
  startableCount,
  activePlaylistName,
  activePlaylistDirty,
  activeFolderName = null,
  isDraftView = true,
  draftPathSet,
  playlistBusy,
  setJobs,
  setCheckedJobIds,
  setSelectedJobId,
  onPickFiles,
  onAnalyzeFiles,
  onApplyCamelotOrder,
  onOpenConvertDialog,
  onOpenExportSetDialog,
  onSavePlaylist,
  onNewPlaylist,
  onAddJobsToDraft,
  onCreateSetFromJobs,
  onEditGenreForJobs,
  onRemoveJob,
  onRelinkTracks,
  onToggleRowPlayback,
  onPlayRow,
  persistRatingForJob,
  onRemoveSelected,
  onOpenContextMenu,
  onTrackDragOverPlaylist,
  onDropTracksToPlaylist,
  setEvaluation = null,
  smartSetOpen = false,
  onToggleSmartSet,
  smartSetOptions,
  onChangeSmartSetOptions,
  onBuildSmartSet,
  smartSetBuilding = false,
  smartSetVariants = [],
  smartSetActiveVariantIndex = 0,
  onSelectSmartSetVariant,
  canUndoSmartSet = false,
  onUndoSmartSet,
  onAuditionTransition,
  auditioningPairId = null,
  onOpenBeatGridEditor,
}: TrackTableProps) {
  const { tr } = useI18n()
  const { trackRowLayout, showTrackGenre } = useAppearance()
  const [showTransitions, setShowTransitions] = useState(true)
  const tableContainerRef = useRef<HTMLDivElement>(null)
  const didTableDragRef = useRef(false)
  const tableDragRef = useRef<{
    jobId: string
    startX: number
    startY: number
    isDragging: boolean
    pointerDownAt: number
  } | null>(null)
  const [draggingJobId, setDraggingJobId] = useState<string | null>(null)
  const [dragGhost, setDragGhost] = useState<{
    x: number
    y: number
    label: string
    count: number
    overPlaylist: boolean
  } | null>(null)
  const lastDragTargetKeyRef = useRef<string | null>(null)
  const overPlaylistIdRef = useRef<string | null>(null)
  const [needsAnalysisOpen, setNeedsAnalysisOpen] = useState(false)
  const [confirmClearOpen, setConfirmClearOpen] = useState(false)
  const [tableFilter, setTableFilter] = useState('')
  const [sortState, setSortState] = useState<{
    key: 'name' | 'type' | 'size' | 'duration' | 'bpm' | 'key' | 'rating'
    dir: 'asc' | 'desc'
  } | null>(null)

  const cycleSort = (key: 'name' | 'type' | 'size' | 'duration' | 'bpm' | 'key' | 'rating') => {
    setSortState((prev) => {
      if (!prev || prev.key !== key) return { key, dir: 'asc' }
      if (prev.dir === 'asc') return { key, dir: 'desc' }
      return null
    })
  }

  const camelotSortVal = (raw: string | null | undefined): number => {
    const m = (raw ?? '').trim().toUpperCase().match(/^(\d{1,2})([AB])$/)
    if (!m) return Number.POSITIVE_INFINITY
    return Number(m[1]) * 2 + (m[2] === 'B' ? 1 : 0)
  }

  const displayedJobs = useMemo(() => {
    const q = tableFilter.trim().toLowerCase()
    let list = q
      ? jobs.filter((j) => {
          const hay = [j.artist, j.title, j.inputName, j.genre, j.analysisBpm, j.analysisCamelotKey]
            .filter(Boolean)
            .join(' ')
          return matchesWithLayout(hay, q)
        })
      : jobs

    if (sortState) {
      const mul = sortState.dir === 'asc' ? 1 : -1
      list = [...list].sort((a, b) => {
        switch (sortState.key) {
          case 'name': {
            const an = ((a.title ?? '').trim() || a.inputName || basename(a.inputPath)).toLowerCase()
            const bn = ((b.title ?? '').trim() || b.inputName || basename(b.inputPath)).toLowerCase()
            return an.localeCompare(bn, 'ru') * mul
          }
          case 'type': {
            const at = (fileExt(a.inputName || basename(a.inputPath)) || '').toLowerCase()
            const bt = (fileExt(b.inputName || basename(b.inputPath)) || '').toLowerCase()
            return at.localeCompare(bt) * mul
          }
          case 'size':
            return ((a.inputBytes || 0) - (b.inputBytes || 0)) * mul
          case 'duration':
            return ((a.inputDurationSeconds || 0) - (b.inputDurationSeconds || 0)) * mul
          case 'bpm': {
            const ab = parseFloat((a.analysisBpm ?? '').replace(',', '.'))
            const bb = parseFloat((b.analysisBpm ?? '').replace(',', '.'))
            const av = Number.isFinite(ab) ? ab : Number.POSITIVE_INFINITY
            const bv = Number.isFinite(bb) ? bb : Number.POSITIVE_INFINITY
            return (av - bv) * mul
          }
          case 'key':
            return (camelotSortVal(a.analysisCamelotKey) - camelotSortVal(b.analysisCamelotKey)) * mul
          case 'rating': {
            const ar = Number(a.rating) || 0
            const br = Number(b.rating) || 0
            return (ar - br) * mul
          }
        }
      })
    }
    return list
  }, [jobs, tableFilter, sortState])

  const canReorderRows = sortState === null && !tableFilter.trim()

  const jobsRef = useRef(jobs)
  jobsRef.current = jobs
  const checkedRef = useRef(checkedJobIds)
  checkedRef.current = checkedJobIds

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      const el = e.target as Node
      if (selectedJobId != null && tableContainerRef.current && !tableContainerRef.current.contains(el)) {
        setSelectedJobId(null)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [selectedJobId, setSelectedJobId])

  const totalDurationSeconds = useMemo(
    () =>
      jobs.reduce((sum, j) => sum + (j.inputDurationSeconds && j.inputDurationSeconds > 0 ? j.inputDurationSeconds : 0), 0),
    [jobs],
  )
  const bpmRange = useMemo(() => {
    const vals = jobs
      .map((j) => Number((j.analysisBpm ?? '').trim()))
      .filter((v) => Number.isFinite(v) && v > 0) as number[]
    if (vals.length === 0) return null
    return { min: Math.min(...vals), max: Math.max(...vals) }
  }, [jobs])
  const estimatedSetSeconds = useMemo(
    () => Math.max(0, Math.round(totalDurationSeconds * 0.8)),
    [totalDurationSeconds],
  )
  const missingTonalityCount = useMemo(
    () => jobs.reduce((n, j) => ((j.analysisCamelotKey ?? '').trim() ? n : n + 1), 0),
    [jobs],
  )
  const missingJobs = useMemo(() => jobs.filter((j) => j.missing), [jobs])

  return (
    <div className="min-h-0 min-w-0 flex-1">
      <div className="relative flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0b0f17]">
        {/* Единая компактная верхняя панель инструментов */}
        <div className="relative shrink-0 border-b border-white/[0.08] bg-[#0d111a] px-3 py-2">
          <div className="flex flex-nowrap items-center justify-between gap-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {/* Левая группа: контекст сета/черновика + Сохранить/Создать + Добавить файлы */}
            <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1.5">
              <div className="flex min-w-0 max-w-[240px] shrink items-center gap-1.5 rounded-lg border border-white/[0.08] bg-black/30 px-2 py-1">
                <span
                  className="min-w-0 truncate text-xs font-semibold text-white"
                  title={activePlaylistName ?? activeFolderName ?? tr('Черновик', 'Draft')}
                >
                  {activePlaylistName ?? activeFolderName ?? tr('Черновик', 'Draft')}
                </span>
                {activePlaylistName != null ? (
                  <span
                    className={cn(
                      'shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium leading-none',
                      activePlaylistDirty
                        ? 'border-amber-400/40 bg-amber-400/12 text-amber-300'
                        : 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
                    )}
                  >
                    {activePlaylistDirty ? tr('изменён', 'modified') : tr('сохранён', 'saved')}
                  </span>
                ) : activeFolderName != null ? (
                  <span className="shrink-0 rounded border border-amber-400/30 bg-amber-400/10 px-1.5 py-0.5 text-[10px] font-medium leading-none text-amber-200">
                    {tr('Папка', 'Folder')}
                  </span>
                ) : null}
              </div>

              {activePlaylistName != null ? (
                <button
                  type="button"
                  onClick={onSavePlaylist}
                  disabled={jobs.length === 0 || isConverting || playlistBusy || !activePlaylistDirty}
                  title={activePlaylistDirty ? tr('Сохранить изменения в сет', 'Save changes to set') : tr('Изменений нет', 'No changes')}
                  className={cn(
                    'inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-40',
                    activePlaylistDirty
                      ? 'border-emerald-400/45 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
                      : 'border-white/[0.08] bg-white/[0.03] text-white/60',
                  )}
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>{playlistBusy ? tr('Сохраняю…', 'Saving…') : tr('Сохранить', 'Save')}</span>
                </button>
              ) : jobs.length > 0 ? (
                <button
                  type="button"
                  onClick={onNewPlaylist}
                  disabled={isConverting || playlistBusy}
                  title={tr('Сохранить текущие треки как новый сет', 'Save current tracks as a new set')}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-sky-400/35 bg-sky-500/12 px-2 text-xs font-medium text-sky-200 transition hover:bg-sky-500/22 disabled:opacity-40"
                >
                  <FilePlus2 className="h-3.5 w-3.5" />
                  <span>{tr('Создать сет', 'New set')}</span>
                </button>
              ) : null}

              <div className="mx-0.5 h-5 w-px shrink-0 bg-white/[0.08]" />

              <button
                type="button"
                data-tour="add-tracks"
                onClick={onPickFiles}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-white/[0.1] bg-white/[0.05] px-2 text-xs font-medium text-white/90 transition hover:bg-white/[0.1]"
              >
                <FolderOpen className="h-3.5 w-3.5 text-sky-300" />
                <span>{tr('Добавить файлы', 'Add files')}</span>
              </button>
            </div>

            {/* Правая группа: фильтр + действия над треками */}
            {jobs.length > 0 ? (
              <div className="flex shrink-0 flex-nowrap items-center gap-1.5">
                <div className="flex h-8 w-[140px] shrink-0 items-center gap-1.5 rounded-lg border border-white/[0.08] bg-black/30 px-2 transition-all focus-within:w-[200px] focus-within:border-sky-400/50">
                  <Search className="h-3.5 w-3.5 shrink-0 text-white/40" />
                  <input
                    value={tableFilter}
                    onChange={(e) => setTableFilter(e.target.value)}
                    placeholder={tr('Фильтр…', 'Filter…')}
                    className="min-w-0 flex-1 bg-transparent text-xs text-white outline-none placeholder:text-white/35"
                  />
                  {tableFilter ? (
                    <button
                      type="button"
                      onClick={() => setTableFilter('')}
                      className="grid h-4 w-4 shrink-0 place-items-center rounded text-white/45 hover:bg-white/10 hover:text-white"
                      aria-label={tr('Очистить фильтр', 'Clear filter')}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  ) : null}
                </div>

                <button
                  type="button"
                  data-tour="analyze"
                  onClick={() => void onAnalyzeFiles()}
                  disabled={isConverting || isAnalyzingFiles || analysisTargetCount === 0}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-white/[0.1] bg-white/[0.04] px-2 text-xs font-medium text-white/85 transition hover:bg-white/[0.1] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Sparkles className="h-3.5 w-3.5 text-indigo-300" />
                  <span>
                    {isAnalyzingFiles
                      ? tr(`Анализ… ${analysisProgressCurrent}/${analysisProgressTotal}`, `Analyzing… ${analysisProgressCurrent}/${analysisProgressTotal}`)
                      : checkedJobIds.length > 0
                        ? tr(`Анализ (${checkedJobIds.length})`, `Analyze (${checkedJobIds.length})`)
                        : tr('Анализ', 'Analyze')}
                  </span>
                </button>

                <button
                  type="button"
                  data-tour="smart-set"
                  onClick={() => {
                    if (onToggleSmartSet) {
                      onToggleSmartSet()
                      return
                    }
                    if (missingTonalityCount > 0) {
                      setNeedsAnalysisOpen(true)
                      return
                    }
                    onApplyCamelotOrder()
                  }}
                  disabled={jobs.length <= 1 || isConverting}
                  title={tr('Интеллектуальная сборка сета (тональность, темп, энергия, грув)', 'Smart set builder (key, tempo, energy, groove)')}
                  className={cn(
                    'inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-40',
                    smartSetOpen
                      ? 'border-teal-400/50 bg-teal-500/20 text-teal-200'
                      : 'border-white/[0.1] bg-white/[0.04] text-white/85 hover:bg-white/[0.1]',
                  )}
                >
                  <Wand2 className="h-3.5 w-3.5 text-teal-300" />
                  <span>{tr('Собрать сет', 'Build set')}</span>
                </button>

                {smartSetOpen && jobs.length >= 2 && setEvaluation ? (
                  <button
                    type="button"
                    onClick={() => setShowTransitions((v) => !v)}
                    title={tr('Показать/скрыть оценку переходов между треками', 'Show/hide transition scores between tracks')}
                    className={cn(
                      'inline-flex h-8 items-center gap-1 rounded-lg border px-2 font-mono text-[11px] font-medium transition',
                      showTransitions
                        ? setEvaluation.averageScore >= 72
                          ? 'border-emerald-400/35 bg-emerald-500/12 text-emerald-200'
                          : setEvaluation.averageScore >= 45
                            ? 'border-amber-400/35 bg-amber-500/12 text-amber-200'
                            : 'border-red-400/35 bg-red-500/12 text-red-200'
                        : 'border-white/[0.08] bg-white/[0.03] text-white/45 hover:text-white/75',
                    )}
                  >
                    <Activity className="h-3 w-3" />
                    <span>{Math.round(setEvaluation.averageScore)}%</span>
                  </button>
                ) : null}

                <button
                  type="button"
                  data-tour="convert"
                  onClick={onOpenConvertDialog}
                  disabled={isConverting || startableCount === 0}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-white/[0.1] bg-white/[0.04] px-2 text-xs font-medium text-white/85 transition hover:bg-white/[0.1] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <RefreshCw className={cn('h-3.5 w-3.5 text-sky-300', isConverting && 'animate-spin')} />
                  <span>
                    {isConverting
                      ? tr('Конвертирую…', 'Converting…')
                      : checkedJobIds.length > 0
                        ? tr(`Конвертировать (${checkedJobIds.length})`, `Convert (${checkedJobIds.length})`)
                        : tr('Конвертировать', 'Convert')}
                  </span>
                </button>

                <button
                  type="button"
                  data-tour="export"
                  onClick={onOpenExportSetDialog}
                  disabled={jobs.length === 0 || isConverting}
                  title={tr('Экспортировать треки в папку или на USB для Pioneer / Denon', 'Export tracks to a folder or USB for Pioneer / Denon')}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-gradient-to-r from-sky-500 to-indigo-500 px-2.5 text-xs font-semibold text-white shadow-[0_0_14px_rgba(56,189,248,0.2)] transition hover:from-sky-400 hover:to-indigo-400 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <HardDriveDownload className="h-3.5 w-3.5" />
                  <span>{tr('Экспорт', 'Export')}</span>
                </button>

                <div className="mx-0.5 h-5 w-px shrink-0 bg-white/[0.08]" />

                <button
                  type="button"
                  onClick={() => {
                    const selectedIds = new Set(checkedJobIds)
                    const shouldDeleteAll = selectedIds.size === 0 || selectedIds.size === jobs.length
                    if (shouldDeleteAll && jobs.length > 1) {
                      setConfirmClearOpen(true)
                      return
                    }
                    onRemoveSelected(selectedIds, shouldDeleteAll)
                  }}
                  title={checkedJobIds.length > 0 && checkedJobIds.length < jobs.length ? tr('Удалить выбранные треки', 'Remove selected tracks') : tr('Очистить список', 'Clear the list')}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-red-500/20 bg-red-500/[0.06] px-2 text-xs font-medium text-red-300/90 transition hover:border-red-500/40 hover:bg-red-500/15 hover:text-red-200"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>
                    {checkedJobIds.length > 0 && checkedJobIds.length < jobs.length
                      ? tr(`Удалить (${checkedJobIds.length})`, `Remove (${checkedJobIds.length})`)
                      : tr('Очистить', 'Clear')}
                  </span>
                </button>
              </div>
            ) : null}
          </div>

          {isCollectingFileInfo ? (
            <div className="mt-2 flex items-center gap-2 text-xs text-white/55">
              <LoaderCircle className="h-3.5 w-3.5 animate-spin text-sky-400" />
              <span>{tr('Собираю метаданные файлов…', 'Collecting file metadata…')}</span>
            </div>
          ) : null}
          {analysisError ? (
            <div className="mt-2 text-xs text-red-300">{analysisError}</div>
          ) : null}
          {smartSetOptions && onChangeSmartSetOptions && onBuildSmartSet && onSelectSmartSetVariant && onUndoSmartSet && onToggleSmartSet ? (
            <SmartSetPanel
              open={smartSetOpen}
              options={smartSetOptions}
              onChangeOptions={onChangeSmartSetOptions}
              onBuild={onBuildSmartSet}
              building={smartSetBuilding}
              variants={smartSetVariants}
              activeVariantIndex={smartSetActiveVariantIndex}
              onSelectVariant={onSelectSmartSetVariant}
              canUndo={canUndoSmartSet}
              onUndo={onUndoSmartSet}
              evaluation={setEvaluation}
              trackCount={jobs.length}
              onClose={onToggleSmartSet}
            />
          ) : null}
        </div>

        {/* Таблица или пустое состояние */}
        {jobs.length === 0 ? (
          <div className="grid flex-1 place-items-center bg-[#080b11] p-6">
            <div className="max-w-sm rounded-xl border border-dashed border-white/[0.12] bg-white/[0.02] p-8 text-center">
              <div className="text-sm font-semibold text-white/90">{tr('Перетащите аудиофайлы сюда', 'Drop audio files here')}</div>
              <div className="mt-1.5 text-xs leading-relaxed text-white/45">
                {tr(
                  'Или нажмите «Добавить файлы» на панели инструментов. Поддерживается загрузка нескольких треков одновременно, а также открытие сохранённых плейлистов из библиотеки слева.',
                  'Or click “Add files” on the toolbar. You can import multiple tracks at once or open a saved playlist from the library on the left.',
                )}
              </div>
            </div>
          </div>
        ) : (
          <div
            ref={tableContainerRef}
            className="relative min-h-0 flex-1 overflow-y-auto overflow-x-clip bg-[#080b11]"
          >
            <table className="w-full table-fixed border-separate border-spacing-0">
              <colgroup>
                <col className="w-[42px]" />
                <col className="w-[48px]" />
                <col className="w-[140px]" />
                <col className="w-[56px]" />
                <col />
                <col className="w-[64px]" />
                <col className="w-[78px]" />
                <col className="w-[68px]" />
                <col className="w-[66px]" />
                <col className="w-[70px]" />
                <col className="w-[90px]" />
                <col className="w-[106px]" />
              </colgroup>
              <thead className="text-left text-[11px] font-semibold uppercase tracking-wider text-white/45">
                <tr>
                  <th className="sticky top-0 z-20 border-b border-white/[0.08] bg-[#0d111a] px-2 py-2 text-center">
                    <input
                      type="checkbox"
                      className="app-checkbox cursor-pointer"
                      checked={jobs.length > 0 && new Set(checkedJobIds).size === jobs.length}
                      onChange={(e) => {
                        setCheckedJobIds(e.target.checked ? jobs.map((job) => job.jobId) : [])
                      }}
                      aria-label={tr('Выбрать все треки', 'Select all tracks')}
                    />
                  </th>
                  <th className="sticky top-0 z-20 border-b border-white/[0.08] bg-[#0d111a] px-2 py-2 text-center">№</th>
                  <th className="sticky top-0 z-20 border-b border-white/[0.08] bg-[#0d111a] px-1 py-2 text-center">
                    <span className="block truncate">{tr('Волна', 'Wave')}</span>
                  </th>
                  <th className="sticky top-0 z-20 border-b border-white/[0.08] bg-[#0d111a] px-1 py-2 text-center">
                    <span className="sr-only">{tr('Обложка', 'Cover')}</span>
                  </th>
                  {([
                    { key: 'name', label: tr('Имя', 'Name'), align: 'text-left', cls: 'px-3' },
                    { key: 'type', label: tr('Тип', 'Type'), align: 'text-center', cls: 'px-2' },
                    { key: 'size', label: tr('Размер', 'Size'), align: 'text-center', cls: 'px-2' },
                    { key: 'duration', label: tr('Время', 'Time'), align: 'text-center', cls: 'px-2' },
                    { key: 'bpm', label: 'BPM', align: 'text-center', cls: 'px-2' },
                    { key: 'key', label: 'KEY', align: 'text-center', cls: 'px-2' },
                    { key: 'rating', label: tr('Оценка', 'Rating'), align: 'text-center', cls: 'px-1' },
                  ] as const).map((col) => {
                    const active = sortState?.key === col.key
                    return (
                      <th
                        key={col.key}
                        className={`sticky top-0 z-20 border-b border-white/[0.08] bg-[#0d111a] ${col.cls} py-2 ${col.align}`}
                      >
                        <button
                          type="button"
                          onClick={() => cycleSort(col.key)}
                          className={cn(
                            'inline-flex items-center gap-1 uppercase transition hover:text-white',
                            active ? 'text-sky-300' : 'text-white/45',
                          )}
                        >
                          <span className="truncate">{col.label}</span>
                          {active ? (
                            sortState.dir === 'asc' ? (
                              <ArrowUp className="h-3 w-3 shrink-0" />
                            ) : (
                              <ArrowDown className="h-3 w-3 shrink-0" />
                            )
                          ) : null}
                        </button>
                      </th>
                    )
                  })}
                  <th className="sticky top-0 z-20 border-b border-white/[0.08] bg-[#0d111a] px-2 py-2 text-right whitespace-nowrap"> </th>
                </tr>
              </thead>
              <tbody className="text-sm">
                {displayedJobs.map((job, idx) => {
                  const resolvedName = job.inputName && job.inputName.trim().length > 0 ? job.inputName : basename(job.inputPath)
                  const inputType = fileExt(resolvedName) || fileExt(job.inputPath) || '—'
                  const duration = job.inputDurationSeconds && job.inputDurationSeconds > 0 ? formatDuration(job.inputDurationSeconds) : '—'
                  const isSelected = selectedJobId === job.jobId
                  const isRowDragging = draggingJobId === job.jobId
                  const anyDragging = draggingJobId != null
                  const normalizedPlayingPath = playingInputPath ? playingInputPath.replace(/\\/g, '/').toLowerCase() : null
                  const isPlayingRow =
                    playingJobId === job.jobId ||
                    (normalizedPlayingPath != null &&
                      job.inputPath.replace(/\\/g, '/').toLowerCase() === normalizedPlayingPath)

                  return (
                    <Fragment key={job.jobId}>
                    <tr
                      role="button"
                      tabIndex={0}
                      data-job-id={job.jobId}
                      className={`app-table-row h-13 select-none will-change-transform transition-colors duration-100 ${
                        job.missing
                          ? 'cursor-pointer opacity-55 grayscale-[0.55]'
                          : isConverting
                            ? 'cursor-pointer'
                            : isRowDragging
                              ? 'cursor-grabbing'
                              : 'cursor-grab active:cursor-grabbing'
                      } ${
                        isRowDragging
                          ? 'relative z-[90] scale-[1.005] bg-sky-500/20 shadow-[0_18px_50px_rgba(0,0,0,0.65)] ring-1 ring-sky-400/60'
                          : anyDragging
                            ? 'opacity-70'
                            : isPlayingRow
                              ? isAudioPaused
                                ? 'app-table-row-playing app-table-row-playing-paused'
                                : 'app-table-row-playing app-table-row-playing-active'
                              : isSelected
                                ? 'app-table-row-selected'
                                : 'app-table-row-hoverable'
                      }`}
                      onClick={() => {
                        if (didTableDragRef.current) return
                        setSelectedJobId(isSelected ? null : job.jobId)
                      }}
                      onPointerDown={(e) => {
                        if (isConverting || isAnalyzingFiles || !canReorderRows) return
                        if (e.button !== 0) return
                        const target = e.target as HTMLElement
                        if (target.closest('input,button,textarea,select,a,label,.app-checkbox,.job-rating-stars')) return

                        const TABLE_DRAG_HOLD_MS = 150
                        const TABLE_DRAG_MOVE_PX = 8

                        didTableDragRef.current = false
                        overPlaylistIdRef.current = null
                        tableDragRef.current = {
                          jobId: job.jobId,
                          startX: e.clientX,
                          startY: e.clientY,
                          isDragging: false,
                          pointerDownAt: typeof performance !== 'undefined' ? performance.now() : Date.now(),
                        }
                        lastDragTargetKeyRef.current = null

                        const onMove = (ev: PointerEvent) => {
                          const cur = tableDragRef.current
                          if (!cur) return

                          const dx = ev.clientX - cur.startX
                          const dy = ev.clientY - cur.startY
                          const elapsed =
                            (typeof performance !== 'undefined' ? performance.now() : Date.now()) -
                            cur.pointerDownAt

                          if (!cur.isDragging) {
                            if (elapsed < TABLE_DRAG_HOLD_MS) return
                            if (Math.abs(dx) + Math.abs(dy) < TABLE_DRAG_MOVE_PX) return
                            cur.isDragging = true
                            didTableDragRef.current = true
                            setDraggingJobId(cur.jobId)
                          }

                          const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null

                          // Проверяем, наведён ли курсор на сет или черновик в левом дереве
                          const plEl = el?.closest('[data-playlist-drop-id]') as HTMLElement | null
                          const plId = plEl?.dataset.playlistDropId ?? null
                          if (plId !== overPlaylistIdRef.current) {
                            overPlaylistIdRef.current = plId
                            onTrackDragOverPlaylist?.(plId)
                          }

                          const allJobsNow = jobsRef.current
                          const checkedNow = new Set(checkedRef.current)
                          const draggedCount = checkedNow.has(cur.jobId) ? checkedNow.size : 1
                          const draggedLabel = (() => {
                            const j = allJobsNow.find((item) => item.jobId === cur.jobId)
                            if (!j) return tr('Трек', 'Track')
                            const line = [(j.artist ?? '').trim(), (j.title ?? '').trim()].filter(Boolean).join(' — ')
                            return line || j.inputName || basename(j.inputPath)
                          })()
                          setDragGhost({
                            x: ev.clientX,
                            y: ev.clientY,
                            label: draggedLabel,
                            count: draggedCount,
                            overPlaylist: Boolean(plId),
                          })

                          if (plId) return

                          const rowEl = el?.closest('tr[data-job-id]') as HTMLTableRowElement | null
                          const overJobId = rowEl?.dataset.jobId
                          if (!overJobId || overJobId === cur.jobId) return

                          const insertAfter = (() => {
                            if (!rowEl) return false
                            const rect = rowEl.getBoundingClientRect()
                            return ev.clientY > rect.top + rect.height / 2
                          })()

                          const dragTargetKey = `${overJobId}:${insertAfter ? 'after' : 'before'}`
                          if (lastDragTargetKeyRef.current === dragTargetKey) return
                          lastDragTargetKeyRef.current = dragTargetKey

                          setJobs((jobsCur) => {
                            const fromIndex = jobsCur.findIndex((j) => j.jobId === cur.jobId)
                            let toIndex = jobsCur.findIndex((j) => j.jobId === overJobId)
                            if (fromIndex < 0 || toIndex < 0) return jobsCur
                            const next = [...jobsCur]

                            if (insertAfter) toIndex += 1
                            toIndex = Math.max(0, Math.min(jobsCur.length, toIndex))
                            if (fromIndex === toIndex) return jobsCur
                            const [moved] = next.splice(fromIndex, 1)
                            if (fromIndex < toIndex) toIndex -= 1
                            next.splice(toIndex, 0, moved)
                            return next
                          })
                        }

                        const end = () => {
                          const cur = tableDragRef.current
                          const wasDragging = cur?.isDragging ?? false
                          const dropPlaylistId = overPlaylistIdRef.current
                          tableDragRef.current = null
                          overPlaylistIdRef.current = null
                          onTrackDragOverPlaylist?.(null)
                          setDraggingJobId(null)
                          setDragGhost(null)

                          if (wasDragging && cur && dropPlaylistId && onDropTracksToPlaylist) {
                            const allJobs = jobsRef.current
                            const checked = new Set(checkedRef.current)
                            const draggedJobs = checked.has(cur.jobId)
                              ? allJobs.filter((j) => checked.has(j.jobId))
                              : allJobs.filter((j) => j.jobId === cur.jobId)
                            if (draggedJobs.length > 0) {
                              onDropTracksToPlaylist(dropPlaylistId, draggedJobs)
                            }
                          }

                          if (wasDragging) {
                            didTableDragRef.current = true
                            queueMicrotask(() => {
                              didTableDragRef.current = false
                            })
                          } else {
                            didTableDragRef.current = false
                          }
                          window.removeEventListener('pointermove', onMove)
                        }

                        window.addEventListener('pointermove', onMove)
                        window.addEventListener('pointerup', end, { once: true })
                        window.addEventListener('pointercancel', end, { once: true })
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation()
                        onPlayRow(job)
                      }}
                      onKeyDown={(e) => {
                        if (e.code === 'Space' || e.key === ' ') {
                          e.preventDefault()
                          e.stopPropagation()
                          return
                        }
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          setSelectedJobId(isSelected ? null : job.jobId)
                        }
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        setSelectedJobId(job.jobId)
                        const pad = 2
                        const wantsBelow = e.clientY < window.innerHeight / 2
                        const rawTop = wantsBelow ? e.clientY + pad : e.clientY - pad
                        const wantsLeft = e.clientX > window.innerWidth / 2
                        const rawLeft = wantsLeft ? e.clientX - pad : e.clientX + pad
                        onOpenContextMenu(job.jobId, rawLeft, rawTop)
                      }}
                    >
                      <td className="border-b border-white/[0.05] px-2 py-1.5 text-center align-middle" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          className="app-checkbox cursor-pointer"
                          checked={checkedJobIds.includes(job.jobId)}
                          onChange={(e) => {
                            const isChecked = e.target.checked
                            setCheckedJobIds((current) =>
                              isChecked
                                ? current.includes(job.jobId)
                                  ? current
                                  : [...current, job.jobId]
                                : current.filter((id) => id !== job.jobId),
                            )
                          }}
                          aria-label={tr(`Выбрать трек ${resolvedName}`, `Select track ${resolvedName}`)}
                        />
                      </td>
                      <td className="border-b border-white/[0.05] px-2 py-1.5 text-center align-middle font-mono text-xs text-white/40 tabular-nums">{idx + 1}</td>
                      <td
                        className="border-b border-white/[0.05] px-1 py-1 align-middle"
                        title={waves[job.inputPath] ? tr('Волна из анализа трека (редактор сетки)', 'Waveform from track analysis (grid editor)') : tr('Анализ трека ещё не сохранён', 'Track analysis not saved yet')}
                      >
                        <div className="flex items-center gap-1">
                          <div className="min-w-0 flex-1">
                            <TrackMiniWave bins={waves[job.inputPath] ?? null} />
                          </div>
                          {onOpenBeatGridEditor ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                onOpenBeatGridEditor(job.jobId)
                              }}
                              title={tr('Открыть редактор сетки', 'Open beatgrid editor')}
                              aria-label={tr('Открыть редактор сетки', 'Open beatgrid editor')}
                              className="grid h-6 w-6 shrink-0 place-items-center rounded-md border border-white/[0.08] bg-white/[0.03] text-white/45 transition hover:border-sky-400/40 hover:bg-sky-500/15 hover:text-sky-200"
                            >
                              <SlidersHorizontal className="h-3 w-3" />
                            </button>
                          ) : null}
                        </div>
                      </td>
                      <td className="border-b border-white/[0.05] px-1 py-1 text-center align-middle" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          onClick={() => onToggleRowPlayback(job)}
                          className="group/cover relative inline-flex items-center justify-center overflow-hidden rounded-md"
                          aria-label={isPlayingRow && !isAudioPaused ? tr('Пауза', 'Pause') : tr('Воспроизвести', 'Play')}
                          title={isPlayingRow && !isAudioPaused ? tr('Пауза', 'Pause') : tr('Воспроизвести', 'Play')}
                        >
                          <TrackCover coverPath={covers[job.inputPath] ?? null} label={resolvedName} size="sm" />
                          <span
                            className={cn(
                              'absolute inset-0 grid place-items-center bg-black/55 text-white transition-opacity',
                              isPlayingRow ? 'opacity-100' : 'opacity-0 group-hover/cover:opacity-100',
                            )}
                          >
                            {isPlayingRow && !isAudioPaused ? (
                              <Pause className="h-3.5 w-3.5 fill-current" />
                            ) : (
                              <Play className="ml-0.5 h-3.5 w-3.5 fill-current" />
                            )}
                          </span>
                        </button>
                      </td>
                      <td className="table-cell-hover border-b border-white/[0.05] px-3 py-1.5 align-middle">
                        <div className="flex h-full min-w-0 flex-col justify-center gap-0.5">
                          {(() => {
                            let artist = (job.artist ?? '').trim()
                            let title = (job.title ?? '').trim()
                            if (!artist && !title && resolvedName.includes(' - ')) {
                              const idxSep = resolvedName.indexOf(' - ')
                              artist = resolvedName.slice(0, idxSep).trim()
                              title = resolvedName.slice(idxSep + 3).replace(/\.[^.]+$/, '').trim()
                            }
                            const genre = showTrackGenre ? (job.genre ?? '').trim() : ''
                            const isArtistTop = trackRowLayout === 'artist-top'
                            const primary = isArtistTop
                              ? artist || title || resolvedName
                              : title || artist || resolvedName
                            const secondaryText = isArtistTop
                              ? artist ? (title || '') : ''
                              : title ? (artist || '') : ''
                            return (
                              <>
                                <HoverCellText className="font-medium leading-tight text-white/95" text={primary} />
                                {secondaryText || genre ? (
                                  <div className="flex min-w-0 items-center gap-1.5 text-[11px] leading-tight text-white/50">
                                    {secondaryText ? <span className="truncate">{secondaryText}</span> : null}
                                    {secondaryText && genre ? <span className="shrink-0 text-white/25">·</span> : null}
                                    {genre ? (
                                      <span className="inline-flex shrink-0 items-center rounded border border-indigo-400/25 bg-indigo-500/10 px-1.5 py-[1px] text-[10px] font-medium leading-none text-indigo-200/90">
                                        {genre}
                                      </span>
                                    ) : null}
                                  </div>
                                ) : null}
                              </>
                            )
                          })()}
                          {job.missing ? (
                            <div
                              className="mt-0.5 flex items-center gap-1.5 text-[10px] text-amber-300/90"
                              title={tr(
                                'Трек удалён или перемещён. Нажмите «Найти», чтобы указать новое расположение.',
                                'Track was deleted or moved. Click “Locate” to specify its new location.',
                              )}
                            >
                              <span className="inline-flex items-center rounded border border-amber-400/35 bg-amber-500/15 px-1.5 py-[1px] font-medium leading-none">
                                {tr('Файл удалён или перемещён', 'File missing or moved')}
                              </span>
                            </div>
                          ) : null}
                          {job.errorMessage ? (
                            <div className="truncate text-xs text-red-400">{job.errorMessage}</div>
                          ) : null}
                        </div>
                      </td>
                      <td className="border-b border-white/[0.05] px-2 py-1.5 align-middle">
                        <div className="flex min-w-0 items-center justify-center">
                          <div className={`inline-flex max-w-full shrink-0 rounded border px-1.5 py-0.5 font-mono text-[11px] ${typeBadgeClass(inputType)}`}>
                            <span className="truncate">{inputType}</span>
                          </div>
                        </div>
                      </td>
                      <td className="border-b border-white/[0.05] px-2 py-1.5 align-middle text-center">
                        <div className="truncate font-mono text-xs text-white/55 tabular-nums">{formatBytes(job.inputBytes)}</div>
                      </td>
                      <td className="border-b border-white/[0.05] px-2 py-1.5 align-middle text-center">
                        <div className="truncate font-mono text-xs text-white/70 tabular-nums">{duration}</div>
                      </td>
                      <td className="border-b border-white/[0.05] px-2 py-1.5 align-middle text-center">
                        <div className="truncate font-mono text-xs text-white/80 tabular-nums">
                          {job.analysisBpm && job.analysisBpm.trim().length > 0 ? job.analysisBpm : '—'}
                        </div>
                      </td>
                      <td className="border-b border-white/[0.05] px-2 py-1.5 align-middle text-center">
                        {job.analysisCamelotKey && job.analysisCamelotKey.trim().length > 0 ? (() => {
                          const key = job.analysisCamelotKey.trim().toUpperCase()
                          const colors = camelotKeyColors(key)
                          const musicalKey = camelotToMusicalKey(key)
                          if (!colors) {
                            return (
                              <div className="flex flex-col items-center gap-0.5 leading-tight">
                                <div className="truncate text-xs text-white/60">{job.analysisCamelotKey}</div>
                                {musicalKey ? <div className="text-[10px] text-white/40">{musicalKey}</div> : null}
                              </div>
                            )
                          }
                          return (
                            <div className="flex flex-col items-center justify-center gap-0.5 leading-tight">
                              <span
                                className="inline-flex items-center justify-center rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold leading-none"
                                style={{ backgroundColor: colors.bg, color: colors.fg, borderColor: colors.border }}
                              >
                                {key}
                              </span>
                              {musicalKey ? <div className="text-[10px] text-white/45">{musicalKey}</div> : null}
                            </div>
                          )
                        })() : <div className="truncate text-xs text-white/35">—</div>}
                      </td>
                      <td className="job-rating-stars border-b border-white/[0.05] px-0.5 py-1.5 align-middle text-center" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
                        {(() => {
                          const n = Number(job.rating)
                          const active = Number.isFinite(n) ? Math.max(0, Math.min(5, Math.round(n))) : 0
                          const busy = ratingBusyJobId === job.jobId
                          const disabled = job.status === 'running' || isConverting || isAnalyzingFiles || busy
                          return (
                            <div className="flex items-center justify-center gap-[1px]">
                              {[1, 2, 3, 4, 5].map((s) => {
                                const filled = s <= active
                                return (
                                  <button key={s} type="button" disabled={disabled} className="grid h-7 w-4.5 place-items-center rounded hover:bg-white/5 disabled:opacity-40" title={tr(`Оценка ${s}`, `Rating ${s}`)} onClick={(ev) => void persistRatingForJob(job, s, ev)}>
                                    <Star className="h-3.5 w-3.5" fill={filled ? 'currentColor' : 'transparent'} style={{ color: filled ? 'rgb(251 191 36)' : 'rgba(255,255,255,0.22)' }} />
                                  </button>
                                )
                              })}
                            </div>
                          )
                        })()}
                      </td>
                      <td className="border-b border-white/[0.05] px-2 py-1.5 align-middle text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-0.5">
                          {!isDraftView && onAddJobsToDraft ? (() => {
                            const inDraft = draftPathSet?.has(job.inputPath.replace(/\\/g, '/').toLowerCase()) ?? false
                            return (
                              <Button
                                variant="ghost"
                                size="sm"
                                className={cn(
                                  'h-7 w-7 shrink-0 p-0',
                                  inDraft
                                    ? 'text-emerald-400 hover:bg-emerald-500/15 hover:text-emerald-300'
                                    : 'text-white/55 hover:bg-sky-500/15 hover:text-sky-300',
                                )}
                                onClick={() => onAddJobsToDraft([job])}
                                title={inDraft ? tr('Уже в черновике', 'Already in draft') : tr('Добавить в черновик', 'Add to draft')}
                                aria-label={inDraft ? tr('Уже в черновике', 'Already in draft') : tr('Добавить в черновик', 'Add to draft')}
                              >
                                {inDraft ? <Check className="h-3.5 w-3.5" /> : <ListPlus className="h-3.5 w-3.5" />}
                              </Button>
                            )
                          })() : null}
                          {job.missing && onRelinkTracks ? (
                            <button
                              type="button"
                              onClick={() => onRelinkTracks([job])}
                              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-amber-400/40 bg-amber-500/15 px-2 text-[10px] font-semibold text-amber-200 transition hover:bg-amber-500/25"
                              title={tr('Указать новое расположение трека', 'Locate moved track')}
                            >
                              <FolderSearch className="h-3 w-3" />
                              <span>{tr('Найти', 'Locate')}</span>
                            </button>
                          ) : null}
                          <Button variant="ghost" size="sm" disabled={job.missing} className="h-7 w-7 shrink-0 p-0 text-white/75 hover:bg-white/10 hover:text-white disabled:opacity-30" onClick={() => onToggleRowPlayback(job)} aria-label={isPlayingRow && !isAudioPaused ? tr('Пауза', 'Pause') : tr('Воспроизвести', 'Play')}>
                            {isPlayingRow && !isAudioPaused ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                          </Button>
                          <Button variant="ghost" size="sm" className="h-7 w-7 shrink-0 p-0 text-red-400/80 hover:bg-red-500/15 hover:text-red-300" onClick={() => onRemoveJob(job.jobId)} disabled={job.status === 'running'} aria-label={tr('Удалить', 'Remove')}>
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                    {smartSetOpen && showTransitions && setEvaluation?.transitions[idx] && idx < jobs.length - 1 ? (() => {
                      const t = setEvaluation.transitions[idx]!
                      const badgeCls =
                        t.level === 'good'
                          ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-200'
                          : t.level === 'warn'
                            ? 'border-amber-400/35 bg-amber-500/15 text-amber-200'
                            : 'border-red-400/35 bg-red-500/15 text-red-200'
                      const energyArrow =
                        t.energyDelta == null
                          ? null
                          : t.energyDelta >= 0.06
                            ? '↗'
                            : t.energyDelta <= -0.06
                              ? '↘'
                              : '→'
                      return (
                        <tr className="pointer-events-none select-none bg-[#070a10]/80">
                          <td colSpan={12} className="border-b border-white/[0.04] px-4 py-0.5">
                            <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] leading-tight text-white/50">
                              <span className={cn('rounded border px-1.5 py-[1px] font-semibold', badgeCls)}>
                                {Math.round(t.score)}%
                              </span>
                              {t.keyLabel ? (
                                <span className={t.keyLabel === '⚠' ? 'text-amber-300' : 'text-sky-300/90'}>
                                  {t.keyLabel === '⚠' ? tr('⚠ ключ', '⚠ key') : `${tr('ключ', 'key')} ${t.keyLabel}`}
                                </span>
                              ) : null}
                              {t.bpmDelta != null ? (
                                <span>
                                  {t.bpmHalfDouble ? '×2 ' : ''}Δ{Math.abs(t.bpmDelta).toFixed(1)} BPM
                                </span>
                              ) : null}
                              {energyArrow ? <span>{tr('энергия', 'energy')} {energyArrow}</span> : null}
                              {t.grooveSim != null ? (
                                <span>{tr('грув', 'groove')} {Math.round(t.grooveSim * 100)}%</span>
                              ) : null}
                              {t.timbreSim != null ? (
                                <span>{tr('тембр', 'timbre')} {Math.round(t.timbreSim * 100)}%</span>
                              ) : null}
                              {t.lufsDelta != null && Math.abs(t.lufsDelta) >= 3.5 ? (
                                <span className="text-amber-300">
                                  ⚠ {t.lufsDelta > 0 ? `+${t.lufsDelta.toFixed(1)}` : t.lufsDelta.toFixed(1)} dB
                                </span>
                              ) : null}
                              {t.sameArtist ? (
                                <span className="text-amber-300">{tr('⚠ артист', '⚠ artist')}</span>
                              ) : null}
                              {onAuditionTransition ? (() => {
                                const pairId = `${job.jobId}->${jobs[idx + 1]!.jobId}`
                                const active = auditioningPairId === pairId
                                return (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      onAuditionTransition(job, jobs[idx + 1]!)
                                    }}
                                    className={cn(
                                      'pointer-events-auto ml-auto inline-flex items-center gap-1 rounded border px-1.5 py-[1px] font-sans text-[10px] font-medium transition',
                                      active
                                        ? 'border-sky-400/50 bg-sky-500/25 text-sky-200'
                                        : 'border-white/10 bg-white/[0.04] text-white/60 hover:bg-white/[0.12] hover:text-white',
                                    )}
                                    title={tr('Прослушать последние 12 сек этого трека и старт следующего', 'Audition last 12s of this track and start of next')}
                                  >
                                    <Play className="h-2.5 w-2.5" />
                                    <span>{tr('Стык', 'Seam')}</span>
                                  </button>
                                )
                              })() : null}
                            </div>
                          </td>
                        </tr>
                      )
                    })() : null}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Тонкая статусная строка со статистикой внизу таблицы */}
        {jobs.length > 0 ? (
          <footer className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-white/[0.08] bg-[#0b0f17] px-3.5 py-1.5 font-mono text-[11px] text-white/55 tabular-nums">
            <span>
              {tr('Треков', 'Tracks')}: <span className="text-white/90">{jobs.length}</span>
            </span>
            <span className="text-white/15">•</span>
            <span>
              BPM:{' '}
              <span className="text-white/90">
                {bpmRange
                  ? Math.round(bpmRange.min) === Math.round(bpmRange.max)
                    ? `${Math.round(bpmRange.min)}`
                    : `${Math.round(bpmRange.min)}–${Math.round(bpmRange.max)}`
                  : '—'}
              </span>
            </span>
            <span className="text-white/15">•</span>
            <span>
              {tr('Время', 'Time')}: <span className="text-white/90">{formatDuration(totalDurationSeconds)}</span>
            </span>
            <span className="text-white/15">•</span>
            <span title={tr('Оценка длительности сета: примерно минус 20% от суммарной длительности треков (сведение / переходы / обрезка)', 'Estimated set duration: about 20% less than the total track duration (mixing / transitions / trimming)')}>
              {tr('Сет', 'Set')} (~−20%): <span className="text-sky-300">{formatDuration(estimatedSetSeconds)}</span>
            </span>
            {missingJobs.length > 0 && onRelinkTracks ? (
              <button
                type="button"
                onClick={() => onRelinkTracks(missingJobs)}
                className="inline-flex items-center gap-1 rounded-md border border-amber-400/40 bg-amber-500/15 px-2 py-0.5 font-sans text-[10px] font-semibold text-amber-200 transition hover:bg-amber-500/25"
                title={tr('Указать папку для массового поиска перемещённых треков', 'Choose a folder to bulk-locate missing tracks')}
              >
                <FolderSearch className="h-3 w-3" />
                <span>{tr(`Не найдено: ${missingJobs.length} · Найти все`, `Missing: ${missingJobs.length} · Locate all`)}</span>
              </button>
            ) : null}
            {missingTonalityCount > 0 ? (
              <button
                type="button"
                onClick={() => void onAnalyzeFiles()}
                disabled={isConverting || isAnalyzingFiles}
                className="rounded-md border border-amber-400/30 bg-amber-500/10 px-2 py-0.5 font-sans text-[10px] font-medium text-amber-300 transition hover:bg-amber-500/20 disabled:opacity-40"
              >
                {tr(`Не проанализировано: ${missingTonalityCount}`, `Not analyzed: ${missingTonalityCount}`)}
              </button>
            ) : null}
            {sortState ? (
              <button
                type="button"
                onClick={() => setSortState(null)}
                className="rounded-md border border-sky-400/30 bg-sky-500/10 px-2 py-0.5 font-sans text-[10px] font-medium text-sky-200 transition hover:bg-sky-500/20"
              >
                {tr('Сбросить сортировку', 'Reset sort')}
              </button>
            ) : null}
            {checkedJobIds.length > 0 ? (
              <div className="ml-auto flex items-center gap-1.5">
                <span className="rounded-md border border-sky-400/30 bg-sky-500/12 px-2 py-0.5 text-[10px] font-semibold text-sky-200">
                  {tr('Выбрано', 'Selected')}: {checkedJobIds.length}
                </span>
                {!isDraftView && onAddJobsToDraft ? (
                  <button
                    type="button"
                    onClick={() => {
                      const checkedSet = new Set(checkedJobIds)
                      onAddJobsToDraft(jobs.filter((j) => checkedSet.has(j.jobId)))
                    }}
                    className="inline-flex h-6 items-center gap-1 rounded-md border border-white/12 bg-white/[0.05] px-2 font-sans text-[10px] font-medium text-white/85 transition hover:bg-white/10"
                  >
                    <ListPlus className="h-3 w-3 text-emerald-300" />
                    {tr('В черновик', 'To draft')}
                  </button>
                ) : null}
                {onCreateSetFromJobs ? (
                  <button
                    type="button"
                    onClick={() => {
                      const checkedSet = new Set(checkedJobIds)
                      onCreateSetFromJobs(jobs.filter((j) => checkedSet.has(j.jobId)))
                    }}
                    className="inline-flex h-6 items-center gap-1 rounded-md border border-sky-400/30 bg-sky-500/15 px-2 font-sans text-[10px] font-medium text-sky-200 transition hover:bg-sky-500/25"
                  >
                    <FilePlus2 className="h-3 w-3" />
                    {tr('Новый сет', 'New set')}
                  </button>
                ) : null}
                {onEditGenreForJobs ? (
                  <button
                    type="button"
                    onClick={() => {
                      const checkedSet = new Set(checkedJobIds)
                      onEditGenreForJobs(jobs.filter((j) => checkedSet.has(j.jobId)))
                    }}
                    className="inline-flex h-6 items-center gap-1 rounded-md border border-white/12 bg-white/[0.05] px-2 font-sans text-[10px] font-medium text-white/85 transition hover:bg-white/10"
                  >
                    <Tag className="h-3 w-3 text-amber-300" />
                    {tr('Стиль', 'Genre')}
                  </button>
                ) : null}
              </div>
            ) : (
              <span className="ml-auto hidden font-sans text-[10px] text-white/35 xl:inline">
                {tr('Space — пауза · Ctrl+K — поиск · ? — клавиши', 'Space — play/pause · Ctrl+K — search · ? — shortcuts')}
              </span>
            )}
          </footer>
        ) : null}
      </div>

      {/* Подтверждение очистки списка */}
      {confirmClearOpen ? (
        <div
          className="fixed inset-0 z-[246] grid place-items-center bg-black/65 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          onMouseDown={() => setConfirmClearOpen(false)}
        >
          <div
            className="setmix-pop-in w-[min(400px,92vw)] rounded-2xl border border-white/[0.12] bg-[#0d1424]/95 p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)]"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="text-base font-semibold text-white">
              {tr('Очистить список треков?', 'Clear the track list?')}
            </div>
            <div className="mt-2 text-xs leading-relaxed text-white/60">
              {tr(
                `Будут убраны все треки из текущего вида (${jobs.length} шт.). Аудиофайлы на диске останутся на месте.`,
                `All tracks in the current view (${jobs.length}) will be removed. Audio files on disk stay untouched.`,
              )}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmClearOpen(false)}
                className="h-8 rounded-lg border border-white/12 bg-white/[0.05] px-3 text-xs font-medium text-white/80 transition hover:bg-white/10"
              >
                {tr('Отмена', 'Cancel')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmClearOpen(false)
                  onRemoveSelected(new Set(jobs.map((j) => j.jobId)), true)
                }}
                className="h-8 rounded-lg bg-red-600 px-3 text-xs font-semibold text-white transition hover:bg-red-500"
              >
                {tr('Очистить', 'Clear')}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Модальное окно «Нужен анализ» для расстановки по тональности */}
      {needsAnalysisOpen ? (
        <div
          className="fixed inset-0 z-[245] grid place-items-center bg-black/60 backdrop-blur-sm"
          role="dialog"
          aria-modal
          onMouseDown={() => setNeedsAnalysisOpen(false)}
        >
          <div
            className="w-[min(460px,92vw)] rounded-xl border border-white/12 bg-[#0d111a] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.65)]"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="text-base font-semibold text-white">{tr('Нужен анализ', 'Analysis required')}</div>
            <div className="mt-2 text-sm text-white/60">
              {tr('Для расстановки треков по тональности требуется проанализировать файлы.', 'Sorting tracks by key requires analyzing the files.')}
            </div>
            <div className="mt-1.5 font-mono text-xs text-white/45">
              {tr('Не проанализировано:', 'Not analyzed:')} <span className="text-amber-300">{missingTonalityCount}</span>
            </div>
            <div className="mt-4 flex gap-2">
              <Button variant="secondary" className="flex-1" onClick={() => setNeedsAnalysisOpen(false)}>
                {tr('Отмена', 'Cancel')}
              </Button>
              <Button
                className="flex-1 bg-sky-500 text-slate-950 hover:bg-sky-400"
                onClick={() => {
                  setNeedsAnalysisOpen(false)
                  void (async () => {
                    try {
                      await onAnalyzeFiles()
                    } finally {
                      onApplyCamelotOrder()
                    }
                  })()
                }}
              >
                {tr('Провести анализ', 'Analyze')}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Плавающий индикатор перетаскивания трека/треков к библиотеке */}
      {dragGhost ? (
        <div
          style={{ left: dragGhost.x + 14, top: dragGhost.y + 14 }}
          className={cn(
            'pointer-events-none fixed z-[350] flex max-w-[280px] items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs shadow-[0_14px_34px_rgba(0,0,0,0.68)] backdrop-blur-md transition-colors',
            dragGhost.overPlaylist
              ? 'border-emerald-400/75 bg-emerald-950/90 text-emerald-100'
              : 'border-sky-400/50 bg-[#101521]/95 text-white',
          )}
        >
          <ListMusic
            className={cn('h-3.5 w-3.5 shrink-0', dragGhost.overPlaylist ? 'text-emerald-300' : 'text-sky-300')}
          />
          <span className="min-w-0 flex-1 truncate font-medium">
            {dragGhost.count > 1 ? `${dragGhost.label} (+${dragGhost.count - 1})` : dragGhost.label}
          </span>
          {dragGhost.count > 1 ? (
            <span className="shrink-0 rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums">
              {dragGhost.count}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
