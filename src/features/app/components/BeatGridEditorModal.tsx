import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from 'react'
import { convertFileSrc } from '@tauri-apps/api/core'
import {
  AudioWaveform,
  Check,
  ChevronRight,
  Crosshair,
  Flag,
  Grid3x3,
  LoaderCircle,
  Magnet,
  Minus,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Save,
  Scissors,
  Sparkles,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import { Button } from '../../../components/ui/button'
import { basename } from '../../../lib/path'
import { useI18n } from '../../../lib/i18n'
import { useAppearance } from '../../../lib/appearance'
import {
  CUE_COLORS,
  SECTION_STYLE,
  analyzeTrack,
  decodeWaveform,
  getTrackAnalysis,
  saveTrackAnalysis,
  type CuePoint,
  type TrackAnalysis,
  type TrackSection,
  type TrackSectionKind,
} from '../../../lib/tauri-track-analysis'
import { loadSavedBpmRange, saveBpmRange, type BpmRange } from '../bpm-range'
import { BpmRangeSelector } from './BpmRangeSelector'
import {
  areSectionsAdjacent,
  changeSectionKind,
  deleteSection,
  moveSectionBoundary,
  moveSectionEdge,
  splitSection,
  alignSectionsToGrid,
} from '../wave-sections'
import type { Job } from '../types'
import {
  computeWaveMedians,
  drawTraktorWaveform,
  type WaveMedians,
} from '../wave-colors'

const GRID_BRIGHTNESS_STORAGE_KEY = 'setmix:beat-grid-brightness:v1'

const HOT_CUE_COUNT = 8
const VIEW_H = 176
const OVERVIEW_H = 52
/**
 * 7 ступеней масштаба: 1 — максимальное приближение, 7 — максимальное отдаление.
 */
const ZOOM_LEVELS = 7
const OLD_ZOOM_LEVELS = 12
const ZOOM_OUT_LEVEL = 7
const ZOOM_STEP = 1.6
const DEFAULT_ZOOM_LEVEL = 7
const MIN_ZOOM_WINDOW_MS = 2000
/** Во время проигрывания playhead «ведёт» волну, оставаясь на этой доле окна. */
const FOLLOW_ANCHOR = 0.5

function readGridBrightness(): number {
  try {
    const raw = window.localStorage.getItem(GRID_BRIGHTNESS_STORAGE_KEY)
    const v = raw == null ? NaN : Number(raw)
    if (Number.isFinite(v)) return clamp(Math.round(v), 0, 100)
  } catch {
    /* ignore */
  }
  return 40
}

function fmtTime(ms: number, withTenths = false) {
  const clamped = Math.max(0, ms)
  const totalSec = clamped / 1000
  const m = Math.floor(totalSec / 60)
  const s = Math.floor(totalSec % 60)
  const base = `${m}:${String(s).padStart(2, '0')}`
  return withTenths ? `${base}.${Math.floor((totalSec * 10) % 10)}` : base
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(Math.max(v, lo), hi)
}

function fileExtension(path: string): string {
  const dot = path.lastIndexOf('.')
  if (dot < 0 || dot === path.length - 1) return ''
  return path.slice(dot + 1).toUpperCase()
}

/** Длительности окна на самых близкой и самой дальней ступенях. */
function zoomBounds(totalMs: number) {
  const deepest = Math.max(MIN_ZOOM_WINDOW_MS, totalMs / Math.pow(ZOOM_STEP, OLD_ZOOM_LEVELS - 1))
  const widest = Math.max(deepest, totalMs / Math.pow(ZOOM_STEP, OLD_ZOOM_LEVELS - ZOOM_OUT_LEVEL))
  return { maxIn: Math.min(deepest, totalMs), maxOut: Math.min(widest, totalMs) }
}

function durationForZoomLevel(totalMs: number, level: number) {
  if (!(totalMs > 0)) return 0
  const { maxIn, maxOut } = zoomBounds(totalMs)
  if (!(maxOut > maxIn)) return maxIn
  const lvl = clamp(Math.round(level), 1, ZOOM_LEVELS)
  const t = (lvl - 1) / (ZOOM_LEVELS - 1)
  return maxIn * Math.pow(maxOut / maxIn, t)
}

function zoomLevelForDuration(totalMs: number, durationMs: number) {
  if (!(totalMs > 0) || !(durationMs > 0)) return DEFAULT_ZOOM_LEVEL
  const { maxIn, maxOut } = zoomBounds(totalMs)
  if (!(maxOut > maxIn)) return ZOOM_LEVELS
  const t = Math.log(durationMs / maxIn) / Math.log(maxOut / maxIn)
  return clamp(1 + Math.round(t * (ZOOM_LEVELS - 1)), 1, ZOOM_LEVELS)
}

type BeatGridEditorModalProps = {
  job: Job | null
  open: boolean
  onClose: (handoff?: { timeMs: number; playing: boolean; blobUrl?: string | null }) => void
  volume: number
  onVolumeChange: (value: number) => void
  onToggleMute: () => void
  /**
   * Единая система анализа: когда редактор получил (из кэша или только что
   * посчитал) анализ трека, результат нужно отразить в таблице.
   */
  onAnalysisSynced?: (jobId: string, bpm: number) => void
  initialTimeMs?: number
  initialPlaying?: boolean
  sharedAudioRef?: React.RefObject<HTMLAudioElement | null>
}

export function BeatGridEditorModal({
  job,
  open,
  onClose,
  volume,
  onVolumeChange,
  onToggleMute,
  onAnalysisSynced,
  initialTimeMs = 0,
  initialPlaying = false,
  sharedAudioRef,
}: BeatGridEditorModalProps) {
  const { tr } = useI18n()
  const { waveformTheme, resolvedTheme } = useAppearance()
  const [analysis, setAnalysis] = useState<TrackAnalysis | null>(null)
  const [bins, setBins] = useState<Uint8Array | null>(null)
  /** Медианные уровни полос трека — для цветовой модели волны Traktor. */
  const [medians, setMedians] = useState<WaveMedians>([1, 1, 1])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'loading' | 'analyzing' | null>(null)
  const [reanalyzingDnb, setReanalyzingDnb] = useState(false)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [savedFlash, setSavedFlash] = useState(false)

  const [viewStart, setViewStart] = useState(0)
  const [viewDuration, setViewDuration] = useState(0)
  const [playheadMs, setPlayheadMs] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [selectedSlot, setSelectedSlot] = useState(0)
  const [snapToGrid, setSnapToGrid] = useState(true)
  /** Яркость (контрастность) сетки: 0 — почти не видна, 100 — максимальная. */
  const [gridBrightness, setGridBrightness] = useState<number>(() => readGridBrightness())

  useEffect(() => {
    try {
      window.localStorage.setItem(GRID_BRIGHTNESS_STORAGE_KEY, String(gridBrightness))
    } catch {
      /* ignore */
    }
  }, [gridBrightness])

  const mainWrapRef = useRef<HTMLDivElement | null>(null)
  const mainCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const overviewCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const overviewBaseCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const [mainWidth, setMainWidth] = useState(0)
  const [overviewWidth, setOverviewWidth] = useState(0)

  const audioRef = useRef<HTMLAudioElement | null>(null)
  const localBlobUrlRef = useRef<string | null>(null)
  const handedOffBlobRef = useRef(false)
  const rafRef = useRef<number | null>(null)
  const dragRef = useRef<{ kind: 'grid' | 'main' | 'hot'; slot?: number } | null>(null)
  const overviewDragRef = useRef<{
    mode: 'move' | 'left' | 'right' | 'create'
    grabMs: number
    startX: number
    startStart: number
    startDur: number
    moved: boolean
  } | null>(null)
  const initialFirstBeatRef = useRef<number>(0)
  /** Активное перетаскивание границы между секциями или внешнего края первой/последней секции. */
  const sectionDragRef = useRef<{
    target: { kind: 'between'; index: number } | { kind: 'start' } | { kind: 'end' }
    pointerId: number
  } | null>(null)
  const sectionStripRef = useRef<HTMLDivElement | null>(null)
  const sectionMenuRef = useRef<HTMLDivElement | null>(null)
  const [activeSectionBoundary, setActiveSectionBoundary] = useState<string | null>(null)
  const [structureDialogOpen, setStructureDialogOpen] = useState(false)
  const [keepGridForStructure, setKeepGridForStructure] = useState(true)
  const [tapCount, setTapCount] = useState(0)
  const tapTimesRef = useRef<number[]>([])
  const tapResetTimerRef = useRef<number | null>(null)
  const [structureBpmRange, setStructureBpmRange] = useState<BpmRange>(() => loadSavedBpmRange())
  /** Контекстное меню секции: индекс блока и координаты курсора. */
  const [sectionMenu, setSectionMenu] = useState<{ index: number; x: number; y: number } | null>(null)
  const [sectionKindMenuOpen, setSectionKindMenuOpen] = useState(false)

  const viewStartRef = useRef(0)
  viewStartRef.current = viewStart
  const viewDurationRef = useRef(0)
  viewDurationRef.current = viewDuration
  const playClockRef = useRef({ lastAudioSec: -1, anchorAudioMs: 0, anchorPerfMs: 0 })

  const onAnalysisSyncedRef = useRef(onAnalysisSynced)
  onAnalysisSyncedRef.current = onAnalysisSynced
  const jobRef = useRef(job)
  jobRef.current = job

  const durationMs = analysis?.durationMs ?? 0
  const bpm = analysis?.bpm ?? 120
  const firstBeatMs = analysis?.firstBeatMs ?? 0
  const beatMs = 60000 / Math.max(bpm, 1)
  const bps = analysis?.binsPerSecond ?? 150

  const [bpmDraft, setBpmDraft] = useState(() => String(Number(bpm.toFixed(2))))
  const [firstBeatDraft, setFirstBeatDraft] = useState(() => String(Number(firstBeatMs.toFixed(1))))
  const bpmFocusedRef = useRef(false)
  const firstBeatFocusedRef = useRef(false)

  useEffect(() => {
    if (!bpmFocusedRef.current) {
      setBpmDraft(String(Number(bpm.toFixed(2))))
    }
  }, [bpm])

  useEffect(() => {
    if (!firstBeatFocusedRef.current) {
      setFirstBeatDraft(String(Number(firstBeatMs.toFixed(1))))
    }
  }, [firstBeatMs])

  // ---- загрузка анализа ----
  const openJobId = job?.jobId ?? null
  const openInputPath = job?.inputPath ?? null
  useEffect(() => {
    const currentJob = jobRef.current
    if (!open || !currentJob) return
    let cancelled = false
    setAnalysis(null)
    setBins(null)
    setError(null)
    setDirty(false)
    setSavedFlash(false)
    setPlayheadMs(0)
    setPlaying(false)
    setSelectedSlot(0)
    sectionDragRef.current = null
    setActiveSectionBoundary(null)
    setSectionMenu(null)
    setSectionKindMenuOpen(false)
    setViewStart(0)
    setViewDuration(0)
    viewStartRef.current = 0
    viewDurationRef.current = 0
    playClockRef.current = { lastAudioSec: -1, anchorAudioMs: 0, anchorPerfMs: 0 }
    const load = async () => {
      try {
        setBusy('loading')
        let a = await getTrackAnalysis(currentJob.inputPath)
        if (cancelled) return
        if (!a) {
          setBusy('analyzing')
          const savedRange = loadSavedBpmRange()
          const hint = Number((currentJob.analysisBpm ?? '').trim().replace(',', '.'))
          a = await analyzeTrack(
            currentJob.inputPath,
            Number.isFinite(hint) && hint > 0 ? hint : null,
            false,
            savedRange.min,
            savedRange.max,
            savedRange.profile ?? null,
          )
          if (cancelled) return
        }
        initialFirstBeatRef.current = a.firstBeatMs
        const initialDur = durationForZoomLevel(a.durationMs, DEFAULT_ZOOM_LEVEL)
        const sharedEl = sharedAudioRef?.current ?? null
        const sharedMs =
          sharedEl && Number.isFinite(sharedEl.currentTime) && sharedEl.currentTime > 0
            ? Math.round(sharedEl.currentTime * 1000)
            : 0
        const startPlayhead = sharedMs > 0 ? sharedMs : Math.max(0, initialTimeMs || 0)
        const maxStart = Math.max(0, a.durationMs - initialDur)
        const initialStart = startPlayhead > 0 ? clamp(startPlayhead - initialDur * 0.35, 0, maxStart) : 0
        setAnalysis(a)
        const waveBins = decodeWaveform(a)
        setBins(waveBins)
        setMedians(computeWaveMedians(waveBins))
        setPlayheadMs(clamp(startPlayhead, 0, a.durationMs))
        setViewStart(initialStart)
        setViewDuration(initialDur)
        viewStartRef.current = initialStart
        viewDurationRef.current = initialDur
        if (Number.isFinite(a.bpm) && a.bpm > 0) onAnalysisSyncedRef.current?.(currentJob.jobId, a.bpm)
      } catch (e) {
        if (!cancelled) setError(String(e))
      } finally {
        if (!cancelled) setBusy(null)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [open, openJobId, openInputPath])

  // ---- аудио ----
  useEffect(() => {
    if (!open) return
    const shared = sharedAudioRef?.current ?? null
    if (shared) {
      // Переиспользуем единый <audio> главного плеера — 100% бесшовное переключение без заиканий.
      audioRef.current = shared
      setPlayheadMs(Math.round((shared.currentTime || 0) * 1000))
      setPlaying(!shared.paused)
      const onEnded = () => setPlaying(false)
      const onPlay = () => setPlaying(true)
      const onPause = () => setPlaying(false)
      shared.addEventListener('ended', onEnded)
      shared.addEventListener('play', onPlay)
      shared.addEventListener('pause', onPause)
      return () => {
        shared.removeEventListener('ended', onEnded)
        shared.removeEventListener('play', onPlay)
        shared.removeEventListener('pause', onPause)
        audioRef.current = null
      }
    }

    handedOffBlobRef.current = false
    const assetUrl = convertFileSrc(openInputPath ?? '')
    const audio = new Audio()
    audio.preload = 'auto'
    audio.volume = clamp(volume, 0, 1)
    audioRef.current = audio
    const controller = new AbortController()
    let cancelled = false
    const startMs = Math.max(0, initialTimeMs)
    let appliedInitial = false
    const applyInitial = () => {
      if (appliedInitial) return
      appliedInitial = true
      if (startMs > 0) {
        const targetSec = startMs / 1000
        audio.currentTime = Number.isFinite(audio.duration) && audio.duration > 0
          ? Math.min(targetSec, Math.max(0, audio.duration - 0.1))
          : targetSec
        setPlayheadMs(startMs)
      }
      if (initialPlaying) {
        audio.play().then(() => setPlaying(true)).catch(() => setPlaying(false))
      }
    }
    const onEnded = () => setPlaying(false)
    const onLoadedMetadata = () => applyInitial()
    audio.addEventListener('ended', onEnded)
    audio.addEventListener('loadedmetadata', onLoadedMetadata)

    // Загружаем файл в Blob URL в памяти, чтобы не держать OS-блокировку файла при записи тегов
    // и мгновенно передать готовый буфер главному плееру при закрытии редактора.
    void fetch(assetUrl, { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.blob()
      })
      .then((blob) => {
        if (cancelled) return
        const url = URL.createObjectURL(blob)
        localBlobUrlRef.current = url
        audio.src = url
        if (audio.readyState >= 1) applyInitial()
      })
      .catch((err) => {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) return
        audio.src = assetUrl
        if (audio.readyState >= 1) applyInitial()
      })

    return () => {
      cancelled = true
      controller.abort()
      audio.removeEventListener('ended', onEnded)
      audio.removeEventListener('loadedmetadata', onLoadedMetadata)
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
      audioRef.current = null
      if (localBlobUrlRef.current && !handedOffBlobRef.current) {
        URL.revokeObjectURL(localBlobUrlRef.current)
      }
      localBlobUrlRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, openInputPath, sharedAudioRef])

  // ---- громкость: общий ползунок с плеером ----
  useEffect(() => {
    const audio = audioRef.current
    if (audio) audio.volume = clamp(volume, 0, 1)
  }, [volume, open, job])

  // ---- размеры канвасов ----
  useLayoutEffect(() => {
    if (!open || !analysis) return
    const measure = () => {
      const w = Math.floor(mainCanvasRef.current?.clientWidth ?? 0)
      if (w > 0) setMainWidth((prev) => (prev === w ? prev : w))
      const ow = Math.floor(overviewCanvasRef.current?.clientWidth ?? 0)
      if (ow > 0) setOverviewWidth((prev) => (prev === ow ? prev : ow))
    }
    measure()
    const wrap = mainWrapRef.current
    if (!wrap) return
    const ro = new ResizeObserver(measure)
    ro.observe(wrap)
    return () => ro.disconnect()
  }, [open, analysis, busy])

  // ---- проигрывание + плавное слежение окна (60fps интерполяция аудио-часов) ----
  useEffect(() => {
    if (!playing) return
    const audio = audioRef.current
    let last = performance.now()
    playClockRef.current.lastAudioSec = -1

    const tick = (now: number) => {
      const dt = Math.max(0, Math.min(50, now - last))
      last = now

      let smoothMs: number
      if (audio && !audio.paused && Number.isFinite(audio.currentTime)) {
        const curSec = audio.currentTime
        const clock = playClockRef.current
        if (Math.abs(curSec - clock.lastAudioSec) > 1e-4) {
          clock.lastAudioSec = curSec
          clock.anchorAudioMs = curSec * 1000
          clock.anchorPerfMs = now
        }
        const extrapolated = clock.anchorAudioMs + Math.min(260, Math.max(0, now - clock.anchorPerfMs))
        smoothMs = clamp(extrapolated, 0, durationMs > 0 ? durationMs : extrapolated)
      } else {
        const clock = playClockRef.current
        const baseMs = clock.lastAudioSec >= 0 ? clock.anchorAudioMs + (now - clock.anchorPerfMs) : playheadMs + dt
        smoothMs = clamp(baseMs, 0, durationMs > 0 ? durationMs : baseMs)
      }

      setPlayheadMs(smoothMs)

      const vd = viewDurationRef.current
      if (!overviewDragRef.current && vd > 0 && durationMs > 0) {
        const maxStart = Math.max(0, durationMs - vd)
        const target = clamp(smoothMs - vd * FOLLOW_ANCHOR, 0, maxStart)
        const cur = viewStartRef.current
        const delta = target - cur
        if (Math.abs(delta) > 0.1) {
          const alpha = 1 - Math.exp(-dt * 0.018)
          const next = clamp(cur + delta * alpha, 0, maxStart)
          viewStartRef.current = next
          setViewStart(next)
        }
      }

      rafRef.current = requestAnimationFrame(tick)
    }

    rafRef.current = requestAnimationFrame(tick)
    return () => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, durationMs])

  const seek = useCallback((ms: number) => {
    const t = clamp(ms, 0, durationMs || ms)
    setPlayheadMs(t)
    playClockRef.current = {
      lastAudioSec: -1,
      anchorAudioMs: t,
      anchorPerfMs: performance.now(),
    }
    const audio = audioRef.current
    if (audio) {
      try {
        audio.currentTime = t / 1000
      } catch {
        /* ignore */
      }
    }
    if (viewDuration > 0 && durationMs > 0) {
      setViewStart((cur) => {
        if (t >= cur && t <= cur + viewDuration) return cur
        const next = clamp(t - viewDuration * FOLLOW_ANCHOR, 0, Math.max(0, durationMs - viewDuration))
        viewStartRef.current = next
        return next
      })
    }
  }, [durationMs, viewDuration])

  const togglePlay = useCallback(() => {
    const next = !playing
    const audio = audioRef.current
    if (next) {
      const from = playheadMs >= durationMs ? 0 : playheadMs
      setPlayheadMs(from)
      playClockRef.current = {
        lastAudioSec: -1,
        anchorAudioMs: from,
        anchorPerfMs: performance.now(),
      }
      if (audio) {
        try {
          audio.currentTime = from / 1000
        } catch {
          /* ignore */
        }
        void audio.play().catch(() => {
          /* без звука всё равно двигаем playhead */
        })
      }
    } else {
      audio?.pause()
    }
    setPlaying(next)
  }, [playing, playheadMs, durationMs])

  // ---- редактирование ----
  const mutate = useCallback((fn: (a: TrackAnalysis) => TrackAnalysis) => {
    setAnalysis((prev) => {
      if (!prev) return prev
      const next = fn(prev)
      if (next === prev) return prev
      setDirty(true)
      setSavedFlash(false)
      return next
    })
  }, [])

  const snap = useCallback((ms: number) => {
    if (!snapToGrid) return ms
    const k = Math.round((ms - firstBeatMs) / beatMs)
    return clamp(firstBeatMs + k * beatMs, 0, durationMs)
  }, [snapToGrid, firstBeatMs, beatMs, durationMs])

  const updateGrid = useCallback((a: TrackAnalysis, nextBpm: number, nextFirstBeatMs: number): TrackAnalysis => {
    const sections = alignSectionsToGrid(
      a.sections ?? [],
      a.firstBeatMs,
      nextFirstBeatMs,
      nextBpm,
      a.durationMs,
    )
    return { ...a, bpm: nextBpm, firstBeatMs: nextFirstBeatMs, sections }
  }, [])

  const setBpmValue = useCallback((value: number) => {
    if (!Number.isFinite(value)) return
    const next = clamp(Math.round(value * 100) / 100, 20, 500)
    mutate((a) => updateGrid(a, next, a.firstBeatMs))
  }, [mutate, updateGrid])

  const handleTapBpm = useCallback(() => {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const prev = tapTimesRef.current
    const last = prev[prev.length - 1]
    const nextTaps = last != null && now - last <= 2500 ? [...prev.slice(-7), now] : [now]
    tapTimesRef.current = nextTaps
    setTapCount(nextTaps.length)
    if (tapResetTimerRef.current != null) {
      window.clearTimeout(tapResetTimerRef.current)
    }
    tapResetTimerRef.current = window.setTimeout(() => {
      tapTimesRef.current = []
      setTapCount(0)
      tapResetTimerRef.current = null
    }, 2500)
    if (nextTaps.length >= 2) {
      const avgMs = (nextTaps[nextTaps.length - 1]! - nextTaps[0]!) / (nextTaps.length - 1)
      if (avgMs > 0) {
        const tappedBpm = 60_000 / avgMs
        if (Number.isFinite(tappedBpm) && tappedBpm >= 20 && tappedBpm <= 500) {
          setBpmValue(tappedBpm)
        }
      }
    }
  }, [setBpmValue])

  useEffect(() => {
    return () => {
      if (tapResetTimerRef.current != null) {
        window.clearTimeout(tapResetTimerRef.current)
      }
    }
  }, [])

  const commitBpmDraft = useCallback(() => {
    const raw = bpmDraft.trim().replace(',', '.')
    const parsed = raw === '' ? NaN : Number(raw)
    if (Number.isFinite(parsed)) {
      const clamped = clamp(Math.round(parsed * 100) / 100, 20, 500)
      mutate((a) => updateGrid(a, clamped, a.firstBeatMs))
      setBpmDraft(String(Number(clamped.toFixed(2))))
    } else {
      setBpmDraft(String(Number(bpm.toFixed(2))))
    }
  }, [bpm, bpmDraft, mutate, updateGrid])

  const commitFirstBeatDraft = useCallback(() => {
    const raw = firstBeatDraft.trim().replace(',', '.')
    const parsed = raw === '' ? NaN : Number(raw)
    if (Number.isFinite(parsed)) {
      const rounded = Math.round(parsed * 10) / 10
      mutate((a) => updateGrid(a, a.bpm, rounded))
      setFirstBeatDraft(String(Number(rounded.toFixed(1))))
    } else {
      setFirstBeatDraft(String(Number(firstBeatMs.toFixed(1))))
    }
  }, [firstBeatDraft, firstBeatMs, mutate, updateGrid])

  const nudgeFirstBeat = useCallback((delta: number) => {
    mutate((a) => updateGrid(a, a.bpm, a.firstBeatMs + delta))
  }, [mutate, updateGrid])

  const setFirstBeatFromPlayhead = useCallback(() => {
    mutate((a) => updateGrid(a, a.bpm, playheadMs))
  }, [mutate, playheadMs, updateGrid])

  const setMainCueAtPlayhead = useCallback(() => {
    mutate((a) => ({ ...a, mainCueMs: clamp(playheadMs, 0, a.durationMs) }))
  }, [mutate, playheadMs])

  const setHotCueAtPlayhead = useCallback((slot: number) => {
    mutate((a) => {
      const pos = clamp(snap(playheadMs), 0, a.durationMs)
      const hot = [...a.hotCues]
      while (hot.length < HOT_CUE_COUNT) hot.push(null)
      hot[slot] = { positionMs: pos, label: '', color: CUE_COLORS[slot % CUE_COLORS.length] }
      return { ...a, hotCues: hot }
    })
  }, [mutate, playheadMs, snap])

  const clearHotCue = useCallback((slot: number) => {
    mutate((a) => {
      const hot = [...a.hotCues]
      if (!hot[slot]) return a
      hot[slot] = null
      return { ...a, hotCues: hot }
    })
  }, [mutate])

  const clearMainCue = useCallback(() => {
    mutate((a) => (a.mainCueMs == null ? a : { ...a, mainCueMs: null }))
  }, [mutate])

  const handleSave = useCallback(async () => {
    if (!analysis || saving) return
    try {
      setSaving(true)
      setError(null)
      const saved = await saveTrackAnalysis({ ...analysis, manualEdited: true })
      setAnalysis(saved)
      setDirty(false)
      setSavedFlash(true)
      window.setTimeout(() => setSavedFlash(false), 1800)
    } catch (e) {
      setError(String(e))
    } finally {
      setSaving(false)
    }
  }, [analysis, saving])

  const requestClose = useCallback(() => {
    if (saving) return
    if (dirty && !window.confirm(tr('Есть несохранённые изменения сетки. Закрыть без сохранения?', 'There are unsaved grid changes. Close without saving?'))) return
    if (sharedAudioRef?.current) {
      onClose()
      return
    }
    const audio = audioRef.current
    const canHandoffBlob = Boolean(audio && audio.currentTime > 0 && localBlobUrlRef.current)
    if (canHandoffBlob) handedOffBlobRef.current = true
    const handoff = audio && audio.currentTime > 0
      ? {
          timeMs: Math.round(audio.currentTime * 1000),
          playing: !audio.paused,
          blobUrl: localBlobUrlRef.current,
        }
      : undefined
    onClose(handoff)
  }, [dirty, saving, onClose, tr])

  // ---- клавиатура ----
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      if (sectionMenuRef.current) return
      if (e.code === 'Space') {
        e.preventDefault()
        togglePlay()
      } else if (e.key === 'Escape') {
        requestClose()
      } else if (e.key >= '1' && e.key <= '8') {
        setSelectedSlot(Number(e.key) - 1)
      } else if (e.key === 'q' || e.key === 'Q' || e.key === 'й' || e.key === 'Й') {
        setMainCueAtPlayhead()
      } else if (e.key === 'w' || e.key === 'W' || e.key === 'ц' || e.key === 'Ц') {
        setHotCueAtPlayhead(selectedSlot)
      } else if (e.key === 't' || e.key === 'T' || e.key === 'е' || e.key === 'Е') {
        e.preventDefault()
        handleTapBpm()
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        seek(playheadMs - (e.shiftKey ? beatMs * 4 : beatMs))
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        seek(playheadMs + (e.shiftKey ? beatMs * 4 : beatMs))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, togglePlay, requestClose, setMainCueAtPlayhead, setHotCueAtPlayhead, selectedSlot, seek, playheadMs, beatMs])

  // ---- отрисовка основной волны (Traktor Spectrum, компактная высота 150px) ----
  useEffect(() => {
    const canvas = mainCanvasRef.current
    if (!canvas || !analysis || !bins) return
    const dpr = window.devicePixelRatio || 1
    const W = mainWidth
    const H = VIEW_H
    if (!(W > 0) || !(H > 0)) return
    const isLight = resolvedTheme === 'light'
    const gridRgb = isLight ? '15,23,42' : '255,255,255'
    if (!(viewDuration > 0) || !(durationMs > 0)) {
      const blank = canvas.getContext('2d')
      if (blank) {
        canvas.width = Math.max(1, Math.floor(W * dpr))
        canvas.height = Math.max(1, Math.floor(H * dpr))
        blank.setTransform(dpr, 0, 0, dpr, 0, 0)
        blank.fillStyle = isLight ? '#f4f7fb' : '#06080c'
        blank.fillRect(0, 0, W, H)
      }
      return
    }
    canvas.width = Math.floor(W * dpr)
    canvas.height = Math.floor(H * dpr)
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, W, H)

    // фон деки
    ctx.fillStyle = isLight ? '#f4f7fb' : '#06080c'
    ctx.fillRect(0, 0, W, H)

    const brightness = 0.2 + (clamp(gridBrightness, 0, 100) / 100) * 2.2

    const top = 22
    const bottom = 18
    const centerY = (top + H - bottom) / 2
    const halfH = (H - top - bottom) / 2
    const vd = Math.max(viewDuration, 1)
    const xOf = (ms: number) => ((ms - viewStart) / vd) * W

    // многослойная волна Traktor Spectrum
    const startBinFloat = (viewStart / 1000) * bps
    const endBinFloat = ((viewStart + vd) / 1000) * bps
    drawTraktorWaveform(ctx, bins, medians, W, centerY, halfH, startBinFloat, endBinFloat, 'detail', waveformTheme, resolvedTheme)

    // Тонкая верхняя линия структуры в стиле Djay Pro 6 (2px по всей длине секции)
    const sections = analysis.sections ?? []
    const sectionAtBar = (barIdx: number): TrackSection | null => {
      for (const sec of sections) {
        if (barIdx >= sec.startBar && barIdx < sec.startBar + sec.bars) return sec
      }
      return null
    }
    const sectionLabelRects: Array<{ x0: number; x1: number }> = []
    for (const sec of sections) {
      const sx0 = Math.max(0, xOf(sec.startMs))
      const sx1 = Math.min(W, xOf(sec.endMs))
      if (sx1 <= sx0) continue
      const st = SECTION_STYLE[sec.kind] ?? SECTION_STYLE.groove
      ctx.fillStyle = st.color
      ctx.fillRect(sx0, 0, Math.max(1, sx1 - sx0), 2)

      // Деликатная вертикальная линия границы секции (на старте секции)
      const boundaryX = xOf(sec.startMs)
      if (boundaryX > 0 && boundaryX < W) {
        const hex = st.color
        const r = parseInt(hex.slice(1, 3), 16)
        const g = parseInt(hex.slice(3, 5), 16)
        const b = parseInt(hex.slice(5, 7), 16)
        ctx.strokeStyle = `rgba(${r},${g},${b},${isLight ? '0.65' : '0.55'})`
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(Math.round(boundaryX) + 0.5, 2)
        ctx.lineTo(Math.round(boundaryX) + 0.5, H - bottom)
        ctx.stroke()
      }
    }

    // тонкая осевая линия
    ctx.strokeStyle = `rgba(${gridRgb},${Math.min(0.45, 0.08 * brightness).toFixed(3)})`
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(0, centerY + 0.5)
    ctx.lineTo(W, centerY + 0.5)
    ctx.stroke()

    // сетка бит в стиле Djay Pro 6: цветные засечки сверху + номера тактов внутри секции + пилюля названия на такте 1
    const period = 60000 / Math.max(bpm, 1)
    const spacingPx = (period / vd) * W
    const kStart = Math.ceil((viewStart - firstBeatMs) / period)
    const kEnd = Math.floor((viewStart + vd - firstBeatMs) / period)
    const brAlpha = (base: number) => Math.min(1, base * brightness)

    // Сначала рисуем пилюли названий секций на такте 1, запоминая их горизонтальные зоны,
    // чтобы не рисовать поверх них цифры соседних тактов (например «2»).
    for (const sec of sections) {
      const x1 = xOf(sec.startMs)
      if (x1 < -120 || x1 > W + 10) continue
      const st = SECTION_STYLE[sec.kind] ?? SECTION_STYLE.groove
      const hex = st.color
      const r = parseInt(hex.slice(1, 3), 16)
      const g = parseInt(hex.slice(3, 5), 16)
      const b = parseInt(hex.slice(5, 7), 16)
      const isActive = playheadMs >= sec.startMs && playheadMs < sec.endMs
      const label = tr(st.labelRu, st.labelEn)
      ctx.font = '600 10px ui-sans-serif, system-ui, sans-serif'
      const tw = ctx.measureText(label).width
      const pillX = x1 + 14
      const pillW = tw + 10
      const pillY = 6
      const pillH = 13
      if (pillX + pillW < 0 || pillX > W) continue
      if (xOf(sec.endMs) - x1 < pillW + 18) continue

      ctx.fillStyle = isActive
        ? `rgba(${r},${g},${b},${isLight ? '0.32' : '0.44'})`
        : `rgba(${r},${g},${b},${isLight ? '0.18' : '0.28'})`
      ctx.strokeStyle = `rgba(${r},${g},${b},${isActive ? '0.9' : isLight ? '0.55' : '0.65'})`
      ctx.lineWidth = 1
      ctx.beginPath()
      if (ctx.roundRect) ctx.roundRect(pillX, pillY, pillW, pillH, 3.5)
      else ctx.rect(pillX, pillY, pillW, pillH)
      ctx.fill()
      ctx.stroke()

      ctx.fillStyle = isLight ? '#0f172a' : isActive ? '#ffffff' : hex
      ctx.textBaseline = 'middle'
      ctx.fillText(label, pillX + 5, pillY + pillH / 2 + 0.5)
      ctx.textBaseline = 'alphabetic'
      sectionLabelRects.push({ x0: pillX - 2, x1: pillX + pillW + 4 })
    }

    ctx.font = '10px ui-monospace, monospace'
    for (let k = kStart; k <= kEnd; k++) {
      const t = firstBeatMs + k * period
      if (t < 0 || t > durationMs + 0.01) continue
      const x = Math.round(xOf(t)) + 0.5
      const isBar = ((k % 4) + 4) % 4 === 0
      if (!isBar && spacingPx < 4) continue
      ctx.strokeStyle = isBar
        ? `rgba(${gridRgb},${brAlpha(0.72).toFixed(3)})`
        : `rgba(${gridRgb},${brAlpha(0.24).toFixed(3)})`
      ctx.lineWidth = isBar ? 1.15 : 1
      ctx.beginPath()
      ctx.moveTo(x, top)
      ctx.lineTo(x, H - bottom)
      ctx.stroke()

      if (isBar) {
        const barIdx = Math.floor(k / 4)
        const sec = sectionAtBar(barIdx)
        const tickColor = sec ? (SECTION_STYLE[sec.kind] ?? SECTION_STYLE.groove).color : null

        // Вертикальная засечка такта от верхней цветной линии
        if (tickColor) {
          ctx.strokeStyle = tickColor
          ctx.lineWidth = 1
          ctx.beginPath()
          ctx.moveTo(x, 2)
          ctx.lineTo(x, 8)
          ctx.stroke()
        }

        // Номер такта внутри текущей секции (1..N) — как в Djay Pro 6
        const displayBar = sec ? barIdx - sec.startBar + 1 : barIdx + 1
        if (spacingPx * 4 >= 26) {
          const textX = x + 4
          const labelW = ctx.measureText(String(displayBar)).width
          const overlapsPill = sectionLabelRects.some(
            (rect) => textX + labelW > rect.x0 && textX < rect.x1,
          )
          if (!overlapsPill) {
            ctx.fillStyle = `rgba(${gridRgb},${brAlpha(displayBar === 1 ? 0.92 : 0.68).toFixed(3)})`
            ctx.fillText(String(displayBar), textX, 16)
          }
        }
      } else if (spacingPx >= 12) {
        ctx.fillStyle = `rgba(${gridRgb},${brAlpha(0.32).toFixed(3)})`
        ctx.fillRect(x - 0.5, H - bottom + 1, 1, 3)
      }
    }

    // первый бит
    {
      const x = xOf(firstBeatMs)
      if (x >= -20 && x <= W + 20) {
        ctx.fillStyle = '#facc15'
        ctx.beginPath()
        ctx.moveTo(x, top - 1)
        ctx.lineTo(x - 5, top - 9)
        ctx.lineTo(x + 5, top - 9)
        ctx.closePath()
        ctx.fill()
        ctx.font = 'bold 9px ui-monospace, monospace'
        ctx.fillText('1', x + 7, top - 3)
      }
    }

    // основной cue
    const mainCue = analysis.mainCueMs
    if (mainCue != null) {
      const x = Math.round(xOf(mainCue)) + 0.5
      const cueMainColor = isLight ? '#0f172a' : '#f8fafc'
      ctx.strokeStyle = cueMainColor
      ctx.lineWidth = 2
      ctx.beginPath()
      ctx.moveTo(x, top - 10)
      ctx.lineTo(x, H - bottom)
      ctx.stroke()
      ctx.fillStyle = cueMainColor
      ctx.beginPath()
      ctx.moveTo(x, top - 10)
      ctx.lineTo(x + 9, top - 10)
      ctx.lineTo(x + 9, top + 12)
      ctx.lineTo(x, top + 2)
      ctx.closePath()
      ctx.fill()
      ctx.fillStyle = isLight ? '#ffffff' : '#0b0d10'
      ctx.font = 'bold 9px ui-sans-serif, sans-serif'
      ctx.fillText('M', x + 1.5, top + 6)
    }

    // hot cues
    analysis.hotCues.forEach((cue, slot) => {
      if (!cue) return
      const x = Math.round(xOf(cue.positionMs)) + 0.5
      const color = cue.color || CUE_COLORS[slot % CUE_COLORS.length]!
      ctx.strokeStyle = color
      ctx.lineWidth = slot === selectedSlot ? 2.2 : 1.5
      ctx.beginPath()
      ctx.moveTo(x, top)
      ctx.lineTo(x, H - bottom)
      ctx.stroke()
      const w = 15
      const y = top + 6
      ctx.fillStyle = color
      ctx.fillRect(x, y, w, 14)
      ctx.fillStyle = '#06080a'
      ctx.font = 'bold 10px ui-monospace, monospace'
      ctx.fillText(String(slot + 1), x + 4, y + 10.5)
      if (cue.label) {
        ctx.fillStyle = color
        ctx.font = '10px ui-sans-serif, sans-serif'
        ctx.fillText(cue.label, x + w + 4, y + 10.5)
      }
    })

    // playhead в стиле Traktor (яркий оранжево-красный)
    {
      const x = xOf(playheadMs)
      if (x >= -2 && x <= W + 2) {
        ctx.strokeStyle = 'rgba(255, 87, 34, 0.35)'
        ctx.lineWidth = 4
        ctx.beginPath()
        ctx.moveTo(x, top - 6)
        ctx.lineTo(x, H - bottom)
        ctx.stroke()

        ctx.strokeStyle = '#ff5722'
        ctx.lineWidth = 1.75
        ctx.beginPath()
        ctx.moveTo(x, top - 8)
        ctx.lineTo(x, H - bottom)
        ctx.stroke()

        ctx.fillStyle = '#ff5722'
        ctx.beginPath()
        ctx.moveTo(x - 5, top - 13)
        ctx.lineTo(x + 5, top - 13)
        ctx.lineTo(x, top - 5)
        ctx.closePath()
        ctx.fill()
      }
    }

    // линейка времени под волной
    ctx.fillStyle = isLight ? 'rgba(15,23,42,0.58)' : 'rgba(255,255,255,0.42)'
    ctx.font = '10px ui-monospace, monospace'
    const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200]
    const step = steps.find((s) => (s * 1000 / vd) * W >= 80) ?? 1800
    const stepMs = step * 1000
    const tStart = Math.ceil(viewStart / stepMs) * stepMs
    for (let t = tStart; t <= viewStart + vd; t += stepMs) {
      const x = xOf(t)
      ctx.fillRect(Math.round(x), H - bottom - 1, 1, 4)
      ctx.fillText(fmtTime(t), x + 4, H - 5)
    }
  }, [analysis, bins, medians, mainWidth, viewStart, viewDuration, playheadMs, selectedSlot, bpm, firstBeatMs, beatMs, bps, durationMs, gridBrightness, waveformTheme, resolvedTheme, tr])

  /** 1 — максимальное приближение, ZOOM_LEVELS — максимальное отдаление. */
  const zoomLevel = useMemo(
    () => zoomLevelForDuration(durationMs, viewDuration),
    [durationMs, viewDuration],
  )

  // ---- кэш статичной overview-волны в offscreen canvas ----
  useEffect(() => {
    if (!bins || !(overviewWidth > 0) || !(durationMs > 0)) {
      overviewBaseCanvasRef.current = null
      return
    }
    const dpr = window.devicePixelRatio || 1
    const W = overviewWidth
    const H = OVERVIEW_H
    const off = document.createElement('canvas')
    off.width = Math.floor(W * dpr)
    off.height = Math.floor(H * dpr)
    const ctx = off.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = resolvedTheme === 'light' ? '#f4f7fb' : '#06080d'
    ctx.fillRect(0, 0, W, H)
    const totalBins = Math.floor(bins.length / 3)
    drawTraktorWaveform(ctx, bins, medians, W, H / 2, H / 2 - 5, 0, totalBins, 'overview', waveformTheme, resolvedTheme)
    overviewBaseCanvasRef.current = off
  }, [bins, medians, overviewWidth, durationMs, waveformTheme, resolvedTheme])

  // ---- быстрая 60fps отрисовка оверлея overview ----
  useEffect(() => {
    const canvas = overviewCanvasRef.current
    if (!canvas || !analysis || !bins) return
    const dpr = window.devicePixelRatio || 1
    const W = overviewWidth
    const H = OVERVIEW_H
    if (!(W > 0) || !(durationMs > 0)) return
    canvas.width = Math.floor(W * dpr)
    canvas.height = Math.floor(H * dpr)
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    const isLight = resolvedTheme === 'light'
    const base = overviewBaseCanvasRef.current
    if (base) {
      ctx.drawImage(base, 0, 0, W, H)
    } else {
      ctx.fillStyle = isLight ? '#f4f7fb' : '#06080d'
      ctx.fillRect(0, 0, W, H)
    }

    const totalMs = Math.max(durationMs, 1)
    const px = (playheadMs / totalMs) * W

    // затемнение уже проигранной части
    if (px > 0) {
      ctx.fillStyle = isLight ? 'rgba(15,23,42,0.10)' : 'rgba(0,0,0,0.42)'
      ctx.fillRect(0, 0, Math.min(W, px), H)
    }

    // маркеры cue
    analysis.hotCues.forEach((cue, slot) => {
      if (!cue) return
      const x = (cue.positionMs / totalMs) * W
      ctx.fillStyle = cue.color || CUE_COLORS[slot % CUE_COLORS.length]!
      ctx.fillRect(x, 2, 2, H - 4)
    })
    if (analysis.mainCueMs != null) {
      const x = (analysis.mainCueMs / totalMs) * W
      ctx.fillStyle = isLight ? '#0f172a' : '#f8fafc'
      ctx.fillRect(x, 2, 2, H - 4)
    }

    // плавная субпиксельная рамка окна просмотра
    const x0 = (viewStart / totalMs) * W
    const x1 = ((viewStart + viewDuration) / totalMs) * W
    const frameW = Math.max(3, x1 - x0)
    ctx.fillStyle = isLight ? 'rgba(15,23,42,0.08)' : 'rgba(255,255,255,0.08)'
    ctx.fillRect(x0, 0, frameW, H)
    ctx.strokeStyle = isLight ? 'rgba(15,23,42,0.78)' : 'rgba(255,255,255,0.88)'
    ctx.lineWidth = 1.5
    ctx.strokeRect(x0 + 0.75, 0.75, Math.max(1.5, frameW - 1.5), H - 1.5)
    // ручки по краям окна
    ctx.fillStyle = isLight ? 'rgba(15,23,42,0.85)' : 'rgba(255,255,255,0.9)'
    ctx.fillRect(x0, H / 2 - 7, 2.5, 14)
    ctx.fillRect(x0 + frameW - 2.5, H / 2 - 7, 2.5, 14)

    // playhead в стиле Traktor (оранжево-красный)
    ctx.strokeStyle = '#ff5722'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(px, 0)
    ctx.lineTo(px, H)
    ctx.stroke()
  }, [analysis, bins, medians, overviewWidth, viewStart, viewDuration, playheadMs, durationMs, resolvedTheme])

  // ---- взаимодействие с основной волной ----
  const timeAtClientX = useCallback((clientX: number, canvas: HTMLCanvasElement) => {
    const rect = canvas.getBoundingClientRect()
    const rel = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1)
    return viewStart + rel * viewDuration
  }, [viewStart, viewDuration])

  const hitTestCue = useCallback((clientX: number, canvas: HTMLCanvasElement): { kind: 'main' | 'hot'; slot?: number } | null => {
    if (!analysis) return null
    const rect = canvas.getBoundingClientRect()
    const x = clientX - rect.left
    const xOf = (ms: number) => ((ms - viewStart) / Math.max(1, viewDuration)) * rect.width
    let best: { kind: 'main' | 'hot'; slot?: number; dist: number } | null = null
    if (analysis.mainCueMs != null) {
      const d = Math.abs(xOf(analysis.mainCueMs) - x)
      if (d <= 7) best = { kind: 'main', dist: d }
    }
    analysis.hotCues.forEach((cue, slot) => {
      if (!cue) return
      const d = Math.abs(xOf(cue.positionMs) - x)
      if (d <= 7 && (!best || d < best.dist)) best = { kind: 'hot', slot, dist: d }
    })
    return best ? { kind: best.kind, slot: best.slot } : null
  }, [analysis, viewStart, viewDuration])

  // ---- смещение границы между соседними секциями или внешнего края первой/последней секции ----
  const moveSectionToClientX = useCallback(
    (
      target: { kind: 'between'; index: number } | { kind: 'start' } | { kind: 'end' },
      clientX: number,
    ) => {
      const strip = sectionStripRef.current
      const rect = strip?.getBoundingClientRect()
      if (!strip || !rect || !(rect.width > 0) || !(durationMs > 0)) return
      const targetMs = clamp(((clientX - rect.left) / rect.width) * durationMs, 0, durationMs)
      const opts = { firstBeatMs, barMs: beatMs * 4, durationMs, snapToBar: snapToGrid }
      mutate((a) => {
        const sections = a.sections ?? []
        const next =
          target.kind === 'between'
            ? moveSectionBoundary(sections, target.index, targetMs, opts)
            : moveSectionEdge(sections, target.kind, targetMs, opts)
        if (!next) return a
        return next === sections ? a : { ...a, sections: next }
      })
    },
    [durationMs, firstBeatMs, beatMs, snapToGrid, mutate],
  )

  const onSectionBoundaryPointerDown = useCallback(
    (
      target: { kind: 'between'; index: number } | { kind: 'start' } | { kind: 'end' },
      e: ReactPointerEvent<HTMLDivElement>,
    ) => {
      if (e.button !== 0 || !analysis || !(durationMs > 0)) return
      e.preventDefault()
      e.stopPropagation()
      e.currentTarget.setPointerCapture(e.pointerId)
      sectionDragRef.current = { target, pointerId: e.pointerId }
      setActiveSectionBoundary(target.kind === 'between' ? `between-${target.index}` : target.kind)
    },
    [analysis, durationMs],
  )

  const onSectionBoundaryPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = sectionDragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    moveSectionToClientX(drag.target, e.clientX)
  }, [moveSectionToClientX])

  const endSectionBoundaryDrag = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = sectionDragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    sectionDragRef.current = null
    setActiveSectionBoundary(null)
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      /* ignore */
    }
  }, [])

  // ---- контекстное меню секции: изменить тип / удалить ----
  const closeSectionMenu = useCallback(() => {
    setSectionMenu(null)
    setSectionKindMenuOpen(false)
  }, [])

  const onSectionContextMenu = useCallback((index: number, e: ReactMouseEvent<HTMLButtonElement>) => {
    e.preventDefault()
    e.stopPropagation()
    const MENU_W = 212
    const MENU_H = 112
    const x = Math.min(e.clientX, Math.max(8, window.innerWidth - MENU_W - 8))
    const y = Math.min(e.clientY, Math.max(8, window.innerHeight - MENU_H - 8))
    setSectionKindMenuOpen(false)
    setSectionMenu({ index, x, y })
  }, [])

  const changeSectionKindAt = useCallback((index: number, kind: TrackSectionKind) => {
    mutate((a) => {
      const sections = a.sections ?? []
      const next = changeSectionKind(sections, index, kind)
      return next === sections ? a : { ...a, sections: next }
    })
    closeSectionMenu()
  }, [mutate, closeSectionMenu])

  const deleteSectionAt = useCallback((index: number) => {
    mutate((a) => {
      const sections = a.sections ?? []
      const next = deleteSection(sections, index)
      return next === sections ? a : { ...a, sections: next }
    })
    closeSectionMenu()
  }, [mutate, closeSectionMenu])

  const splitSectionAt = useCallback((index: number, atMs: number) => {
    mutate((a) => {
      const sections = a.sections ?? []
      const next = splitSection(sections, index, atMs, {
        firstBeatMs,
        barMs: beatMs * 4,
        durationMs,
        snapToBar: snapToGrid,
      })
      return next ? { ...a, sections: next } : a
    })
    closeSectionMenu()
  }, [mutate, closeSectionMenu, firstBeatMs, beatMs, durationMs, snapToGrid])

  useEffect(() => {
    if (!sectionMenu) return
    const onMouseDown = (e: MouseEvent) => {
      if (sectionMenuRef.current?.contains(e.target as Node)) return
      closeSectionMenu()
    }
    const onScroll = (e: Event) => {
      if (sectionMenuRef.current?.contains(e.target as Node)) return
      closeSectionMenu()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        closeSectionMenu()
      }
    }
    window.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('blur', closeSectionMenu)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('blur', closeSectionMenu)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [sectionMenu, closeSectionMenu])

  const onMainPointerDown = useCallback((e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!analysis) return
    const canvas = e.currentTarget
    canvas.setPointerCapture(e.pointerId)
    const hit = hitTestCue(e.clientX, canvas)
    if (hit) {
      dragRef.current = hit
      if (hit.kind === 'hot' && hit.slot != null) setSelectedSlot(hit.slot)
      const t = timeAtClientX(e.clientX, canvas)
      const cuePos = hit.kind === 'main' ? analysis.mainCueMs : analysis.hotCues[hit.slot ?? 0]?.positionMs
      if (cuePos != null && Math.abs(t - cuePos) > 2) seek(cuePos)
      return
    }
    dragRef.current = null
    seek(timeAtClientX(e.clientX, canvas))
  }, [analysis, hitTestCue, timeAtClientX, seek])

  const onMainPointerMove = useCallback((e: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    if (!drag) return
    const t = timeAtClientX(e.clientX, e.currentTarget)
    if (drag.kind === 'main') {
      mutate((a) => ({ ...a, mainCueMs: clamp(t, 0, a.durationMs) }))
    } else if (drag.kind === 'hot' && drag.slot != null) {
      const slot = drag.slot
      mutate((a) => {
        const hot = [...a.hotCues]
        const cur = hot[slot]
        if (!cur) return a
        hot[slot] = { ...cur, positionMs: clamp(snap(t), 0, a.durationMs) }
        return { ...a, hotCues: hot }
      })
    }
  }, [timeAtClientX, mutate, snap])

  const onMainPointerUp = useCallback((e: ReactPointerEvent<HTMLCanvasElement>) => {
    dragRef.current = null
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      /* ignore */
    }
  }, [])

  const zoomToLevel = useCallback((level: number, anchorMs?: number) => {
    if (!(durationMs > 0)) return
    const nextLevel = clamp(Math.round(level), 1, ZOOM_LEVELS)
    const nextDur = durationForZoomLevel(durationMs, nextLevel)
    const anchor = anchorMs != null ? clamp(anchorMs, 0, durationMs) : playheadMs
    const rel = viewDuration > 0 ? clamp((anchor - viewStart) / viewDuration, 0, 1) : 0.5
    const nextStart = clamp(anchor - rel * nextDur, 0, Math.max(0, durationMs - nextDur))
    viewDurationRef.current = nextDur
    viewStartRef.current = nextStart
    setViewDuration(nextDur)
    setViewStart(nextStart)
  }, [durationMs, viewStart, viewDuration, playheadMs])

  const onMainWheel = useCallback((e: ReactWheelEvent<HTMLCanvasElement>) => {
    if (!durationMs) return
    if (!e.ctrlKey && Math.abs(e.deltaY) < 1) return
    e.preventDefault()
    const rect = e.currentTarget.getBoundingClientRect()
    const rel = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1)
    const anchor = viewStart + rel * viewDuration
    zoomToLevel(zoomLevel + (e.deltaY > 0 ? 1 : -1), anchor)
  }, [durationMs, viewStart, viewDuration, zoomLevel, zoomToLevel])

  // ---- взаимодействие с overview: разграничение перетаскивания рамки и установки курсора ----
  const onOverviewPointerDown = useCallback((e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!durationMs || overviewWidth <= 0 || viewDuration <= 0) return
    const rect = e.currentTarget.getBoundingClientRect()
    const w = Math.max(1, rect.width)
    const x = e.clientX - rect.left
    const x0 = (viewStart / durationMs) * w
    const x1 = ((viewStart + viewDuration) / durationMs) * w
    const EDGE = 8
    let mode: 'move' | 'left' | 'right' | 'create' = 'move'
    if (Math.abs(x - x0) <= EDGE) mode = 'left'
    else if (Math.abs(x - x1) <= EDGE) mode = 'right'
    else if (x < x0 || x > x1) mode = 'create'
    let startStart = viewStart
    const clickMs = clamp(x / w, 0, 1) * durationMs
    if (mode === 'create') {
      startStart = clamp(clickMs - viewDuration / 2, 0, Math.max(0, durationMs - viewDuration))
      viewStartRef.current = startStart
      setViewStart(startStart)
    }
    overviewDragRef.current = {
      mode,
      grabMs: clickMs,
      startX: e.clientX,
      startStart,
      startDur: viewDuration,
      moved: false,
    }
    e.currentTarget.setPointerCapture(e.pointerId)
  }, [durationMs, overviewWidth, viewStart, viewDuration])

  const onOverviewPointerMove = useCallback((e: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = overviewDragRef.current
    const canvas = e.currentTarget
    const rect = canvas.getBoundingClientRect()
    const w = Math.max(1, rect.width)
    if (!drag) {
      if (!durationMs || viewDuration <= 0) {
        canvas.style.cursor = 'pointer'
        return
      }
      const x = e.clientX - rect.left
      const x0 = (viewStart / durationMs) * w
      const x1 = ((viewStart + viewDuration) / durationMs) * w
      const EDGE = 8
      if (Math.abs(x - x0) <= EDGE || Math.abs(x - x1) <= EDGE) canvas.style.cursor = 'ew-resize'
      else if (x >= x0 && x <= x1) canvas.style.cursor = 'grab'
      else canvas.style.cursor = 'pointer'
      return
    }
    if (!durationMs) return
    if (!drag.moved && Math.abs(e.clientX - drag.startX) >= 3) {
      drag.moved = true
    }
    if (drag.mode === 'move' || drag.mode === 'create') {
      canvas.style.cursor = 'grabbing'
    } else {
      canvas.style.cursor = 'ew-resize'
    }
    const maxStart = Math.max(0, durationMs - viewDuration)
    const deltaMs = ((e.clientX - drag.startX) / w) * durationMs
    if (drag.mode === 'move' || drag.mode === 'create') {
      const nextStart = clamp(drag.startStart + deltaMs, 0, maxStart)
      viewStartRef.current = nextStart
      setViewStart(nextStart)
    } else if (drag.mode === 'left') {
      const end = drag.startStart + drag.startDur
      const nextStart = clamp(drag.startStart + deltaMs, 0, end - 100)
      const nextDur = Math.max(100, end - nextStart)
      viewStartRef.current = nextStart
      viewDurationRef.current = nextDur
      setViewStart(nextStart)
      setViewDuration(nextDur)
    } else {
      const nextDur = clamp(drag.startDur + deltaMs, 100, durationMs - drag.startStart)
      viewStartRef.current = drag.startStart
      viewDurationRef.current = nextDur
      setViewStart(drag.startStart)
      setViewDuration(nextDur)
    }
  }, [durationMs, viewStart, viewDuration])

  const onOverviewPointerUp = useCallback((e: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = overviewDragRef.current
    overviewDragRef.current = null
    // Устанавливаем курсор проигрывания только при обычном клике (без перетаскивания рамки или её границ).
    if (drag && !drag.moved && drag.mode !== 'left' && drag.mode !== 'right') {
      seek(drag.grabMs)
    }
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      /* ignore */
    }
  }, [seek])

  const zoomBy = useCallback((delta: number) => {
    if (!durationMs) return
    const center = viewStart + viewDuration / 2
    zoomToLevel(zoomLevel + delta, center)
  }, [durationMs, viewStart, viewDuration, zoomLevel, zoomToLevel])

  const resetZoom = useCallback(() => {
    if (!durationMs) return
    viewDurationRef.current = durationMs
    viewStartRef.current = 0
    setViewDuration(durationMs)
    setViewStart(0)
  }, [durationMs])

  const applyAutoCues = useCallback(() => {
    if (!analysis) return
    const sections = analysis.sections ?? []
    if (sections.length === 0) return
    const hasManual = analysis.hotCues.some(Boolean)
    if (
      hasManual &&
      !window.confirm(
        tr(
          'Заменить существующие Hot Cue на автоматически найденные секции?',
          'Replace existing Hot Cues with automatically detected sections?',
        ),
      )
    ) {
      return
    }
    const priority = (s: TrackSection) => {
      if (s.kind === 'intro') return 0
      if (s.kind === 'drop') return 1
      if (s.kind === 'breakdown') return 2
      if (s.kind === 'buildup') return 3
      if (s.kind === 'groove') return 4
      if (s.kind === 'outro') return 5
      return 6
    }
    const picked = [...sections]
      .sort((a, b) => priority(a) - priority(b) || a.startMs - b.startMs)
      .slice(0, HOT_CUE_COUNT)
      .sort((a, b) => a.startMs - b.startMs)

    mutate((a) => {
      const hot: (CuePoint | null)[] = Array.from({ length: HOT_CUE_COUNT }, () => null)
      picked.forEach((sec, idx) => {
        const st = SECTION_STYLE[sec.kind] ?? SECTION_STYLE.groove
        hot[idx] = {
          positionMs: clamp(sec.startMs, 0, a.durationMs),
          label: tr(st.labelRu, st.labelEn),
          color: st.color,
        }
      })
      return { ...a, hotCues: hot }
    })
  }, [analysis, mutate, tr])

  const runStructureAnalysisWithRange = useCallback((range: BpmRange, keepGrid: boolean) => {
    if (!job || !analysis || reanalyzingDnb) return
    setStructureDialogOpen(false)
    setReanalyzingDnb(true)
    setError(null)
    void (async () => {
      try {
        const prevCues = analysis.hotCues
        const prevMainCue = analysis.mainCueMs
        const nextRaw = await analyzeTrack(
          job.inputPath,
          keepGrid ? analysis.bpm : null,
          true,
          keepGrid ? null : range.min,
          keepGrid ? null : range.max,
          keepGrid ? null : (range.profile ?? null),
          keepGrid ? analysis.bpm : null,
          keepGrid ? analysis.firstBeatMs : null,
        )
        const merged: TrackAnalysis = {
          ...nextRaw,
          bpm: keepGrid ? analysis.bpm : nextRaw.bpm,
          firstBeatMs: keepGrid ? analysis.firstBeatMs : nextRaw.firstBeatMs,
          mainCueMs: prevMainCue,
          hotCues: prevCues?.some(Boolean) ? prevCues : nextRaw.hotCues,
          manualEdited: keepGrid ? analysis.manualEdited : false,
        }
        if (!keepGrid) {
          initialFirstBeatRef.current = merged.firstBeatMs
        }
        setAnalysis(merged)
        const waveBins = decodeWaveform(merged)
        setBins(waveBins)
        setMedians(computeWaveMedians(waveBins))
        setDirty(true)
        if (Number.isFinite(merged.bpm) && merged.bpm > 0) {
          onAnalysisSyncedRef.current?.(job.jobId, merged.bpm)
        }
      } catch (e) {
        setError(String(e))
      } finally {
        setReanalyzingDnb(false)
      }
    })()
  }, [job, analysis, reanalyzingDnb])

  const redetectStructure = useCallback(() => {
    if (!job || !analysis || reanalyzingDnb) return
    setKeepGridForStructure(true)
    setStructureBpmRange(loadSavedBpmRange())
    setStructureDialogOpen(true)
  }, [job, analysis, reanalyzingDnb])

  const hotCues: (CuePoint | null)[] = useMemo(() => {
    const arr = analysis?.hotCues ?? []
    return Array.from({ length: HOT_CUE_COUNT }, (_, i) => arr[i] ?? null)
  }, [analysis])

  if (!open || !job) return null

  const displayName = [job.artist, job.title].filter(Boolean).join(' — ') || basename(job.inputPath)
  const selectedCue = hotCues[selectedSlot] ?? null
  const firstBeatDelta = analysis ? analysis.firstBeatMs - initialFirstBeatRef.current : 0
  const ext = fileExtension(job.inputPath)
  const beatIndex = Math.max(0, Math.floor((playheadMs - firstBeatMs) / Math.max(beatMs, 1)))
  const currentBar = Math.floor(beatIndex / 4) + 1
  const currentBeatInBar = (beatIndex % 4) + 1

  const menuSection =
    sectionMenu && analysis ? (analysis.sections ?? [])[sectionMenu.index] ?? null : null

  return (
    <div
      className="fixed inset-0 z-[110] flex items-center justify-center bg-black/75 p-4 backdrop-blur-md sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={tr('Редактор сетки', 'Beat grid editor')}
      onMouseDown={requestClose}
    >
      <div
        className="setmix-pop-in flex max-h-[calc(100vh-40px)] w-[min(1380px,96vw)] flex-col overflow-hidden rounded-2xl border border-white/[0.12] bg-[#080b11] text-[#e5e7eb] shadow-[0_28px_84px_rgba(0,0,0,0.82)]"
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* Заголовок студии */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] bg-[#0d111a] px-4 py-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-sky-400/25 bg-gradient-to-br from-sky-500/20 to-indigo-500/15 text-sky-300 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]">
              <AudioWaveform className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-semibold tracking-tight text-white">{displayName}</span>
                {analysis ? (
                  <span className="rounded-md border border-white/10 bg-white/[0.05] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-sky-300 tabular-nums">
                    {bpm.toFixed(2)} BPM
                  </span>
                ) : null}
                {job.analysisCamelotKey ? (
                  <span className="rounded-md border border-indigo-400/30 bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-indigo-200">
                    {job.analysisCamelotKey}
                  </span>
                ) : null}
                {durationMs > 0 ? (
                  <span className="rounded-md border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[11px] text-white/65 tabular-nums">
                    {fmtTime(durationMs)}
                  </span>
                ) : null}
                {ext ? (
                  <span className="rounded-md border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] font-medium text-white/50">
                    {ext}
                  </span>
                ) : null}
              </div>
              <div className="truncate text-[11px] text-white/40">{job.inputPath}</div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {savedFlash ? (
              <span className="rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-300">
                {tr('Сохранено', 'Saved')}
              </span>
            ) : null}
            {dirty ? (
              <span className="rounded-full border border-amber-400/30 bg-amber-500/15 px-2.5 py-1 text-[11px] font-medium text-amber-300">
                {tr('Есть изменения', 'Unsaved changes')}
              </span>
            ) : null}
            {analysis ? (
              <button
                type="button"
                disabled={reanalyzingDnb || saving}
                onClick={redetectStructure}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.04] px-2.5 text-xs font-medium text-white/80 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
                title={tr('Пересчитать структуру трека (Intro / Break / Build / Drop / Outro)', 'Re-detect track structure (Intro / Break / Build / Drop / Outro)')}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {tr('Анализ структуры', 'Analyze structure')}
              </button>
            ) : null}
            <button
              type="button"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.04] px-2.5 text-xs font-medium text-white/80 transition hover:bg-white/10 hover:text-white"
              onClick={requestClose}
            >
              <X className="h-3.5 w-3.5" />
              {tr('Закрыть', 'Close')}
            </button>
            <Button
              size="sm"
              className={
                dirty
                  ? 'h-8 bg-gradient-to-r from-sky-500 to-indigo-500 px-3 text-xs font-semibold text-white shadow-[0_0_16px_rgba(56,189,248,0.28)] hover:from-sky-400 hover:to-indigo-400'
                  : 'h-8 border border-white/15 bg-white/[0.06] px-3 text-xs font-medium text-white/80 hover:bg-white/12 hover:text-white'
              }
              onClick={() => void handleSave()}
              disabled={saving || !analysis || busy !== null}
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? tr('Сохранение…', 'Saving…') : tr('Сохранить', 'Save')}
            </Button>
          </div>
        </header>

        {/* Тело */}
        <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3">
          {error ? (
            <div className="mb-3 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
              {error}
            </div>
          ) : null}

          {busy ? (
            <div className="flex h-[320px] flex-col items-center justify-center gap-3 rounded-xl border border-white/[0.08] bg-[#06080c] text-white/70">
              <LoaderCircle className="h-7 w-7 animate-spin text-sky-400" />
              <div className="text-sm">{busy === 'analyzing' ? tr('Анализ трека: биты и волна…', 'Analyzing track: beats and waveform…') : tr('Загрузка анализа…', 'Loading analysis…')}</div>
            </div>
          ) : analysis && bins ? (
            <div className="flex flex-col gap-3">
              {/* Аппаратный блок волн */}
              <div
                ref={mainWrapRef}
                className="relative select-none overflow-hidden rounded-xl border border-white/[0.08] bg-[#06080c] shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]"
              >
                <canvas
                  ref={mainCanvasRef}
                  className="block w-full cursor-crosshair touch-none"
                  style={{ height: VIEW_H }}
                  onPointerDown={onMainPointerDown}
                  onPointerMove={onMainPointerMove}
                  onPointerUp={onMainPointerUp}
                  onWheel={onMainWheel}
                />
                <div className="h-px w-full bg-white/[0.08]" />
                <canvas
                  ref={overviewCanvasRef}
                  className="block w-full cursor-pointer touch-none"
                  style={{ height: OVERVIEW_H }}
                  onPointerDown={onOverviewPointerDown}
                  onPointerMove={onOverviewPointerMove}
                  onPointerUp={onOverviewPointerUp}
                />
                {/* Полоска структуры 1:1 под overview-волной (в стиле Djay Pro 6) */}
                {(analysis.sections ?? []).length > 0 && durationMs > 0 ? (
                  <div ref={sectionStripRef} className="relative h-7 w-full bg-[#06080d] px-0 py-[3px]">
                    {(analysis.sections ?? []).map((sec, i) => {
                      const st = SECTION_STYLE[sec.kind] ?? SECTION_STYLE.groove
                      const leftPct = clamp((sec.startMs / durationMs) * 100, 0, 100)
                      const widthPct = clamp(((sec.endMs - sec.startMs) / durationMs) * 100, 0.5, 100 - leftPct)
                      const pillPx = overviewWidth > 0 ? (widthPct / 100) * overviewWidth : widthPct * 9
                      const isActive = playheadMs >= sec.startMs && playheadMs < sec.endMs
                      const hex = st.color
                      const r = parseInt(hex.slice(1, 3), 16)
                      const g = parseInt(hex.slice(3, 5), 16)
                      const b = parseInt(hex.slice(5, 7), 16)
                      const isLight = resolvedTheme === 'light'
                      const fullLabel = tr(st.labelRu, st.labelEn)
                      const shortLabel = tr(st.shortRu, st.shortEn)
                      const label =
                        pillPx >= 78
                          ? `${fullLabel} · ${sec.bars}`
                          : pillPx >= 46
                            ? fullLabel
                            : pillPx >= 32
                              ? shortLabel
                              : pillPx >= 16
                                ? String(sec.bars)
                                : ''
                      return (
                        <button
                          key={`${sec.kind}-${sec.startBar}-${i}`}
                          type="button"
                          onClick={() => seek(sec.startMs)}
                          onContextMenu={(e) => onSectionContextMenu(i, e)}
                          style={{
                            left: `${leftPct}%`,
                            width: `${widthPct}%`,
                          }}
                          className="group absolute bottom-[3px] top-[3px] px-[1px] focus:outline-none"
                          title={`${fullLabel} · ${fmtTime(sec.startMs)}–${fmtTime(sec.endMs)} · ${sec.bars} ${tr('тактов', 'bars')} · ${tr('ПКМ — изменить или удалить', 'right-click to change or delete')}`}
                        >
                          <span
                            className="flex h-full w-full items-center justify-center overflow-hidden rounded-[5px] px-1 text-[11px] leading-none transition-all group-hover:brightness-125"
                            style={{
                              backgroundColor: isActive
                                ? `rgba(${r},${g},${b},${isLight ? 0.85 : 0.62})`
                                : `rgba(${r},${g},${b},${isLight ? 0.16 : 0.22})`,
                              color: isActive ? '#ffffff' : isLight ? '#1e293b' : hex,
                              fontWeight: isActive ? 600 : 500,
                            }}
                          >
                            <span className="truncate">{label}</span>
                          </span>
                        </button>
                      )
                    })}
                    {/* Ручка левого края первой секции (Интро) */}
                    {(() => {
                      const first = analysis.sections![0]
                      if (!first) return null
                      const startPct = clamp((first.startMs / durationMs) * 100, 0, 100)
                      const active = activeSectionBoundary === 'start'
                      const st = SECTION_STYLE[first.kind] ?? SECTION_STYLE.groove
                      return (
                        <div
                          key="boundary-start"
                          role="separator"
                          aria-orientation="vertical"
                          aria-label={tr('Начало первой секции', 'Start of first section')}
                          title={`${tr('Потяни, чтобы сместить начало', 'Drag to move start')}: ${tr(st.labelRu, st.labelEn)}`}
                          data-section-boundary="start"
                          onPointerDown={(e) => onSectionBoundaryPointerDown({ kind: 'start' }, e)}
                          onPointerMove={onSectionBoundaryPointerMove}
                          onPointerUp={endSectionBoundaryDrag}
                          onPointerCancel={endSectionBoundaryDrag}
                          style={{ left: `${startPct}%` }}
                          className={`group absolute bottom-0 top-0 z-10 flex w-3 cursor-col-resize touch-none items-stretch justify-center ${
                            startPct < 1 ? 'translate-x-0' : '-translate-x-1/2'
                          }`}
                        >
                          <span
                            className={`my-[3px] w-[2px] rounded-full transition-colors ${
                              active
                                ? 'bg-white shadow-[0_0_6px_rgba(255,255,255,0.85)]'
                                : 'bg-white/35 group-hover:bg-white group-hover:shadow-[0_0_5px_rgba(255,255,255,0.6)]'
                            }`}
                          />
                        </div>
                      )
                    })()}
                    {/* Ручки смещения границ между соседними секциями: тянешь — одна растёт, другая сжимается */}
                    {(analysis.sections ?? []).slice(0, -1).map((sec, i) => {
                      const next = analysis.sections![i + 1]!
                      // Ручка есть только у вплотную примыкающих секций: после удаления блока остаётся разрыв.
                      if (!areSectionsAdjacent(sec, next)) return null
                      const boundaryMs = sec.endMs
                      const boundaryPct = clamp((boundaryMs / durationMs) * 100, 0, 100)
                      const active = activeSectionBoundary === `between-${i}`
                      const leftSt = SECTION_STYLE[sec.kind] ?? SECTION_STYLE.groove
                      const rightSt = SECTION_STYLE[next.kind] ?? SECTION_STYLE.groove
                      return (
                        <div
                          key={`boundary-${i}-${sec.kind}-${next.kind}`}
                          role="separator"
                          aria-orientation="vertical"
                          aria-label={`${tr('Граница секций', 'Section boundary')} ${tr(leftSt.labelRu, leftSt.labelEn)} / ${tr(rightSt.labelRu, rightSt.labelEn)}`}
                          title={`${tr('Потяни, чтобы сместить границу', 'Drag to move boundary')}: ${tr(leftSt.labelRu, leftSt.labelEn)} ↔ ${tr(rightSt.labelRu, rightSt.labelEn)}`}
                          data-section-boundary={i}
                          onPointerDown={(e) => onSectionBoundaryPointerDown({ kind: 'between', index: i }, e)}
                          onPointerMove={onSectionBoundaryPointerMove}
                          onPointerUp={endSectionBoundaryDrag}
                          onPointerCancel={endSectionBoundaryDrag}
                          style={{ left: `${boundaryPct}%` }}
                          className="group absolute bottom-0 top-0 z-10 flex w-3 -translate-x-1/2 cursor-col-resize touch-none items-stretch justify-center"
                        >
                          <span
                            className={`my-[3px] w-[2px] rounded-full transition-colors ${
                              active
                                ? 'bg-white shadow-[0_0_6px_rgba(255,255,255,0.85)]'
                                : 'bg-white/35 group-hover:bg-white group-hover:shadow-[0_0_5px_rgba(255,255,255,0.6)]'
                            }`}
                          />
                        </div>
                      )
                    })}
                    {/* Ручка правого края последней секции (Аутро) */}
                    {(() => {
                      const list = analysis.sections ?? []
                      const last = list[list.length - 1]
                      if (!last) return null
                      const endPct = clamp((last.endMs / durationMs) * 100, 0, 100)
                      const active = activeSectionBoundary === 'end'
                      const st = SECTION_STYLE[last.kind] ?? SECTION_STYLE.groove
                      return (
                        <div
                          key="boundary-end"
                          role="separator"
                          aria-orientation="vertical"
                          aria-label={tr('Конец последней секции', 'End of last section')}
                          title={`${tr('Потяни, чтобы сместить конец', 'Drag to move end')}: ${tr(st.labelRu, st.labelEn)}`}
                          data-section-boundary="end"
                          onPointerDown={(e) => onSectionBoundaryPointerDown({ kind: 'end' }, e)}
                          onPointerMove={onSectionBoundaryPointerMove}
                          onPointerUp={endSectionBoundaryDrag}
                          onPointerCancel={endSectionBoundaryDrag}
                          style={{ left: `${endPct}%` }}
                          className={`group absolute bottom-0 top-0 z-10 flex w-3 cursor-col-resize touch-none items-stretch justify-center ${
                            endPct > 99 ? '-translate-x-full' : '-translate-x-1/2'
                          }`}
                        >
                          <span
                            className={`my-[3px] w-[2px] rounded-full transition-colors ${
                              active
                                ? 'bg-white shadow-[0_0_6px_rgba(255,255,255,0.85)]'
                                : 'bg-white/35 group-hover:bg-white group-hover:shadow-[0_0_5px_rgba(255,255,255,0.6)]'
                            }`}
                          />
                        </div>
                      )
                    })()}
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2 border-t border-white/[0.08] bg-[#0b0f17] px-2.5 py-1.5">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-white/45">
                      {tr('Структура трека', 'Track structure')}
                    </span>
                    <button
                      type="button"
                      disabled={reanalyzingDnb || saving}
                      onClick={redetectStructure}
                      className="inline-flex items-center gap-1.5 rounded-md border border-indigo-400/30 bg-indigo-500/12 px-2 py-0.5 text-[10px] font-medium text-indigo-200 transition hover:bg-indigo-500/20 disabled:opacity-40"
                    >
                      <Sparkles className="h-3 w-3" />
                      {reanalyzingDnb ? tr('Анализ…', 'Analyzing…') : tr('Определить структуру', 'Detect structure')}
                    </button>
                  </div>
                )}
              </div>

              {/* Панель транспорта и инструментов */}
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.08] bg-[#101520]/90 px-2.5 py-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]">
                <button
                  type="button"
                  onClick={togglePlay}
                  className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition ${
                    playing
                      ? 'bg-[#ff5722] text-white shadow-[0_0_14px_rgba(255,87,34,0.35)] hover:bg-[#ff6d3d]'
                      : 'bg-sky-500 text-slate-950 shadow-[0_0_14px_rgba(14,165,233,0.28)] hover:bg-sky-400'
                  }`}
                >
                  {playing ? <Pause className="h-3.5 w-3.5 fill-current" /> : <Play className="h-3.5 w-3.5 fill-current" />}
                  {playing ? tr('Пауза', 'Pause') : tr('Играть', 'Play')}
                </button>

                {/* LED-индикатор времени и такта */}
                <div className="flex items-center gap-2 rounded-lg border border-white/[0.08] bg-black/45 px-2.5 py-1 font-mono tabular-nums">
                  <span className="inline-block w-[6.8ch] text-sm font-semibold text-white">
                    {fmtTime(playheadMs, true)}
                  </span>
                  <span className="text-[11px] text-white/35">/ {fmtTime(durationMs)}</span>
                  <span className="h-3.5 w-px bg-white/10" />
                  <span className="text-[11px] text-orange-300/90" title={tr('Текущий такт и доля', 'Current bar and beat')}>
                    BAR {currentBar}.{currentBeatInBar}
                  </span>
                </div>

                {/* Сегментированный зум */}
                <div className="flex items-center overflow-hidden rounded-lg border border-white/[0.08] bg-black/30">
                  <button
                    type="button"
                    onClick={() => zoomBy(1)}
                    disabled={zoomLevel >= ZOOM_LEVELS}
                    title={tr('Отдалить на одну ступень', 'Zoom out one step')}
                    className="grid h-8 w-8 place-items-center text-white/75 transition hover:bg-white/10 hover:text-white disabled:opacity-35"
                  >
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                  <span
                    className="min-w-[3.2rem] border-x border-white/[0.06] px-2 text-center font-mono text-[11px] text-white/70 tabular-nums"
                    title={tr('Уровень масштаба: 1 — максимальное приближение, 7 — максимальное отдаление', 'Zoom level: 1 — closest, 7 — farthest')}
                  >
                    {zoomLevel} / {ZOOM_LEVELS}
                  </span>
                  <button
                    type="button"
                    onClick={() => zoomBy(-1)}
                    disabled={zoomLevel <= 1}
                    title={tr('Приблизить на одну ступень', 'Zoom in one step')}
                    className="grid h-8 w-8 place-items-center text-white/75 transition hover:bg-white/10 hover:text-white disabled:opacity-35"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={resetZoom}
                    className="h-8 border-l border-white/[0.06] px-2.5 text-[11px] font-medium text-white/75 transition hover:bg-white/10 hover:text-white"
                  >
                    {tr('Весь трек', 'Whole track')}
                  </button>
                </div>

                {/* Snap pill toggle */}
                <button
                  type="button"
                  onClick={() => setSnapToGrid((v) => !v)}
                  className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition ${
                    snapToGrid
                      ? 'border-sky-400/40 bg-sky-500/15 text-sky-200'
                      : 'border-white/[0.08] bg-black/25 text-white/55 hover:bg-white/[0.06] hover:text-white/80'
                  }`}
                  title={tr('Привязка cue к ближайшей доле сетки', 'Snap cue to the nearest beat on the grid')}
                >
                  <Magnet className="h-3.5 w-3.5" />
                  Snap
                </button>

                {/* Яркость сетки */}
                <div
                  className="flex items-center gap-2 rounded-lg border border-white/[0.08] bg-black/25 px-2.5 py-1.5"
                  title={tr('Яркость (контрастность) сетки бит', 'Beat grid brightness (contrast)')}
                >
                  <Grid3x3 className="h-3.5 w-3.5 text-amber-300/80" />
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={gridBrightness}
                    onChange={(e) => setGridBrightness(Number(e.target.value))}
                    aria-label={tr('Яркость сетки', 'Grid brightness')}
                    className="no-window-drag h-1 w-[5rem] cursor-pointer appearance-none rounded-full bg-white/15 [&::-webkit-slider-thumb]:h-3 [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:cursor-pointer [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-amber-300"
                  />
                  <span className="w-7 text-right font-mono text-[10px] text-white/55 tabular-nums">
                    {gridBrightness}%
                  </span>
                </div>

                {/* Громкость справа */}
                <div
                  className="ml-auto flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-black/25 px-2 py-1"
                  title={tr('Громкость прослушивания', 'Preview volume')}
                >
                  <button
                    type="button"
                    className="grid h-6 w-6 place-items-center rounded text-white/70 transition hover:bg-white/10 hover:text-white"
                    onClick={onToggleMute}
                    aria-label={volume <= 0 ? tr('Включить звук', 'Unmute') : tr('Выключить звук', 'Mute')}
                  >
                    {volume <= 0 ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={volume}
                    onChange={(e) => onVolumeChange(Number(e.target.value))}
                    aria-label={tr('Громкость', 'Volume')}
                    className="no-window-drag h-1 w-[5.5rem] cursor-pointer appearance-none rounded-full bg-white/15 [&::-webkit-slider-thumb]:h-3 [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:cursor-pointer [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-sky-400"
                  />
                  <span className="w-8 text-right font-mono text-[10px] text-white/55 tabular-nums">
                    {Math.round(volume * 100)}%
                  </span>
                </div>
              </div>

              {/* Студийная панель управления (2 колонки) */}
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                {/* Карточка Beat Grid */}
                <section className="rounded-xl border border-white/[0.08] bg-[#101520]/70 p-3.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]">
                  <div className="mb-3 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Grid3x3 className="h-4 w-4 text-sky-400" />
                      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-white/75">
                        Beat Grid
                      </h3>
                    </div>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 text-[11px] text-white/45 transition hover:text-white/85"
                        onClick={() => mutate((a) => updateGrid(a, a.bpm, initialFirstBeatRef.current))}
                      >
                        <RotateCcw className="h-3 w-3" />
                        {tr('Сбросить 1-й бит', 'Reset 1st beat')}
                      </button>
                    </div>
                  </div>

                  {/* BPM */}
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-2 text-xs text-white/60">
                      <span className="w-14 font-medium">BPM</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={bpmDraft}
                        className="h-8 w-24 rounded-lg border border-white/12 bg-black/45 px-2.5 text-right font-mono text-sm font-semibold text-white outline-none transition focus:border-sky-400"
                        onFocus={() => {
                          bpmFocusedRef.current = true
                        }}
                        onChange={(e) => setBpmDraft(e.target.value)}
                        onBlur={() => {
                          bpmFocusedRef.current = false
                          commitBpmDraft()
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.currentTarget.blur()
                          } else if (e.key === 'Escape') {
                            setBpmDraft(String(Number(bpm.toFixed(2))))
                            bpmFocusedRef.current = false
                            e.currentTarget.blur()
                          }
                        }}
                      />
                    </label>
                    <div className="flex items-center overflow-hidden rounded-lg border border-white/[0.12] bg-white/[0.03]">
                      <button
                        type="button"
                        onClick={() => setBpmValue(bpm - 0.01)}
                        className="h-8 px-2.5 font-mono text-xs text-white/80 transition hover:bg-white/10"
                      >
                        −0.01
                      </button>
                      <button
                        type="button"
                        onClick={() => setBpmValue(bpm + 0.01)}
                        className="h-8 border-l border-white/[0.08] px-2.5 font-mono text-xs text-white/80 transition hover:bg-white/10"
                      >
                        +0.01
                      </button>
                      <button
                        type="button"
                        onClick={() => setBpmValue(bpm / 2)}
                        className="h-8 border-l border-white/[0.08] px-2.5 font-mono text-xs text-sky-300 transition hover:bg-white/10"
                      >
                        ÷2
                      </button>
                      <button
                        type="button"
                        onClick={() => setBpmValue(bpm * 2)}
                        className="h-8 border-l border-white/[0.08] px-2.5 font-mono text-xs text-sky-300 transition hover:bg-white/10"
                      >
                        ×2
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={handleTapBpm}
                      title={tr('Нажимайте в такт музыке (или клавиша T), чтобы задать BPM', 'Tap along with the beat (or press T) to set BPM')}
                      className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-medium transition active:scale-95 ${
                        tapCount > 0
                          ? 'border-sky-400/60 bg-sky-500/20 text-sky-100 shadow-[0_0_12px_rgba(56,189,248,0.28)]'
                          : 'border-sky-400/30 bg-sky-500/12 text-sky-200 hover:bg-sky-500/20'
                      }`}
                    >
                      <span>{tr('Настучать', 'Tap')}</span>
                      {tapCount > 0 ? (
                        <span className="rounded bg-sky-400/25 px-1 font-mono text-[10px] tabular-nums">
                          {tapCount}
                        </span>
                      ) : null}
                    </button>
                  </div>

                  {/* 1-й бит */}
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-2 text-xs text-white/60">
                      <span className="w-14 font-medium">{tr('1-й бит', '1st beat')}</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={firstBeatDraft}
                        className="h-8 w-24 rounded-lg border border-white/12 bg-black/45 px-2.5 text-right font-mono text-sm font-semibold text-white outline-none transition focus:border-sky-400"
                        onFocus={() => {
                          firstBeatFocusedRef.current = true
                        }}
                        onChange={(e) => setFirstBeatDraft(e.target.value)}
                        onBlur={() => {
                          firstBeatFocusedRef.current = false
                          commitFirstBeatDraft()
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.currentTarget.blur()
                          } else if (e.key === 'Escape') {
                            setFirstBeatDraft(String(Number(firstBeatMs.toFixed(1))))
                            firstBeatFocusedRef.current = false
                            e.currentTarget.blur()
                          }
                        }}
                      />
                    </label>
                    <div className="flex items-center overflow-hidden rounded-lg border border-white/[0.12] bg-white/[0.03]">
                      <button
                        type="button"
                        onClick={() => nudgeFirstBeat(-10)}
                        className="h-8 px-2 font-mono text-[11px] text-white/80 transition hover:bg-white/10"
                      >
                        {tr('−10 мс', '−10 ms')}
                      </button>
                      <button
                        type="button"
                        onClick={() => nudgeFirstBeat(10)}
                        className="h-8 border-l border-white/[0.08] px-2 font-mono text-[11px] text-white/80 transition hover:bg-white/10"
                      >
                        {tr('+10 мс', '+10 ms')}
                      </button>
                      <button
                        type="button"
                        onClick={() => nudgeFirstBeat(-beatMs)}
                        className="h-8 border-l border-white/[0.08] px-2 font-mono text-[11px] text-white/80 transition hover:bg-white/10"
                      >
                        {tr('−1 бит', '−1 beat')}
                      </button>
                      <button
                        type="button"
                        onClick={() => nudgeFirstBeat(beatMs)}
                        className="h-8 border-l border-white/[0.08] px-2 font-mono text-[11px] text-white/80 transition hover:bg-white/10"
                      >
                        {tr('+1 бит', '+1 beat')}
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={setFirstBeatFromPlayhead}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-amber-400/30 bg-amber-500/12 px-2.5 text-[11px] font-medium text-amber-200 transition hover:bg-amber-500/20"
                    >
                      <Crosshair className="h-3.5 w-3.5" />
                      {tr('По playhead', 'At playhead')}
                    </button>
                  </div>

                  {/* Телеметрия */}
                  <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-2.5">
                    <span className="rounded-md border border-white/[0.07] bg-black/35 px-2 py-1 font-mono text-[11px] text-white/60 tabular-nums">
                      {tr('Период:', 'Interval:')} <span className="text-white/90">{beatMs.toFixed(2)} {tr('мс', 'ms')}</span>
                    </span>
                    <span className="rounded-md border border-white/[0.07] bg-black/35 px-2 py-1 font-mono text-[11px] text-white/60 tabular-nums">
                      {tr('Смещение:', 'Offset:')}{' '}
                      <span className={Math.abs(firstBeatDelta) > 0.1 ? 'text-amber-300' : 'text-white/90'}>
                        {Math.abs(firstBeatDelta) >= 0.5 && beatMs > 0
                          ? `${firstBeatDelta >= 0 ? '+' : ''}${(firstBeatDelta / beatMs).toFixed(2)} ${tr('бит', 'beat')} (${firstBeatDelta >= 0 ? '+' : ''}${firstBeatDelta.toFixed(1)} ${tr('мс', 'ms')})`
                          : `${firstBeatDelta >= 0 ? '+' : ''}${firstBeatDelta.toFixed(1)} ${tr('мс', 'ms')}`}
                      </span>
                    </span>
                  </div>
                </section>

                {/* Карточка Cue Points */}
                <section className="rounded-xl border border-white/[0.08] bg-[#101520]/70 p-3.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]">
                  <div className="mb-3 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="h-2.5 w-2.5 rounded-sm bg-[#ff5722] shadow-[0_0_8px_rgba(255,87,34,0.7)]" />
                      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-white/75">
                        Hot Cue & Main Cue
                      </h3>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {(analysis.sections ?? []).length > 0 ? (
                        <button
                          type="button"
                          onClick={applyAutoCues}
                          className="inline-flex h-7 items-center gap-1 rounded-md border border-indigo-400/35 bg-indigo-500/15 px-2 text-[11px] font-medium text-indigo-200 transition hover:bg-indigo-500/25"
                          title={tr('Расставить Hot Cue по найденным секциям трека', 'Place Hot Cues from detected track sections')}
                        >
                          <Sparkles className="h-3 w-3" />
                          {tr('Авто-Cue', 'Auto-Cue')}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => setHotCueAtPlayhead(selectedSlot)}
                        className="h-7 rounded-md border border-sky-400/30 bg-sky-500/12 px-2.5 text-[11px] font-medium text-sky-200 transition hover:bg-sky-500/20"
                      >
                        {tr(`Поставить Cue ${selectedSlot + 1}`, `Set Cue ${selectedSlot + 1}`)}
                      </button>
                      <button
                        type="button"
                        disabled={!selectedCue}
                        onClick={() => clearHotCue(selectedSlot)}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2 text-[11px] text-white/65 transition hover:border-red-400/40 hover:bg-red-500/15 hover:text-red-200 disabled:opacity-35"
                        title={tr('Удалить выбранный Cue', 'Delete selected Cue')}
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>

                  {/* Сетка пэдов 4×2 */}
                  <div className="grid grid-cols-4 gap-1.5">
                    {hotCues.map((cue, slot) => {
                      const color = cue?.color || CUE_COLORS[slot % CUE_COLORS.length]!
                      const active = slot === selectedSlot
                      return (
                        <button
                          key={slot}
                          type="button"
                          title={cue ? tr('Клик — прыжок на cue, перетаскивание на волне — перемещение, ПКМ — удалить', 'Click to jump to cue, drag on the waveform to move, right-click to delete') : tr('Выбрать слот', 'Select slot')}
                          onClick={() => {
                            setSelectedSlot(slot)
                            if (cue) seek(cue.positionMs)
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault()
                            clearHotCue(slot)
                          }}
                          className={`group relative flex flex-col items-start overflow-hidden rounded-lg border px-2 py-1.5 text-left transition ${
                            active
                              ? 'border-white/55 bg-white/[0.09]'
                              : cue
                                ? 'border-white/12 bg-black/35 hover:bg-white/[0.06]'
                                : 'border-white/[0.07] bg-black/20 hover:bg-white/[0.04]'
                          }`}
                          style={{
                            boxShadow: active
                              ? `0 0 12px ${color}30, inset 0 2px 0 ${color}`
                              : cue
                                ? `inset 0 2px 0 ${color}cc`
                                : `inset 2px 0 0 ${color}55`,
                          }}
                        >
                          <div className="flex w-full items-center justify-between">
                            <span className="flex items-center gap-1.5 text-[11px] font-semibold text-white/90">
                              <span
                                className="inline-block h-2 w-2 rounded-full"
                                style={{
                                  backgroundColor: cue ? color : 'transparent',
                                  border: `1.5px solid ${color}`,
                                  boxShadow: cue ? `0 0 6px ${color}` : undefined,
                                }}
                              />
                              {slot + 1}
                            </span>
                            {cue ? (
                              <span className="font-mono text-[9px] uppercase text-white/35 opacity-0 transition group-hover:opacity-100">
                                {tr('ПКМ×', 'RMB×')}
                              </span>
                            ) : null}
                          </div>
                          <span className={`mt-0.5 font-mono text-[11px] tabular-nums ${cue ? 'text-white/80' : 'text-white/25'}`}>
                            {cue ? fmtTime(cue.positionMs, true) : '—:—.—'}
                          </span>
                        </button>
                      )
                    })}
                  </div>

                  {/* Main Cue */}
                  <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-2.5">
                    <button
                      type="button"
                      onClick={setMainCueAtPlayhead}
                      className="inline-flex h-7 items-center gap-1.5 rounded-md border border-white/20 bg-white/[0.06] px-2.5 text-[11px] font-medium text-white transition hover:bg-white/12"
                    >
                      <Flag className="h-3 w-3 text-orange-400" />
                      {tr('Main cue в playhead', 'Main cue at playhead')}
                    </button>
                    {analysis.mainCueMs != null ? (
                      <>
                        <span className="rounded-md border border-white/10 bg-black/35 px-2 py-0.5 font-mono text-[11px] text-white/85 tabular-nums">
                          {fmtTime(analysis.mainCueMs, true)}
                        </span>
                        <button
                          type="button"
                          className="text-[11px] text-white/45 transition hover:text-red-300"
                          onClick={clearMainCue}
                        >
                          {tr('удалить', 'remove')}
                        </button>
                      </>
                    ) : (
                      <span className="text-[11px] text-white/35">{tr('не задан', 'not set')}</span>
                    )}
                  </div>
                </section>
              </div>

            </div>
          ) : !busy && !error ? (
            <div className="flex h-[240px] items-center justify-center rounded-xl border border-white/[0.08] bg-[#06080c] text-sm text-white/50">
              {tr('Нет данных анализа', 'No analysis data')}
            </div>
          ) : null}
        </div>

        {/* Полноширинная строка подсказок внизу модалки */}
        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-white/[0.07] bg-[#0b0f17] px-4 py-2 text-[11px] text-white/45">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-white/15 bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-white/70">Space</kbd>
              play/pause
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-white/15 bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-white/70">←/→</kbd>
              {tr('±1 бит', '±1 beat')}
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-white/15 bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-white/70">T</kbd>
              {tr('настучать BPM', 'tap BPM')}
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-white/15 bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-white/70">Q</kbd>
              main cue
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-white/15 bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-white/70">W</kbd>
              {tr('выбранный cue', 'selected cue')}
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-white/15 bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-white/70">1–8</kbd>
              {tr('слот cue', 'cue slot')}
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-white/15 bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-white/70">{tr('Колесо', 'Wheel')}</kbd>
              {tr('зум вокруг курсора', 'zoom around cursor')}
            </span>
          </div>
          <span className="hidden text-[11px] text-white/35 sm:inline">
            {tr('ПКМ по секции — тип / удалить', 'Right-click section — kind / delete')}
          </span>
        </footer>
      </div>
      {sectionMenu && menuSection ? (
        <div
          ref={sectionMenuRef}
          role="menu"
          aria-label={tr('Действия с секцией', 'Section actions')}
          className="task-context-menu fixed z-[230] w-[212px] rounded-xl border border-white/12 bg-[#101521] p-1.5 text-xs text-white/85 shadow-[0_22px_54px_rgba(0,0,0,0.72)] backdrop-blur-xl"
          style={{ left: sectionMenu.x, top: sectionMenu.y }}
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onWheel={(e) => e.stopPropagation()}
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
        >
          {(() => {
            const st = SECTION_STYLE[menuSection.kind] ?? SECTION_STYLE.groove
            return (
              <div className="mb-1 flex items-center gap-2 rounded-lg border border-white/[0.06] bg-black/30 px-2.5 py-1.5">
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: st.color }} />
                <span className="truncate text-[11px] font-semibold text-white">{tr(st.labelRu, st.labelEn)}</span>
                <span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-white/45">
                  {fmtTime(menuSection.startMs)}–{fmtTime(menuSection.endMs)}
                </span>
              </div>
            )
          })()}

          <div
            className="relative"
            onMouseEnter={() => setSectionKindMenuOpen(true)}
            onMouseLeave={(e) => {
              if (e.buttons !== 0) return
              setSectionKindMenuOpen(false)
            }}
          >
            <button
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={sectionKindMenuOpen}
              className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-white/[0.08] hover:text-white ${
                sectionKindMenuOpen ? 'bg-white/[0.08] text-white' : ''
              }`}
              onClick={() => setSectionKindMenuOpen((v) => !v)}
            >
              <Pencil className="h-3.5 w-3.5 shrink-0 text-sky-300" />
              <span className="flex-1">{tr('Изменить тип', 'Change type')}</span>
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-white/40" />
            </button>

            {sectionKindMenuOpen ? (
              <div
                className={`absolute top-0 z-[231] ${
                  sectionMenu.x + 212 + 188 + 8 > window.innerWidth ? 'right-full pr-1' : 'left-full pl-1'
                }`}
              >
                <div className="w-[188px] rounded-xl border border-white/12 bg-[#101521] p-1.5 shadow-[0_18px_44px_rgba(0,0,0,0.78)] backdrop-blur-xl">
                  {(Object.keys(SECTION_STYLE) as TrackSectionKind[]).map((kind) => {
                    const st = SECTION_STYLE[kind]
                    const current = kind === menuSection.kind
                    return (
                      <button
                        key={kind}
                        type="button"
                        role="menuitemradio"
                        aria-checked={current}
                        className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition ${
                          current ? 'bg-white/[0.08] text-white' : 'text-white/80 hover:bg-white/[0.08] hover:text-white'
                        }`}
                        onClick={() => changeSectionKindAt(sectionMenu.index, kind)}
                      >
                        <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: st.color }} />
                        <span className="min-w-0 flex-1 truncate">{tr(st.labelRu, st.labelEn)}</span>
                        {current ? <Check className="h-3.5 w-3.5 shrink-0 text-sky-300" /> : null}
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : null}
          </div>

          <div className="my-1 h-px bg-white/[0.07]" />

          {menuSection.bars >= 2 ? (
            <>
              <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-white/[0.08] hover:text-white"
                onClick={() => splitSectionAt(sectionMenu.index, (menuSection.startMs + menuSection.endMs) / 2)}
              >
                <Scissors className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                <span className="flex-1">{tr('Разделить пополам', 'Split in half')}</span>
              </button>
              {playheadMs > menuSection.startMs + 200 && playheadMs < menuSection.endMs - 200 ? (
                <button
                  type="button"
                  role="menuitem"
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-white/[0.08] hover:text-white"
                  onClick={() => splitSectionAt(sectionMenu.index, playheadMs)}
                >
                  <Scissors className="h-3.5 w-3.5 shrink-0 text-sky-300" />
                  <span className="flex-1">{tr('Разделить на курсоре', 'Split at playhead')}</span>
                </button>
              ) : null}
              <div className="my-1 h-px bg-white/[0.07]" />
            </>
          ) : null}

          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-rose-300 transition hover:bg-rose-500/15 hover:text-rose-200"
            onClick={() => deleteSectionAt(sectionMenu.index)}
          >
            <Trash2 className="h-3.5 w-3.5 shrink-0" />
            <span className="flex-1">{tr('Удалить', 'Delete')}</span>
          </button>
        </div>
      ) : null}

      {structureDialogOpen ? (
        <div
          className="fixed inset-0 z-[120] flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal
          onMouseDown={() => setStructureDialogOpen(false)}
        >
          <div
            className="w-[min(480px,92vw)] rounded-2xl border border-white/[0.12] bg-[#0d111a]/[0.97] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="text-base font-semibold text-white">
              {tr('Анализ структуры и темпа', 'Structure & tempo analysis')}
            </div>
            <div className="mt-1.5 text-xs text-white/60">
              {keepGridForStructure
                ? tr(
                    'Структура будет пересчитана строго под вашу текущую сетку без сброса BPM и первого бита.',
                    'Structure will be re-detected aligned to your current grid without resetting BPM or first beat.',
                  )
                : tr(
                    'Выберите пресет диапазона BPM для пересчёта сетки и структуры трека.',
                    'Choose a BPM range preset to re-detect the beat grid and track structure.',
                  )}
            </div>

            <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-xl border border-sky-400/25 bg-sky-500/[0.08] px-3 py-2.5 text-xs text-sky-100">
              <input
                type="checkbox"
                checked={keepGridForStructure}
                onChange={(e) => setKeepGridForStructure(e.target.checked)}
                className="app-checkbox mt-0.5 shrink-0 cursor-pointer"
              />
              <span>
                <span className="block font-semibold">
                  {tr('Сохранить текущую сетку (BPM и первый бит)', 'Keep current beat grid (BPM & first beat)')}
                </span>
                <span className="mt-0.5 block text-[11px] text-white/60">
                  {tr(
                    'Определить структуру заново под вашу текущую сетку, не сбрасывая ручные правки.',
                    'Re-detect track structure aligned to your current grid without losing manual edits.',
                  )}
                </span>
              </span>
            </label>

            {analysis?.manualEdited && !keepGridForStructure ? (
              <div className="mt-3 rounded-xl border border-amber-400/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-100">
                {tr(
                  'У этого трека есть вручную расставленные данные (сетка, секции или cue). Повторный анализ перезапишет сетку и секции.',
                  'This track has manually edited data (grid, sections, or cues). Re-analysis will overwrite the grid and sections.',
                )}
              </div>
            ) : null}

            {!keepGridForStructure ? (
              <BpmRangeSelector
                value={structureBpmRange}
                onChange={(next) => {
                  setStructureBpmRange(next)
                  saveBpmRange(next)
                }}
              />
            ) : null}

            <div className="mt-4 flex gap-2">
              <Button
                variant="secondary"
                className="flex-1"
                onClick={() => setStructureDialogOpen(false)}
              >
                {tr('Отмена', 'Cancel')}
              </Button>
              <Button
                className="flex-1 bg-[rgb(var(--accent))] text-white hover:brightness-110"
                onClick={() => runStructureAnalysisWithRange(structureBpmRange, keepGridForStructure)}
              >
                {tr('Анализировать', 'Analyze')}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
