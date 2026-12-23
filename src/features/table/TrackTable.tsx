import { useEffect, useRef, useState } from 'react'
import { FolderOpen, Library, LoaderCircle, Pause, Play, Sparkles, Star, Trash2 } from 'lucide-react'
import { Button } from '../../components/ui/button'
import { formatBytes, formatDuration } from '../../lib/format'
import { basename } from '../../lib/path'
import { HoverCellText } from '../app/components/HoverCellText'
import { TrackCover } from '../app/components/TrackCover'
import { TrackMiniWave } from './TrackMiniWave'
import { camelotKeyColors, camelotToMusicalKey, fileExt, typeBadgeClass } from '../app/helpers'
import type { Job } from '../app/types'

type TrackTableProps = {
  jobs: Job[]
  /** Обложки альбомов: ключ — путь к треку (inputPath), значение — путь к файлу обложки или null. */
  covers: Record<string, string | null>
  /** Мини-волны из сохранённого анализа: ключ — inputPath, значение — байты [low,mid,high]×N. */
  waves: Record<string, Uint8Array | null>
  checkedJobIds: string[]
  selectedJobId: string | null
  playingJobId: string | null
  isAudioPaused: boolean
  isConverting: boolean
  isAnalyzingFiles: boolean
  analysisTargetCount: number
  analysisProgressCurrent: number
  analysisProgressTotal: number
  isCollectingFileInfo: boolean
  analysisError: string | null
  ratingBusyJobId: string | null
  setJobs: React.Dispatch<React.SetStateAction<Job[]>>
  setCheckedJobIds: React.Dispatch<React.SetStateAction<string[]>>
  setSelectedJobId: React.Dispatch<React.SetStateAction<string | null>>
  onPickFiles: () => void
  onAnalyzeFiles: () => Promise<void>
  onRemoveJob: (jobId: string) => void
  onToggleRowPlayback: (job: Job) => void
  onPlayRow: (job: Job) => void
  persistRatingForJob: (job: Job, star: number, e: React.MouseEvent) => Promise<void>
  onRemoveSelected: (selectedIds: Set<string>, removeAll: boolean) => void
  onOpenContextMenu: (jobId: string, x: number, y: number) => void
  onOpenPlaylists: () => void
  playlistsCount: number
}

