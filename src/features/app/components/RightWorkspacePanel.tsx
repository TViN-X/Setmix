import { useMemo, useState } from 'react'
import { Button } from '../../../components/ui/button'
import { ChevronLeft, ChevronRight, FilePlus2, Library, ListMusic, Save, Unlink } from 'lucide-react'
import { formatDuration } from '../../../lib/format'
import type { Job, WorkspaceMode } from '../types'
import { cn } from '../../../lib/cn'

type RightWorkspacePanelProps = {
  workspaceMode: WorkspaceMode
  jobs: Job[]
  onApplyCamelotOrder: () => void
  onAnalyzeFiles: () => Promise<void>
  collapsed: boolean
  onCollapsedChange: (collapsed: boolean) => void
  analysisError: string | null
  isConverting: boolean
  startableCount: number
  checkedJobIdsLength: number
  onOpenConvertDialog: () => void
  onOpenExportSetDialog: () => void
  /** Название активного сохранённого сета (null — таблица ещё не привязана к сету). */
  activePlaylistName: string | null
  activePlaylistDirty: boolean
  playlistBusy: boolean
  playlistsCount: number
  onOpenPlaylists: () => void
  onSavePlaylist: () => void
  onNewPlaylist: () => void
  onDetachPlaylist: () => void
}

