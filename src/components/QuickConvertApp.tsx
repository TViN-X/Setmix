import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import {
  CheckCircle2,
  FolderOpen,
  Loader2,
  Minus,
  Music2,
  Plus,
  Trash2,
  X,
  XCircle,
} from 'lucide-react'
import { Button } from './ui/button'
import { AppProgress } from './ui/progress'
import { AppSelect } from './ui/select'
import { cn } from '../lib/cn'
import { useI18n } from '../lib/i18n'
import { basename } from '../lib/path'
import { pickAudioFiles, pickOutputFolder } from '../lib/tauri-dialog'
import {
  cancelConvert,
  listenConvertCancelled,
  listenConvertDone,
  listenConvertError,
  listenConvertProgress,
  startConvert,
} from '../lib/tauri-convert'
import { OUTPUT_FORMATS, QUALITY_BY_FORMAT, qualityLabel } from '../features/app/constants'

type QuickItem = {
  id: string
  path: string
  name: string
  status: 'idle' | 'running' | 'done' | 'error' | 'cancelled'
  percent: number
  error?: string
  outputPath?: string
}

type CliLaunchRequest = {
  mode: string
  paths: string[]
}

const makeItem = (path: string): QuickItem => ({
  id: crypto.randomUUID(),
  path,
  name: basename(path),
  status: 'idle',
  percent: 0,
})

