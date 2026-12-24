import { Undo2, Wand2, X } from 'lucide-react'
import { cn } from '../../lib/cn'
import { useI18n } from '../../lib/i18n'
import type { EnergyArcPreset, SetBuildOptions, SetEvaluation, SetVariant } from '../../lib/tauri-set-builder'

type SmartSetPanelProps = {
  open: boolean
  options: SetBuildOptions
  onChangeOptions: (next: SetBuildOptions) => void
  onBuild: () => void
  building: boolean
  variants: SetVariant[]
  activeVariantIndex: number
  onSelectVariant: (idx: number) => void
  canUndo: boolean
  onUndo: () => void
  evaluation: SetEvaluation | null
  trackCount: number
  onClose: () => void
}

function targetArcPoints(arc: EnergyArcPreset, count: number): number[] {
  const n = Math.max(2, count)
  const out: number[] = []
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1)
    if (arc === 'steady') out.push(0.5)
    else if (arc === 'warmup') out.push(0.2 + 0.6 * t)
    else if (arc === 'cooldown') out.push(0.85 - 0.6 * t)
    else {
      const pts: Array<[number, number]> = [
        [0, 0.25],
        [0.42, 0.78],
        [0.58, 0.6],
        [0.82, 0.95],
        [1, 0.72],
      ]
      let y = 0.72
      for (let k = 0; k < pts.length - 1; k++) {
        const [x0, y0] = pts[k]!
        const [x1, y1] = pts[k + 1]!
        if (t <= x1) {
          y = y0 + ((y1 - y0) * (t - x0)) / Math.max(1e-6, x1 - x0)
          break
        }
      }
      out.push(y)
    }
  }
  return out
}

