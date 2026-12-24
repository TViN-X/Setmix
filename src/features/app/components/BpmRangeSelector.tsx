import { useI18n } from '../../../lib/i18n'
import {
  BPM_RANGE_PRESETS,
  inferAnalysisProfile,
  normalizeBpmRange,
  type AnalysisProfile,
  type BpmRange,
} from '../bpm-range'

type BpmRangeSelectorProps = {
  value: BpmRange
  onChange: (next: BpmRange) => void
}

export function BpmRangeSelector({ value, onChange }: BpmRangeSelectorProps) {
  const { tr } = useI18n()
  const activeProfile: AnalysisProfile = value.profile ?? inferAnalysisProfile(value.min, value.max)

  const applyRange = (min: number, max: number, profile?: AnalysisProfile) => {
    onChange(normalizeBpmRange(min, max, profile))
  }

  return (
    <div className="mt-3 rounded-xl border border-white/10 bg-white/[0.03] p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-white/80">
          {tr('Диапазон поиска BPM', 'BPM search range')}
        </span>
        <span className="font-mono text-xs text-sky-300">
          {value.min}–{value.max} BPM
        </span>
      </div>

      <div className="mt-2 flex flex-wrap gap-1.5">
        {BPM_RANGE_PRESETS.map((preset) => {
          const active =
            value.min === preset.min &&
            value.max === preset.max &&
            activeProfile === preset.profile
          const isHighBpm = preset.profile === 'high_bpm'
          return (
            <button
              key={preset.label}
              type="button"
              onClick={() => applyRange(preset.min, preset.max, preset.profile)}
              className={
                active
                  ? isHighBpm
                    ? 'rounded-lg border border-emerald-400/60 bg-emerald-500/20 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 transition'
                    : 'rounded-lg border border-sky-400/60 bg-sky-500/20 px-2.5 py-1 text-[11px] font-semibold text-sky-200 transition'
                  : 'rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-white/65 transition hover:bg-white/10 hover:text-white'
              }
            >
              {preset.label}
            </button>
          )
        })}
      </div>

      {activeProfile === 'high_bpm' ? (
        <div className="mt-2 rounded-lg border border-emerald-400/20 bg-emerald-500/[0.08] px-2.5 py-1.5 text-[11px] text-emerald-200/90">
          {tr(
            'Шаблон DnB / High BPM: 4-дольная сетка по ударам бочки (1) и снэйра (2, 4) с защитой от саб-баса.',
            'DnB / High BPM template: 4-beat bar lock on kick (1) and snare (2, 4) with sub-bass rejection.',
          )}
        </div>
      ) : null}

      <div className="mt-2.5 flex items-center gap-2 text-xs text-white/60">
        <label className="flex items-center gap-1.5">
          <span>{tr('От', 'Min')}</span>
          <input
            type="number"
            min={40}
            max={240}
            value={value.min}
            onChange={(e) => {
              const nextMin = Number(e.target.value)
              applyRange(nextMin, value.max, inferAnalysisProfile(nextMin, value.max))
            }}
            className="h-7 w-16 rounded-md border border-white/15 bg-black/30 px-2 font-mono text-xs text-white outline-none focus:border-sky-400/70"
          />
        </label>
        <span>–</span>
        <label className="flex items-center gap-1.5">
          <span>{tr('До', 'Max')}</span>
          <input
            type="number"
            min={50}
            max={250}
            value={value.max}
            onChange={(e) => {
              const nextMax = Number(e.target.value)
              applyRange(value.min, nextMax, inferAnalysisProfile(value.min, nextMax))
            }}
            className="h-7 w-16 rounded-md border border-white/15 bg-black/30 px-2 font-mono text-xs text-white outline-none focus:border-sky-400/70"
          />
        </label>
        <span className="ml-auto text-[10px] text-white/35">40–250</span>
      </div>
    </div>
  )
}