export function RightWorkspacePanel({
  workspaceMode,
  jobs,
  onApplyCamelotOrder,
  onAnalyzeFiles,
  collapsed,
  onCollapsedChange = () => {},
  analysisError,
  isConverting,
  startableCount,
  checkedJobIdsLength,
  onOpenConvertDialog,
  onOpenExportSetDialog,
  activePlaylistName,
  activePlaylistDirty,
  playlistBusy,
  playlistsCount,
  onOpenPlaylists,
  onSavePlaylist,
  onNewPlaylist,
  onDetachPlaylist,
}: RightWorkspacePanelProps) {
  const total = jobs.length
  const [needsAnalysisOpen, setNeedsAnalysisOpen] = useState(false)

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

  const convertBlock = (
    <div className="rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-3">
      <div className="text-sm font-semibold">Конвертация</div>
      <div className="mt-1 text-[11px] leading-snug text-[rgb(var(--muted))]">
        Конвертировать выбранные или все треки. Настройки — в окне.
      </div>

      <div className="mt-3 flex flex-col gap-2">
        {analysisError ? <div className="mt-0.5 text-xs text-[rgb(var(--danger))]">{analysisError}</div> : null}
        <Button
          variant="secondary"
          size="sm"
          onClick={onOpenConvertDialog}
          disabled={isConverting || startableCount === 0}
          className="h-11 rounded-xl bg-[linear-gradient(160deg,#5866f2,#2dd4bf)] text-white shadow-[0_12px_22px_rgba(37,99,235,0.35),inset_0_0_0_1px_rgba(255,255,255,0.34)] ring-1 ring-white/35 transition-all hover:brightness-110 active:translate-y-[1px] disabled:opacity-50 disabled:hover:brightness-100 disabled:active:translate-y-0"
        >
          {isConverting ? 'Конвертирую…' : checkedJobIdsLength > 0 ? `Конвертировать (${checkedJobIdsLength})` : 'Конвертировать'}
        </Button>
      </div>
    </div>
  )

  const exportSetBlock = (
    <div className="rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-3">
      <div className="text-sm font-semibold">Экспорт треков</div>
      <div className="mt-1 text-[11px] leading-snug text-[rgb(var(--muted))]">
        В папку или на USB-накопитель для Pioneer / Denon. Порядок треков — как в таблице. Сет из библиотеки не изменяется.
      </div>
      <div className="mt-3">
        <Button
          variant="secondary"
          size="sm"
          onClick={onOpenExportSetDialog}
          disabled={total === 0 || isConverting}
          className="h-10 w-full rounded-xl bg-[linear-gradient(160deg,#5866f2,#2dd4bf)] text-white shadow-[0_12px_22px_rgba(37,99,235,0.35),inset_0_0_0_1px_rgba(255,255,255,0.34)] ring-1 ring-white/35 transition-all hover:brightness-110 active:translate-y-[1px] disabled:opacity-50 disabled:hover:brightness-100 disabled:active:translate-y-0"
        >
          Экспортировать…
        </Button>
      </div>
    </div>
  )

  const playlistsBlock = (
    <div className="rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-sm font-semibold">
          <ListMusic className="h-4 w-4 text-[rgb(var(--accent))]" />
          Мои сеты
        </div>
        <button
          type="button"
          onClick={onOpenPlaylists}
          title="Открыть библиотеку сохранённых сетов"
          className="inline-flex items-center gap-1 rounded-lg border border-[rgb(var(--border))]/70 bg-black/20 px-2 py-1 text-[11px] text-[rgb(var(--muted))] transition hover:bg-white/10 hover:text-[rgb(var(--fg))]"
        >
          <Library className="h-3.5 w-3.5" />
          Библиотека{playlistsCount > 0 ? ` (${playlistsCount})` : ''}
        </button>
      </div>

      {activePlaylistName ? (
        <div className="mt-2 rounded-lg border border-[rgb(var(--accent))]/30 bg-[rgb(var(--accent))]/[0.08] px-2.5 py-2">
          <div className="text-[11px] text-[rgb(var(--muted))]">Редактируется сохранённый сет</div>
          <div className="mt-0.5 flex items-center gap-2">
            <div className="min-w-0 flex-1 truncate text-sm font-medium text-[rgb(var(--fg))]" title={activePlaylistName}>
              {activePlaylistName}
            </div>
            <span
              className={cn(
                'shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] font-medium',
                activePlaylistDirty
                  ? 'border-amber-400/45 bg-amber-400/10 text-amber-300'
                  : 'border-emerald-400/35 bg-emerald-400/10 text-emerald-300',
              )}
            >
              {activePlaylistDirty ? 'изменён' : 'сохранён'}
            </span>
          </div>
        </div>
      ) : (
        <div className="mt-2 rounded-lg border border-dashed border-[rgb(var(--border))]/80 px-2.5 py-2">
          <div className="text-sm font-medium">Черновик · не в сете</div>
          <div className="mt-0.5 text-[11px] leading-snug text-[rgb(var(--muted))]">
            Добавленные и изменённые треки не сохраняются в библиотеку сами. Создайте сет, когда будете готовы.
          </div>
        </div>
      )}

      <div className="mt-3 flex flex-col gap-2">
        {activePlaylistName != null ? (
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={onSavePlaylist}
              disabled={total === 0 || isConverting || playlistBusy || !activePlaylistDirty}
              title={activePlaylistDirty ? 'Записать изменения в редактируемый сет' : 'Изменений нет — таблица совпадает с сохранённым сетом'}
              className="h-10 w-full rounded-xl border-[rgb(var(--accent))]/45 bg-[rgb(var(--accent))]/16 text-[rgb(var(--fg))] hover:bg-[rgb(var(--accent))]/26"
            >
              <Save className="h-4 w-4" />
              {playlistBusy ? 'Сохраняю…' : activePlaylistDirty ? 'Сохранить изменения' : 'Изменений нет'}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={onNewPlaylist}
              disabled={total === 0 || isConverting || playlistBusy}
              title="Создать отдельный сет из треков таблицы; открытый сет не изменится"
              className="h-9 w-full rounded-xl border-[rgb(var(--border))]/70 bg-black/20 text-[rgb(var(--fg))] hover:bg-white/10"
            >
              <FilePlus2 className="h-4 w-4" />
              Новый сет из этих треков
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={onDetachPlaylist}
              disabled={isConverting || playlistBusy}
              title="Оставить треки в таблице и выйти из редактирования сета. Сохранённый сет не изменится."
              className="h-8 w-full rounded-xl text-[rgb(var(--muted))] hover:bg-white/10"
            >
              <Unlink className="h-3.5 w-3.5" />
              Выйти из сета
            </Button>
          </>
        ) : (
          <Button
            variant="secondary"
            size="sm"
            onClick={onNewPlaylist}
            disabled={total === 0 || isConverting || playlistBusy}
            title="Сохранить треки из таблицы в новый сет библиотеки"
            className="h-10 w-full rounded-xl bg-[linear-gradient(160deg,#5866f2,#2dd4bf)] text-white shadow-[0_12px_22px_rgba(37,99,235,0.35),inset_0_0_0_1px_rgba(255,255,255,0.34)] ring-1 ring-white/35 transition-all hover:brightness-110 active:translate-y-[1px] disabled:opacity-50 disabled:hover:brightness-100 disabled:active:translate-y-0"
          >
            <FilePlus2 className="h-4 w-4" />
            Создать сет из треков
          </Button>
        )}
        <Button
          variant="secondary"
          size="sm"
          onClick={onOpenPlaylists}
          disabled={isConverting}
          className="h-9 w-full rounded-xl border-[rgb(var(--border))]/70 bg-black/20 text-[rgb(var(--fg))] hover:bg-white/10"
        >
          <Library className="h-4 w-4" />
          {playlistsCount > 0 ? `Открыть библиотеку (${playlistsCount})` : 'Открыть библиотеку'}
        </Button>
      </div>
    </div>
  )

  return (
    <div className="min-h-0 min-w-0">
      <div
        className={cn(
          'flex h-full min-h-0 flex-col rounded-2xl border border-[rgb(var(--accent))]/30 bg-[linear-gradient(162deg,rgba(10,14,25,0.9),rgba(15,21,34,0.76))] p-4 shadow-[0_18px_44px_rgba(2,6,23,0.10),0_0_0_1px_rgba(var(--accent),0.12)] backdrop-blur-md',
          collapsed ? 'group cursor-pointer' : '',
        )}
        onClick={() => {
          if (!collapsed) return
          onCollapsedChange(false)
        }}
        role={collapsed ? 'button' : undefined}
        tabIndex={collapsed ? 0 : -1}
        onKeyDown={(e) => {
          if (!collapsed) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onCollapsedChange(false)
          }
        }}
        aria-label={collapsed ? 'Развернуть правую панель' : undefined}
      >
        <div
          className="group shrink-0 rounded-xl px-1 py-1"
          onClick={() => onCollapsedChange(!collapsed)}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              onCollapsedChange(!collapsed)
            }
          }}
          aria-label={collapsed ? 'Развернуть правую панель' : 'Свернуть правую панель'}
        >
          {collapsed ? (
            <div className="flex h-full flex-col items-center gap-2">
              <button
                type="button"
                className="grid h-9 w-9 place-items-center rounded-xl bg-[linear-gradient(160deg,rgba(88,102,242,0.26),rgba(45,212,191,0.20))] text-white ring-1 ring-white/35 shadow-[0_14px_34px_rgba(37,99,235,0.28),0_0_0_1px_rgba(45,212,191,0.10)] transition-all group-hover:brightness-110 group-hover:shadow-[0_18px_44px_rgba(37,99,235,0.34),0_0_0_1px_rgba(255,255,255,0.18)] hover:brightness-110 hover:shadow-[0_18px_44px_rgba(37,99,235,0.34),0_0_0_1px_rgba(255,255,255,0.18)] active:translate-y-[1px]"
                aria-label="Развернуть правую панель"
                onClick={() => onCollapsedChange(false)}
                onMouseDown={(e) => e.stopPropagation()}
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <div className="min-h-0 flex-1 grid place-items-center">
                <div
                  className="select-none text-sm font-bold tracking-wide text-[rgb(var(--muted))]"
                  style={{ writingMode: 'vertical-rl', transform: 'rotate(180deg)' }}
                >
                  Настройки
                </div>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-semibold">{workspaceMode === 'set' ? 'Настройки' : 'Конвертация'}</div>
              <button
                type="button"
                className="grid h-9 w-9 place-items-center rounded-xl bg-[linear-gradient(160deg,rgba(88,102,242,0.26),rgba(45,212,191,0.20))] text-white ring-1 ring-white/35 shadow-[0_14px_34px_rgba(37,99,235,0.28),0_0_0_1px_rgba(45,212,191,0.10)] transition-all group-hover:brightness-110 group-hover:shadow-[0_18px_44px_rgba(37,99,235,0.34),0_0_0_1px_rgba(255,255,255,0.18)] hover:brightness-110 hover:shadow-[0_18px_44px_rgba(37,99,235,0.34),0_0_0_1px_rgba(255,255,255,0.18)] active:translate-y-[1px]"
                aria-label="Свернуть правую панель"
                onClick={() => onCollapsedChange(true)}
                onMouseDown={(e) => e.stopPropagation()}
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          )}
        </div>

        {collapsed ? <div className="min-h-0 flex-1" /> : null}

        {!collapsed ? (
          <div className="mt-3 min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
            {workspaceMode === 'convert' ? (
              <>{convertBlock}</>
            ) : (
              <>
                {playlistsBlock}

                <div className="rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-3">
                  <div className="text-sm font-semibold">Информация</div>
                  <div className="mt-2 space-y-1 text-xs text-[rgb(var(--muted))]">
                    <div>
                      Треков: <span className="text-[rgb(var(--fg))]">{total}</span>
                    </div>
                    <div>
                      Разброс BPM:{' '}
                      <span className="text-[rgb(var(--fg))]">
                        {bpmRange ? `${Math.round(bpmRange.min)}–${Math.round(bpmRange.max)}` : '—'}
                      </span>
                    </div>
                    <div>
                      Общее время треков:{' '}
                      <span className="text-[rgb(var(--fg))]">{formatDuration(totalDurationSeconds)}</span>
                    </div>
                    <div>
                      Итоговый сет (оценка):{' '}
                      <span className="text-[rgb(var(--fg))]">{formatDuration(estimatedSetSeconds)}</span>
                    </div>
                  </div>
                  <div className="mt-2 text-[10px] leading-snug text-[rgb(var(--muted))]">
                    Оценка длительности сета: примерно минус 20% от суммарной длительности треков (сведение/переходы/обрезка).
                  </div>
                </div>

                {convertBlock}

                <div className="rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-3">
                  <div className="text-sm font-semibold">Расстановка по тональности</div>
                  <div className="mt-1 text-[11px] leading-snug text-[rgb(var(--muted))]">
                    Алгоритм: стартуем с первого трека и далее подбираем следующие с максимально подходящей под сведение
                    тональностью.
                  </div>

                  <div className="mt-3">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        if (missingTonalityCount > 0) {
                          setNeedsAnalysisOpen(true)
                          return
                        }
                        onApplyCamelotOrder()
                      }}
                      disabled={total <= 1}
                      className="h-10 w-full rounded-xl bg-[linear-gradient(160deg,#5866f2,#2dd4bf)] text-white shadow-[0_12px_22px_rgba(37,99,235,0.35),inset_0_0_0_1px_rgba(255,255,255,0.34)] ring-1 ring-white/35 transition-all hover:brightness-110 active:translate-y-[1px] disabled:opacity-50 disabled:hover:brightness-100 disabled:active:translate-y-0"
                    >
                      Расставить треки
                    </Button>
                  </div>
                </div>

                {exportSetBlock}
              </>
            )}
          </div>
        ) : null}

        {/* convert controls moved into main content */}
      </div>

      {needsAnalysisOpen ? (
        <div
          className="fixed inset-0 z-[245] grid place-items-center bg-black/55 backdrop-blur-sm"
          role="dialog"
          aria-modal
          onMouseDown={() => setNeedsAnalysisOpen(false)}
        >
          <div
            className="w-[min(520px,92vw)] rounded-2xl border border-[rgb(var(--accent))]/35 bg-[linear-gradient(160deg,rgba(10,14,25,0.96),rgba(14,20,33,0.92))] p-5 shadow-[0_20px_60px_rgba(2,6,23,0.55)]"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="text-base font-semibold">Нужен анализ</div>
            <div className="mt-2 text-sm text-[rgb(var(--muted))]">
              Для расстановки треков требуется провести анализ файлов.
            </div>
            <div className="mt-1 text-xs text-[rgb(var(--muted))]">
              Не проанализировано: <span className="text-[rgb(var(--fg))]">{missingTonalityCount}</span>
            </div>

            <div className="mt-4 flex gap-2">
              <Button
                variant="secondary"
                className="flex-1"
                onClick={() => {
                  setNeedsAnalysisOpen(false)
                }}
              >
                Отмена
              </Button>
              <Button
                className="flex-1 bg-[rgb(var(--accent))] text-white hover:brightness-110"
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
                Провести анализ
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
