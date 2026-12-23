import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from 'react'
import { convertFileSrc } from '@tauri-apps/api/core'
import { LoaderCircle, Minus, Pause, Play, Plus, Save, Volume2, VolumeX } from 'lucide-react'
import { Button } from '../../../components/ui/button'
import { basename } from '../../../lib/path'
import {
  CUE_COLORS,
  analyzeTrack,
  decodeWaveform,
  getTrackAnalysis,
  saveTrackAnalysis,
  type CuePoint,
  type TrackAnalysis,
} from '../../../lib/tauri-track-analysis'
import type { Job } from '../types'
import {
  computeWaveMedians,
  waveColumnColor,
  waveEnvelopeHalf,
  type WaveMedians,
} from '../wave-colors'

const GRID_BRIGHTNESS_STORAGE_KEY = 'setmix:beat-grid-brightness:v1'

const HOT_CUE_COUNT = 8
const VIEW_H = 300
const OVERVIEW_H = 64
/**
 * 7 ступеней масштаба: 1 — максимальное приближение, 7 — максимальное отдаление.
 * Шаг 1.6× (как в прежней шкале из 12 ступеней); уровень 7 соответствует
 * прежнему 7-му уровню — до вида всего трека больше не отдаляем.
 */
const ZOOM_LEVELS = 7
const OLD_ZOOM_LEVELS = 12
const ZOOM_OUT_LEVEL = 7
const ZOOM_STEP = 1.6
const DEFAULT_ZOOM_LEVEL = 4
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
  onClose: () => void
  volume: number
  onVolumeChange: (value: number) => void
  onToggleMute: () => void
  /**
   * Единая система анализа: когда редактор получил (из кэша или только что
   * посчитал) анализ трека, результат нужно отразить в таблице.
   */
  onAnalysisSynced?: (jobId: string, bpm: number) => void
}