export function QuickConvertApp() {
  const { locale, tr } = useI18n()
  const [items, setItems] = useState<QuickItem[]>([])
  const [format, setFormat] = useState<string>('mp3')
  const [quality, setQuality] = useState<string>('320')
  const [destMode, setDestMode] = useState<'same' | 'custom'>('same')
  const [customDir, setCustomDir] = useState<string>('')
  const [overwrite, setOverwrite] = useState<boolean>(false)
  const [isConverting, setIsConverting] = useState<boolean>(false)
  const [ffmpegError, setFfmpegError] = useState<string | null>(null)
  const activeCountRef = useRef(0)

  const qualityOptions = QUALITY_BY_FORMAT[format] ?? QUALITY_BY_FORMAT.mp3

  useEffect(() => {
    const valid = qualityOptions.some((q) => q.value === quality)
    if (!valid && qualityOptions[0]) {
      setQuality(qualityOptions[0].value)
    }
  }, [format, quality, qualityOptions])

  const appendPaths = useCallback((paths: string[]) => {
    if (!paths || paths.length === 0) return
    setItems((prev) => {
      const seen = new Set(prev.map((i) => i.path.toLowerCase()))
      const added: QuickItem[] = []
      for (const p of paths) {
        const clean = p.trim()
        if (!clean) continue
        const key = clean.toLowerCase()
        if (!seen.has(key)) {
          seen.add(key)
          added.push(makeItem(clean))
        }
      }
      return added.length > 0 ? [...prev, ...added] : prev
    })
  }, [])

  useEffect(() => {
    let cancelled = false
    let unlisten: (() => void) | undefined

    void invoke<CliLaunchRequest | null>('take_cli_launch_paths')
      .then((req) => {
        if (cancelled || !req) return
        appendPaths(req.paths)
      })
      .catch(() => {})

    void listen<string[]>('cli://convert-files', (ev) => {
      appendPaths(ev.payload ?? [])
    }).then((fn) => {
      if (cancelled) fn()
      else unlisten = fn
    })

    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [appendPaths])

  useEffect(() => {
    let cancelled = false
    const unsubs: Array<() => void> = []

    const finishOne = () => {
      activeCountRef.current = Math.max(0, activeCountRef.current - 1)
      if (activeCountRef.current === 0) setIsConverting(false)
    }

    void Promise.all([
      listenConvertProgress((ev) => {
        if (cancelled) return
        setItems((prev) =>
          prev.map((it) =>
            it.id === ev.jobId && it.status === 'running'
              ? { ...it, percent: Math.round(ev.percent) }
              : it,
          ),
        )
      }),
      listenConvertDone((ev) => {
        if (cancelled) return
        setItems((prev) =>
          prev.map((it) =>
            it.id === ev.jobId
              ? { ...it, status: 'done', percent: 100, outputPath: ev.outputPath }
              : it,
          ),
        )
        finishOne()
      }),
      listenConvertError((ev) => {
        if (cancelled) return
        setItems((prev) =>
          prev.map((it) =>
            it.id === ev.jobId
              ? { ...it, status: 'error', error: ev.message }
              : it,
          ),
        )
        finishOne()
      }),
      listenConvertCancelled((ev) => {
        if (cancelled) return
        setItems((prev) =>
          prev.map((it) =>
            it.id === ev.jobId
              ? { ...it, status: 'cancelled', percent: 0 }
              : it,
          ),
        )
        finishOne()
      }),
    ]).then((fns) => {
      if (cancelled) fns.forEach((f) => f())
      else unsubs.push(...fns)
    })

    return () => {
      cancelled = true
      unsubs.forEach((f) => f())
    }
  }, [])

  const handleAddFiles = async () => {
    const picked = await pickAudioFiles()
    appendPaths(picked)
  }

  const handlePickDir = async () => {
    const dir = await pickOutputFolder()
    if (dir) {
      setCustomDir(dir)
      setDestMode('custom')
    }
  }

  const handleStart = async () => {
    if (isConverting || items.length === 0) return
    if (destMode === 'custom' && !customDir.trim()) {
      await handlePickDir()
      return
    }
    setFfmpegError(null)
    try {
      await invoke('ensure_ffmpeg')
    } catch (e) {
      setFfmpegError(String(e))
      return
    }

    const targets = items.map((it) => it.id)
    activeCountRef.current = targets.length
    setIsConverting(true)
    setItems((prev) =>
      prev.map((it) => ({ ...it, status: 'running', percent: 0, error: undefined })),
    )

    for (const it of items) {
      try {
        await startConvert(
          {
            jobId: it.id,
            inputPath: it.path,
            inputName: it.name,
            inputBytes: 0,
          },
          {
            outputFormat: format,
            quality,
            outputDir: destMode === 'custom' ? customDir : null,
            overwrite,
          },
        )
      } catch (e) {
        setItems((prev) =>
          prev.map((row) =>
            row.id === it.id ? { ...row, status: 'error', error: String(e) } : row,
          ),
        )
        activeCountRef.current = Math.max(0, activeCountRef.current - 1)
        if (activeCountRef.current === 0) setIsConverting(false)
      }
    }
  }

  const handleCancelAll = async () => {
    const running = items.filter((it) => it.status === 'running')
    await Promise.all(running.map((it) => cancelConvert(it.id).catch(() => false)))
  }

  const handleClose = () => {
    void getCurrentWindow().close()
  }

  const handleMinimize = () => {
    void getCurrentWindow().minimize()
  }

  const doneCount = items.filter((i) => i.status === 'done').length

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[#090d18] text-white select-none">
      {/* Шапка окна */}
      <div
        data-tauri-drag-region
        className="flex h-11 shrink-0 items-center justify-between border-b border-white/[0.08] bg-[#0b101d] px-3"
      >
        <div className="flex items-center gap-2 pointer-events-none">
          <div className="grid h-6 w-6 place-items-center rounded-lg bg-sky-500/20 text-sky-300 ring-1 ring-sky-400/30">
            <Music2 className="h-3.5 w-3.5" />
          </div>
          <span className="text-xs font-semibold tracking-wide text-white/90">
            {tr('Setmix — Быстрая конвертация', 'Setmix — Quick Convert')}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleMinimize}
            className="grid h-7 w-7 place-items-center rounded-md text-white/55 transition hover:bg-white/10 hover:text-white"
            aria-label={tr('Свернуть', 'Minimize')}
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={handleClose}
            className="grid h-7 w-7 place-items-center rounded-md text-white/55 transition hover:bg-red-500/20 hover:text-red-300"
            aria-label={tr('Закрыть', 'Close')}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Тело */}
      <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
        {/* Список файлов */}
        <div className="flex min-h-0 flex-1 flex-col rounded-xl border border-white/[0.08] bg-white/[0.02]">
          <div className="flex shrink-0 items-center justify-between border-b border-white/[0.06] px-3 py-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-white/55">
              {tr(`Треки (${items.length})`, `Tracks (${items.length})`)}
              {doneCount > 0 ? ` · ${tr('готово', 'done')}: ${doneCount}` : ''}
            </span>
            <button
              type="button"
              disabled={isConverting}
              onClick={() => void handleAddFiles()}
              className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.05] px-2 py-0.5 text-[11px] font-medium text-white/80 transition hover:bg-white/10 disabled:opacity-40"
            >
              <Plus className="h-3 w-3" />
              {tr('Добавить', 'Add')}
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2 space-y-1.5">
            {items.length === 0 ? (
              <div className="grid h-full min-h-[110px] place-items-center text-xs text-white/40">
                {tr('Файлы не выбраны — нажмите «Добавить»', 'No files selected — click “Add”')}
              </div>
            ) : (
              items.map((it) => (
                <div
                  key={it.id}
                  className="rounded-lg border border-white/[0.06] bg-black/25 px-2.5 py-2"
                >
                  <div className="flex items-center gap-2">
                    {it.status === 'running' ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-300" />
                    ) : it.status === 'done' ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    ) : it.status === 'error' ? (
                      <XCircle className="h-3.5 w-3.5 shrink-0 text-red-400" />
                    ) : (
                      <Music2 className="h-3.5 w-3.5 shrink-0 text-white/35" />
                    )}
                    <span className="min-w-0 flex-1 truncate text-xs text-white/90" title={it.path}>
                      {it.name}
                    </span>
                    {it.status === 'running' ? (
                      <span className="shrink-0 font-mono text-[11px] text-sky-300 tabular-nums">
                        {it.percent}%
                      </span>
                    ) : null}
                    {!isConverting ? (
                      <button
                        type="button"
                        onClick={() => setItems((prev) => prev.filter((r) => r.id !== it.id))}
                        className="grid h-5 w-5 shrink-0 place-items-center rounded text-white/40 hover:bg-white/10 hover:text-red-300"
                        title={tr('Убрать', 'Remove')}
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    ) : null}
                  </div>
                  {it.status === 'running' ? (
                    <AppProgress value={it.percent} className="mt-1.5 h-1" />
                  ) : null}
                  {it.error ? (
                    <div className="mt-1 text-[11px] text-red-300">{it.error}</div>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </div>

        {/* Формат и качество */}
        <div className={cn('grid grid-cols-2 gap-2.5', isConverting && 'pointer-events-none opacity-60')}>
          <div>
            <div className="mb-1 text-[11px] font-medium text-white/55">
              {tr('Формат', 'Format')}
            </div>
            <AppSelect
              value={format}
              onValueChange={setFormat}
              options={OUTPUT_FORMATS.map((f) => ({ value: f.value, label: f.label }))}
            />
          </div>
          <div>
            <div className="mb-1 text-[11px] font-medium text-white/55">
              {tr('Качество', 'Quality')}
            </div>
            <AppSelect
              value={quality}
              onValueChange={setQuality}
              options={qualityOptions.map((q) => ({ value: q.value, label: qualityLabel(q, locale) }))}
            />
          </div>
        </div>

        {/* Куда сохранять */}
        <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-2.5">
          <div className="mb-1.5 text-[11px] font-medium text-white/55">
            {tr('Куда сохранять', 'Save location')}
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={isConverting}
              onClick={() => setDestMode('same')}
              className={cn(
                'h-8 rounded-lg border px-2 text-xs font-medium transition',
                destMode === 'same'
                  ? 'border-sky-400/50 bg-sky-500/20 text-sky-200'
                  : 'border-white/10 bg-white/[0.03] text-white/65 hover:bg-white/[0.07]',
              )}
            >
              {tr('В ту же папку', 'Same folder')}
            </button>
            <button
              type="button"
              disabled={isConverting}
              onClick={() => void handlePickDir()}
              className={cn(
                'inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border px-2 text-xs font-medium transition',
                destMode === 'custom'
                  ? 'border-sky-400/50 bg-sky-500/20 text-sky-200'
                  : 'border-white/10 bg-white/[0.03] text-white/65 hover:bg-white/[0.07]',
              )}
            >
              <FolderOpen className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">
                {destMode === 'custom' && customDir ? basename(customDir) : tr('Выбрать папку', 'Choose folder')}
              </span>
            </button>
          </div>
        </div>

        {/* Конфликт имён */}
        <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-2.5">
          <div className="mb-1.5 text-[11px] font-medium text-white/55">
            {tr('Если файл уже существует', 'If file already exists')}
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={isConverting}
              onClick={() => setOverwrite(false)}
              className={cn(
                'h-8 rounded-lg border px-2 text-xs font-medium transition',
                !overwrite
                  ? 'border-sky-400/50 bg-sky-500/20 text-sky-200'
                  : 'border-white/10 bg-white/[0.03] text-white/65 hover:bg-white/[0.07]',
              )}
            >
              {tr('Создать новые', 'Create new')}
            </button>
            <button
              type="button"
              disabled={isConverting}
              onClick={() => setOverwrite(true)}
              className={cn(
                'h-8 rounded-lg border px-2 text-xs font-medium transition',
                overwrite
                  ? 'border-amber-400/55 bg-amber-500/20 text-amber-100'
                  : 'border-white/10 bg-white/[0.03] text-white/65 hover:bg-white/[0.07]',
              )}
            >
              {tr('Перезаписать', 'Overwrite')}
            </button>
          </div>
        </div>

        {ffmpegError ? (
          <div className="rounded-lg border border-red-400/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
            {ffmpegError}
          </div>
        ) : null}

        {/* Кнопки */}
        <div className="flex gap-2">
          {isConverting ? (
            <Button
              variant="secondary"
              className="flex-1"
              onClick={() => void handleCancelAll()}
            >
              {tr('Отменить', 'Cancel')}
            </Button>
          ) : (
            <>
              <Button variant="secondary" onClick={handleClose}>
                {tr('Закрыть', 'Close')}
              </Button>
              <Button
                disabled={items.length === 0}
                className="flex-1 bg-[rgb(var(--accent))] text-white hover:brightness-110"
                onClick={() => void handleStart()}
              >
                {tr(`Конвертировать (${items.length})`, `Convert (${items.length})`)}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
