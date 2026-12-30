import { memo, useEffect, useMemo, useRef } from 'react'
import { useAppearance } from '../../lib/appearance'
import { computeWaveMedians, drawTraktorWaveform } from '../app/wave-colors'

/**
 * Мини-волна трека для таблицы: многослойная палитра Traktor Spectrum,
 * единая с редактором (внешняя насыщенная оболочка, яркое тело, светящееся ядро).
 * `bins` — null, пока анализ трека ещё не сохранён.
 */
export const TrackMiniWave = memo(function TrackMiniWave({ bins, title }: { bins: Uint8Array | null; title?: string }) {
  const { waveformTheme, resolvedTheme } = useAppearance()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const medians = useMemo(() => (bins ? computeWaveMedians(bins) : ([1, 1, 1] as [number, number, number])), [bins])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const W = 128
    const H = 34
    const dpr = window.devicePixelRatio || 1
    canvas.width = Math.floor(W * dpr)
    canvas.height = Math.floor(H * dpr)
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = resolvedTheme === 'light' ? '#f4f7fb' : '#06080d'
    ctx.fillRect(0, 0, W, H)
    if (!bins || bins.length < 3) return
    const totalBins = Math.floor(bins.length / 3)
    if (totalBins <= 0) return
    drawTraktorWaveform(ctx, bins, medians, W, H / 2, H / 2 - 2, 0, totalBins, 'mini', waveformTheme, resolvedTheme)
  }, [bins, medians, waveformTheme, resolvedTheme])

  return (
    <div className="flex min-w-0 items-center justify-center" title={title}>
      {bins ? (
        <canvas
          ref={canvasRef}
          className="block h-[34px] w-full max-w-[128px] rounded-[4px] border border-white/[0.08] bg-[#06080d]"
          aria-hidden
        />
      ) : (
        <div className="flex h-[34px] w-full max-w-[128px] items-center justify-center gap-[3px] rounded-[4px] border border-white/[0.06] bg-white/[0.015] px-2">
          {[32, 58, 42, 76, 52, 86, 48, 64, 34].map((pct, i) => (
            <span
              key={i}
              className="w-[3px] rounded-full bg-white/[0.14]"
              style={{ height: `${Math.round((pct / 100) * 20)}px` }}
              aria-hidden
            />
          ))}
        </div>
      )}
    </div>
  )
})