export function TrackTable({
  jobs,
  covers,
  waves,
  checkedJobIds,
  selectedJobId,
  playingJobId,
  isAudioPaused,
  isConverting,
  isAnalyzingFiles,
  analysisTargetCount,
  analysisProgressCurrent,
  analysisProgressTotal,
  isCollectingFileInfo,
  analysisError,
  ratingBusyJobId,
  setJobs,
  setCheckedJobIds,
  setSelectedJobId,
  onPickFiles,
  onAnalyzeFiles,
  onRemoveJob,
  onToggleRowPlayback,
  onPlayRow,
  persistRatingForJob,
  onRemoveSelected,
  onOpenContextMenu,
  onOpenPlaylists,
  playlistsCount,
}: TrackTableProps) {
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
  const lastDragTargetKeyRef = useRef<string | null>(null)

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

  // TODO(Setmix): energy/loudness UI disabled for now.

  return (
    <div className="min-h-0 min-w-0">
      <div className="relative flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-[rgb(var(--accent))]/30 bg-[linear-gradient(160deg,rgba(9,13,24,0.9),rgba(15,20,34,0.78)),radial-gradient(980px_420px_at_-12%_-22%,rgba(var(--accent),0.32),transparent_58%),radial-gradient(760px_360px_at_112%_10%,rgba(var(--accent-2),0.24),transparent_62%)] shadow-[0_18px_44px_rgba(2,6,23,0.10),0_0_0_1px_rgba(var(--accent),0.12)] backdrop-blur-md">
        <div className="relative shrink-0 border-b border-[rgb(var(--border))] px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={onPickFiles}
                className="border-[rgb(var(--accent))]/40 bg-[rgb(var(--accent))]/16 text-[rgb(var(--fg))] shadow-[0_8px_20px_rgba(var(--accent),0.18)] hover:bg-[rgb(var(--accent))]/26"
              >
                <FolderOpen className="h-4 w-4" />
                Добавить файлы
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={onOpenPlaylists}
                title="Открыть библиотеку сохранённых сетов"
                className="border-[rgb(var(--border))]/70 bg-black/20 text-[rgb(var(--fg))] hover:bg-white/10"
              >
                <Library className="h-4 w-4" />
                Библиотека сетов
                {playlistsCount > 0 ? (
                  <span className="ml-0.5 rounded-md border border-[rgb(var(--accent))]/35 bg-[rgb(var(--accent))]/16 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-[rgb(var(--accent))]">
                    {playlistsCount}
                  </span>
                ) : null}
              </Button>
            </div>
            {jobs.length > 0 ? (
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void onAnalyzeFiles()}
                  disabled={isConverting || isAnalyzingFiles || analysisTargetCount === 0}
                  className="border-[rgb(var(--accent))]/40 bg-[rgb(var(--accent))]/16 text-[rgb(var(--fg))] shadow-[0_8px_20px_rgba(var(--accent),0.18)] hover:bg-[rgb(var(--accent))]/26"
                >
                  <Sparkles className="h-4 w-4" />
                  {isAnalyzingFiles
                    ? `Анализирую… (${analysisProgressCurrent}/${analysisProgressTotal})`
                    : checkedJobIds.length > 0
                      ? `Анализ файлов (${checkedJobIds.length})`
                      : 'Анализ файлов'}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    const selectedIds = new Set(checkedJobIds)
                    const shouldDeleteAll = selectedIds.size === 0 || selectedIds.size === jobs.length
                    onRemoveSelected(selectedIds, shouldDeleteAll)
                  }}
                  className="border-[rgb(var(--accent))]/40 bg-[rgb(var(--accent))]/16 text-[rgb(var(--fg))] shadow-[0_8px_20px_rgba(var(--accent),0.18)] hover:bg-[rgb(var(--accent))]/26"
                >
                  <Trash2 className="h-4 w-4 text-[rgb(var(--danger))]" />
                  {checkedJobIds.length > 0 && checkedJobIds.length < jobs.length
                    ? `Удалить выбранные (${checkedJobIds.length})`
                    : 'Удалить все'}
                </Button>
              </div>
            ) : null}
          </div>
          {isCollectingFileInfo ? (
            <div className="mt-2 flex items-center gap-2 text-xs text-[rgb(var(--muted))]">
              <LoaderCircle className="h-3.5 w-3.5 animate-spin text-[rgb(var(--accent))]" />
              <span>Собираю метаданные файлов...</span>
            </div>
          ) : null}
          {analysisError ? (
            <div className="mt-2 text-xs text-[rgb(var(--danger))]">{analysisError}</div>
          ) : null}
        </div>

        {jobs.length === 0 ? (
          <div className="grid flex-1 place-items-center p-6">
            <div className="rounded-2xl border border-dashed border-[rgb(var(--border))] bg-black/2 p-8 text-center dark:bg-white/5">
              <div className="text-base font-semibold tracking-tight">Перетащи файлы сюда</div>
              <div className="mt-1 text-sm text-[rgb(var(--muted))]">
                Или просто брось их на окно приложения. Можно добавлять пачкой.
              </div>
            </div>
          </div>
        ) : (
          <div
            ref={tableContainerRef}
            className="relative min-h-0 flex-1 overflow-y-auto overflow-x-clip"
          >
            <table className="w-full table-fixed border-separate border-spacing-0">
              <colgroup>
                <col className="w-[44px]" />
                <col className="w-[56px]" />
                <col className="w-[140px]" />
                <col className="w-[60px]" />
                <col />
                <col className="w-[68px]" />
                <col className="w-[80px]" />
                <col className="w-[70px]" />
                <col className="w-[70px]" />
                <col className="w-[70px]" />
                <col className="w-[90px]" />
                <col className="w-[92px]" />
              </colgroup>
              <thead className="text-left text-xs font-medium uppercase tracking-wide text-[rgb(var(--muted))]">
                <tr className="divide-x divide-[rgb(var(--border))]/55">
                  <th className="sticky top-0 z-20 bg-[rgb(12,17,30)] px-2 py-2 text-center shadow-[inset_0_-2px_0_rgba(var(--accent),0.2)]">
                    <input
                      type="checkbox"
                      className="app-checkbox cursor-pointer"
                      checked={jobs.length > 0 && new Set(checkedJobIds).size === jobs.length}
                      onChange={(e) => {
                        setCheckedJobIds(e.target.checked ? jobs.map((job) => job.jobId) : [])
                      }}
                      aria-label="Выбрать все треки"
                    />
                  </th>
                  <th className="sticky top-0 z-20 bg-[rgb(12,17,30)] px-2 py-2 text-center shadow-[inset_0_-2px_0_rgba(var(--accent),0.2)]">№</th>
                  <th className="sticky top-0 z-20 bg-[rgb(12,17,30)] px-1 py-2 text-center shadow-[inset_0_-2px_0_rgba(var(--accent),0.2)]">
                    <span className="sr-only">Волна</span>
                  </th>
                  <th className="sticky top-0 z-20 bg-[rgb(12,17,30)] px-1 py-2 text-center shadow-[inset_0_-2px_0_rgba(var(--accent),0.2)]">
                    <span className="sr-only">Обложка</span>
                  </th>
                  <th className="sticky top-0 z-20 bg-[rgb(12,17,30)] px-3 py-2 shadow-[inset_0_-2px_0_rgba(var(--accent),0.2)]">Имя</th>
                  <th className="sticky top-0 z-20 bg-[rgb(12,17,30)] px-3 py-2 text-center shadow-[inset_0_-2px_0_rgba(var(--accent),0.2)]">Тип</th>
                  <th className="sticky top-0 z-20 bg-[rgb(12,17,30)] px-3 py-2 text-center shadow-[inset_0_-2px_0_rgba(var(--accent),0.2)]"><span className="block truncate" title="Размер">Размер</span></th>
                  <th className="sticky top-0 z-20 bg-[rgb(12,17,30)] px-3 py-2 text-center shadow-[inset_0_-2px_0_rgba(var(--accent),0.2)]"><span className="block truncate" title="Длительность">Время</span></th>
                  <th className="sticky top-0 z-20 bg-[rgb(12,17,30)] px-3 py-2 text-center shadow-[inset_0_-2px_0_rgba(var(--accent),0.2)]"><span className="block truncate" title="BPM">BPM</span></th>
                  <th className="sticky top-0 z-20 bg-[rgb(12,17,30)] px-3 py-2 text-center shadow-[inset_0_-2px_0_rgba(var(--accent),0.2)]"><span className="block truncate" title="Camelot key">KEY</span></th>
                  <th className="sticky top-0 z-20 bg-[rgb(12,17,30)] px-1 py-2 text-center shadow-[inset_0_-2px_0_rgba(var(--accent),0.2)]"><span className="block truncate" title="Оценка 1–5">ОЦЕНКА</span></th>
                  <th className="sticky top-0 z-20 bg-[rgb(12,17,30)] px-3 py-2 text-right whitespace-nowrap shadow-[inset_0_-2px_0_rgba(var(--accent),0.2)]"> </th>
                </tr>
              </thead>
              <tbody className="text-sm">
                {jobs.map((job, idx) => {
                  const resolvedName = job.inputName && job.inputName.trim().length > 0 ? job.inputName : basename(job.inputPath)
                  const inputType = fileExt(resolvedName) || fileExt(job.inputPath) || '—'
                  const duration = job.inputDurationSeconds && job.inputDurationSeconds > 0 ? formatDuration(job.inputDurationSeconds) : '—'
                  const isSelected = selectedJobId === job.jobId
                  const isRowDragging = draggingJobId === job.jobId
                  const anyDragging = draggingJobId != null
                  const isPlayingRow = playingJobId === job.jobId

                  return (
                    <tr
                      key={job.jobId}
                      role="button"
                      tabIndex={0}
                      data-job-id={job.jobId}
                      className={`app-table-row h-14 select-none will-change-transform transition-transform duration-150 ${
                        isConverting ? 'cursor-pointer' : isRowDragging ? 'cursor-grabbing' : 'cursor-grab active:cursor-grabbing'
                      } ${
                        isRowDragging
                          ? 'relative z-[90] -translate-y-[-14px] scale-[1.01] bg-[rgb(var(--accent))]/22 shadow-[0_26px_70px_rgba(2,6,23,0.65),inset_0_0_0_1px_rgba(var(--accent),0.35)] ring-2 ring-[rgb(var(--accent))]/45 outline outline-1 outline-white/10'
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
                        if (isConverting || isAnalyzingFiles) return
                        if (e.button !== 0) return
                        const target = e.target as HTMLElement
                        if (target.closest('input,button,textarea,select,a,label,.app-checkbox,.job-rating-stars')) return

                        const TABLE_DRAG_HOLD_MS = 320
                        const TABLE_DRAG_MOVE_PX = 8

                        didTableDragRef.current = false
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
                          const tr = el?.closest('tr[data-job-id]') as HTMLTableRowElement | null
                          const overJobId = tr?.dataset.jobId
                          if (!overJobId || overJobId === cur.jobId) return

                          const insertAfter = (() => {
                            if (!tr) return false
                            const rect = tr.getBoundingClientRect()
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
                          const wasDragging = tableDragRef.current?.isDragging ?? false
                          tableDragRef.current = null
                          setDraggingJobId(null)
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
                        // `Space` на элементах с `role="button"` может вызывать нативную активацию (в т.ч. click),
                        // что приводит к выделению строки. Поэтому просто гасим Space на самой строке.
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
                      <td className="border border-[rgb(var(--border))]/45 px-2 py-1.5 text-center align-middle" onClick={(e) => e.stopPropagation()}>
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
                          aria-label={`Выбрать трек ${resolvedName}`}
                        />
                      </td>
                      <td className="border border-[rgb(var(--border))]/45 px-2 py-1.5 text-center align-middle text-[rgb(var(--muted))]">{idx + 1}</td>
                      <td
                        className="border border-[rgb(var(--border))]/45 px-1 py-1 align-middle"
                        title={waves[job.inputPath] ? 'Волна из анализа трека (редактор сетки)' : 'Анализ трека ещё не сохранён'}
                      >
                        <TrackMiniWave bins={waves[job.inputPath] ?? null} />
                      </td>
                      <td className="border border-[rgb(var(--border))]/45 px-1 py-1 text-center align-middle">
                        <span className="inline-flex items-center justify-center">
                          <TrackCover coverPath={covers[job.inputPath] ?? null} label={resolvedName} size="sm" />
                        </span>
                      </td>
                      <td className="table-cell-hover border border-[rgb(var(--border))]/45 px-3 py-1.5 align-middle">
                        <div className="flex h-full min-w-0 flex-col justify-center gap-0.5">
                          <HoverCellText
                            className="font-medium"
                            text={(() => {
                              const artist = (job.artist ?? '').trim()
                              const title = (job.title ?? '').trim()
                              const line = [artist, title].filter(Boolean).join(' - ')
                              return line ? line : resolvedName
                            })()}
                          />
                          {job.errorMessage ? (
                            <div className="truncate text-xs text-[rgb(var(--danger))]">{job.errorMessage}</div>
                          ) : null}
                        </div>
                      </td>
                      <td className="border border-[rgb(var(--border))]/45 px-3 py-1.5 align-middle"><div className="flex min-w-0 items-center justify-center"><div className={`inline-flex max-w-full shrink-0 rounded border px-1.5 py-0.5 text-xs ${typeBadgeClass(inputType)}`}><span className="truncate">{inputType}</span></div></div></td>
                      <td className="border border-[rgb(var(--border))]/45 px-3 py-1.5 align-middle text-center"><div className="truncate text-xs text-[rgb(var(--muted))]">{formatBytes(job.inputBytes)}</div></td>
                      <td className="border border-[rgb(var(--border))]/45 px-3 py-1.5 align-middle text-center"><div className="truncate text-xs text-[rgb(var(--muted))]">{duration}</div></td>
                      <td className="border border-[rgb(var(--border))]/45 px-3 py-1.5 align-middle text-center"><div className="truncate text-xs text-[rgb(var(--muted))]">{job.analysisBpm && job.analysisBpm.trim().length > 0 ? job.analysisBpm : '—'}</div></td>
                      <td className="border border-[rgb(var(--border))]/45 px-3 py-1.5 align-middle text-center">
                        {job.analysisCamelotKey && job.analysisCamelotKey.trim().length > 0 ? (() => {
                          const key = job.analysisCamelotKey.trim().toUpperCase()
                          const colors = camelotKeyColors(key)
                          const musicalKey = camelotToMusicalKey(key)
                          if (!colors) return <div className="flex flex-col items-center gap-0.5 leading-tight"><div className="truncate text-xs text-[rgb(var(--muted))]">{job.analysisCamelotKey}</div>{musicalKey ? <div className="text-[10px] text-[rgb(var(--muted))]">{musicalKey}</div> : null}</div>
                          return (
                            <div className="flex flex-col items-center justify-center gap-0.5 leading-tight">
                              <span className="inline-flex items-center justify-center rounded-md border px-2 py-0.5 text-xs font-semibold leading-none" style={{ backgroundColor: colors.bg, color: colors.fg, borderColor: colors.border }}>{key}</span>
                              {musicalKey ? <div className="text-[10px] text-[rgb(var(--muted))]">{musicalKey}</div> : null}
                            </div>
                          )
                        })() : <div className="truncate text-xs text-[rgb(var(--muted))]">—</div>}
                      </td>
                      <td className="job-rating-stars border border-[rgb(var(--border))]/45 px-0.5 py-1.5 align-middle text-center" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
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
                                  <button key={s} type="button" disabled={disabled} className="grid h-7 w-4.5 place-items-center rounded hover:bg-white/5 disabled:opacity-40" title={`Оценка ${s}`} onClick={(ev) => void persistRatingForJob(job, s, ev)}>
                                    <Star className="h-3.5 w-3.5" fill={filled ? 'currentColor' : 'transparent'} style={{ color: filled ? 'rgb(251 191 36)' : 'rgb(var(--muted))' }} />
                                  </button>
                                )
                              })}
                            </div>
                          )
                        })()}
                      </td>
                      <td className="border border-[rgb(var(--border))]/45 px-3 py-1.5 align-middle text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-1">
                          <Button variant="ghost" size="sm" className="h-8 w-8 shrink-0 p-0" onClick={() => onToggleRowPlayback(job)} aria-label={playingJobId === job.jobId && !isAudioPaused ? 'Пауза' : 'Воспроизвести'}>
                            {playingJobId === job.jobId && !isAudioPaused ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                          </Button>
                          <Button variant="ghost" size="sm" className="h-8 w-8 shrink-0 p-0 text-[rgb(var(--danger))] hover:bg-[rgb(var(--danger))]/10 hover:text-[rgb(var(--danger))]" onClick={() => onRemoveJob(job.jobId)} disabled={job.status === 'running'} aria-label="Удалить">
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