export function SmartSetPanel({
  open,
  options,
  onChangeOptions,
  onBuild,
  building,
  variants,
  activeVariantIndex,
  onSelectVariant,
  canUndo,
  onUndo,
  evaluation,
  trackCount,
  onClose,
}: SmartSetPanelProps) {
  const { tr } = useI18n()
  if (!open) return null

  const arcOptions: Array<{ id: EnergyArcPreset; label: string }> = [
    { id: 'peak_wave', label: tr('Волна', 'Peak wave') },
    { id: 'warmup', label: tr('Разогрев', 'Warm-up') },
    { id: 'steady', label: tr('Ровный', 'Steady') },
    { id: 'cooldown', label: tr('Спад', 'Cool-down') },
  ]

  const w = 180
  const h = 36
  const pad = 4
  const targetPts = targetArcPoints(options.arc, Math.max(2, trackCount))
  const targetPath = targetPts
    .map((v, i) => {
      const x = pad + (i / Math.max(1, targetPts.length - 1)) * (w - pad * 2)
      const y = h - pad - v * (h - pad * 2)
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')

  const energyDots = evaluation?.energyProfile ?? []
  const missingFeatures =
    evaluation != null ? Math.max(0, trackCount - evaluation.analyzedFeaturesCount) : 0

  return (
    <div className="mt-2 rounded-xl border border-teal-400/25 bg-[#090e18]/95 px-3 py-2.5 shadow-lg">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 rounded-lg border border-white/[0.08] bg-black/30 p-0.5">
            {arcOptions.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => onChangeOptions({ ...options, arc: opt.id })}
                className={cn(
                  'rounded-md px-2 py-1 text-[11px] font-medium transition',
                  options.arc === opt.id
                    ? 'bg-teal-500/25 text-teal-200'
                    : 'text-white/55 hover:bg-white/[0.06] hover:text-white/85',
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-white/75">
            <input
              type="checkbox"
              className="app-checkbox"
              checked={options.lockFirst}
              onChange={(e) => onChangeOptions({ ...options, lockFirst: e.target.checked })}
            />
            <span>{tr('Закрепить 1-й', 'Lock 1st')}</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-white/75">
            <input
              type="checkbox"
              className="app-checkbox"
              checked={options.lockLast}
              onChange={(e) => onChangeOptions({ ...options, lockLast: e.target.checked })}
            />
            <span>{tr('Закрепить посл.', 'Lock last')}</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-white/75">
            <input
              type="checkbox"
              className="app-checkbox"
              checked={options.avoidSameArtist}
              onChange={(e) => onChangeOptions({ ...options, avoidSameArtist: e.target.checked })}
            />
            <span>{tr('Разводить артистов', 'Spread artists')}</span>
          </label>

          <div className="flex items-center gap-1 rounded-lg border border-white/[0.08] bg-black/30 px-1.5 py-0.5 text-[11px] text-white/65">
            <span>{tr('Лимит:', 'Limit:')}</span>
            <select
              value={
                options.targetCount != null
                  ? 'count'
                  : options.targetMinutes != null
                    ? 'minutes'
                    : 'all'
              }
              onChange={(e) => {
                const mode = e.target.value
                if (mode === 'all') {
                  onChangeOptions({ ...options, targetCount: null, targetMinutes: null })
                } else if (mode === 'count') {
                  onChangeOptions({
                    ...options,
                    targetCount: Math.min(Math.max(2, Math.floor(trackCount * 0.7)), Math.max(2, trackCount)),
                    targetMinutes: null,
                  })
                } else {
                  onChangeOptions({ ...options, targetCount: null, targetMinutes: 60 })
                }
              }}
              className="bg-transparent text-[11px] text-white/90 focus:outline-none"
            >
              <option value="all" className="bg-[#0b101b]">{tr('все', 'all')}</option>
              <option value="count" className="bg-[#0b101b]">{tr('треков', 'tracks')}</option>
              <option value="minutes" className="bg-[#0b101b]">{tr('минут', 'min')}</option>
            </select>
            {options.targetCount != null ? (
              <input
                type="number"
                min={2}
                max={Math.max(2, trackCount)}
                value={options.targetCount}
                onChange={(e) => {
                  const v = Math.max(2, Number(e.target.value) || 2)
                  onChangeOptions({ ...options, targetCount: v, targetMinutes: null })
                }}
                className="w-11 rounded border border-white/10 bg-black/40 px-1 py-0.5 text-center font-mono text-[11px] text-white focus:border-teal-400/50 focus:outline-none"
              />
            ) : options.targetMinutes != null ? (
              <input
                type="number"
                min={5}
                max={600}
                value={options.targetMinutes}
                onChange={(e) => {
                  const v = Math.max(5, Number(e.target.value) || 60)
                  onChangeOptions({ ...options, targetCount: null, targetMinutes: v })
                }}
                className="w-12 rounded border border-white/10 bg-black/40 px-1 py-0.5 text-center font-mono text-[11px] text-white focus:border-teal-400/50 focus:outline-none"
              />
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <svg
            width={w}
            height={h}
            viewBox={`0 0 ${w} ${h}`}
            className="hidden rounded border border-white/[0.06] bg-black/30 sm:block"
            aria-hidden
          >
            <path
              d={targetPath}
              fill="none"
              stroke="rgba(45,212,191,0.75)"
              strokeWidth="1.5"
              strokeDasharray="3 3"
            />
            {energyDots.map((val, i) => {
              if (val == null) return null
              const x = pad + (i / Math.max(1, energyDots.length - 1)) * (w - pad * 2)
              const y = h - pad - Math.max(0, Math.min(1, val)) * (h - pad * 2)
              return <circle key={i} cx={x} cy={y} r="2.2" fill="rgba(56,189,248,0.95)" />
            })}
          </svg>

          <button
            type="button"
            onClick={onBuild}
            disabled={building || trackCount < 2}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-gradient-to-r from-teal-500 to-sky-500 px-3 text-xs font-semibold text-white transition hover:from-teal-400 hover:to-sky-400 disabled:opacity-40"
          >
            <Wand2 className="h-3.5 w-3.5" />
            <span>{building ? tr('Собираю…', 'Building…') : tr('Собрать', 'Build')}</span>
          </button>

          {canUndo ? (
            <button
              type="button"
              onClick={onUndo}
              title={tr('Вернуть предыдущий порядок', 'Restore previous order')}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-white/[0.12] bg-white/[0.05] px-2.5 text-xs text-white/80 transition hover:bg-white/[0.1]"
            >
              <Undo2 className="h-3.5 w-3.5" />
              <span>{tr('Отменить', 'Undo')}</span>
            </button>
          ) : null}

          <button
            type="button"
            onClick={onClose}
            className="grid h-7 w-7 place-items-center rounded-md text-white/45 hover:bg-white/10 hover:text-white"
            aria-label={tr('Закрыть', 'Close')}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {variants.length > 0 || missingFeatures > 0 ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {variants.map((v, idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => onSelectVariant(idx)}
                className={cn(
                  'rounded-md border px-2 py-0.5 font-mono text-[11px] transition',
                  idx === activeVariantIndex
                    ? 'border-sky-400/50 bg-sky-500/20 text-sky-200'
                    : 'border-white/[0.08] bg-white/[0.03] text-white/60 hover:bg-white/[0.08] hover:text-white',
                )}
              >
                {tr(`Вариант ${idx + 1}`, `Option ${idx + 1}`)} · {Math.round(v.evaluation.averageScore)}%
              </button>
            ))}
          </div>
          {missingFeatures > 0 ? (
            <span className="text-[11px] text-amber-200/75">
              {tr(
                `Нет глубокого анализа (энергия/грув/LUFS) у ${missingFeatures} из ${trackCount} — переанализируйте треки для максимальной точности.`,
                `Missing deep analysis (energy/groove/LUFS) for ${missingFeatures} of ${trackCount} — re-analyze tracks for best results.`,
              )}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
