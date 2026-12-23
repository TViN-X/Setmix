import { useCallback, useEffect, useRef, useState } from 'react'
import { cn } from '../lib/cn'
import { yieldToMainThread } from '../lib/yield-main-thread'

const WAVEFORM_BAR_COUNT = 520
const waveformSessionCache = new Map<string, Float32Array>()

async function extractPeaks(
  audioBuffer: AudioBuffer,
  barCount: number,
  isCancelled: () => boolean,
): Promise<Float32Array | null> {
  const channels = audioBuffer.numberOfChannels
  const len = audioBuffer.length
  const samplesPerBar = Math.max(1, Math.floor(len / barCount))
  const out = new Float32Array(barCount)
  const channelData = Array.from({ length: channels }, (_, c) => audioBuffer.getChannelData(c))
  const yieldEvery = 16
  for (let i = 0; i < barCount; i++) {
    if (isCancelled()) return null
    const start = i * samplesPerBar
    const end = Math.min(start + samplesPerBar, len)
    let max = 0
    for (let si = start; si < end; si++) {
      let sum = 0
      for (let c = 0; c < channels; c++) {
        sum += Math.abs(channelData[c]?.[si] ?? 0)
      }
      const avg = sum / Math.max(1, channels)
      if (avg > max) max = avg
    }
    out[i] = Math.sqrt(max)
    if ((i + 1) % yieldEvery === 0) await yieldToMainThread()
  }
  if (isCancelled()) return null
  let m = 0.0001
  for (let i = 0; i < barCount; i++) {
    if (out[i] > m) m = out[i]
  }
  for (let i = 0; i < barCount; i++) {
    out[i] = out[i] / m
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
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [peaks, setPeaks] = useState<Float32Array | null>(null)
  const [decodeError, setDecodeError] = useState(false)
  const [loading, setLoading] = useState(true)
  const [layout, setLayout] = useState({ w: 0, h: 0 })
  const [dragging, setDragging] = useState(false)

  useEffect(() => {
    let cancelled = false
    const ac = new AbortController()
    setPeaks(null)
    setDecodeError(false)
    setLoading(true)

    const run = async () => {
      const ctx = new AudioContext()
      try {
        const cacheKey = `${audioUrl}::${WAVEFORM_BAR_COUNT}`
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
        const barCount = WAVEFORM_BAR_COUNT
        const nextPeaks = await extractPeaks(audioBuf, barCount, () => cancelled)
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
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect()
      const w = Math.floor(r.width)
      const h = Math.floor(r.height)
      setLayout((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
    })
    ro.observe(el)
    const r = el.getBoundingClientRect()
    const w0 = Math.floor(r.width)
    const h0 = Math.floor(r.height)
    setLayout((prev) => (prev.w === w0 && prev.h === h0 ? prev : { w: w0, h: h0 }))
    return () => ro.disconnect()
  }, [])

  const seekFromClientX = useCallback(
    (clientX: number) => {
      const canvas = canvasRef.current
      const el = wrapRef.current
      if ((!canvas && !el) || duration <= 0) return
      // Seek by visible waveform area to avoid offset from outer paddings.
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
    canvas.style.width = `${w}px`
    canvas.style.height = `${h}px`
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)

    const progress = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0

    if (!peaks || decodeError) {
      ctx.fillStyle = 'rgba(129, 140, 248, 0.2)'
      ctx.fillRect(0, h / 2 - 2, w, 4)
      ctx.fillStyle = 'rgba(52, 211, 153, 0.85)'
      ctx.fillRect(0, h / 2 - 2, w * progress, 4)
      if (duration > 0) {
        const px = progress * w
        ctx.strokeStyle = 'rgba(255,255,255,0.45)'
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(px, 4)
        ctx.lineTo(px, h - 4)
        ctx.stroke()
      }
      return
    }

    const barCount = peaks.length
    const barW = w / barCount
    const gap = Math.min(1.2, Math.max(0.35, barW * 0.22))
    const bw = Math.max(0.5, barW - gap)
    const midY = h / 2
    const maxAmp = midY - 5

    for (let i = 0; i < barCount; i++) {
      const x = i * barW + gap / 2
      const amp = peaks[i]! * maxAmp
      const t0 = i / barCount
      const t1 = (i + 1) / barCount
      const isPast = progress >= t1 || (progress > t0 && progress >= (t0 + t1) / 2)
      ctx.fillStyle = isPast ? 'rgba(165, 243, 252, 0.9)' : 'rgba(129, 140, 248, 0.35)'
      ctx.fillRect(x, midY - amp, bw, amp * 2)
    }

    if (duration > 0) {
      const px = progress * w
      ctx.strokeStyle = 'rgba(255,255,255,0.55)'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(px, 3)
      ctx.lineTo(px, h - 3)
      ctx.stroke()
    }
  }, [peaks, decodeError, currentTime, duration, layout.w, layout.h])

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
      aria-label="Позиция воспроизведения"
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
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-xs text-[rgb(var(--muted))]">
          Загрузка…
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