export function BeatGridEditorModal({
  job,
  open,
  onClose,
  volume,
  onVolumeChange,
  onToggleMute,
  onAnalysisSynced,
}: BeatGridEditorModalProps) {
  const [analysis, setAnalysis] = useState<TrackAnalysis | null>(null)
  const [bins, setBins] = useState<Uint8Array | null>(null)
  /** Медианные уровни полос трека — для цветовой модели волны Traktor. */
  const [medians, setMedians] = useState<WaveMedians>([1, 1, 1])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'loading' | 'analyzing' | null>(null)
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

  // Ширина канвасов измеряется синхронно после каждого рендера (useLayoutEffect),
  // а не только по ResizeObserver: иначе первые кадры рисуются в нулевой ширине.
  const mainWrapRef = useRef<HTMLDivElement | null>(null)
  const mainCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const overviewCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const [mainWidth, setMainWidth] = useState(0)
  const [overviewWidth, setOverviewWidth] = useState(0)

  const audioRef = useRef<HTMLAudioElement | null>(null)
  const rafRef = useRef<number | null>(null)
  const dragRef = useRef<{ kind: 'grid' | 'main' | 'hot'; slot?: number } | null>(null)
  const initialFirstBeatRef = useRef<number>(0)

  // Колбэк синхронизации держим в ref и не включаем в зависимости загрузки:
  // иначе любое обновление таблицы перезапускало бы загрузку и сбрасывало вид.
  const onAnalysisSyncedRef = useRef(onAnalysisSynced)
  onAnalysisSyncedRef.current = onAnalysisSynced
  const jobRef = useRef(job)
  jobRef.current = job

  const durationMs = analysis?.durationMs ?? 0
  const bpm = analysis?.bpm ?? 120
  const firstBeatMs = analysis?.firstBeatMs ?? 0
  const beatMs = 60000 / Math.max(bpm, 1)
  const bps = analysis?.binsPerSecond ?? 150

  // ---- загрузка анализа ----
  const openJobId = job?.jobId ?? null
  const openInputPath = job?.inputPath ?? null
  // Зависимости — только идентичность открытого трека, а не объект job:
  // обновление строки таблицы (например, после синхронизации BPM) не должно
  // перезапускать загрузку и сбрасывать окно просмотра.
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
    const load = async () => {
      try {
        setBusy('loading')
        let a = await getTrackAnalysis(currentJob.inputPath)
        if (cancelled) return
        if (!a) {
          setBusy('analyzing')
          // BPM из анализа таблицы (Essentia) передаём как ориентир: если он
          // согласуется с аудио, редактор строит сетку ровно по нему.
          const hint = Number((currentJob.analysisBpm ?? '').trim().replace(',', '.'))
          a = await analyzeTrack(currentJob.inputPath, Number.isFinite(hint) && hint > 0 ? hint : null)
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
        // Единая система анализа: BPM из редактора (кэш или свежий расчёт)
        // уходит в таблицу, если там его ещё нет или он отличается.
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
  // Зависим только от пути открытого трека: обновление объекта job (например,
  // синхронизированный BPM) не должно пересоздавать элемент audio и сбрасывать
  // текущую позицию воспроизведения.
  useEffect(() => {
    if (!open) return
    const audio = new Audio(convertFileSrc(openInputPath ?? ''))
    audio.preload = 'auto'
    audioRef.current = audio
    const onEnded = () => setPlaying(false)
    audio.addEventListener('ended', onEnded)
    return () => {
      audio.removeEventListener('ended', onEnded)
      audio.pause()
      audioRef.current = null
    }
  }, [open, openInputPath])

  // ---- громкость: общий ползунок с плеером ----
  useEffect(() => {
    const audio = audioRef.current
    if (audio) audio.volume = clamp(volume, 0, 1)
  }, [volume, open, job])

  // ---- размеры канвасов ----
  // Ширины читаются синхронно ПОСЛЕ отрисовки DOM (useLayoutEffect), поэтому
  // первый же кадр рисуется в реальной ширине; ResizeObserver ловит ресайз окна.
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

  // ---- проигрывание ----
  useEffect(() => {
    if (!playing) return
    const audio = audioRef.current
    let last = performance.now()
    const tick = (now: number) => {
      const dt = now - last
      last = now
      if (audio && !audio.paused && Number.isFinite(audio.currentTime)) {
        setPlayheadMs(audio.currentTime * 1000)
      } else {
        setPlayheadMs((prev) => Math.min(durationMs, prev + dt))
      }
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
    return () => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [playing, durationMs])

  // follow playhead: во время проигрывания волна плавно едет за playhead,
  // удерживая его на середине окна; в паузе окно не двигается.
  const viewStartRef = useRef(0)
  viewStartRef.current = viewStart
  useEffect(() => {
    if (!playing || !durationMs || viewDuration <= 0) return
    const maxStart = Math.max(0, durationMs - viewDuration)
    const target = clamp(playheadMs - viewDuration * FOLLOW_ANCHOR, 0, maxStart)
    const cur = viewStartRef.current
    const delta = target - cur
    // Порог 0.25 мс отсекает дрожание на 60 fps.
    if (Math.abs(delta) > 0.25) setViewStart(cur + delta * 0.35)
  }, [playing, playheadMs, durationMs, viewDuration])

  const seek = useCallback((ms: number) => {
    const t = clamp(ms, 0, durationMs || ms)
    setPlayheadMs(t)
    const audio = audioRef.current
    if (audio) {
      try {
        audio.currentTime = t / 1000
      } catch {
        /* ignore */
      }
    }
    // Если при перемотке playhead оказался вне окна — окно следует за ним (и в паузе).
    if (viewDuration > 0 && durationMs > 0) {
      setViewStart((cur) => {
        if (t >= cur && t <= cur + viewDuration) return cur
        return clamp(t - viewDuration * FOLLOW_ANCHOR, 0, Math.max(0, durationMs - viewDuration))
      })
    }
  }, [durationMs, viewDuration])

  const togglePlay = useCallback(() => {
    const next = !playing
    const audio = audioRef.current
    if (next) {
      const from = playheadMs >= durationMs ? 0 : playheadMs
      setPlayheadMs(from)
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
    mutate((a) => {
      // При смене BPM сетка «прилипает» к первому биту; cue остаются на месте.
      return { ...a, bpm: next }
    })
  }, [mutate])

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
    if (dirty && !window.confirm('Есть несохранённые изменения сетки. Закрыть без сохранения?')) return
    onClose()
  }, [dirty, saving, onClose])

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

  // ---- отрисовка основной волны ----
  useEffect(() => {
    const canvas = mainCanvasRef.current
    if (!canvas || !analysis || !bins) return
    const dpr = window.devicePixelRatio || 1
    const W = mainWidth
    const H = VIEW_H
    if (!(W > 0) || !(H > 0)) return
    // Пока окно просмотра не инициализировано (viewDuration = 0), не рисуем:
    // иначе весь трек сжимается в 1 мс и волна превращается в белое пятно.
    if (!(viewDuration > 0) || !(durationMs > 0)) {
      const blank = canvas.getContext('2d')
      if (blank) {
        canvas.width = Math.max(1, Math.floor(W * dpr))
        canvas.height = Math.max(1, Math.floor(H * dpr))
        blank.setTransform(dpr, 0, 0, dpr, 0, 0)
        blank.fillStyle = '#07090c'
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

    // фон
    ctx.fillStyle = '#07090c'
    ctx.fillRect(0, 0, W, H)

    // 0..100 → множитель 0.2..2.4: 40 (по умолчанию) ≈ как было, дальше — ярче.
    const brightness = 0.2 + (clamp(gridBrightness, 0, 100) / 100) * 2.2

    const top = 26
    const bottom = 22
    const centerY = (top + H - bottom) / 2
    const halfH = (H - top - bottom) / 2
    const vd = Math.max(viewDuration, 1)
    const xOf = (ms: number) => ((ms - viewStart) / vd) * W

    // волна — палитра Traktor: цвет столбца = смесь красного баса, фиолетовой
    // середины и голубого верха (по громкости полос относительно типичного уровня),
    // высота — по самой громкой полосе.
    const totalBins = bins.length / 3
    ctx.globalCompositeOperation = 'source-over'
    for (let px = 0; px < W; px++) {
      const ms0 = viewStart + (px / W) * vd
      const ms1 = viewStart + ((px + 1) / W) * vd
      const b0 = clamp(Math.floor((ms0 / 1000) * bps), 0, totalBins - 1)
      const b1 = clamp(Math.floor((ms1 / 1000) * bps), 0, totalBins - 1)
      let l = 0
      let m = 0
      let h = 0
      let sl = 0
      let sm = 0
      let sh = 0
      const n = b1 - b0 + 1
      for (let b = b0; b <= b1; b++) {
        const v0 = bins[b * 3] ?? 0
        const v1 = bins[b * 3 + 1] ?? 0
        const v2 = bins[b * 3 + 2] ?? 0
        sl += v0
        sm += v1
        sh += v2
        if (v0 > l) l = v0
        if (v1 > m) m = v1
        if (v2 > h) h = v2
      }
      // высота — по пику, цвет — по среднему уровню полос в столбце
      const a = waveEnvelopeHalf(l, m, h, halfH)
      if (a < 0.5) continue
      const rgb = waveColumnColor(sl / n, sm / n, sh / n, medians)
      ctx.fillStyle = 'rgb(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ')'
      ctx.fillRect(px, centerY - a, 1, a * 2)
    }
    // лёгкая светотень: центр волны темнее, к вершинам амплитуды цвет ярче
    {
      const shade = ctx.createLinearGradient(0, centerY - halfH, 0, centerY + halfH)
      shade.addColorStop(0, 'rgba(0,0,0,0)')
      shade.addColorStop(0.5, 'rgba(0,0,0,0.2)')
      shade.addColorStop(1, 'rgba(0,0,0,0)')
      ctx.fillStyle = shade
      ctx.fillRect(0, centerY - halfH, W, halfH * 2)
    }

    // осевая линия (её яркость тоже зависит от ползунка)
    ctx.strokeStyle = `rgba(255,255,255,${(0.08 * brightness).toFixed(3)})`
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(0, centerY + 0.5)
    ctx.lineTo(W, centerY + 0.5)
    ctx.stroke()

    // сетка бит
    const period = 60000 / Math.max(bpm, 1)
    const spacingPx = (period / vd) * W
    const kStart = Math.ceil((viewStart - firstBeatMs) / period)
    const kEnd = Math.floor((viewStart + vd - firstBeatMs) / period)
    ctx.font = '10px ui-monospace, monospace'
    for (let k = kStart; k <= kEnd; k++) {
      const t = firstBeatMs + k * period
      if (t < 0 || t > durationMs + 0.01) continue
      const x = Math.round(xOf(t)) + 0.5
      const isBar = ((k % 4) + 4) % 4 === 0
      if (!isBar && spacingPx < 4) continue
      // Яркость сетки: ползунок 0..100 → множитель 0.2..2.4 к базовой прозрачности.
      const brAlpha = (base: number) => Math.min(1, base * brightness)
      ctx.strokeStyle = isBar
        ? `rgba(255,255,255,${brAlpha(0.62).toFixed(3)})`
        : `rgba(255,255,255,${brAlpha(0.22).toFixed(3)})`
      ctx.lineWidth = isBar ? 1.2 : 1
      ctx.beginPath()
      ctx.moveTo(x, top)
      ctx.lineTo(x, H - bottom)
      ctx.stroke()
      if (isBar && spacingPx * 4 >= 34) {
        const barIndex = Math.floor(k / 4) + 1
        ctx.fillStyle = `rgba(255,255,255,${brAlpha(0.55).toFixed(3)})`
        ctx.fillText(String(barIndex), x + 4, top - 8)
      }
      // метки долей: маленькие точки внизу
      if (spacingPx >= 12 && !isBar) {
        ctx.fillStyle = `rgba(255,255,255,${brAlpha(0.28).toFixed(3)})`
        ctx.fillRect(x - 1, H - bottom + 2, 2, 3)
      }
    }

    // первый бит
    {
      const x = xOf(firstBeatMs)
      if (x >= -20 && x <= W + 20) {
        ctx.fillStyle = '#facc15'
        ctx.beginPath()
        ctx.moveTo(x, top - 2)
        ctx.lineTo(x - 6, top - 12)
        ctx.lineTo(x + 6, top - 12)
        ctx.closePath()
        ctx.fill()
        ctx.fillStyle = '#facc15'
        ctx.font = 'bold 10px ui-monospace, monospace'
        ctx.fillText('1', x + 8, top - 4)
      }
    }

    // основной cue
    const mainCue = analysis.mainCueMs
    if (mainCue != null) {
      const x = Math.round(xOf(mainCue)) + 0.5
      ctx.strokeStyle = '#f8fafc'
      ctx.lineWidth = 2
      ctx.beginPath()
      ctx.moveTo(x, top - 14)
      ctx.lineTo(x, H - bottom)
      ctx.stroke()
      ctx.fillStyle = '#f8fafc'
      ctx.beginPath()
      ctx.moveTo(x, top - 14)
      ctx.lineTo(x + 9, top - 14)
      ctx.lineTo(x + 9, top + 16)
      ctx.lineTo(x, top)
      ctx.closePath()
      ctx.fill()
      ctx.fillStyle = '#0b0d10'
      ctx.font = 'bold 10px ui-sans-serif, sans-serif'
      ctx.fillText('M', x + 2, top + 11)
    }

    // hot cues
    analysis.hotCues.forEach((cue, slot) => {
      if (!cue) return
      const x = Math.round(xOf(cue.positionMs)) + 0.5
      const color = cue.color || CUE_COLORS[slot % CUE_COLORS.length]!
      ctx.strokeStyle = color
      ctx.lineWidth = slot === selectedSlot ? 2.4 : 1.6
      ctx.beginPath()
      ctx.moveTo(x, top)
      ctx.lineTo(x, H - bottom)
      ctx.stroke()
      const w = 16
      const y = top + 14
      ctx.fillStyle = color
      ctx.fillRect(x, y, w, 16)
      ctx.fillStyle = '#06080a'
      ctx.font = 'bold 11px ui-monospace, monospace'
      ctx.fillText(String(slot + 1), x + 4, y + 12)
      if (cue.label) {
        ctx.fillStyle = color
        ctx.font = '10px ui-sans-serif, sans-serif'
        ctx.fillText(cue.label, x + w + 4, y + 12)
      }
    })

    // playhead
    {
      const x = Math.round(xOf(playheadMs)) + 0.5
      if (x >= 0 && x <= W) {
        ctx.strokeStyle = '#ffffff'
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.moveTo(x, top - 12)
        ctx.lineTo(x, H - bottom)
        ctx.stroke()
        ctx.fillStyle = '#ffffff'
        ctx.beginPath()
        ctx.moveTo(x - 5, top - 16)
        ctx.lineTo(x + 5, top - 16)
        ctx.lineTo(x, top - 6)
        ctx.closePath()
        ctx.fill()
      }
    }

    // линейка времени внизу
    ctx.fillStyle = 'rgba(255,255,255,0.45)'
    ctx.font = '10px ui-monospace, monospace'
    const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200]
    const step = steps.find((s) => (s * 1000 / vd) * W >= 80) ?? 1800
    const stepMs = step * 1000
    const tStart = Math.ceil(viewStart / stepMs) * stepMs
    for (let t = tStart; t <= viewStart + vd; t += stepMs) {
      const x = xOf(t)
      ctx.fillRect(Math.round(x), H - bottom - 1, 1, 5)
      ctx.fillText(fmtTime(t), x + 4, H - 7)
    }
  }, [analysis, bins, medians, mainWidth, viewStart, viewDuration, playheadMs, selectedSlot, bpm, firstBeatMs, beatMs, bps, durationMs, gridBrightness])

  /** 1 — максимальное приближение, ZOOM_LEVELS — максимальное отдаление. */
  const zoomLevel = useMemo(
    () => zoomLevelForDuration(durationMs, viewDuration),
    [durationMs, viewDuration],
  )

  // ---- отрисовка overview ----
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
    ctx.fillStyle = '#0a0c10'
    ctx.fillRect(0, 0, W, H)
    const totalBins = bins.length / 3
    const totalMs = Math.max(durationMs, 1)
    const centerY = H / 2
    const halfH = H / 2 - 6
    ctx.globalCompositeOperation = 'source-over'
    for (let px = 0; px < W; px++) {
      const b0 = clamp(Math.floor((px / W) * totalBins), 0, totalBins - 1)
      const b1 = clamp(Math.floor(((px + 1) / W) * totalBins), 0, totalBins - 1)
      let l = 0
      let m = 0
      let h = 0
      let sl = 0
      let sm = 0
      let sh = 0
      const n = b1 - b0 + 1
      for (let b = b0; b <= b1; b++) {
        const v0 = bins[b * 3] ?? 0
        const v1 = bins[b * 3 + 1] ?? 0
        const v2 = bins[b * 3 + 2] ?? 0
        sl += v0
        sm += v1
        sh += v2
        if (v0 > l) l = v0
        if (v1 > m) m = v1
        if (v2 > h) h = v2
      }
      // высота — по пику, цвет — по среднему уровню полос в столбце
      const a = waveEnvelopeHalf(l, m, h, halfH)
      if (a < 0.5) continue
      const rgb = waveColumnColor(sl / n, sm / n, sh / n, medians)
      ctx.fillStyle = 'rgb(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ')'
      ctx.fillRect(px, centerY - a, 1, a * 2)
    }
    {
      const shade = ctx.createLinearGradient(0, centerY - halfH, 0, centerY + halfH)
      shade.addColorStop(0, 'rgba(0,0,0,0)')
      shade.addColorStop(0.5, 'rgba(0,0,0,0.2)')
      shade.addColorStop(1, 'rgba(0,0,0,0)')
      ctx.fillStyle = shade
      ctx.fillRect(0, centerY - halfH, W, halfH * 2)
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

    // окно просмотра
    const x0 = (viewStart / totalMs) * W
    const x1 = ((viewStart + viewDuration) / totalMs) * W
    ctx.fillStyle = 'rgba(255,255,255,0.08)'
    ctx.fillRect(x0, 0, Math.max(2, x1 - x0), H)
    ctx.strokeStyle = 'rgba(255,255,255,0.85)'
    ctx.lineWidth = 1.5
    ctx.strokeRect(x0 + 0.75, 1, Math.max(2, x1 - x0) - 1.5, H - 2)
    // ручки по краям окна — подсказка, что его можно растягивать
    ctx.fillStyle = 'rgba(255,255,255,0.75)'
    ctx.fillRect(x0, H / 2 - 7, 2, 14)
    ctx.fillRect(x1 - 2, H / 2 - 7, 2, 14)

    // playhead
    const px = (playheadMs / totalMs) * W
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(px + 0.5, 0)
    ctx.lineTo(px + 0.5, H)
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
      // на cue-маркере: обычный клик — прыжок на cue; drag — перемещение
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
    // Держим playhead (или точку под курсором) внутри окна, не давая уехать за границы трека.
    const rel = viewDuration > 0 ? clamp((anchor - viewStart) / viewDuration, 0, 1) : 0.5
    const nextStart = clamp(anchor - rel * nextDur, 0, Math.max(0, durationMs - nextDur))
    setViewDuration(nextDur)
    setViewStart(nextStart)
  }, [durationMs, viewStart, viewDuration, playheadMs])

  // ---- колесо: зум вокруг курсора по ступеням ----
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
  const overviewDragRef = useRef<{
    mode: 'move' | 'left' | 'right' | 'create'
    grabMs: number
    startX: number
    startStart: number
    startDur: number
  } | null>(null)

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
    // Клик в любом месте нижней волны переносит playhead туда; если точка вне
    // окна — центрируем окно по ней (playhead остаётся под курсором).
    const clickMs = clamp(x / w, 0, 1) * durationMs
    seek(clickMs)
    if (mode !== 'move' && mode !== 'left' && mode !== 'right') {
      startStart = clamp(clickMs - viewDuration / 2, 0, Math.max(0, durationMs - viewDuration))
      setViewStart(startStart)
    }
    overviewDragRef.current = {
      mode,
      grabMs: clamp(x / w, 0, 1) * durationMs,
      startX: e.clientX,
      startStart,
      startDur: viewDuration,
    }
    e.currentTarget.setPointerCapture(e.pointerId)
  }, [durationMs, overviewWidth, viewStart, viewDuration])

  const onOverviewPointerMove = useCallback((e: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = overviewDragRef.current
    if (!drag || !durationMs) return
    const rect = e.currentTarget.getBoundingClientRect()
    const w = Math.max(1, rect.width)
    const maxStart = Math.max(0, durationMs - viewDuration)
    const deltaMs = ((e.clientX - drag.startX) / w) * durationMs
    if (drag.mode === 'move' || drag.mode === 'create') {
      // Окно едет вслед за курсором синхронно с каждым pointermove.
      setViewStart(clamp(drag.startStart + deltaMs, 0, maxStart))
    } else if (drag.mode === 'left') {
      const end = drag.startStart + drag.startDur
      const nextStart = clamp(drag.startStart + deltaMs, 0, end - 100)
      setViewStart(nextStart)
      setViewDuration(Math.max(100, end - nextStart))
    } else {
      const nextDur = clamp(drag.startDur + deltaMs, 100, durationMs - drag.startStart)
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

  // ---- зум: ровно ZOOM_LEVELS ступеней вокруг центра окна ----
  const zoomBy = useCallback((delta: number) => {
    if (!durationMs) return
    const center = viewStart + viewDuration / 2
    zoomToLevel(zoomLevel + delta, center)
  }, [durationMs, viewStart, viewDuration, zoomLevel, zoomToLevel])

  const resetZoom = useCallback(() => {
    if (!durationMs) return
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

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-[#0b0e14] text-[#e5e7eb]"
      role="dialog"
      aria-modal="true"
      aria-label="Редактор сетки"
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* Заголовок */}
        <div className="flex items-center gap-3 border-b border-white/10 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold">{displayName}</div>
            <div className="truncate text-xs text-white/45">{job.inputPath}</div>
          </div>
          <div className="flex items-center gap-2">
            {savedFlash ? <span className="text-xs text-emerald-400">Сохранено</span> : null}
            {dirty ? <span className="text-xs text-amber-400">Есть изменения</span> : null}
            <button
              type="button"
              className="rounded-md border border-white/15 px-2 py-1 text-xs text-white/80 hover:bg-white/10"
              onClick={requestClose}
            >
              Закрыть
            </button>
            <Button size="sm" onClick={() => void handleSave()} disabled={saving || !analysis || busy !== null}>
              <Save className="mr-1 h-4 w-4" />
              {saving ? 'Сохранение…' : 'Сохранить'}
            </Button>
          </div>
        </div>

        {/* Тело */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {error ? (
            <div className="mx-4 mt-3 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200">
              {error}
            </div>
          ) : null}

          {busy ? (
            <div className="flex h-[420px] flex-col items-center justify-center gap-3 text-white/70">
              <LoaderCircle className="h-8 w-8 animate-spin" />
              <div className="text-sm">{busy === 'analyzing' ? 'Анализ трека: биты и волна…' : 'Загрузка анализа…'}</div>
            </div>
          ) : analysis && bins ? (
            <>
              {/* Волна */}
              <div ref={mainWrapRef} className="relative select-none px-3 pt-2">
                <canvas
                  ref={mainCanvasRef}
                  className="block w-full cursor-crosshair touch-none rounded-lg"
                  style={{ height: VIEW_H }}
                  onPointerDown={onMainPointerDown}
                  onPointerMove={onMainPointerMove}
                  onPointerUp={onMainPointerUp}
                  onWheel={onMainWheel}
                />
                <canvas
                  ref={overviewCanvasRef}
                  className="mt-2 block w-full cursor-pointer touch-none rounded-md"
                  style={{ height: OVERVIEW_H }}
                  onPointerDown={onOverviewPointerDown}
                  onPointerMove={onOverviewPointerMove}
                  onPointerUp={onOverviewPointerUp}
                />
              </div>

              {/* Транспорт */}
              <div className="mt-3 flex flex-wrap items-center gap-2 px-4">
                <Button size="sm" variant="secondary" onClick={togglePlay}>
                  {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                  {/* Фиксированная ширина (7ch) и табличные цифры: при смене
                      значения время не меняет ширину и соседние элементы не едут. */}
                  <span className="ml-1 inline-block w-[7ch] text-left font-mono tabular-nums">
                    {fmtTime(playheadMs, true)}
                  </span>
                </Button>
                <span className="text-xs text-white/45">/ {fmtTime(durationMs)}</span>
                <div className="mx-2 h-5 w-px bg-white/10" />
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => zoomBy(1)}
                  disabled={zoomLevel >= ZOOM_LEVELS}
                  title="Отдалить на одну ступень (до 7 — максимальное отдаление)"
                >
                  <Minus className="h-4 w-4" />
                </Button>
                <span
                  className="min-w-[3.5rem] text-center font-mono text-[11px] text-white/60"
                  title="Уровень масштаба: 1 — максимальное приближение, 7 — максимальное отдаление"
                >
                  {zoomLevel} / {ZOOM_LEVELS}
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => zoomBy(-1)}
                  disabled={zoomLevel <= 1}
                  title="Увеличить масштаб (к приближению)"
                >
                  <Plus className="h-4 w-4" />
                </Button>
                <Button size="sm" variant="secondary" onClick={resetZoom}>
                  Весь трек
                </Button>
                <div className="mx-2 h-5 w-px bg-white/10" />
                <label className="flex items-center gap-1.5 text-xs text-white/70">
                  <input type="checkbox" checked={snapToGrid} onChange={(e) => setSnapToGrid(e.target.checked)} />
                  Привязка cue к сетке
                </label>
                <div className="mx-2 h-5 w-px bg-white/10" />
                <div className="flex items-center gap-1.5" title="Громкость прослушивания">
                  <button
                    type="button"
                    className="grid h-7 w-7 place-items-center rounded-md text-white/70 hover:bg-white/10 hover:text-white"
                    onClick={onToggleMute}
                    aria-label={volume <= 0 ? 'Включить звук' : 'Выключить звук'}
                  >
                    {volume <= 0 ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={volume}
                    onChange={(e) => onVolumeChange(Number(e.target.value))}
                    aria-label="Громкость"
                    className="no-window-drag h-1 w-[6rem] cursor-pointer appearance-none rounded-full bg-white/15 [&::-webkit-slider-thumb]:h-3 [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:cursor-pointer [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-sky-400"
                  />
                  <span className="w-8 text-right font-mono text-[11px] text-white/50">{Math.round(volume * 100)}%</span>
                </div>
                <div className="mx-2 h-5 w-px bg-white/10" />
                <div className="flex items-center gap-1.5" title="Яркость (контрастность) сетки бит">
                  <span className="text-[11px] uppercase tracking-wide text-white/50">Сетка</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={gridBrightness}
                    onChange={(e) => setGridBrightness(Number(e.target.value))}
                    aria-label="Яркость сетки"
                    className="no-window-drag h-1 w-[5.5rem] cursor-pointer appearance-none rounded-full bg-white/15 [&::-webkit-slider-thumb]:h-3 [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:cursor-pointer [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-amber-300"
                  />
                  <span className="w-8 text-right font-mono text-[11px] text-white/50">{gridBrightness}%</span>
                </div>
              </div>

              {/* Сетка */}
              <div className="mt-4 grid grid-cols-1 gap-4 px-4 lg:grid-cols-2">
                <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
                  <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-white/50">Beat grid</div>
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-1.5 text-sm">
                      BPM
                      <input
                        type="number"
                        step={0.01}
                        min={20}
                        max={500}
                        value={Number(bpm.toFixed(2))}
                        className="w-24 rounded-md border border-white/15 bg-black/40 px-2 py-1 text-right font-mono text-sm outline-none focus:border-sky-400"
                        onChange={(e) => setBpmValue(Number(e.target.value))}
                      />
                    </label>
                    <Button size="sm" variant="secondary" onClick={() => setBpmValue(bpm - 0.01)}>−0.01</Button>
                    <Button size="sm" variant="secondary" onClick={() => setBpmValue(bpm + 0.01)}>+0.01</Button>
                    <Button size="sm" variant="secondary" onClick={() => setBpmValue(bpm / 2)}>÷2</Button>
                    <Button size="sm" variant="secondary" onClick={() => setBpmValue(bpm * 2)}>×2</Button>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-1.5 text-sm">
                      1-й бит
                      <input
                        type="number"
                        step={1}
                        value={Number(firstBeatMs.toFixed(1))}
                        className="w-28 rounded-md border border-white/15 bg-black/40 px-2 py-1 text-right font-mono text-sm outline-none focus:border-sky-400"
                        onChange={(e) => {
                          const v = Number(e.target.value)
                          if (Number.isFinite(v)) mutate((a) => ({ ...a, firstBeatMs: v }))
                        }}
                      />
                      <span className="text-xs text-white/45">мс</span>
                    </label>
                    <Button size="sm" variant="secondary" onClick={() => nudgeFirstBeat(-10)}>−10 мс</Button>
                    <Button size="sm" variant="secondary" onClick={() => nudgeFirstBeat(10)}>+10 мс</Button>
                    <Button size="sm" variant="secondary" onClick={() => nudgeFirstBeat(-beatMs)}>−1 бит</Button>
                    <Button size="sm" variant="secondary" onClick={() => nudgeFirstBeat(beatMs)}>+1 бит</Button>
                    <Button size="sm" variant="secondary" onClick={setFirstBeatFromPlayhead}>
                      Поставить по playhead
                    </Button>
                  </div>
                  <div className="mt-2 flex items-center justify-between text-xs text-white/45">
                    <span>
                      Период бита: {(beatMs).toFixed(2)} мс · смещение от исходного: {firstBeatDelta >= 0 ? '+' : ''}
                      {firstBeatDelta.toFixed(1)} мс
                    </span>
                    <button
                      type="button"
                      className="underline decoration-dotted hover:text-white/80"
                      onClick={() => mutate((a) => ({ ...a, firstBeatMs: initialFirstBeatRef.current }))}
                    >
                      Вернуть исходный 1-й бит
                    </button>
                  </div>
                </div>

                {/* Cue */}
                <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
                  <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-white/50">
                    Cue points
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {hotCues.map((cue, slot) => {
                      const color = cue?.color || CUE_COLORS[slot % CUE_COLORS.length]!
                      const active = slot === selectedSlot
                      return (
                        <button
                          key={slot}
                          type="button"
                          title={cue ? 'Клик — прыжок на cue, перетаскивание на волне — перемещение, ПКМ — удалить' : 'Выбрать слот'}
                          onClick={() => {
                            setSelectedSlot(slot)
                            if (cue) seek(cue.positionMs)
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault()
                            clearHotCue(slot)
                          }}
                          className={`flex w-[calc(25%-6px)] min-w-[92px] flex-col items-start rounded-lg border px-2 py-1.5 text-left transition-colors ${
                            active ? 'border-white/70 bg-white/10' : 'border-white/10 hover:bg-white/5'
                          }`}
                          style={{ boxShadow: active ? `inset 0 -2px 0 ${color}` : undefined }}
                        >
                          <span className="flex items-center gap-1.5 text-xs font-semibold">
                            <span
                              className="inline-block h-2.5 w-2.5 rounded-sm"
                              style={{ backgroundColor: cue ? color : 'transparent', border: `1px solid ${color}` }}
                            />
                            Cue {slot + 1}
                          </span>
                          <span className="font-mono text-[11px] text-white/60">
                            {cue ? fmtTime(cue.positionMs, true) : '— не задан —'}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <Button size="sm" variant="secondary" onClick={() => setHotCueAtPlayhead(selectedSlot)}>
                      Поставить Cue {selectedSlot + 1} в playhead
                    </Button>
                    <Button size="sm" variant="secondary" disabled={!selectedCue} onClick={() => clearHotCue(selectedSlot)}>
                      Удалить Cue {selectedSlot + 1}
                    </Button>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-white/10 pt-3">
                    <Button size="sm" variant="secondary" onClick={setMainCueAtPlayhead}>
                      Main cue в playhead
                    </Button>
                    {analysis.mainCueMs != null ? (
                      <>
                        <span className="font-mono text-xs text-white/70">
                          {fmtTime(analysis.mainCueMs, true)}
                        </span>
                        <button
                          type="button"
                          className="text-xs text-white/45 underline decoration-dotted hover:text-white/80"
                          onClick={clearMainCue}
                        >
                          удалить
                        </button>
                      </>
                    ) : (
                      <span className="text-xs text-white/45">не задан</span>
                    )}
                    <span className="ml-auto text-[11px] text-white/35">
                      Space — play · клик по волне — перемотка · Q — main cue · W — выбранный cue · 1–8 — слот
                    </span>
                  </div>
                </div>
              </div>

              <div className="px-4 pb-3 pt-2 text-[11px] text-white/30">
                Перетаскивайте маркеры cue на верхней волне; на нижней — двигайте рамку окна просмотра целиком
                или тяните за её края, чтобы менять масштаб. Колесо мыши над волной — зум по ступеням вокруг
                курсора; во время проигрывания волна плавно следует за playhead. Изменения сохраняются в
                локальном анализе трека и применяются при экспорте.
              </div>
            </>
          ) : !busy && !error ? (
            <div className="flex h-[300px] items-center justify-center text-sm text-white/50">Нет данных анализа</div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
