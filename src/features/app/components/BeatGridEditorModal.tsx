import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from 'react'
import { convertFileSrc } from '@tauri-apps/api/core'
import {
  AudioWaveform,
  Crosshair,
  Grid3x3,
  LoaderCircle,
  Magnet,
  Minus,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Save,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import { Button } from '../../../components/ui/button'
import { basename } from '../../../lib/path'
import { useI18n } from '../../../lib/i18n'
import {
  CUE_COLORS,
  analyzeTrack,
  decodeWaveform,
  getTrackAnalysis,
  saveTrackAnalysis,
  type CuePoint,
  type TrackAnalysis,
} from '../../../lib/tauri-track-analysis'
import { loadSavedBpmRange } from '../bpm-range'
import type { Job } from '../types'
import {
  computeWaveMedians,
  drawTraktorWaveform,
  type WaveMedians,
} from '../wave-colors'

const GRID_BRIGHTNESS_STORAGE_KEY = 'setmix:beat-grid-brightness:v1'

const HOT_CUE_COUNT = 8
const VIEW_H = 150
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
  onClose: (handoff?: { timeMs: number; playing: boolean }) => void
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
  const rafRef = useRef<number | null>(null)
  const dragRef = useRef<{ kind: 'grid' | 'main' | 'hot'; slot?: number } | null>(null)
  const overviewDragRef = useRef<{
    mode: 'move' | 'left' | 'right' | 'create'
    grabMs: number
    startX: number
    startStart: number
    startDur: number
  } | null>(null)
  const initialFirstBeatRef = useRef<number>(0)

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
        setAnalysis(a)
        const waveBins = decodeWaveform(a)
        setBins(waveBins)
        setMedians(computeWaveMedians(waveBins))
        setViewStart(0)
        setViewDuration(initialDur)
        viewStartRef.current = 0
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

    const audio = new Audio(convertFileSrc(openInputPath ?? ''))
    audio.preload = 'auto'
    audio.volume = clamp(volume, 0, 1)
    audioRef.current = audio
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
    if (audio.readyState >= 1) applyInitial()
    return () => {
      audio.removeEventListener('ended', onEnded)
      audio.removeEventListener('loadedmetadata', onLoadedMetadata)
      audio.pause()
      audioRef.current = null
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

  const setBpmValue = useCallback((value: number) => {
    if (!Number.isFinite(value)) return
    const next = clamp(Math.round(value * 100) / 100, 20, 500)
    mutate((a) => ({ ...a, bpm: next }))
  }, [mutate])

  const commitBpmDraft = useCallback(() => {
    const raw = bpmDraft.trim().replace(',', '.')
    const parsed = raw === '' ? NaN : Number(raw)
    if (Number.isFinite(parsed)) {
      const clamped = clamp(Math.round(parsed * 100) / 100, 20, 500)
      mutate((a) => ({ ...a, bpm: clamped }))
      setBpmDraft(String(Number(clamped.toFixed(2))))
    } else {
      setBpmDraft(String(Number(bpm.toFixed(2))))
    }
  }, [bpm, bpmDraft, mutate])

  const commitFirstBeatDraft = useCallback(() => {
    const raw = firstBeatDraft.trim().replace(',', '.')
    const parsed = raw === '' ? NaN : Number(raw)
    if (Number.isFinite(parsed)) {
      const rounded = Math.round(parsed * 10) / 10
      mutate((a) => ({ ...a, firstBeatMs: rounded }))
      setFirstBeatDraft(String(Number(rounded.toFixed(1))))
    } else {
      setFirstBeatDraft(String(Number(firstBeatMs.toFixed(1))))
    }
  }, [firstBeatDraft, firstBeatMs, mutate])

  const nudgeFirstBeat = useCallback((delta: number) => {
    mutate((a) => ({ ...a, firstBeatMs: a.firstBeatMs + delta }))
  }, [mutate])

  const setFirstBeatFromPlayhead = useCallback(() => {
    mutate((a) => ({ ...a, firstBeatMs: playheadMs }))
  }, [mutate, playheadMs])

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
      const saved = await saveTrackAnalysis(analysis)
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
    const handoff = audio && audio.currentTime > 0
      ? { timeMs: Math.round(audio.currentTime * 1000), playing: !audio.paused }
      : undefined
    onClose(handoff)
  }, [dirty, saving, onClose, tr])

  // ---- клавиатура ----
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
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
    if (!(viewDuration > 0) || !(durationMs > 0)) {
      const blank = canvas.getContext('2d')
      if (blank) {
        canvas.width = Math.max(1, Math.floor(W * dpr))
        canvas.height = Math.max(1, Math.floor(H * dpr))
        blank.setTransform(dpr, 0, 0, dpr, 0, 0)
        blank.fillStyle = '#06080c'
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

    // глубокий тёмный фон деки
    ctx.fillStyle = '#06080c'
    ctx.fillRect(0, 0, W, H)

    const brightness = 0.2 + (clamp(gridBrightness, 0, 100) / 100) * 2.2

    const top = 20
    const bottom = 18
    const centerY = (top + H - bottom) / 2
    const halfH = (H - top - bottom) / 2
    const vd = Math.max(viewDuration, 1)
    const xOf = (ms: number) => ((ms - viewStart) / vd) * W

    // многослойная волна Traktor Spectrum
    const startBinFloat = (viewStart / 1000) * bps
    const endBinFloat = ((viewStart + vd) / 1000) * bps
    drawTraktorWaveform(ctx, bins, medians, W, centerY, halfH, startBinFloat, endBinFloat, 'detail')

    // тонкая осевая линия
    ctx.strokeStyle = `rgba(255,255,255,${Math.min(0.45, 0.08 * brightness).toFixed(3)})`
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(0, centerY + 0.5)
    ctx.lineTo(W, centerY + 0.5)
    ctx.stroke()

    // сетка бит в стиле Traktor (с T-образными засечками на тактах)
    const period = 60000 / Math.max(bpm, 1)
    const spacingPx = (period / vd) * W
    const kStart = Math.ceil((viewStart - firstBeatMs) / period)
    const kEnd = Math.floor((viewStart + vd - firstBeatMs) / period)
    const brAlpha = (base: number) => Math.min(1, base * brightness)
    ctx.font = '10px ui-monospace, monospace'
    for (let k = kStart; k <= kEnd; k++) {
      const t = firstBeatMs + k * period
      if (t < 0 || t > durationMs + 0.01) continue
      const x = Math.round(xOf(t)) + 0.5
      const isBar = ((k % 4) + 4) % 4 === 0
      if (!isBar && spacingPx < 4) continue
      ctx.strokeStyle = isBar
        ? `rgba(255,255,255,${brAlpha(0.72).toFixed(3)})`
        : `rgba(255,255,255,${brAlpha(0.24).toFixed(3)})`
      ctx.lineWidth = isBar ? 1.15 : 1
      ctx.beginPath()
      ctx.moveTo(x, top)
      ctx.lineTo(x, H - bottom)
      ctx.stroke()

      if (isBar) {
        // Фирменные горизонтальные T-засечки сверху и снизу тактовой линии
        ctx.fillStyle = `rgba(255,255,255,${brAlpha(0.88).toFixed(3)})`
        ctx.fillRect(x - 2.5, top - 1, 5, 1.5)
        ctx.fillRect(x - 2.5, H - bottom - 0.5, 5, 1.5)
        if (spacingPx * 4 >= 34) {
          const barIndex = Math.floor(k / 4) + 1
          ctx.fillStyle = `rgba(255,255,255,${brAlpha(0.62).toFixed(3)})`
          ctx.fillText(String(barIndex), x + 5, top - 6)
        }
      } else if (spacingPx >= 12) {
        ctx.fillStyle = `rgba(255,255,255,${brAlpha(0.32).toFixed(3)})`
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
      ctx.strokeStyle = '#f8fafc'
      ctx.lineWidth = 2
      ctx.beginPath()
      ctx.moveTo(x, top - 10)
      ctx.lineTo(x, H - bottom)
      ctx.stroke()
      ctx.fillStyle = '#f8fafc'
      ctx.beginPath()
      ctx.moveTo(x, top - 10)
      ctx.lineTo(x + 9, top - 10)
      ctx.lineTo(x + 9, top + 12)
      ctx.lineTo(x, top + 2)
      ctx.closePath()
      ctx.fill()
      ctx.fillStyle = '#0b0d10'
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

    // линейка времени внизу
    ctx.fillStyle = 'rgba(255,255,255,0.42)'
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
  }, [analysis, bins, medians, mainWidth, viewStart, viewDuration, playheadMs, selectedSlot, bpm, firstBeatMs, beatMs, bps, durationMs, gridBrightness])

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
    ctx.fillStyle = '#06080d'
    ctx.fillRect(0, 0, W, H)
    const totalBins = Math.floor(bins.length / 3)
    drawTraktorWaveform(ctx, bins, medians, W, H / 2, H / 2 - 5, 0, totalBins, 'overview')
    overviewBaseCanvasRef.current = off
  }, [bins, medians, overviewWidth, durationMs])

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

    const base = overviewBaseCanvasRef.current
    if (base) {
      ctx.drawImage(base, 0, 0, W, H)
    } else {
      ctx.fillStyle = '#06080d'
      ctx.fillRect(0, 0, W, H)
    }

    const totalMs = Math.max(durationMs, 1)
    const px = (playheadMs / totalMs) * W

    // затемнение уже проигранной части
    if (px > 0) {
      ctx.fillStyle = 'rgba(0,0,0,0.42)'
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
      ctx.fillStyle = '#f8fafc'
      ctx.fillRect(x, 2, 2, H - 4)
    }

    // плавная субпиксельная рамка окна просмотра
    const x0 = (viewStart / totalMs) * W
    const x1 = ((viewStart + viewDuration) / totalMs) * W
    const frameW = Math.max(3, x1 - x0)
    ctx.fillStyle = 'rgba(255,255,255,0.08)'
    ctx.fillRect(x0, 0, frameW, H)
    ctx.strokeStyle = 'rgba(255,255,255,0.88)'
    ctx.lineWidth = 1.5
    ctx.strokeRect(x0 + 0.75, 0.75, Math.max(1.5, frameW - 1.5), H - 1.5)
    // ручки по краям окна
    ctx.fillStyle = 'rgba(255,255,255,0.9)'
    ctx.fillRect(x0, H / 2 - 7, 2.5, 14)
    ctx.fillRect(x0 + frameW - 2.5, H / 2 - 7, 2.5, 14)

    // playhead в стиле Traktor (оранжево-красный)
    ctx.strokeStyle = '#ff5722'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(px, 0)
    ctx.lineTo(px, H)
    ctx.stroke()
  }, [analysis, bins, medians, overviewWidth, viewStart, viewDuration, playheadMs, durationMs])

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

  // ---- взаимодействие с overview: перетаскивание окна просмотра ----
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
    seek(clickMs)
    if (mode !== 'move' && mode !== 'left' && mode !== 'right') {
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
    }
    e.currentTarget.setPointerCapture(e.pointerId)
  }, [durationMs, overviewWidth, viewStart, viewDuration, seek])

  const onOverviewPointerMove = useCallback((e: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = overviewDragRef.current
    if (!drag || !durationMs) return
    const rect = e.currentTarget.getBoundingClientRect()
    const w = Math.max(1, rect.width)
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
  }, [durationMs, viewDuration])

  const onOverviewPointerUp = useCallback((e: ReactPointerEvent<HTMLCanvasElement>) => {
    overviewDragRef.current = null
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      /* ignore */
    }
  }, [])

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

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-[#080b11] text-[#e5e7eb]"
      role="dialog"
      aria-modal="true"
      aria-label={tr('Редактор сетки', 'Beat grid editor')}
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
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
              className="h-8 bg-gradient-to-r from-sky-500 to-indigo-500 px-3 text-xs font-semibold text-white shadow-[0_0_16px_rgba(56,189,248,0.22)] hover:from-sky-400 hover:to-indigo-400"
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
                        disabled={reanalyzingDnb || saving || !job}
                        onClick={() => {
                          if (!job || reanalyzingDnb) return
                          setReanalyzingDnb(true)
                          setError(null)
                          void (async () => {
                            try {
                              const prevCues = analysis?.hotCues
                              const prevMainCue = analysis?.mainCueMs ?? null
                              const nextRaw = await analyzeTrack(job.inputPath, null, true, 155, 195, 'high_bpm')
                              const merged: TrackAnalysis = {
                                ...nextRaw,
                                mainCueMs: prevMainCue,
                                hotCues: prevCues?.some(Boolean) ? prevCues : nextRaw.hotCues,
                              }
                              initialFirstBeatRef.current = merged.firstBeatMs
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
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-emerald-400/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-200 transition hover:bg-emerald-500/20 disabled:opacity-40"
                        title={tr('Переанализировать по шаблону DnB / High BPM (155–195 BPM)', 'Re-analyze with DnB / High BPM template (155–195 BPM)')}
                      >
                        {reanalyzingDnb ? <LoaderCircle className="h-3 w-3 animate-spin" /> : <AudioWaveform className="h-3 w-3" />}
                        {tr('Переанализ DnB', 'Re-analyze DnB')}
                      </button>
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 text-[11px] text-white/45 transition hover:text-white/85"
                        onClick={() => mutate((a) => ({ ...a, firstBeatMs: initialFirstBeatRef.current }))}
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
                    <div className="flex items-center overflow-hidden rounded-lg border border-white/[0.08] bg-black/30">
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
                        className="h-8 border-l border-white/[0.06] px-2.5 font-mono text-xs text-white/80 transition hover:bg-white/10"
                      >
                        +0.01
                      </button>
                      <button
                        type="button"
                        onClick={() => setBpmValue(bpm / 2)}
                        className="h-8 border-l border-white/[0.06] px-2.5 font-mono text-xs text-sky-300 transition hover:bg-white/10"
                      >
                        ÷2
                      </button>
                      <button
                        type="button"
                        onClick={() => setBpmValue(bpm * 2)}
                        className="h-8 border-l border-white/[0.06] px-2.5 font-mono text-xs text-sky-300 transition hover:bg-white/10"
                      >
                        ×2
                      </button>
                    </div>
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
                    <div className="flex items-center overflow-hidden rounded-lg border border-white/[0.08] bg-black/30">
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
                        className="h-8 border-l border-white/[0.06] px-2 font-mono text-[11px] text-white/80 transition hover:bg-white/10"
                      >
                        {tr('+10 мс', '+10 ms')}
                      </button>
                      <button
                        type="button"
                        onClick={() => nudgeFirstBeat(-beatMs)}
                        className="h-8 border-l border-white/[0.06] px-2 font-mono text-[11px] text-white/80 transition hover:bg-white/10"
                      >
                        {tr('−1 бит', '−1 beat')}
                      </button>
                      <button
                        type="button"
                        onClick={() => nudgeFirstBeat(beatMs)}
                        className="h-8 border-l border-white/[0.06] px-2 font-mono text-[11px] text-white/80 transition hover:bg-white/10"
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
                        {firstBeatDelta >= 0 ? '+' : ''}
                        {firstBeatDelta.toFixed(1)} {tr('мс', 'ms')}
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
                                : undefined,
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
                      <span className="inline-block h-2 w-2 rounded-sm bg-white" />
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

              {/* Подсказки по горячим клавишам */}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-1 text-[11px] text-white/40">
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-white/15 bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-white/70">Space</kbd>
                  play/pause
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-white/15 bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-white/70">←/→</kbd>
                  {tr('±1 бит', '±1 beat')}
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
            </div>
          ) : !busy && !error ? (
            <div className="flex h-[240px] items-center justify-center rounded-xl border border-white/[0.08] bg-[#06080c] text-sm text-white/50">
              {tr('Нет данных анализа', 'No analysis data')}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
