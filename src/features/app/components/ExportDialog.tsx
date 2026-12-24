import { useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { Button } from '../../../components/ui/button'
import { AppProgress } from '../../../components/ui/progress'
import { AppSelect } from '../../../components/ui/select'
import { pickOutputFolder } from '../../../lib/tauri-dialog'
import { OUTPUT_FORMATS, QUALITY_BY_FORMAT, qualityLabel } from '../constants'
import { useI18n } from '../../../lib/i18n'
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
  const { tr, locale } = useI18n()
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
    const unCancel = listen(`${prefix}://export-cancelled`, () => fail(tr('Экспорт отменён', 'Export cancelled')))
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
      setError(isUsb ? tr('Выберите пустую папку для подготовки USB.', 'Choose an empty folder to prepare the USB.') : tr('Выберите папку для экспорта.', 'Choose an export folder.'))
      return
    }
    if (jobs.length === 0) {
      setError(tr('Нет треков для экспорта.', 'No tracks to export.'))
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
      if (!cancelled && !running) setError(tr('Экспорт уже завершён.', 'Export has already finished.'))
    } catch (e) {
      setError(String(e))
    }
  }

  return (
    <div
      className="fixed inset-0 z-[242] grid place-items-center bg-black/55 backdrop-blur-sm"
      role="dialog"
      aria-modal
      aria-label={tr('Экспорт треков', 'Export tracks')}
      onMouseDown={() => { if (!running) onClose() }}
    >
      <div
        className="max-h-[94vh] w-[min(660px,94vw)] overflow-y-auto rounded-2xl border border-[rgb(var(--accent))]/35 bg-[linear-gradient(160deg,rgba(10,14,25,0.96),rgba(14,20,33,0.92))] p-5 shadow-[0_20px_60px_rgba(2,6,23,0.55)]"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="text-base font-semibold">{tr('Экспорт треков', 'Export tracks')}</div>
        <div className="mt-1 text-sm leading-snug text-[rgb(var(--muted))]">
          {activePlaylistName
            ? tr(
                `Снимок таблицы «${activePlaylistName}»${activePlaylistDirty ? ' (с изменениями)' : ''}. `,
                `Table snapshot "${activePlaylistName}"${activePlaylistDirty ? ' (with changes)' : ''}. `,
              )
            : tr('Текущая таблица (черновик вне сета). ', 'Current table (draft outside a set). ')}
          {tr('Порядок треков сохраняется. Сет в библиотеке Setmix не изменяется.', 'Track order is preserved. The set in the Setmix library is not modified.')}
        </div>

        <div className="mt-4 grid grid-cols-3 gap-2 rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-2" role="group" aria-label={tr('Куда экспортировать', 'Where to export')}>
          {([['folder', 'Folder', 'Files for your computer'], ['pioneer', 'Pioneer', 'rekordbox · export.pdb'], ['denon', 'Denon / Engine DJ', 'Engine Library · m.db']] as const).map(([value, title, hint]) => (
            <button key={value} type="button" disabled={running} onClick={() => changeMode(value)} aria-pressed={mode === value}
              className={`rounded-lg border px-2 py-2 text-left transition-colors ${mode === value ? 'border-[rgb(var(--accent))] bg-[rgb(var(--accent))]/20 text-[rgb(var(--fg))]' : 'border-transparent text-[rgb(var(--muted))] hover:bg-white/5'}`}>
              <div className="text-xs font-semibold">{value === 'folder' ? tr('В папку', 'To folder') : title}</div>
              <div className="mt-0.5 text-[10px] leading-snug">{value === 'folder' ? tr('Файлы для компьютера', 'Files for your computer') : hint}</div>
            </button>
          ))}
        </div>

        {isUsb ? (
          <div className="mt-3 rounded-xl border border-[rgb(var(--warning))]/35 bg-[rgba(245,158,11,0.07)] p-3 text-xs leading-relaxed text-[rgb(var(--muted))]">
            <div className="font-medium text-[rgb(var(--fg))]">{tr('Подготовка адаптированной USB-папки', 'Preparing an adapted USB folder')}</div>
            <div className="mt-1">{tr(`Экспорт записывает Contents/ и ${isPioneer ? 'PIONEER/rekordbox/export.pdb' : 'Engine Library/Database2/'} в пустую папку. Нельзя подмешать треки в существующую фонотеку или сохранить прежние плейлисты флешки. После экспорта скопируйте папку на USB штатными средствами.`, `The export writes Contents/ and ${isPioneer ? 'PIONEER/rekordbox/export.pdb' : 'Engine Library/Database2/'} into an empty folder. You cannot merge tracks into an existing library or keep the drive's existing playlists. After export, copy the folder to the USB drive with your usual file manager.`)}</div>
            {isPioneer ? <div>{tr('Pioneer: метаданные, оценки, BPM, тональность и один сет. Без waveform/ANLZ — плеер анализирует треки сам.', 'Pioneer: metadata, ratings, BPM, key and one set. No waveform/ANLZ — the player analyses tracks itself.')}</div> : <div>{tr('Denon/Engine: библиотека и один сет; если трек размечен в редакторе (волна, сетка, cue) — эта разметка уйдёт в библиотеку, остальные треки плеер проанализирует сам при загрузке. Версия схемы ниже — без автоопределения уже существующей базы.', 'Denon/Engine: a library and one set; if a track was annotated in the editor (waveform, grid, cue), that markup is written to the library, and the player analyses the remaining tracks on load. The schema version is selected below — no detection of an existing database.')}</div>}
          </div>
        ) : null}

        {donePaths ? (
          <div className="mt-3 rounded-xl border border-emerald-400/35 bg-emerald-400/10 p-3 text-xs">
            <div className="font-medium">{tr(`Экспорт завершён · файлов: ${donePaths.length}`, `Export complete · files: ${donePaths.length}`)}</div>
            <div className="mt-1 break-all text-[rgb(var(--muted))]">{destDir}</div>
          </div>
        ) : null}
        {error ? <div className="mt-3 text-sm text-[rgb(var(--danger))]">{error}</div> : null}

        {running ? (
          <div className="mt-4">
            <div className="text-xs text-[rgb(var(--muted))]">
              {progress ? tr(`Подготовка: ${progress.current}/${progress.total}`, `Preparing: ${progress.current}/${progress.total}`) : tr('Подготовка…', 'Preparing…')}
            </div>
            <div className="mt-2"><AppProgress value={progress ? Math.round((100 * progress.current) / Math.max(1, progress.total)) : 0} /></div>
            <div className="mt-2 break-all text-xs text-[rgb(var(--muted))]">{progress?.name}</div>
            {isUsb ? <div className="mt-2 text-xs text-[rgb(var(--muted))]">{tr('Запись идёт во временную папку. Не извлекайте носитель до завершения.', 'Writing to a staging folder. Do not remove the drive until finished.')}</div> : null}
          </div>
        ) : (
          <div className="mt-4 grid gap-3">
            {isUsb ? (
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-[rgb(var(--muted))]">{tr('Название сета в USB-библиотеке', 'Set name in the USB library')}</div>
                <div className="rounded-lg border border-[rgb(var(--border))]/60 bg-black/20 px-3 py-2 text-sm" title={tr('Берётся название открытого сета; для черновика — Setmix', 'Uses the open set name; drafts use Setmix')}>
                  {defaultPlaylistName || activePlaylistName || 'Setmix'}
                </div>
                <div className="text-[11px] text-[rgb(var(--muted))]">{tr('Только имя плейлиста внутри экспорта. Создавать или изменять сет в Setmix для этого не нужно.', 'This is only the playlist name inside the export. You do not need to create or edit a set in Setmix.')}</div>
              </div>
            ) : null}

            {!isPioneer ? (
              <>
                <label className="flex items-center gap-2 rounded-lg border border-[rgb(var(--border))]/70 bg-black/10 px-3 py-2 text-sm">
                  <input type="checkbox" className="app-checkbox cursor-pointer" checked={renameByTemplate} onChange={(e) => setRenameByTemplate(e.target.checked)} />
                  <span>{tr('Переименовать по шаблону', 'Rename by template')}</span>
                </label>
                {renameByTemplate ? (
                  <div className="rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-3">
                    <div className="text-xs text-[rgb(var(--muted))]">{tr('1. Артист - Название трека (BPM) [KEY/тональность].mp3', '1. Artist - Track title (BPM) [KEY].mp3')}</div>
                    <div className="mt-2 flex flex-wrap gap-5">
                      <label className="flex items-center gap-2 text-xs text-[rgb(var(--muted))]">
                        <input type="checkbox" className="app-checkbox cursor-pointer" checked={includeBpm} onChange={(e) => setIncludeBpm(e.target.checked)} />
                        {tr('BPM (если есть)', 'BPM (if available)')}
                      </label>
                      <label className="flex items-center gap-2 text-xs text-[rgb(var(--muted))]">
                        <input type="checkbox" className="app-checkbox cursor-pointer" checked={includeKey} onChange={(e) => setIncludeKey(e.target.checked)} />
                        {tr('KEY Camelot (если есть)', 'Camelot KEY (if available)')}
                      </label>
                    </div>
                  </div>
                ) : null}
              </>
            ) : null}

            {missingCount > 0 && includeBpm && includeKey && !isPioneer ? (
              <div className="rounded-xl border border-[rgb(var(--warning))]/40 bg-[rgba(245,158,11,0.08)] p-3">
                <div className="text-xs text-[rgb(var(--muted))]">{tr(`Без BPM и/или KEY: ${missingCount} из ${jobs.length}. Можно провести анализ или продолжить без этих данных в имени.`, `Missing BPM and/or KEY: ${missingCount} of ${jobs.length}. Analyze them or continue without this data in the filename.`)}</div>
                <div className="mt-3 flex gap-2">
                  <Button variant="secondary" className="flex-1" onClick={() => onAnalyze(missingJobIds)}>{tr('Провести анализ', 'Analyze')}</Button>
                  <Button className="flex-1" onClick={() => { setIncludeBpm(false); setIncludeKey(false) }}>{tr('Продолжить без BPM/KEY', 'Continue without BPM/KEY')}</Button>
                </div>
              </div>
            ) : null}

            <div className="rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-3">
              <div className="text-xs font-medium text-[rgb(var(--muted))]">
                {isUsb ? tr('Пустая папка для USB-библиотеки (обязательно)', 'Empty folder for the USB library (required)') : tr('Папка для файлов (обязательно)', 'Output folder (required)')}
              </div>
              <div className="mt-2 flex items-center gap-2">
                <Button variant="secondary" size="sm" className="h-9" onClick={() => void pickDest()}>{tr('Выбрать папку', 'Choose folder')}</Button>
                <div className="min-w-0 flex-1 break-all text-xs text-[rgb(var(--muted))]">{destDir || tr('Не выбрано', 'Not selected')}</div>
                {destDir ? <Button variant="ghost" size="sm" className="h-9" onClick={() => setDestDir(null)}>{tr('Сбросить', 'Clear')}</Button> : null}
              </div>
              {isUsb ? <div className="mt-2 text-[11px] text-[rgb(var(--muted))]">{tr('Существующие файлы в папке не перезаписываются: выберите пустую папку.', 'Existing files are not overwritten: choose an empty folder.')}</div> : null}
            </div>

            {isUsb ? (
              <div className="space-y-1.5 rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-3">
                <div className="text-xs font-medium text-[rgb(var(--muted))]">{tr('Совместимость Engine DJ (Denon)', 'Engine DJ (Denon) compatibility')}</div>
                <AppSelect value={schema} onValueChange={setSchema} options={[
                  { value: 'modern', label: tr('Engine DJ 4.5+ — схема 3.0.2', 'Engine DJ 4.5+ — schema 3.0.2') },
                  { value: 'legacy', label: tr('Engine DJ 3.1–4.0 — схема 2.21.0', 'Engine DJ 3.1–4.0 — schema 2.21.0') },
                ]} />
                <div className="text-[11px] text-[rgb(var(--muted))]">{tr('Для новых носителей по умолчанию — 3.0.2. Более старый плеер может потребовать вариант 2.21.0.', 'New media defaults to 3.0.2. Older players may require 2.21.0.')}</div>
              </div>
            ) : null}

            <label className="flex items-center gap-2 rounded-lg border border-[rgb(var(--border))]/70 bg-black/10 px-3 py-2 text-sm">
              <input type="checkbox" className="app-checkbox cursor-pointer" checked={shouldConvert} onChange={(e) => setShouldConvert(e.target.checked)} />
              <span>{isPioneer ? tr('Конвертировать MP3/FLAC/WAV перед записью (рекомендуется)', 'Convert MP3/FLAC/WAV before writing (recommended)') : tr('Конвертировать при экспорте', 'Convert on export')}</span>
            </label>
            {shouldConvert ? (
              <div className="grid grid-cols-2 gap-3 rounded-xl border border-[rgb(var(--border))]/60 bg-black/10 p-3">
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-[rgb(var(--muted))]">{tr('Формат', 'Format')}</div>
                  <AppSelect value={format} onValueChange={changeFormat} options={formatOptions.map((f) => ({ value: f.value, label: f.label }))} />
                </div>
                {format === 'wav' ? null : (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-[rgb(var(--muted))]">{tr('Качество', 'Quality')}</div>
                    <AppSelect value={quality} onValueChange={setQuality} options={qualityOptions.map((q) => ({ value: q.value, label: qualityLabel(q, locale) }))} />
                  </div>
                )}
              </div>
            ) : null}
          </div>
        )}

        <div className="mt-5 flex gap-2">
          <Button variant="secondary" className="flex-1" onClick={() => { if (running) void cancel(); else onClose() }}>
            {running ? tr('Отменить экспорт', 'Cancel export') : tr('Закрыть', 'Close')}
          </Button>
          <Button
            className="flex-1"
            disabled={running || jobs.length === 0}
            onClick={() => void start()}
          >{donePaths ? tr('Экспортировать ещё раз', 'Export again') : isUsb ? tr('Подготовить USB-папку', 'Prepare USB folder') : tr('Экспортировать', 'Export')}</Button>
        </div>
      </div>
    </div>
  )
}
