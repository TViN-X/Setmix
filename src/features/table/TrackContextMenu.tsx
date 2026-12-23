import { useEffect, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import {
  AudioWaveform,
  CheckSquare,
  ChevronRight,
  Copy,
  FilePlus2,
  FolderInput,
  ListMusic,
  ListPlus,
  Pause,
  Play,
  Sparkles,
  Square,
  Tag,
  Trash2,
} from 'lucide-react'
import { cn } from '../../lib/cn'
import { useI18n } from '../../lib/i18n'
import { camelotKeyColors } from '../app/helpers'
import type { Job, TaskContextMenuState } from '../app/types'
import type { Playlist } from '../playlists/playlists'

type TrackContextMenuProps = {
  menu: TaskContextMenuState | null
  setMenu: Dispatch<SetStateAction<TaskContextMenuState | null>>
  jobs: Job[]
  contextJob: Job | null
  checkedJobIds: string[]
  playingJobId: string | null
  playingInputPath?: string | null
  isAudioPaused: boolean
  playlists: Playlist[]
  isDraftView?: boolean
  onOpenTagEditor: (jobId: string) => void
  onOpenBeatGridEditor: (jobId: string) => void
  onToggleRowPlayback: (job: Job) => void
  onToggleJobChecked: (jobId: string) => void
  onAnalyzeJobs: (jobIds: string[]) => void
  onAddJobsToDraft: (jobs: Job[]) => void
  onAddJobsToPlaylist: (playlistId: string, jobs: Job[]) => void
  onCreateSetFromJobs: (jobs: Job[]) => void
  onEditGenreForJobs?: (jobs: Job[]) => void
  onRemoveChecked: () => void
  onRemoveJob: (jobId: string) => void
}

const normPath = (p: string) => p.replace(/\\/g, '/').toLowerCase()

export function TrackContextMenu({
  menu,
  setMenu,
  jobs,
  contextJob,
  checkedJobIds,
  playingJobId,
  playingInputPath = null,
  isAudioPaused,
  playlists,
  isDraftView = true,
  onOpenTagEditor,
  onOpenBeatGridEditor,
  onToggleRowPlayback,
  onToggleJobChecked,
  onAnalyzeJobs,
  onAddJobsToDraft,
  onAddJobsToPlaylist,
  onCreateSetFromJobs,
  onEditGenreForJobs,
  onRemoveChecked,
  onRemoveJob,
}: TrackContextMenuProps) {
  const { tr } = useI18n()
  const menuRef = useRef<HTMLDivElement>(null)
  const [submenuOpen, setSubmenuOpen] = useState(false)
  const [submenuFlipLeft, setSubmenuFlipLeft] = useState(false)

  useEffect(() => {
    setSubmenuOpen(false)
  }, [menu?.jobId, menu?.x, menu?.y])

  const isMenuOpen = menu != null
  useEffect(() => {
    if (!isMenuOpen) return
    const close = () => setMenu(null)
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return
      close()
    }
    const onScroll = (e: Event) => {
      if (menuRef.current?.contains(e.target as Node)) return
      close()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [isMenuOpen, setMenu])

  useEffect(() => {
    if (!menu) return
    const pad = 10
    const id = window.requestAnimationFrame(() => {
      const el = menuRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      let newX = menu.x
      let newY = menu.y

      if (rect.width > 0) {
        if (newX + rect.width + pad > window.innerWidth) newX = Math.max(pad, window.innerWidth - rect.width - pad)
        if (newX < pad) newX = pad
      }
      if (rect.height > 0) {
        if (newY + rect.height + pad > window.innerHeight) newY = Math.max(pad, window.innerHeight - rect.height - pad)
        if (newY < pad) newY = pad
      }

      setSubmenuFlipLeft(newX + rect.width + 224 > window.innerWidth)

      if (newX !== menu.x || newY !== menu.y) {
        setMenu((cur) => (cur ? { ...cur, x: newX, y: newY } : cur))
      }
    })
    return () => window.cancelAnimationFrame(id)
  }, [menu, setMenu])

  if (!menu || !contextJob) return null

  const isChecked = checkedJobIds.includes(contextJob.jobId)
  const checkedCount = checkedJobIds.length
  const batchJobs = isChecked && checkedCount > 0 ? jobs.filter((j) => checkedJobIds.includes(j.jobId)) : [contextJob]
  const isBatch = batchJobs.length > 1

  const isPlayingThis =
    playingJobId === contextJob.jobId ||
    (playingInputPath != null && normPath(playingInputPath) === normPath(contextJob.inputPath))

  const displayName = (() => {
    const artist = (contextJob.artist ?? '').trim()
    const title = (contextJob.title ?? '').trim()
    const line = [artist, title].filter(Boolean).join(' — ')
    return line ? line : contextJob.inputName
  })()

  const bpm = contextJob.analysisBpm?.trim() || null
  const key = contextJob.analysisCamelotKey?.trim().toUpperCase() || null
  const keyColors = key ? camelotKeyColors(key) : null

  const close = () => {
    setSubmenuOpen(false)
    setMenu(null)
  }

  return (
    <div
      ref={menuRef}
      className="task-context-menu fixed z-[220] w-[256px] rounded-xl border border-white/12 bg-[#101521] p-1.5 text-xs text-white/85 shadow-[0_22px_54px_rgba(0,0,0,0.72)] backdrop-blur-xl"
      style={{ left: menu.x, top: menu.y }}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      {/* Шапка трека */}
      <div className="mb-1 rounded-lg border border-white/[0.06] bg-black/30 px-2.5 py-2">
        <div className="truncate text-[12px] font-semibold text-white" title={displayName}>
          {displayName}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px] tabular-nums">
          {bpm ? (
            <span className="rounded border border-white/10 bg-white/[0.04] px-1.5 py-0.5 text-sky-300">
              {bpm} BPM
            </span>
          ) : null}
          {key ? (
            <span
              className="rounded border px-1.5 py-0.5 font-semibold"
              style={
                keyColors
                  ? { backgroundColor: keyColors.bg, color: keyColors.fg, borderColor: keyColors.border }
                  : undefined
              }
            >
              {key}
            </span>
          ) : null}
          {isBatch ? (
            <span className="ml-auto rounded border border-sky-400/30 bg-sky-500/15 px-1.5 py-0.5 font-sans font-semibold text-sky-200">
              {tr('Выбрано', 'Selected')}: {batchJobs.length}
            </span>
          ) : null}
        </div>
      </div>

      {/* Воспроизведение и копирование */}
      <button
        type="button"
        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-white/[0.08] hover:text-white"
        onClick={() => {
          onToggleRowPlayback(contextJob)
          close()
        }}
      >
        {isPlayingThis && !isAudioPaused ? (
          <Pause className="h-3.5 w-3.5 shrink-0 text-sky-300" />
        ) : (
          <Play className="h-3.5 w-3.5 shrink-0 text-sky-300" />
        )}
        <span className="flex-1">{isPlayingThis && !isAudioPaused ? tr('Пауза', 'Pause') : tr('Воспроизвести', 'Play')}</span>
      </button>
      <button
        type="button"
        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-white/[0.08] hover:text-white"
        onClick={() => {
          void navigator.clipboard.writeText(displayName).catch(() => {})
          close()
        }}
      >
        <Copy className="h-3.5 w-3.5 shrink-0 text-white/45" />
        <span className="flex-1">{tr('Копировать название', 'Copy title')}</span>
      </button>

      <div className="my-1 h-px bg-white/[0.07]" />

      {/* Сборка сетов */}
      {!isDraftView ? (
        <button
          type="button"
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-emerald-500/15 hover:text-emerald-200"
          onClick={() => {
            onAddJobsToDraft(batchJobs)
            close()
          }}
        >
          <ListPlus className="h-3.5 w-3.5 shrink-0 text-emerald-300" />
          <span className="flex-1">
            {isBatch ? tr(`Добавить в черновик (${batchJobs.length})`, `Add to draft (${batchJobs.length})`) : tr('Добавить в черновик', 'Add to draft')}
          </span>
        </button>
      ) : null}

      <div
        className="relative"
        onMouseEnter={() => setSubmenuOpen(true)}
        onMouseLeave={(e) => {
          if (e.buttons !== 0) return
          setSubmenuOpen(false)
        }}
      >
        <button
          type="button"
          className={cn(
            'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-white/[0.08] hover:text-white',
            submenuOpen && 'bg-white/[0.08] text-white',
          )}
          onClick={() => setSubmenuOpen((v) => !v)}
        >
          <FolderInput className="h-3.5 w-3.5 shrink-0 text-indigo-300" />
          <span className="flex-1">
            {isBatch ? tr(`Добавить в сет (${batchJobs.length})`, `Add to set (${batchJobs.length})`) : tr('Добавить в сет', 'Add to set')}
          </span>
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-white/40" />
        </button>

        {submenuOpen ? (
          <div
            className={cn(
              'absolute top-0 z-[230]',
              submenuFlipLeft ? 'right-full pr-1' : 'left-full pl-1',
            )}
          >
            <div className="w-[224px] rounded-xl border border-white/12 bg-[#101521] p-1.5 shadow-[0_18px_44px_rgba(0,0,0,0.78)] backdrop-blur-xl">
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-medium text-sky-300 transition hover:bg-sky-500/15"
                onClick={() => {
                  onCreateSetFromJobs(batchJobs)
                  close()
                }}
              >
                <FilePlus2 className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">
                  {isBatch ? tr(`Новый сет из ${batchJobs.length} треков…`, `New set from ${batchJobs.length} tracks…`) : tr('Новый сет из трека…', 'New set from track…')}
                </span>
              </button>
              {playlists.length > 0 ? <div className="my-1 h-px bg-white/[0.07]" /> : null}
              <div
                className="max-h-56 space-y-0.5 overflow-y-auto overscroll-contain pr-0.5"
                onScroll={(e) => e.stopPropagation()}
                onWheel={(e) => e.stopPropagation()}
              >
                {playlists.map((pl) => (
                  <button
                    key={pl.id}
                    type="button"
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-white/80 transition hover:bg-white/[0.08] hover:text-white"
                    onClick={() => {
                      onAddJobsToPlaylist(pl.id, batchJobs)
                      close()
                    }}
                  >
                    <ListMusic className="h-3.5 w-3.5 shrink-0 text-white/40" />
                    <span className="min-w-0 flex-1 truncate">{pl.name}</span>
                    <span className="shrink-0 font-mono text-[10px] text-white/35 tabular-nums">
                      {pl.tracks.length}
                    </span>
                  </button>
                ))}
                {playlists.length === 0 ? (
                  <div className="px-2.5 py-1.5 text-[11px] text-white/35">{tr('Нет сохранённых сетов', 'No saved sets')}</div>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <div className="my-1 h-px bg-white/[0.07]" />

      {/* Анализ и редактирование */}
      <button
        type="button"
        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-white/[0.08] hover:text-white"
        onClick={() => {
          onAnalyzeJobs(batchJobs.map((j) => j.jobId))
          close()
        }}
      >
        <Sparkles className="h-3.5 w-3.5 shrink-0 text-indigo-300" />
        <span className="flex-1">
          {isBatch ? tr(`Анализ треков (${batchJobs.length})`, `Analyze tracks (${batchJobs.length})`) : tr('Анализ трека', 'Analyze track')}
        </span>
      </button>
      <button
        type="button"
        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-white/[0.08] hover:text-white"
        onClick={() => {
          close()
          onOpenBeatGridEditor(contextJob.jobId)
        }}
      >
        <AudioWaveform className="h-3.5 w-3.5 shrink-0 text-amber-300" />
        <span className="flex-1">{tr('Волна, сетка и cue', 'Waveform, grid & cue')}</span>
      </button>
      <button
        type="button"
        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-white/[0.08] hover:text-white"
        onClick={() => {
          close()
          void onOpenTagEditor(contextJob.jobId)
        }}
      >
        <Tag className="h-3.5 w-3.5 shrink-0 text-white/55" />
        <span className="flex-1">{tr('Редактировать теги', 'Edit tags')}</span>
      </button>
      {onEditGenreForJobs ? (
        <button
          type="button"
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-white/[0.08] hover:text-white"
          onClick={() => {
            onEditGenreForJobs(batchJobs)
            close()
          }}
        >
          <Tag className="h-3.5 w-3.5 shrink-0 text-amber-300" />
          <span className="flex-1">
            {isBatch ? tr(`Изменить стиль (${batchJobs.length})`, `Change genre (${batchJobs.length})`) : tr('Изменить стиль', 'Change genre')}
          </span>
        </button>
      ) : null}

      <div className="my-1 h-px bg-white/[0.07]" />

      {/* Выбор и удаление */}
      <button
        type="button"
        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-white/[0.08] hover:text-white"
        onClick={() => {
          onToggleJobChecked(contextJob.jobId)
          close()
        }}
      >
        {isChecked ? (
          <CheckSquare className="h-3.5 w-3.5 shrink-0 text-sky-300" />
        ) : (
          <Square className="h-3.5 w-3.5 shrink-0 text-white/40" />
        )}
        <span className="flex-1">{isChecked ? tr('Снять выбор', 'Deselect') : tr('Выбрать трек', 'Select track')}</span>
      </button>

      {checkedCount > 0 ? (
        <button
          type="button"
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-red-300 transition hover:bg-red-500/15 hover:text-red-200"
          onClick={() => {
            onRemoveChecked()
            close()
          }}
        >
          <Trash2 className="h-3.5 w-3.5 shrink-0" />
          <span className="flex-1">
            {checkedCount > 1 ? tr(`Удалить выбранные (${checkedCount})`, `Remove selected (${checkedCount})`) : tr('Удалить выбранный', 'Remove selected')}
          </span>
        </button>
      ) : null}

      <button
        type="button"
        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-red-300 transition hover:bg-red-500/15 hover:text-red-200"
        onClick={() => {
          onRemoveJob(contextJob.jobId)
          close()
        }}
      >
        <Trash2 className="h-3.5 w-3.5 shrink-0" />
        <span className="flex-1">{tr('Убрать из списка', 'Remove from list')}</span>
      </button>
    </div>
  )
}
