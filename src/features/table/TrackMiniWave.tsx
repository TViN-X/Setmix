import { useEffect, useMemo, useRef } from 'react'
import { computeWaveMedians, waveColumnColor, waveEnvelopeHalf } from '../app/wave-colors'

/**
 * Мини-волна трека для таблицы: та же цветовая модель Traktor, что и в
 * редакторе (красный бас → фиолетовая середина → голубой верх, высота по
 * самой громкой полосе), только сжатая в маленький canvas.
 * `bins` — null, пока анализ трека ещё не сохранён.
 */
export function TrackMiniWave({ bins, title }: { bins: Uint8Array | null; title?: string }) {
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
    ctx.clearRect(0, 0, W, H)
    if (!bins || bins.length < 3) return
    const totalBins = Math.floor(bins.length / 3)
    if (totalBins <= 0) return
    const centerY = H / 2
    const halfH = H / 2 - 2
    ctx.globalCompositeOperation = 'source-over'
    for (let px = 0; px < W; px++) {
      const b0 = Math.min(totalBins - 1, Math.floor((px / W) * totalBins))
      const b1 = Math.min(totalBins - 1, Math.floor(((px + 1) / W) * totalBins))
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
  }, [bins, medians])

  return (
    <div className="flex min-w-0 items-center justify-center" title={title}>
      {bins ? (
        <canvas ref={canvasRef} className="block h-[34px] w-full max-w-[128px] rounded-sm bg-black/30" aria-hidden />
      ) : (
        <div className="flex h-[34px] w-full max-w-[128px] items-center justify-center rounded-sm border border-dashed border-[rgb(var(--border))]/50 text-[10px] text-[rgb(var(--muted))]/70">
          {title ? '—' : ''}
        </div>
      )}
    </div>
  )
}
