import { useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { HardDrive, LoaderCircle, Radio, RefreshCw, Trash2, Wifi } from 'lucide-react'
import { Button } from '../../../components/ui/button'
import { AppProgress } from '../../../components/ui/progress'
import { AppSelect } from '../../../components/ui/select'
import { pickOutputFolder } from '../../../lib/tauri-dialog'
import { OUTPUT_FORMATS, QUALITY_BY_FORMAT, qualityLabel } from '../constants'
import { useI18n } from '../../../lib/i18n'
import { camelotToMusicalKey, maxQualityForFormat } from '../helpers'
import type { Job } from '../types'
import type { Playlist, PlaylistTrack } from '../../playlists/playlists'

type ExportMode = 'folder' | 'pioneer' | 'denon' | 'denon_net'
type UsbWriteMode = 'merge' | 'fresh'

type ExportItem = {
  path: string
  artist: string | null
  title: string | null
  bpm: string | null
  camelotKey: string | null
  musicalKey: string | null
  rating: string | null
}
type Progress = { current: number; total: number; name: string; percent?: number; speedMbS?: number }

type DenonRemotePlaylist = {
  id: number
  title: string
  trackCount: number
}

type UsbDestinationInfo = {
  existsPioneer: boolean
  existsDenon: boolean
  isEmpty: boolean
  denonSchema: string | null
}

type DenonNetConfig = {
  ip: string
  port: number
  username: string
  password: string
  lastMount?: string | null
}

type DiscoveredDenonDevice = {
  ip: string
  name: string
  software: string
  version: string
}

type DenonDrive = {
  mountPath: string
  label: string
  freeMb: number | null
  hasDb: boolean
  dbLocked: boolean
}

type DenonNetworkExportResult = {
  status: 'done' | 'needs_restart'
  uploadedFiles: number
  reusedFiles: number
  playlistsCount: number
  restarted: boolean
  message: string
}

type Props = {
  jobs: Job[]
  playlists?: Playlist[]
  activePlaylistId?: string | null
  activePlaylistName: string | null
  activePlaylistDirty: boolean
  defaultPlaylistName: string
  onClose: () => void
  onAnalyze: (ids: string[]) => void
}

const CURRENT_TABLE_ID = '__current__'

function toExportItemFromJob(j: Job): ExportItem {
  return {
    path: j.inputPath,
    artist: j.artist ?? null,
    title: j.title ?? null,
    bpm: (j.analysisBpm ?? '').trim() || null,
    camelotKey: (j.analysisCamelotKey ?? '').trim() || null,
    musicalKey: j.analysisCamelotKey?.trim() ? camelotToMusicalKey(j.analysisCamelotKey) : null,
    rating: j.rating ?? null,
  }
}

function toExportItemFromTrack(t: PlaylistTrack): ExportItem {
  return {
    path: t.inputPath,
    artist: t.artist ?? null,
    title: t.title ?? null,
    bpm: (t.analysisBpm ?? '').trim() || null,
    camelotKey: (t.analysisCamelotKey ?? '').trim() || null,
    musicalKey: t.analysisCamelotKey?.trim() ? camelotToMusicalKey(t.analysisCamelotKey) : null,
    rating: t.rating ?? null,
  }
}

export function ExportDialog({
  jobs,
  playlists = [],
  activePlaylistId = null,
  activePlaylistName,
  activePlaylistDirty,
  defaultPlaylistName,
  onClose,
  onAnalyze,
}: Props) {
  const { tr, locale } = useI18n()
  const [mode, setMode] = useState<ExportMode>('folder')
  const [usbWriteMode, setUsbWriteMode] = useState<UsbWriteMode>('fresh')
  const [destInfo, setDestInfo] = useState<UsbDestinationInfo | null>(null)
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
  const [doneMessage, setDoneMessage] = useState<string | null>(null)
  const runningRef = useRef(false)

  // Multi-playlist selection
  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    if (activePlaylistId && !activePlaylistDirty && playlists.some((p) => p.id === activePlaylistId)) {
      return [activePlaylistId]
    }
    return jobs.length > 0 ? [CURRENT_TABLE_ID] : playlists[0] ? [playlists[0].id] : []
  })

  // Denon network state
  const [netConfig, setNetConfig] = useState<DenonNetConfig>({
    ip: '',
    port: 22,
    username: 'root',
    password: '',
    lastMount: null,
  })
  const [discovering, setDiscovering] = useState(false)
  const [discovered, setDiscovered] = useState<DiscoveredDenonDevice[]>([])
  const [connecting, setConnecting] = useState(false)
  const [drives, setDrives] = useState<DenonDrive[]>([])
  const [selectedMount, setSelectedMount] = useState<string>('')
  const [restartPrompt, setRestartPrompt] = useState<string | null>(null)
  const [restartingDevice, setRestartingDevice] = useState(false)
  const [remotePlaylists, setRemotePlaylists] = useState<DenonRemotePlaylist[]>([])
  const [loadingRemotePlaylists, setLoadingRemotePlaylists] = useState(false)
  const [deletingRemoteId, setDeletingRemoteId] = useState<number | null>(null)
  const [pendingRemoteDelete, setPendingRemoteDelete] = useState<DenonRemotePlaylist | null>(null)

  async function refreshRemotePlaylists(mount = selectedMount, cfg = netConfig) {
    if (!mount || !cfg.ip.trim()) return
    setLoadingRemotePlaylists(true)
    try {
      const list = await invoke<DenonRemotePlaylist[]>('list_denon_playlists', {
        config: cfg,
        mountPath: mount,
      })
      setRemotePlaylists(list)
    } catch (e) {
      setError(String(e))
    } finally {
      setLoadingRemotePlaylists(false)
    }
  }

  async function handleDeleteRemotePlaylist(pl: DenonRemotePlaylist, allowRestart: boolean) {
    if (!selectedMount) return
    setDeletingRemoteId(pl.id)
    setError(null)
    if (allowRestart) {
      setPendingRemoteDelete(null)
      setRunning(true)
      setRestartingDevice(true)
    }
    try {
      const res = await invoke<DenonNetworkExportResult>('delete_denon_playlist', {
        config: netConfig,
        mountPath: selectedMount,
        playlistId: pl.id,
        allowRestart,
      })
      if (allowRestart) {
        setRunning(false)
        setRestartingDevice(false)
      }
      if (res.status === 'needs_restart') {
        setPendingRemoteDelete(pl)
      } else {
        setDoneMessage(res.message)
        setRemotePlaylists((cur) => cur.filter((x) => x.id !== pl.id))
      }
    } catch (e) {
      if (allowRestart) {
        setRunning(false)
        setRestartingDevice(false)
      }
      setError(String(e))
    } finally {
      setDeletingRemoteId(null)
    }
  }

  const isUsb = mode === 'pioneer' || mode === 'denon'
  const isPioneer = mode === 'pioneer'
  const isDenonNet = mode === 'denon_net'

  const formatOptions = useMemo(
    () => OUTPUT_FORMATS.filter((f) => !(isUsb || isDenonNet) || ['mp3', 'aac', 'flac', 'wav'].includes(f.value)),
    [isUsb, isDenonNet],
  )
  const qualityOptions = QUALITY_BY_FORMAT[format] ?? QUALITY_BY_FORMAT.mp3

  useEffect(() => {
    void invoke<DenonNetConfig>('load_denon_net_config')
      .then((cfg) => {
        if (cfg) {
          setNetConfig(cfg)
          if (cfg.lastMount) setSelectedMount(cfg.lastMount)
        }
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    const prefix = isUsb || isDenonNet ? 'usb' : 'set'
    const finish = (paths: string[]) => {
      if (!runningRef.current) return
      runningRef.current = false
      setRunning(false)
      setProgress(null)
      setDoneMessage(tr(`Экспорт завершён · файлов: ${paths.length}`, `Export complete · files: ${paths.length}`))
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
  }, [isUsb, isDenonNet, tr])

  const selectedBatches = useMemo(() => {
    const out: Array<{ name: string; items: ExportItem[] }> = []
    for (const id of selectedIds) {
      if (id === CURRENT_TABLE_ID) {
        if (jobs.length > 0) {
          out.push({
            name: defaultPlaylistName || activePlaylistName || 'Setmix',
            items: jobs.map(toExportItemFromJob),
          })
        }
      } else {
        const pl = playlists.find((p) => p.id === id)
        if (pl && pl.tracks.length > 0) {
          out.push({ name: pl.name, items: pl.tracks.map(toExportItemFromTrack) })
        }
      }
    }
    return out
  }, [selectedIds, jobs, playlists, defaultPlaylistName, activePlaylistName])

  const totalUniqueTracks = useMemo(() => {
    const seen = new Set<string>()
    for (const b of selectedBatches) {
      for (const it of b.items) seen.add(it.path.replace(/\\/g, '/').toLowerCase())
    }
    return seen.size
  }, [selectedBatches])

  const missingJobIds = useMemo(
    () => jobs.filter((j) => !(j.analysisBpm ?? '').trim() || !(j.analysisCamelotKey ?? '').trim()).map((j) => j.jobId),
    [jobs],
  )

  function toggleSelected(id: string) {
    setSelectedIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]))
  }

  function changeFormat(next: string) {
    setFormat(next)
    setQuality(maxQualityForFormat(next))
  }

  function changeMode(next: ExportMode) {
    setMode(next)
    setError(null)
    setDoneMessage(null)
    setRestartPrompt(null)
    if (next !== 'folder' && format === 'opus') {
      setFormat('mp3')
      setQuality(maxQualityForFormat('mp3'))
    }
    if (next !== 'folder') setIncludeBpm(true)
    if (destInfo) {
      if (next === 'pioneer' && destInfo.existsPioneer) setUsbWriteMode('merge')
      else if (next === 'denon' && destInfo.existsDenon) setUsbWriteMode('merge')
      else if (destInfo.isEmpty) setUsbWriteMode('fresh')
    }
  }

  async function pickDest() {
    const dir = await pickOutputFolder()
    if (!dir) return
    setDestDir(dir)
    setError(null)
    setDoneMessage(null)
    if (isUsb) {
      try {
        const info = await invoke<UsbDestinationInfo>('inspect_usb_destination', { destDir: dir })
        setDestInfo(info)
        if ((mode === 'pioneer' && info.existsPioneer) || (mode === 'denon' && info.existsDenon)) {
          setUsbWriteMode('merge')
        } else {
          setUsbWriteMode('fresh')
        }
      } catch {
        setDestInfo(null)
      }
    }
  }

  async function handleDiscover() {
    setDiscovering(true)
    setError(null)
    try {
      const list = await invoke<DiscoveredDenonDevice[]>('discover_denon_devices')
      setDiscovered(list)
      if (list.length === 1) {
        setNetConfig((cur) => ({ ...cur, ip: list[0]!.ip }))
      } else if (list.length === 0) {
        setError(tr('Устройства Denon в сети не найдены. Убедитесь, что дека включена и в той же сети Wi-Fi, либо введите IP вручную.', 'No Denon devices found on the network. Make sure the deck is on the same Wi-Fi, or enter IP manually.'))
      }
    } catch (e) {
      setError(String(e))
    } finally {
      setDiscovering(false)
    }
  }

  async function handleConnectDenon() {
    setConnecting(true)
    setError(null)
    setDrives([])
    try {
      await invoke('save_denon_net_config', { config: netConfig })
      const list = await invoke<DenonDrive[]>('list_denon_drives', { config: netConfig })
      setDrives(list)
      const preferred =
        list.find((d) => d.mountPath === netConfig.lastMount) ??
        list.find((d) => d.hasDb) ??
        list[0]
      if (preferred) setSelectedMount(preferred.mountPath)
    } catch (e) {
      setError(String(e))
    } finally {
      setConnecting(false)
    }
  }

  async function runDenonNetworkExport(allowRestart: boolean) {
    if (running) return
    setError(null)
    setDoneMessage(null)
    setRestartPrompt(null)
    if (!selectedMount) {
      setError(tr('Подключитесь к устройству и выберите накопитель (SD/USB).', 'Connect to the device and choose a drive (SD/USB).'))
      return
    }
    if (selectedBatches.length === 0) {
      setError(tr('Выберите хотя бы один плейлист с треками.', 'Select at least one playlist with tracks.'))
      return
    }
    const nextCfg = { ...netConfig, lastMount: selectedMount }
    setNetConfig(nextCfg)
    void invoke('save_denon_net_config', { config: nextCfg }).catch(() => {})

    runningRef.current = true
    setRunning(true)
    setRestartingDevice(allowRestart)
    try {
      const res = await invoke<DenonNetworkExportResult>('export_denon_network', {
        params: {
          config: nextCfg,
          mountPath: selectedMount,
          playlists: selectedBatches,
          allowRestart,
          renameByTemplate,
          includeBpm,
          includeKey,
          shouldConvert,
          outputFormat: format,
          quality: format === 'wav' ? 'max' : quality,
        },
      })
      runningRef.current = false
      setRunning(false)
      setRestartingDevice(false)
      setProgress(null)
      if (res.status === 'needs_restart') {
        setRestartPrompt(res.message)
      } else {
        setDoneMessage(res.message)
      }
    } catch (e) {
      runningRef.current = false
      setRunning(false)
      setRestartingDevice(false)
      setProgress(null)
      setError(String(e))
    }
  }

  async function start() {
    if (running) return
    if (isDenonNet) {
      await runDenonNetworkExport(false)
      return
    }
    setError(null)
    setDoneMessage(null)
    if (!destDir) {
      setError(isUsb ? tr('Выберите папку/флешку для USB-экспорта.', 'Choose a folder/USB drive.') : tr('Выберите папку для экспорта.', 'Choose an export folder.'))
      return
    }
    if (selectedBatches.length === 0) {
      setError(tr('Выберите хотя бы один плейлист с треками.', 'Select at least one playlist with tracks.'))
      return
    }
    runningRef.current = true
    setRunning(true)
    try {
      if (isUsb) {
        await invoke('export_usb', {
          params: {
            destDir,
            target: isPioneer ? 'pioneer' : 'denon',
            playlistName: selectedBatches[0]!.name,
            items: selectedBatches[0]!.items,
            playlists: selectedBatches,
            mode: usbWriteMode,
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
        const flat: ExportItem[] = []
        const seen = new Set<string>()
        for (const b of selectedBatches) {
          for (const it of b.items) {
            const k = it.path.replace(/\\/g, '/').toLowerCase()
            if (!seen.has(k)) { seen.add(k); flat.push(it) }
          }
        }
        await invoke('export_set', {
          params: {
            destDir,
            items: flat,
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
      className="fixed inset-0 z-[242] grid place-items-center bg-black/75 backdrop-blur-md"
      role="dialog"
      aria-modal
      aria-label={tr('Экспорт треков', 'Export tracks')}
      onMouseDown={() => { if (!running) onClose() }}
    >
      <div
        className="max-h-[92vh] w-[min(720px,95vw)] overflow-y-auto rounded-2xl border border-white/[0.12] bg-[#0d111a]/[0.97] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="text-base font-semibold text-white">{tr('Экспорт сетов', 'Export sets')}</div>
        <div className="mt-1 text-xs text-white/50">
          {tr('Выберите один или несколько плейлистов. Общие треки копируются один раз.', 'Select one or more playlists. Shared tracks are copied only once.')}
        </div>

        {/* Режимы */}
        <div className="mt-4 grid grid-cols-4 gap-1.5 rounded-xl border border-white/[0.08] bg-black/30 p-1.5" role="group">
          {([
            ['folder', tr('В папку', 'Folder'), tr('Файлы на ПК', 'PC files')],
            ['pioneer', 'Pioneer USB', 'export.pdb'],
            ['denon', 'Denon USB', 'm.db / SD'],
            ['denon_net', tr('Denon сеть', 'Denon Wi-Fi'), 'SSH / SFTP'],
          ] as const).map(([value, title, hint]) => (
            <button
              key={value}
              type="button"
              disabled={running}
              onClick={() => changeMode(value)}
              className={`rounded-lg border px-2 py-2 text-left transition ${mode === value ? 'border-sky-400/50 bg-sky-500/18 text-white' : 'border-transparent text-white/55 hover:bg-white/[0.06] hover:text-white/85'}`}
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold">
                {value === 'denon_net' ? <Wifi className="h-3 w-3 text-emerald-300" /> : null}
                <span>{title}</span>
              </div>
              <div className="mt-0.5 text-[10px] opacity-70">{hint}</div>
            </button>
          ))}
        </div>

        {/* Выбор плейлистов */}
        {!running ? (
          <div className="mt-3 rounded-xl border border-white/[0.08] bg-black/25 p-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-white/80">{tr('Плейлисты для экспорта', 'Playlists to export')}</span>
              <span className="font-mono text-[11px] text-sky-300">
                {selectedBatches.length} · {totalUniqueTracks} {tr('уник. треков', 'unique tracks')}
              </span>
            </div>
            <div className="mt-2 max-h-36 space-y-1 overflow-y-auto pr-1">
              {jobs.length > 0 ? (
                <label className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-xs text-white/85 hover:bg-white/[0.05]">
                  <input
                    type="checkbox"
                    className="app-checkbox"
                    checked={selectedIds.includes(CURRENT_TABLE_ID)}
                    onChange={() => toggleSelected(CURRENT_TABLE_ID)}
                  />
                  <span className="flex-1 truncate font-medium">
                    {tr('Текущая таблица', 'Current table')} ({activePlaylistName ?? tr('Черновик', 'Draft')})
                  </span>
                  <span className="font-mono text-[10px] text-white/45">{jobs.length}</span>
                </label>
              ) : null}
              {playlists.map((pl) => (
                <label key={pl.id} className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-xs text-white/80 hover:bg-white/[0.05]">
                  <input
                    type="checkbox"
                    className="app-checkbox"
                    checked={selectedIds.includes(pl.id)}
                    onChange={() => toggleSelected(pl.id)}
                  />
                  <span className="flex-1 truncate">{pl.name}</span>
                  <span className="font-mono text-[10px] text-white/45">{pl.tracks.length}</span>
                </label>
              ))}
            </div>
          </div>
        ) : null}

        {doneMessage ? (
          <div className="mt-3 rounded-xl border border-emerald-400/35 bg-emerald-500/12 p-3 text-xs text-emerald-200">
            {doneMessage}
          </div>
        ) : null}
        {error ? <div className="mt-3 rounded-xl border border-red-400/30 bg-red-500/10 p-3 text-xs text-red-200">{error}</div> : null}

        {restartPrompt ? (
          <div className="mt-3 rounded-xl border border-amber-400/40 bg-amber-500/12 p-3 text-xs text-amber-100">
            <div className="font-semibold">{tr('База на устройстве используется Engine OS', 'Database is currently locked by Engine OS')}</div>
            <div className="mt-1 text-amber-100/80">
              {tr('Обновить базу (с резервной копией m.db.bak) и перезапустить устройство для применения изменений?', 'Update the database (with m.db.bak backup) and restart the device to apply changes?')}
            </div>
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={() => setRestartPrompt(null)}>{tr('Отмена', 'Cancel')}</Button>
              <Button size="sm" className="bg-amber-500 text-black hover:bg-amber-400" onClick={() => void runDenonNetworkExport(true)}>
                {tr('Да, обновить и перезапустить', 'Yes, update & restart')}
              </Button>
            </div>
          </div>
        ) : null}

        {running ? (
          restartingDevice ? (
            <div className="mt-4 rounded-xl border border-amber-400/35 bg-amber-500/10 p-4 text-xs text-amber-100">
              <div className="flex items-center gap-2 font-semibold">
                <LoaderCircle className="h-4 w-4 animate-spin text-amber-300" />
                {tr('Обновление базы и перезапуск устройства Denon…', 'Updating database and restarting Denon device…')}
              </div>
              <div className="mt-1.5 text-amber-100/75">
                {tr('Пожалуйста, не выключайте питание. Устройство перезагрузится и применит изменения.', 'Please do not turn off the power. The device will reboot and apply changes.')}
              </div>
            </div>
          ) : (
            <div className="mt-4">
              <div className="flex items-center justify-between gap-2 text-xs text-white/70">
                <span>
                  {progress
                    ? tr(`Подготовка / отправка: ${progress.current}/${progress.total}`, `Preparing / uploading: ${progress.current}/${progress.total}`)
                    : tr('Подключение…', 'Connecting…')}
                </span>
                {progress ? (
                  <span className="flex items-center gap-2 font-mono text-[11px] tabular-nums text-sky-300">
                    {progress.speedMbS != null && progress.speedMbS > 0 ? (
                      <span className="text-white/55">{progress.speedMbS.toFixed(1)} {tr('МБ/с', 'MB/s')}</span>
                    ) : null}
                    <span>{Math.round(progress.percent ?? (100 * progress.current) / Math.max(1, progress.total))}%</span>
                  </span>
                ) : null}
              </div>
              <div className="mt-2">
                <AppProgress
                  value={progress ? Math.round(progress.percent ?? (100 * progress.current) / Math.max(1, progress.total)) : 0}
                />
              </div>
              <div className="mt-2 break-all text-xs text-white/45">{progress?.name}</div>
            </div>
          )
        ) : isDenonNet ? (
          <div className="mt-3 space-y-3">
            <div className="rounded-xl border border-emerald-400/20 bg-emerald-500/[0.05] p-3 text-[11px] text-emerald-100/80">
              {tr('Безопасный режим: только дозапись в существующую базу m.db с автоматическим бэкапом. Режим «с нуля» для сетевого Denon отключён.', 'Safe mode: merge only into the existing m.db with automatic backup. Fresh overwrite is disabled for networked Denon.')}
            </div>
            <div className="rounded-xl border border-white/[0.08] bg-black/25 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-white/80">{tr('Подключение к Denon (SSH)', 'Connect to Denon (SSH)')}</span>
                <button
                  type="button"
                  disabled={discovering}
                  onClick={() => void handleDiscover()}
                  className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-sky-400/35 bg-sky-500/12 px-2.5 text-[11px] font-medium text-sky-200 transition hover:bg-sky-500/20 disabled:opacity-50"
                >
                  {discovering ? <LoaderCircle className="h-3 w-3 animate-spin" /> : <Radio className="h-3 w-3" />}
                  <span>{discovering ? tr('Поиск…', 'Scanning…') : tr('Найти в сети', 'Scan network')}</span>
                </button>
              </div>
              {discovered.length > 0 ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {discovered.map((d) => (
                    <button
                      key={d.ip}
                      type="button"
                      onClick={() => setNetConfig((c) => ({ ...c, ip: d.ip }))}
                      className={`rounded-md border px-2 py-1 text-[11px] transition ${netConfig.ip === d.ip ? 'border-emerald-400/60 bg-emerald-500/20 text-emerald-100' : 'border-white/10 bg-white/[0.04] text-white/75 hover:bg-white/10'}`}
                    >
                      {d.name} · <span className="font-mono">{d.ip}</span>
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="mt-3 grid grid-cols-4 gap-2">
                <input
                  value={netConfig.ip}
                  onChange={(e) => setNetConfig((c) => ({ ...c, ip: e.target.value }))}
                  placeholder="IP (192.168.1.x)"
                  className="col-span-2 h-8 rounded-lg border border-white/12 bg-black/40 px-2.5 font-mono text-xs text-white outline-none focus:border-sky-400"
                />
                <input
                  value={netConfig.port}
                  onChange={(e) => setNetConfig((c) => ({ ...c, port: Number(e.target.value) || 22 }))}
                  placeholder="22"
                  className="h-8 rounded-lg border border-white/12 bg-black/40 px-2.5 font-mono text-xs text-white outline-none focus:border-sky-400"
                />
                <input
                  value={netConfig.username}
                  onChange={(e) => setNetConfig((c) => ({ ...c, username: e.target.value }))}
                  placeholder="root"
                  className="h-8 rounded-lg border border-white/12 bg-black/40 px-2.5 text-xs text-white outline-none focus:border-sky-400"
                />
              </div>
              <div className="mt-2 flex items-center gap-2">
                <input
                  type="password"
                  value={netConfig.password}
                  onChange={(e) => setNetConfig((c) => ({ ...c, password: e.target.value }))}
                  placeholder={tr('Пароль SSH (можно оставить пустым)', 'SSH password (can be empty)')}
                  className="h-8 flex-1 rounded-lg border border-white/12 bg-black/40 px-2.5 text-xs text-white outline-none focus:border-sky-400"
                />
                <button
                  type="button"
                  disabled={connecting}
                  onClick={() => void handleConnectDenon()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.07] px-3 text-xs font-medium text-white transition hover:bg-white/[0.12] disabled:opacity-50"
                >
                  {connecting ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                  <span>{tr('Подключиться', 'Connect')}</span>
                </button>
              </div>
              {drives.length > 0 ? (
                <div className="mt-3 space-y-1.5">
                  <div className="text-[11px] font-medium text-white/70">{tr('Выберите накопитель на устройстве', 'Select drive on device')}</div>
                  <div className="grid gap-1.5">
                    {drives.map((d) => (
                      <button
                        key={d.mountPath}
                        type="button"
                        onClick={() => {
                          setSelectedMount(d.mountPath)
                          void refreshRemotePlaylists(d.mountPath, netConfig)
                        }}
                        className={`flex items-center justify-between rounded-lg border px-2.5 py-1.5 text-left text-xs transition ${selectedMount === d.mountPath ? 'border-sky-400/50 bg-sky-500/15 text-white' : 'border-white/10 bg-black/30 text-white/75 hover:bg-white/[0.05]'}`}
                      >
                        <span className="flex items-center gap-2 font-mono">
                          <HardDrive className="h-3.5 w-3.5 text-sky-300" />
                          {d.mountPath}
                        </span>
                        <span className="flex items-center gap-2 text-[10px]">
                          {d.freeMb != null ? <span className="text-white/45">{Math.round(d.freeMb)} MB</span> : null}
                          {d.dbLocked ? <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-amber-200">{tr('занята', 'busy')}</span> : <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-emerald-200">{tr('свободна', 'free')}</span>}
                        </span>
                      </button>
                    ))}
                  </div>
                  {selectedMount ? (
                    <div className="mt-3 rounded-lg border border-white/[0.08] bg-black/30 p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-white/70">
                          {tr('Плейлисты на Denon', 'Playlists on Denon')} ({remotePlaylists.length})
                        </span>
                        <button
                          type="button"
                          disabled={loadingRemotePlaylists}
                          onClick={() => void refreshRemotePlaylists()}
                          className="inline-flex h-6 items-center gap-1 rounded border border-white/10 bg-white/[0.04] px-2 text-[10px] text-white/70 transition hover:bg-white/10 hover:text-white disabled:opacity-50"
                        >
                          <RefreshCw className={`h-3 w-3 ${loadingRemotePlaylists ? 'animate-spin' : ''}`} />
                          <span>{tr('Обновить', 'Refresh')}</span>
                        </button>
                      </div>
                      {pendingRemoteDelete ? (
                        <div className="mt-2 rounded-lg border border-amber-400/35 bg-amber-500/10 p-2 text-[11px] text-amber-100">
                          <div>
                            {tr(
                              `Удалить «${pendingRemoteDelete.title}» и перезапустить сервис Engine?`,
                              `Delete "${pendingRemoteDelete.title}" and restart Engine service?`,
                            )}
                          </div>
                          <div className="mt-2 flex justify-end gap-1.5">
                            <Button variant="secondary" size="sm" className="h-6 px-2 text-[10px]" onClick={() => setPendingRemoteDelete(null)}>
                              {tr('Отмена', 'Cancel')}
                            </Button>
                            <Button
                              size="sm"
                              className="h-6 bg-amber-500 px-2 text-[10px] text-black hover:bg-amber-400"
                              onClick={() => void handleDeleteRemotePlaylist(pendingRemoteDelete, true)}
                            >
                              {tr('Удалить', 'Delete')}
                            </Button>
                          </div>
                        </div>
                      ) : null}
                      {remotePlaylists.length > 0 ? (
                        <div className="mt-2 max-h-32 space-y-1 overflow-y-auto pr-1">
                          {remotePlaylists.map((rp) => (
                            <div
                              key={rp.id}
                              className="flex items-center justify-between gap-2 rounded bg-white/[0.03] px-2 py-1 text-[11px] text-white/80"
                            >
                              <span className="min-w-0 flex-1 truncate">{rp.title}</span>
                              <span className="shrink-0 font-mono text-[10px] text-white/40">{rp.trackCount}</span>
                              <button
                                type="button"
                                disabled={deletingRemoteId === rp.id}
                                onClick={() => void handleDeleteRemotePlaylist(rp, false)}
                                className="grid h-5 w-5 shrink-0 place-items-center rounded text-white/45 transition hover:bg-red-500/20 hover:text-red-300 disabled:opacity-40"
                                title={tr('Удалить плейлист с Denon', 'Delete playlist from Denon')}
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          ))}
                        </div>
                      ) : !loadingRemotePlaylists ? (
                        <div className="mt-2 text-[10px] text-white/35">
                          {tr('Нажмите «Обновить», чтобы загрузить список плейлистов с устройства.', 'Click Refresh to load playlists from the device.')}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="mt-3 grid gap-3">
            <div className="rounded-xl border border-white/[0.08] bg-black/25 p-3">
              <div className="text-xs font-medium text-white/75">
                {isUsb ? tr('Папка или флешка для USB-библиотеки', 'Folder or USB drive') : tr('Папка для файлов', 'Output folder')}
              </div>
              <div className="mt-2 flex items-center gap-2">
                <Button variant="secondary" size="sm" className="h-8" onClick={() => void pickDest()}>{tr('Выбрать папку', 'Choose folder')}</Button>
                <div className="min-w-0 flex-1 break-all text-xs text-white/55">{destDir || tr('Не выбрано', 'Not selected')}</div>
                {destDir ? <Button variant="ghost" size="sm" className="h-8" onClick={() => { setDestDir(null); setDestInfo(null) }}>{tr('Сбросить', 'Clear')}</Button> : null}
              </div>
              {isUsb && destInfo ? (
                <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11px]">
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-white/10 bg-black/30 px-2.5 py-1">
                    <input
                      type="radio"
                      name="usbMode"
                      checked={usbWriteMode === 'merge'}
                      disabled={(isPioneer && !destInfo.existsPioneer) || (!isPioneer && !destInfo.existsDenon)}
                      onChange={() => setUsbWriteMode('merge')}
                    />
                    <span className="text-white/85">{tr('Дополнить существующую (с бэкапом)', 'Merge into existing (with backup)')}</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-white/10 bg-black/30 px-2.5 py-1">
                    <input
                      type="radio"
                      name="usbMode"
                      checked={usbWriteMode === 'fresh'}
                      onChange={() => setUsbWriteMode('fresh')}
                    />
                    <span className="text-white/85">{tr('Создать с нуля (чистая папка)', 'Create fresh (empty folder)')}</span>
                  </label>
                </div>
              ) : null}
            </div>

            {isUsb && !isPioneer && usbWriteMode === 'fresh' ? (
              <div className="space-y-1.5 rounded-xl border border-white/[0.08] bg-black/25 p-3">
                <div className="text-xs font-medium text-white/75">{tr('Совместимость Engine DJ (Denon)', 'Engine DJ compatibility')}</div>
                <AppSelect value={schema} onValueChange={setSchema} options={[
                  { value: 'modern', label: tr('Engine DJ 4.5+ — схема 3.0.2', 'Engine DJ 4.5+ — schema 3.0.2') },
                  { value: 'legacy', label: tr('Engine DJ 3.1–4.0 — схема 2.21.0', 'Engine DJ 3.1–4.0 — schema 2.21.0') },
                ]} />
              </div>
            ) : null}

            {!isPioneer ? (
              <label className="flex items-center gap-2 rounded-lg border border-white/[0.08] bg-black/20 px-3 py-2 text-xs text-white/85">
                <input type="checkbox" className="app-checkbox cursor-pointer" checked={renameByTemplate} onChange={(e) => setRenameByTemplate(e.target.checked)} />
                <span>{tr('Переименовать по шаблону (Артист - Трек)', 'Rename by template (Artist - Title)')}</span>
              </label>
            ) : null}

            {missingJobIds.length > 0 && !isPioneer && renameByTemplate && includeBpm && includeKey && selectedIds.includes(CURRENT_TABLE_ID) ? (
              <div className="rounded-xl border border-amber-400/30 bg-amber-500/[0.07] p-3 text-xs text-amber-100/80">
                <div>{tr(`В таблице без BPM/KEY: ${missingJobIds.length}`, `Missing BPM/KEY in table: ${missingJobIds.length}`)}</div>
                <div className="mt-2 flex gap-2">
                  <Button variant="secondary" size="sm" onClick={() => onAnalyze(missingJobIds)}>{tr('Анализировать', 'Analyze')}</Button>
                  <Button variant="ghost" size="sm" onClick={() => { setIncludeBpm(false); setIncludeKey(false) }}>{tr('Без BPM/KEY', 'Skip BPM/KEY')}</Button>
                </div>
              </div>
            ) : null}

            <label className="flex items-center gap-2 rounded-lg border border-white/[0.08] bg-black/20 px-3 py-2 text-xs text-white/85">
              <input type="checkbox" className="app-checkbox cursor-pointer" checked={shouldConvert} onChange={(e) => setShouldConvert(e.target.checked)} />
              <span>{tr('Конвертировать перед записью', 'Convert before writing')}</span>
            </label>
            {shouldConvert ? (
              <div className="grid grid-cols-2 gap-3 rounded-xl border border-white/[0.08] bg-black/25 p-3">
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-white/65">{tr('Формат', 'Format')}</div>
                  <AppSelect value={format} onValueChange={changeFormat} options={formatOptions.map((f) => ({ value: f.value, label: f.label }))} />
                </div>
                {format === 'wav' ? null : (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-white/65">{tr('Качество', 'Quality')}</div>
                    <AppSelect value={quality} onValueChange={setQuality} options={qualityOptions.map((q) => ({ value: q.value, label: qualityLabel(q, locale) }))} />
                  </div>
                )}
              </div>
            ) : null}
          </div>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => { if (running && !isDenonNet) void cancel(); else onClose() }}
            className="h-9 rounded-lg border border-white/[0.12] bg-white/[0.04] px-4 text-xs font-medium text-white/80 transition hover:bg-white/[0.1] hover:text-white"
          >
            {running ? tr('Отменить', 'Cancel') : tr('Закрыть', 'Close')}
          </button>
          <button
            type="button"
            disabled={running || selectedBatches.length === 0 || (isDenonNet && !selectedMount)}
            onClick={() => void start()}
            className="h-9 rounded-lg bg-gradient-to-r from-sky-500 to-indigo-500 px-4 text-xs font-semibold text-white transition hover:from-sky-400 hover:to-indigo-400 disabled:opacity-45"
          >
            {isDenonNet
              ? tr('Отправить на Denon', 'Send to Denon')
              : isUsb
                ? usbWriteMode === 'merge'
                  ? tr('Дополнить библиотеку', 'Merge into library')
                  : tr('Подготовить USB-папку', 'Prepare USB folder')
                : tr('Экспортировать', 'Export')}
          </button>
        </div>
      </div>
    </div>
  )
}
