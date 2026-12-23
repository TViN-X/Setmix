import { useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { Button } from '../../../components/ui/button'
import { AppProgress } from '../../../components/ui/progress'
import { AppSelect } from '../../../components/ui/select'
import { pickOutputFolder } from '../../../lib/tauri-dialog'
import { OUTPUT_FORMATS, QUALITY_BY_FORMAT } from '../constants'
import { camelotToMusicalKey, maxQualityForFormat } from '../helpers'
import type { Job } from '../types'

type ExportMode = 'folder' | 'pioneer' | 'denon'
type ExportItem = {
  path: string
  artist: string | null
  title: string | null
  bpm: string | null
  camelotKey: string | null
  musicalKey: string | null
  rating: string | null
}
type Progress = { current: number; total: number; name: string }

type Props = {
  jobs: Job[]
  activePlaylistName: string | null
  activePlaylistDirty: boolean
  defaultPlaylistName: string
  /** Диалог можно закрыть фоном, если не идёт запись. */
  onClose: () => void
  /** Переход для анализа недостающих BPM/KEY конкретных треков. */
  onAnalyze: (ids: string[]) => void
}

/**
 * Экспорт снимка таблицы, а не операция над библиотекой:
 * в папку — существующий сценарий export_set, для Pioneer — export.pdb,
 * для Denon — Engine Library. Сохранённый сет и «создать новый» не затрагиваются.
 */
export function ExportDialog({ jobs, activePlaylistName, activePlaylistDirty, defaultPlaylistName, onClose, onAnalyze }: Props) {
  const [mode, setMode] = useState<ExportMode>('folder')
  const [schema, setSchema] = useState('modern')
  const [destDir, setDestDir] = useState<string | null>(null)
  const [renameByTemplate, setRenameByTemplate] = useState(true)
  const [includeBpm, setIncludeBpm] = useState(true)
  const [includeKey, setIncludeKey] = useState(true)
  const [shouldConvert, setShouldConvert] = useState(false)
  const [format, setFormat] = useState('mp3')
  const [quality, setQuality] = useState(maxQualityForFormat('mp3'))
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<Progress | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [donePaths, setDonePaths] = useState<string[] | null>(null)
  const runningRef = useRef(false)

  const isUsb = mode !== 'folder'
  const isPioneer = mode === 'pioneer'
  // В USB-библиотеку не пишем Ogg/Opus: они не воспроизводятся Pioneer/Denon.
  const formatOptions = useMemo(
    () => OUTPUT_FORMATS.filter((f) => !isUsb || ['mp3', 'aac', 'flac', 'wav'].includes(f.value)),
    [isUsb],
  )
  const qualityOptions = QUALITY_BY_FORMAT[format] ?? QUALITY_BY_FORMAT.mp3

  // Один обработчик на конкретный backend: события общие для приложения, и
  // подписка экспортного окна на оба канала позволила бы получить чужой результат.
  // Подписка не зависит от running: пересоздание слушателей на старте могло
  // потерять очень быстрое событие завершения. runningRef читается внутри callback.
  useEffect(() => {
    const prefix = isUsb ? 'usb' : 'set'
    const finish = (paths: string[]) => {
      if (!runningRef.current) return
      runningRef.current = false
      setRunning(false)
      setProgress(null)
      setDonePaths(paths)
    }
    const fail = (message: string) => {
      if (!runningRef.current) return
      runningRef.current = false
      setRunning(false)
      setProgress(null)
      setError(message)
    }
    const unProgress = listen<Progress>(`${prefix}://export-progress`, (e) => {
      if (runningRef.current) setProgress(e.payload)
    })
    const unDone = listen<string[]>(`${prefix}://export-done`, (e) => finish(e.payload))
    const unError = listen<string>(`${prefix}://export-error`, (e) => fail(e.payload))
    const unCancel = listen(`${prefix}://export-cancelled`, () => fail('Экспорт отменён'))
    return () => {
      for (const u of [unProgress, unDone, unError, unCancel]) void u.then((fn) => fn()).catch(() => {})
    }
  }, [isUsb])

  function changeFormat(next: string) {
    setFormat(next)
    setQuality(maxQualityForFormat(next))
  }

  const missingJobIds = useMemo(
    () => jobs.filter((j) => !(j.analysisBpm ?? '').trim() || !(j.analysisCamelotKey ?? '').trim()).map((j) => j.jobId),
    [jobs],
  )
  const missingCount = missingJobIds.length

  function changeMode(next: ExportMode) {
    setMode(next)
    setError(null)
    setDonePaths(null)
    if (next !== 'folder' && format === 'opus') {
      setFormat('mp3')
      setQuality(maxQualityForFormat('mp3'))
    }
    if (next !== 'folder') setIncludeBpm(true)
  }

  async function pickDest() {
    const dir = await pickOutputFolder()
    if (dir) {
      setDestDir(dir)
      setError(null)
      setDonePaths(null)
    }
  }

  async function start() {
    if (running) return
    setError(null)
    setDonePaths(null)
    if (!destDir) {
      setError(isUsb ? 'Выберите пустую папку для подготовки USB.' : 'Выберите папку для экспорта.')
      return
    }
    if (jobs.length === 0) {
      setError('Нет треков для экспорта.')
      return
    }
    const items: ExportItem[] = jobs.map((j) => ({
      path: j.inputPath,
      artist: j.artist ?? null,
      title: j.title ?? null,
      bpm: (j.analysisBpm ?? '').trim() || null,
      camelotKey: (j.analysisCamelotKey ?? '').trim() || null,
      musicalKey: j.analysisCamelotKey?.trim() ? camelotToMusicalKey(j.analysisCamelotKey) : null,
      rating: j.rating ?? null,
    }))
    runningRef.current = true
    setRunning(true)
    try {
      if (isUsb) {
        await invoke('export_usb', {
          params: {
            destDir,
            target: isPioneer ? 'pioneer' : 'denon',
            playlistName: defaultPlaylistName || activePlaylistName || 'Setmix',
            items,
            renameByTemplate,
            includeBpm,
            includeKey,
            shouldConvert,
            outputFormat: format,
            quality: format === 'wav' ? 'max' : quality,
            engineSchema: schema,
          },
        })
      } else {
        await invoke('export_set', {
          params: {
            destDir,
            items,
            renameByTemplate,
            includeBpm,
            includeKey,
            shouldConvert,
            outputFormat: format,
            quality: format === 'wav' ? 'max' : quality,
          },
        })
      }
    } catch (e) {
      runningRef.current = false
      setRunning(false)
      setError(String(e))
    }
  }

  async function cancel() {
    try {
      const cancelled = await invoke<boolean>(isUsb ? 'cancel_usb_export' : 'cancel_export')
      if (!cancelled && !running) setError('Экспорт уже завершён.')
    } catch (e) {
      setError(String(e))
    }
  }

  return (
    <div
      className="fixed inset-0 z-[242] grid place-items-center bg-black/55 backdrop-blur-sm"
      role="dialog"
      aria-modal
      aria-label="Экспорт треков"
      onMouseDown={() => { if (!running) onClose() }}
    >
      <div
        className="max-h-[94vh] w-[min(660px,94vw)] overflow-y-auto rounded-2xl border border-[rgb(var(--accent))]/35 bg-[linear-gradient(160deg,rgba(10,14,25,0.96),rgba(14,20,33,0.92))] p-5 shadow-[0_20px_60px_rgba(2,6,23,0.55)]"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="text-base font-semibold">Экспорт треков</div>
        <div className="mt-1 text-sm leading-snug text-[rgb(var(--muted))]">
          {activePlaylistName ? `Снимок таблицы «${activePlaylistName}»${activePlaylistDirty ? ' (с изменениями)' : ''}. ` : 'Текущая таблица (черновик вне сета). '}
          Порядок треков сохраняется. Сет в библиотеке Setmix не изменяется.
        </div>

        <div className="mt-4 grid grid-cols-3 gap-2 rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-2" role="group" aria-label="Куда экспортировать">
          {([['folder', 'В папку', 'Файлы для компьютера'], ['pioneer', 'Pioneer', 'rekordbox · export.pdb'], ['denon', 'Denon / Engine DJ', 'Engine Library · m.db']] as const).map(([value, title, hint]) => (
            <button key={value} type="button" disabled={running} onClick={() => changeMode(value)} aria-pressed={mode === value}
              className={`rounded-lg border px-2 py-2 text-left transition-colors ${mode === value ? 'border-[rgb(var(--accent))] bg-[rgb(var(--accent))]/20 text-[rgb(var(--fg))]' : 'border-transparent text-[rgb(var(--muted))] hover:bg-white/5'}`}>
              <div className="text-xs font-semibold">{title}</div>
              <div className="mt-0.5 text-[10px] leading-snug">{hint}</div>
            </button>
          ))}
        </div>

        {isUsb ? (
          <div className="mt-3 rounded-xl border border-[rgb(var(--warning))]/35 bg-[rgba(245,158,11,0.07)] p-3 text-xs leading-relaxed text-[rgb(var(--muted))]">
            <div className="font-medium text-[rgb(var(--fg))]">Подготовка адаптированной USB-папки</div>
            <div className="mt-1">Экспорт записывает <code>Contents/</code> и {isPioneer ? <code>PIONEER/rekordbox/export.pdb</code> : <code>Engine Library/Database2/</code>} в пустую папку. Нельзя подмешать треки в существующую фонотеку или сохранить прежние плейлисты флешки. После экспорта скопируйте папку на USB штатными средствами.</div>
            {isPioneer ? <div>Pioneer: метаданные, оценки, BPM, тональность и один сет. Без waveform/ANLZ — плеер анализирует треки сам.</div> : <div>Denon/Engine: библиотека и один сет; если трек размечен в редакторе (волна, сетка, cue) — эта разметка уйдёт в библиотеку, остальные треки плеер проанализирует сам при загрузке. Версия схемы ниже — без автоопределения уже существующей базы.</div>}
          </div>
        ) : null}

        {donePaths ? (
          <div className="mt-3 rounded-xl border border-emerald-400/35 bg-emerald-400/10 p-3 text-xs">
            <div className="font-medium">Экспорт завершён · файлов: {donePaths.length}</div>
            <div className="mt-1 break-all text-[rgb(var(--muted))]">{destDir}</div>
          </div>
        ) : null}
        {error ? <div className="mt-3 text-sm text-[rgb(var(--danger))]">{error}</div> : null}

        {running ? (
          <div className="mt-4">
            <div className="text-xs text-[rgb(var(--muted))]">
              {progress ? `Подготовка: ${progress.current}/${progress.total}` : 'Подготовка…'}
            </div>
            <div className="mt-2"><AppProgress value={progress ? Math.round((100 * progress.current) / Math.max(1, progress.total)) : 0} /></div>
            <div className="mt-2 break-all text-xs text-[rgb(var(--muted))]">{progress?.name}</div>
            {isUsb ? <div className="mt-2 text-xs text-[rgb(var(--muted))]">Запись идёт во временную папку. Не извлекайте носитель до завершения.</div> : null}
          </div>
        ) : (
          <div className="mt-4 grid gap-3">
            {isUsb ? (
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-[rgb(var(--muted))]">Название сета в USB-библиотеке</div>
                <div className="rounded-lg border border-[rgb(var(--border))]/60 bg-black/20 px-3 py-2 text-sm" title="Берётся название открытого сета; для черновика — Setmix">
                  {defaultPlaylistName || activePlaylistName || 'Setmix'}
                </div>
                <div className="text-[11px] text-[rgb(var(--muted))]">Только имя плейлиста внутри экспорта. Создавать или изменять сет в Setmix для этого не нужно.</div>
              </div>
            ) : null}

            {!isPioneer ? (
              <>
                <label className="flex items-center gap-2 rounded-lg border border-[rgb(var(--border))]/70 bg-black/10 px-3 py-2 text-sm">
                  <input type="checkbox" className="app-checkbox cursor-pointer" checked={renameByTemplate} onChange={(e) => setRenameByTemplate(e.target.checked)} />
                  <span>Переименовать по шаблону</span>
                </label>
                {renameByTemplate ? (
                  <div className="rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-3">
                    <div className="text-xs text-[rgb(var(--muted))]">1. Артист - Название трека (BPM) [KEY/тональность].mp3</div>
                    <div className="mt-2 flex flex-wrap gap-5">
                      <label className="flex items-center gap-2 text-xs text-[rgb(var(--muted))]">
                        <input type="checkbox" className="app-checkbox cursor-pointer" checked={includeBpm} onChange={(e) => setIncludeBpm(e.target.checked)} />
                        BPM (если есть)
                      </label>
                      <label className="flex items-center gap-2 text-xs text-[rgb(var(--muted))]">
                        <input type="checkbox" className="app-checkbox cursor-pointer" checked={includeKey} onChange={(e) => setIncludeKey(e.target.checked)} />
                        KEY Camelot (если есть)
                      </label>
                    </div>
                  </div>
                ) : null}
              </>
            ) : null}

            {missingCount > 0 && includeBpm && includeKey && !isPioneer ? (
              <div className="rounded-xl border border-[rgb(var(--warning))]/40 bg-[rgba(245,158,11,0.08)] p-3">
                <div className="text-xs text-[rgb(var(--muted))]">Без BPM и/или KEY: {missingCount} из {jobs.length}. Можно провести анализ или продолжить без этих данных в имени.</div>
                <div className="mt-3 flex gap-2">
                  <Button variant="secondary" className="flex-1" onClick={() => onAnalyze(missingJobIds)}>Провести анализ</Button>
                  <Button className="flex-1" onClick={() => { setIncludeBpm(false); setIncludeKey(false) }}>Продолжить без BPM/KEY</Button>
                </div>
              </div>
            ) : null}

            <div className="rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-3">
              <div className="text-xs font-medium text-[rgb(var(--muted))]">
                {isUsb ? 'Пустая папка для USB-библиотеки (обязательно)' : 'Папка для файлов (обязательно)'}
              </div>
              <div className="mt-2 flex items-center gap-2">
                <Button variant="secondary" size="sm" className="h-9" onClick={() => void pickDest()}>Выбрать папку</Button>
                <div className="min-w-0 flex-1 break-all text-xs text-[rgb(var(--muted))]">{destDir || 'Не выбрано'}</div>
                {destDir ? <Button variant="ghost" size="sm" className="h-9" onClick={() => setDestDir(null)}>Сбросить</Button> : null}
              </div>
              {isUsb ? <div className="mt-2 text-[11px] text-[rgb(var(--muted))]">Существующие файлы в папке не перезаписываются: выберите пустую папку.</div> : null}
            </div>

            {isUsb ? (
              <div className="space-y-1.5 rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-3">
                <div className="text-xs font-medium text-[rgb(var(--muted))]">Совместимость Engine DJ (Denon)</div>
                <AppSelect value={schema} onValueChange={setSchema} options={[
                  { value: 'modern', label: 'Engine DJ 4.5+ — схема 3.0.2' },
                  { value: 'legacy', label: 'Engine DJ 3.1–4.0 — схема 2.21.0' },
                ]} />
                <div className="text-[11px] text-[rgb(var(--muted))]">Для новых носителей по умолчанию — 3.0.2. Более старый плеер может потребовать вариант 2.21.0.</div>
              </div>
            ) : null}

            <label className="flex items-center gap-2 rounded-lg border border-[rgb(var(--border))]/70 bg-black/10 px-3 py-2 text-sm">
              <input type="checkbox" className="app-checkbox cursor-pointer" checked={shouldConvert} onChange={(e) => setShouldConvert(e.target.checked)} />
              <span>{isPioneer ? 'Конвертировать MP3/FLAC/WAV перед записью (рекомендуется)' : 'Конвертировать при экспорте'}</span>
            </label>
            {shouldConvert ? (
              <div className="grid grid-cols-2 gap-3 rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-3">
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-[rgb(var(--muted))]">Формат</div>
                  <AppSelect value={format} onValueChange={changeFormat} options={formatOptions.map((f) => ({ value: f.value, label: f.label }))} />
                </div>
                {format === 'wav' ? null : (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-[rgb(var(--muted))]">Качество</div>
                    <AppSelect value={quality} onValueChange={setQuality} options={qualityOptions} />
                  </div>
                )}
              </div>
            ) : null}
          </div>
        )}

        <div className="mt-5 flex gap-2">
          <Button variant="secondary" className="flex-1" onClick={() => { if (running) void cancel(); else onClose() }}>
            {running ? 'Отменить экспорт' : 'Закрыть'}
          </Button>
          <Button
            className="flex-1"
            disabled={running || jobs.length === 0}
            onClick={() => void start()}
          >{donePaths ? 'Экспортировать ещё раз' : isUsb ? 'Подготовить USB-папку' : 'Экспортировать'}</Button>
        </div>
      </div>
    </div>
  )
}
