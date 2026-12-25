import { useCallback, useEffect, useRef, useState } from 'react'
import { cn } from '../lib/cn'
import { formatDuration } from '../lib/format'
import { useAppearance } from '../lib/appearance'
import { useI18n } from '../lib/i18n'
import { yieldToMainThread } from '../lib/yield-main-thread'

const WAVEFORM_BAR_COUNT = 520
const waveformSessionCache = new Map<string, Float32Array>()

/**
 * Извлекает динамичную огибающую волны (RMS + Peak гибрид) и нормирует по
 * 5–98 перцентилю с контрастной кривой: мощные «кирпичные» треки показывают
 * читаемую разницу между дропом, грувом и ямами вместо сплошного забора.
 */
async function extractPeaks(
  audioBuffer: AudioBuffer,
  barCount: number,
  isCancelled: () => boolean,
): Promise<Float32Array | null> {
  const channels = audioBuffer.numberOfChannels
  const len = audioBuffer.length
  const samplesPerBar = Math.max(1, Math.floor(len / barCount))
  const raw = new Float32Array(barCount)
  const channelData = Array.from({ length: channels }, (_, c) => audioBuffer.getChannelData(c))
  const yieldEvery = 24
  const chCount = Math.max(1, channels)

  for (let i = 0; i < barCount; i++) {
    if (isCancelled()) return null
    const start = i * samplesPerBar
    const end = Math.min(start + samplesPerBar, len)
    const count = Math.max(1, end - start)
    // Прореживание внутри длинного окна ускоряет расчёт без потери формы огибающей.
    const step = Math.max(1, Math.floor(count / 256))
    let sumSq = 0
    let maxPeak = 0
    let sampled = 0

    for (let si = start; si < end; si += step) {
      let sum = 0
      for (let c = 0; c < channels; c++) {
        sum += channelData[c]?.[si] ?? 0
      }
      const s = sum / chCount
      const abs = Math.abs(s)
      sumSq += s * s
      if (abs > maxPeak) maxPeak = abs
      sampled += 1
    }

    const rms = sampled > 0 ? Math.sqrt(sumSq / sampled) : 0
    raw[i] = rms * 0.78 + maxPeak * 0.22

    if ((i + 1) % yieldEvery === 0) await yieldToMainThread()
  }

  if (isCancelled()) return null

  const sorted = Array.from(raw).sort((a, b) => a - b)
  const pLow = sorted[Math.floor(sorted.length * 0.05)] ?? 0
  const pHigh = sorted[Math.floor(sorted.length * 0.98)] ?? 1
  const range = Math.max(0.0001, pHigh - pLow)

  const out = new Float32Array(barCount)
  for (let i = 0; i < barCount; i++) {
    const norm = Math.max(0, Math.min(1, (raw[i]! - pLow) / range))
    const shaped = Math.pow(norm, 1.35)
    out[i] = raw[i]! <= 0.0005 ? 0 : Math.max(0.08, Math.min(1, shaped))
  }
  return out
}

type PlayerWaveformProps = {
  audioUrl: string
  currentTime: number
  duration: number
  onSeek: (seconds: number) => void
  className?: string
}

