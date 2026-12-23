/**
 * Палитра и цветовая модель волны в духе Traktor.
 *
 * В Traktor волна не «три разноцветные полосы», а единая картинка: в
 * широких/громких местах виден красно-оранжевый бас, в теле — фиолетово-
 * синий, на тихих хвостах — голубой. Поэтому цвет столбца считается как
 * взвешенная смесь трёх полос (вес — куб отношения громкости полосы к её
 * типичному уровню в этом треке), а высота — по максимальной полосе.
 */
export const WAVE_BAND_COLORS: readonly [number, number, number][] = [
  [255, 62, 14], // бас — красно-оранжевый
  [110, 70, 250], // середина — фиолетово-синий
  [60, 200, 255], // верх — голубой
]

/** Медианные уровни полос трека (нормировка, чтобы цвета не зависели от громкости мастера). */
export type WaveMedians = [number, number, number]

export function computeWaveMedians(bins: Uint8Array): WaveMedians {
  const total = Math.floor(bins.length / 3)
  if (total <= 0) return [1, 1, 1]
  // Для медианы достаточно выборки: 4096 столбцов на трек.
  const step = Math.max(1, Math.floor(total / 4096))
  const samples: [number[], number[], number[]] = [[], [], []]
  for (let i = 0; i < total; i += step) {
    samples[0]!.push(bins[i * 3] ?? 0)
    samples[1]!.push(bins[i * 3 + 1] ?? 0)
    samples[2]!.push(bins[i * 3 + 2] ?? 0)
  }
  const med = (arr: number[]) => {
    const sorted = arr.slice().sort((a, b) => a - b)
    const m = sorted[Math.floor(sorted.length / 2)] ?? 0
    return Math.max(1, m)
  }
  return [med(samples[0]), med(samples[1]), med(samples[2])]
}

/**
 * Цвет одного столбца волны (RGB 0..255) по громкостям полос 0..127 и
 * медианам трека. Экспонента 3 даёт контраст: у баса в 2 раза выше обычного
 * уровня вес больше в 8 раз — пики становятся красно-оранжевыми.
 */
export function waveColumnColor(
  low: number,
  mid: number,
  high: number,
  medians: WaveMedians,
): [number, number, number] {
  const w0 = (low / medians[0]) ** 3
  const w1 = (mid / medians[1]) ** 3
  const w2 = (high / medians[2]) ** 3
  const sum = w0 + w1 + w2
  if (sum <= 0) return [40, 44, 60]
  const c0 = WAVE_BAND_COLORS[0]!
  const c1 = WAVE_BAND_COLORS[1]!
  const c2 = WAVE_BAND_COLORS[2]!
  return [
    Math.round((w0 * c0[0] + w1 * c1[0] + w2 * c2[0]) / sum),
    Math.round((w0 * c0[1] + w1 * c1[1] + w2 * c2[1]) / sum),
    Math.round((w0 * c0[2] + w1 * c1[2] + w2 * c2[2]) / sum),
  ]
}

/** Полувысота огибающей столбца: по самой громкой полосе. */
export function waveEnvelopeHalf(low: number, mid: number, high: number, halfH: number): number {
  const peak = Math.max(low, mid, high)
  return Math.pow(peak / 127, 0.85) * halfH
}

/**
 * Заливка столбца волны с вертикальной светотенью: середина чуть темнее,
 * к вершинам амплитуды цвет светлеет. `depth` — 0 в центре, 1 на вершине.
 */
export function waveColumnStyle(rgb: [number, number, number], depth: number): string {
  const f = 0.78 + 0.22 * Math.pow(Math.max(0, Math.min(1, depth)), 1.5)
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v * f)))
  return `rgb(${clamp(rgb[0])},${clamp(rgb[1])},${clamp(rgb[2])})`
}