export function PlayerWaveform({ audioUrl, currentTime, duration, onSeek, className }: PlayerWaveformProps) {
  const { tr } = useI18n()
  const { resolvedTheme } = useAppearance()
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [peaks, setPeaks] = useState<Float32Array | null>(null)
  const [decodeError, setDecodeError] = useState(false)
  const [loading, setLoading] = useState(true)
  const [layout, setLayout] = useState({ w: 0, h: 0 })
  const [dragging, setDragging] = useState(false)
  const [hoverRel, setHoverRel] = useState<number | null>(null)

  useEffect(() => {
    let cancelled = false
    const ac = new AbortController()
    setPeaks(null)
    setDecodeError(false)
    setLoading(true)

    const run = async () => {
      const ctx = new AudioContext()
      try {
        const cacheKey = `${audioUrl}::v2-rms::${WAVEFORM_BAR_COUNT}`
        const cached = waveformSessionCache.get(cacheKey)
        if (cached) {
          setPeaks(cached)
          setLoading(false)
          return
        }

        const res = await fetch(audioUrl, { signal: ac.signal })
        if (!res.ok) throw new Error(String(res.status))
        const arr = await res.arrayBuffer()
        const audioBuf = await ctx.decodeAudioData(arr.slice(0))
        if (cancelled) return
        const nextPeaks = await extractPeaks(audioBuf, WAVEFORM_BAR_COUNT, () => cancelled)
        if (!nextPeaks || cancelled) return
        waveformSessionCache.set(cacheKey, nextPeaks)
        setPeaks(nextPeaks)
      } catch (e) {
        if (cancelled || (e instanceof DOMException && e.name === 'AbortError')) return
        setDecodeError(true)
      } finally {
        if (!cancelled) setLoading(false)
        void ctx.close().catch(() => {})
      }
    }

    void run()
    return () => {
      cancelled = true
      ac.abort()
    }
  }, [audioUrl])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const update = () => {
      const w = Math.floor(el.clientWidth)
      const h = Math.floor(el.clientHeight)
      setLayout((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
    }
    const ro = new ResizeObserver(update)
    ro.observe(el)
    update()
    return () => ro.disconnect()
  }, [])

  const seekFromClientX = useCallback(
    (clientX: number) => {
      const canvas = canvasRef.current
      const el = wrapRef.current
      if ((!canvas && !el) || duration <= 0) return
      const rect = (canvas ?? el)!.getBoundingClientRect()
      const pct = rect.width > 0 ? (clientX - rect.left) / rect.width : 0
      const t = Math.max(0, Math.min(duration, pct * duration))
      onSeek(t)
    },
    [duration, onSeek],
  )

  useEffect(() => {
    if (!dragging) return
    const move = (e: PointerEvent) => seekFromClientX(e.clientX)
    const up = () => setDragging(false)
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }
  }, [dragging, seekFromClientX])

  const draw = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas || layout.w <= 0 || layout.h <= 0) return
    const w = layout.w
    const h = layout.h
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    canvas.width = Math.floor(w * dpr)
    canvas.height = Math.floor(h * dpr)
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)

    const isLight = resolvedTheme === 'light'
    const progress = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0

    if (!peaks || decodeError) {
      ctx.fillStyle = isLight ? 'rgba(100, 116, 139, 0.25)' : 'rgba(148, 163, 184, 0.22)'
      ctx.fillRect(0, h / 2 - 1.5, w, 3)
      ctx.fillStyle = isLight ? '#0284c7' : '#38bdf8'
      ctx.fillRect(0, h / 2 - 1.5, w * progress, 3)
      if (duration > 0) {
        const px = progress * w
        ctx.strokeStyle = isLight ? '#0284c7' : '#38bdf8'
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.moveTo(px, 4)
        ctx.lineTo(px, h - 4)
        ctx.stroke()
      }
      return
    }

    const desiredStep = 3.25
    const drawBars = Math.max(1, Math.floor(w / desiredStep))
    const step = w / drawBars
    const barW = Math.max(1.2, Math.min(2.4, step * 0.62))
    const midY = h / 2
    const maxAmp = Math.max(4, midY - 2)

    // Градиент проигранной части (sky → indigo)
    const playedGrad = ctx.createLinearGradient(0, midY - maxAmp, 0, midY + maxAmp)
    if (isLight) {
      playedGrad.addColorStop(0, '#0284c7')
      playedGrad.addColorStop(0.5, '#2563eb')
      playedGrad.addColorStop(1, '#4f46e5')
    } else {
      playedGrad.addColorStop(0, '#38bdf8')
      playedGrad.addColorStop(0.5, '#60a5fa')
      playedGrad.addColorStop(1, '#818cf8')
    }

    const totalPeaks = peaks.length
    for (let i = 0; i < drawBars; i++) {
      const f0 = (i / drawBars) * totalPeaks
      const f1 = ((i + 1) / drawBars) * totalPeaks
      const b0 = Math.max(0, Math.min(totalPeaks - 1, Math.floor(f0)))
      const b1 = Math.max(b0, Math.min(totalPeaks - 1, Math.ceil(f1) - 1))
      let sum = 0
      let maxV = 0
      const cnt = b1 - b0 + 1
      for (let b = b0; b <= b1; b++) {
        const v = peaks[b]!
        sum += v
        if (v > maxV) maxV = v
      }
      const val = (sum / cnt) * 0.65 + maxV * 0.35
      const amp = Math.max(1.5, val * maxAmp)
      const x = i * step + (step - barW) / 2
      const t = (i + 0.5) / drawBars
      const isPast = t <= progress
      const isHover = hoverRel != null && t > progress && t <= hoverRel

      ctx.fillStyle = isPast
        ? playedGrad
        : isHover
          ? isLight
            ? 'rgba(2, 132, 199, 0.36)'
            : 'rgba(56, 189, 248, 0.36)'
          : isLight
            ? 'rgba(100, 116, 139, 0.34)'
            : 'rgba(148, 163, 184, 0.28)'

      const y = midY - amp
      const bh = amp * 2
      if (ctx.roundRect) {
        ctx.beginPath()
        ctx.roundRect(x, y, barW, bh, 1)
        ctx.fill()
      } else {
        ctx.fillRect(x, y, barW, bh)
      }
    }

    // Hover preview hairline
    if (hoverRel != null && duration > 0) {
      const hx = hoverRel * w
      ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.35)' : 'rgba(255, 255, 255, 0.32)'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(hx, 3)
      ctx.lineTo(hx, h - 3)
      ctx.stroke()
    }

    // Playhead hairline
    if (duration > 0) {
      const px = progress * w
      ctx.strokeStyle = isLight ? '#0284c7' : '#38bdf8'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(px, 2)
      ctx.lineTo(px, h - 2)
      ctx.stroke()
    }
  }, [peaks, decodeError, currentTime, duration, layout.w, layout.h, hoverRel, resolvedTheme])

  useEffect(() => {
    draw()
  }, [draw])

  return (
    <div
      ref={wrapRef}
      className={cn('relative flex min-h-0 flex-col', className)}
      onPointerDown={(e) => {
        if (duration <= 0) return
        e.preventDefault()
        setDragging(true)
        seekFromClientX(e.clientX)
      }}
      onPointerMove={(e) => {
        const target = canvasRef.current ?? wrapRef.current
        if (!target) return
        const rect = target.getBoundingClientRect()
        if (rect.width <= 0) return
        setHoverRel(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)))
      }}
      onPointerLeave={() => setHoverRel(null)}
      onPointerUp={(e) => {
        setDragging(false)
        try {
          ;(e.target as HTMLElement).releasePointerCapture?.(e.pointerId)
        } catch {
          // ignore
        }
      }}
      onPointerCancel={() => setDragging(false)}
      role="slider"
      aria-label={tr('Позиция воспроизведения', 'Playback position')}
      aria-valuenow={Math.round(currentTime)}
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      tabIndex={0}
      onKeyDown={(e) => {
        if (duration <= 0) return
        const step = Math.max(1, duration * 0.02)
        if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
          e.preventDefault()
          onSeek(Math.max(0, currentTime - step))
        } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
          e.preventDefault()
          onSeek(Math.min(duration, currentTime + step))
        }
      }}
    >
      {loading ? (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-xs text-white/40">
          {tr('Загрузка волны…', 'Loading waveform…')}
        </div>
      ) : null}
      {hoverRel != null && duration > 0 && !loading ? (
        <div
          className="pointer-events-none absolute top-0.5 z-20 -translate-x-1/2 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10px] text-white/90 tabular-nums ring-1 ring-white/15"
          style={{ left: `${Math.max(6, Math.min(94, hoverRel * 100))}%` }}
        >
          {formatDuration(hoverRel * duration)}
        </div>
      ) : null}
      <canvas
        ref={canvasRef}
        className={`block min-h-0 w-full flex-1 ${loading ? 'opacity-0' : ''}`}
        style={{ touchAction: 'none' }}
      />
    </div>
  )
}
