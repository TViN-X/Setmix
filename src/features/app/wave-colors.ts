/**
 * Палитра и попиксельный (ImageData) рендерер волны в стиле Traktor Spectrum.
 *
 * Особенности:
 * - Непрерывное вертикальное затенение (без жёстких трёх полос и белой линии по центру)
 * - Независимый вклад низких/средних/высоких полос в высоту и цвет
 * - Зернистая/волокнистая фактура транзиентов в режиме detail, привязанная к бину
 *   аудио (при прокрутке текстура едет вместе с волной, не «мерцая» на месте)
 */
export const WAVE_BAND_COLORS: readonly [number, number, number][] = [
  [255, 44, 18], // бас — огненно-красный
  [36, 224, 76], // середина — изумрудно-зелёный
  [36, 120, 255], // верх — электрический синий
]

/** Медианные уровни полос трека (нормировка, чтобы цвета не зависели от громкости мастера). */
export type WaveMedians = [number, number, number]

export type TraktorLayerColors = {
  outer: [number, number, number]
  mid: [number, number, number]
  core: [number, number, number]
}

export type TraktorWaveformMode = 'detail' | 'overview' | 'mini'
export type WaveformColorTheme = 'rgb' | 'mono'

function clamp255(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v)
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v
}

function mixRgb(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
): [number, number, number] {
  const k = clamp01(t)
  return [
    a[0] + (b[0] - a[0]) * k,
    a[1] + (b[1] - a[1]) * k,
    a[2] + (b[2] - a[2]) * k,
  ]
}

/** Быстрый детерминированный 2D-хэш в диапазоне [0, 1]. */
function hash2(x: number, y: number): number {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263)
  n = (n ^ (n >>> 13)) >>> 0
  n = Math.imul(n, 1274126177) >>> 0
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295
}

export function computeWaveMedians(bins: Uint8Array): WaveMedians {
  const total = Math.floor(bins.length / 3)
  if (total <= 0) return [1, 1, 1]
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
 * Палитра Traktor Spectrum для одного столбца волны.
 * Возвращает { outer, mid (body), core (highlight) } без выбеленного центра:
 * - бас (kick/sub) → тёмный кармин / огненно-красно-оранжевый / тёплый коралл
 * - бас + середина (полный бит) → кармин / насыщенный розово-маджентовый / мягкий розовый
 * - бас + верх (бочка + хэты) → кармин / пурпурно-маджентовый / лавандовый
 * - середина (вокал / синты / яма) → изумрудный / неоново-зелёный / яркий лайм
 * - середина + верх → лазурно-синий / электрический циан
 * - верх / тихое интро → глубокий кобальт / электрический синий / небесно-голубой
 */
export function traktorSpectrumColors(
  low: number,
  mid: number,
  high: number,
  medians: WaveMedians,
): TraktorLayerColors {
  const nl = low / Math.max(1, medians[0])
  const nm = mid / Math.max(1, medians[1])
  const nh = high / Math.max(1, medians[2])

  const total = nl + nm + nh
  if (total <= 0.001) {
    return {
      outer: [22, 28, 46],
      mid: [36, 48, 76],
      core: [68, 92, 134],
    }
  }

  // Сбалансированные веса: сохраняют зелёные ямы и тёплый розово-красный грув
  const wLow = Math.pow(nl, 2.05)
  const wMid = Math.pow(nm, 1.95)
  const wHigh = Math.pow(nh, 1.85)
  const wSum = wLow + wMid + wHigh + 1e-6

  const rl = wLow / wSum
  const rm = wMid / wSum
  const rh = wHigh / wSum

  const kickOuter: readonly [number, number, number] = [184, 18, 20]
  const kickBody: readonly [number, number, number] = [255, 44, 18]
  const kickHi: readonly [number, number, number] = [255, 104, 50]

  const grooveOuter: readonly [number, number, number] = [200, 20, 40]
  const grooveBody: readonly [number, number, number] = [242, 46, 124]
  const grooveHi: readonly [number, number, number] = [255, 142, 200]

  const lhOuter: readonly [number, number, number] = [184, 24, 60]
  const lhBody: readonly [number, number, number] = [216, 56, 216]
  const lhHi: readonly [number, number, number] = [244, 152, 248]

  const midOuter: readonly [number, number, number] = [18, 168, 52]
  const midBody: readonly [number, number, number] = [36, 224, 76]
  const midHi: readonly [number, number, number] = [120, 255, 146]

  const airOuter: readonly [number, number, number] = [16, 98, 210]
  const airBody: readonly [number, number, number] = [24, 136, 255]
  const airHi: readonly [number, number, number] = [56, 196, 255]

  const highOuter: readonly [number, number, number] = [20, 60, 184]
  const highBody: readonly [number, number, number] = [36, 120, 255]
  const highHi: readonly [number, number, number] = [110, 196, 255]

  let outer: [number, number, number] = [
    rl * kickOuter[0] + rm * midOuter[0] + rh * highOuter[0],
    rl * kickOuter[1] + rm * midOuter[1] + rh * highOuter[1],
    rl * kickOuter[2] + rm * midOuter[2] + rh * highOuter[2],
  ]

  let body: [number, number, number] = [
    rl * kickBody[0] + rm * midBody[0] + rh * highBody[0],
    rl * kickBody[1] + rm * midBody[1] + rh * highBody[1],
    rl * kickBody[2] + rm * midBody[2] + rh * highBody[2],
  ]

  let hi: [number, number, number] = [
    rl * kickHi[0] + rm * midHi[0] + rh * highHi[0],
    rl * kickHi[1] + rm * midHi[1] + rh * highHi[1],
    rl * kickHi[2] + rm * midHi[2] + rh * highHi[2],
  ]

  // Бас + середина: фирменный тёплый розово-маджентовый бит Traktor
  const lowMidBlend = Math.min(1, Math.sqrt(Math.max(0, rl * rm)) * 2.2)
  if (lowMidBlend > 0.05 && rl > 0.14 && rm > 0.12) {
    const t = clamp01(lowMidBlend * 0.9)
    outer = mixRgb(outer, grooveOuter, t * 0.85)
    body = mixRgb(body, grooveBody, t)
    hi = mixRgb(hi, grooveHi, t * 0.9)
  }

  // Бас + верх: пурпурно-лавандовые акценты (бочка + хай-хэт)
  const lowHighBlend = Math.min(1, Math.sqrt(Math.max(0, rl * rh)) * 1.95)
  if (lowHighBlend > 0.06 && rl > 0.18 && rh > 0.18 && rm < rl * 0.95) {
    const t = clamp01(lowHighBlend * 0.72)
    outer = mixRgb(outer, lhOuter, t * 0.75)
    body = mixRgb(body, lhBody, t * 0.82)
    hi = mixRgb(hi, lhHi, t * 0.8)
  }

  // Середина доминирует (вокал/синты/ямы): держим сочный изумрудно-зелёный
  if (nm > 0.35 && rl < 0.28 && nh <= nm * 1.15) {
    const greenStrength = clamp01((nm - nl * 1.25) * 0.95)
    if (greenStrength > 0.05) {
      outer = mixRgb(outer, midOuter, greenStrength * 0.85)
      body = mixRgb(body, midBody, greenStrength * 0.92)
      hi = mixRgb(hi, midHi, greenStrength * 0.85)
    }
  } else if (nh > nm * 1.15 && rl < 0.28 && rm > 0.12) {
    // Середина + выраженный верх: лазурно-циан
    const t = clamp01(Math.sqrt(Math.max(0, rm * rh)) * 2.1)
    outer = mixRgb(outer, airOuter, t * 0.75)
    body = mixRgb(body, airBody, t * 0.85)
    hi = mixRgb(hi, airHi, t * 0.85)
  }

  return {
    outer: [clamp255(outer[0]), clamp255(outer[1]), clamp255(outer[2])],
    mid: [clamp255(body[0]), clamp255(body[1]), clamp255(body[2])],
    core: [clamp255(hi[0]), clamp255(hi[1]), clamp255(hi[2])],
  }
}

/**
 * Цвет одного столбца волны (RGB 0..255) для обратной совместимости.
 */
export function waveColumnColor(
  low: number,
  mid: number,
  high: number,
  medians: WaveMedians,
): [number, number, number] {
  return traktorSpectrumColors(low, mid, high, medians).mid
}

/** Полувысота огибающей столбца: по самой громкой полосе. */
export function waveEnvelopeHalf(low: number, mid: number, high: number, halfH: number): number {
  const peak = Math.max(low, mid, high)
  return Math.pow(peak / 127, 0.85) * halfH
}

/**
 * Заливка столбца волны с вертикальной светотенью.
 */
export function waveColumnStyle(rgb: [number, number, number], depth: number): string {
  const f = 0.78 + 0.22 * Math.pow(Math.max(0, Math.min(1, depth)), 1.5)
  return `rgb(${clamp255(rgb[0] * f)},${clamp255(rgb[1] * f)},${clamp255(rgb[2] * f)})`
}

/**
 * Попиксельный рендерер волны Traktor Spectrum через ImageData.
 * Автоматически учитывает текущий DPR из `ctx.getTransform().a`.
 */
export function drawTraktorWaveform(
  ctx: CanvasRenderingContext2D,
  bins: Uint8Array,
  medians: WaveMedians,
  width: number,
  centerY: number,
  halfH: number,
  startBinFloat: number,
  endBinFloat: number,
  mode: TraktorWaveformMode,
  colorTheme: WaveformColorTheme = 'rgb',
  surfaceTheme: 'dark' | 'light' = 'dark',
): void {
  const totalBins = Math.floor(bins.length / 3)
  if (totalBins <= 0 || width <= 0 || halfH <= 0) return

  const dpr = Math.max(1, ctx.getTransform().a || 1)
  const pw = Math.max(1, Math.floor(width * dpr))
  const topPy = Math.floor((centerY - halfH) * dpr)
  const bandH = Math.max(2, Math.ceil(halfH * 2 * dpr))
  const midPy = centerY * dpr - topPy
  const halfHPx = halfH * dpr

  const bgR = surfaceTheme === 'light' ? 244 : 6
  const bgG = surfaceTheme === 'light' ? 247 : 8
  const bgB = surfaceTheme === 'light' ? 251 : mode === 'mini' ? 13 : 12

  const img = ctx.createImageData(pw, bandH)
  const data = img.data

  // Заполняем фоновым цветом
  for (let i = 0; i < data.length; i += 4) {
    data[i] = bgR
    data[i + 1] = bgG
    data[i + 2] = bgB
    data[i + 3] = 255
  }

  const span = Math.max(1e-6, endBinFloat - startBinFloat)

  // Акцентные цвета для внешних пиков низких частот в режиме detail
  const tipRed: readonly [number, number, number] = [235, 34, 16]
  const tipCrimson: readonly [number, number, number] = [175, 16, 14]

  for (let px = 0; px < pw; px++) {
    const f0 = startBinFloat + (px / pw) * span
    const f1 = startBinFloat + ((px + 1) / pw) * span
    const b0 = Math.max(0, Math.min(totalBins - 1, Math.floor(f0)))
    const b1 = Math.max(0, Math.min(totalBins - 1, Math.floor(f1)))

    let peakL = 0
    let peakM = 0
    let peakH = 0
    let sumL = 0
    let sumM = 0
    let sumH = 0
    const count = Math.max(1, b1 - b0 + 1)

    for (let b = b0; b <= b1; b++) {
      const idx = b * 3
      const v0 = bins[idx] ?? 0
      const v1 = bins[idx + 1] ?? 0
      const v2 = bins[idx + 2] ?? 0
      sumL += v0
      sumM += v1
      sumH += v2
      if (v0 > peakL) peakL = v0
      if (v1 > peakM) peakM = v1
      if (v2 > peakH) peakH = v2
    }

    const avgL = sumL / count
    const avgM = sumM / count
    const avgH = sumH / count

    const aOuter = waveEnvelopeHalf(peakL, peakM, peakH, halfHPx)
    if (aOuter < 0.5) continue

    const hLow = waveEnvelopeHalf(peakL, 0, 0, halfHPx)
    const hMid = waveEnvelopeHalf(0, peakM, 0, halfHPx)
    const hHigh = waveEnvelopeHalf(0, 0, peakH, halfHPx)

    const colors: TraktorLayerColors =
      colorTheme === 'mono'
        ? surfaceTheme === 'light'
          ? {
              outer: [29, 78, 216],
              mid: [2, 132, 199],
              core: [56, 189, 248],
            }
          : {
              outer: [26, 86, 178],
              mid: [56, 189, 248],
              core: [186, 230, 253],
            }
        : traktorSpectrumColors(avgL, avgM, avgH, medians)
    const energyPeak = Math.max(peakL, peakM, peakH, 1)
    const energyAvg = Math.max(avgL, avgM, avgH)
    const avgRatio = clamp01(energyAvg / energyPeak)
    const transient = clamp01((energyPeak - energyAvg) / 72 + (peakH / 127) * 0.25)

    // Признак доминирования баса на внешней кромке (только в RGB-режиме)
    const lowDominatesOuter =
      colorTheme === 'rgb' && hLow > Math.max(hMid, hHigh) * 0.92 && avgL > 12

    const binKey = Math.floor(f0)
    const binKey2 = Math.floor(f0 * 2)

    const yMin = Math.max(0, Math.floor(midPy - aOuter - 1))
    const yMax = Math.min(bandH - 1, Math.ceil(midPy + aOuter + 1))

    for (let py = yMin; py <= yMax; py++) {
      const dist = Math.abs(py - midPy)
      const edgeCov = clamp01(aOuter - dist + 0.5)
      if (edgeCov <= 0) continue

      const u = clamp01(dist / Math.max(1, aOuter))
      let r: number
      let g: number
      let b: number
      let alpha = edgeCov

      if (mode === 'detail') {
        // Плавный переход: highlight (центр) → body → outer
        let col: [number, number, number]
        if (u < 0.35) {
          const glow = Math.pow(1 - u / 0.35, 2) * 0.55
          col = mixRgb(colors.mid, colors.core, glow)
        } else {
          const outerT = clamp01((u - 0.35) / 0.65)
          col = mixRgb(colors.mid, colors.outer, outerT * 0.85)
        }

        // Независимое наслоение: если бас выступает выше середины/верха,
        // внешняя кромка плавно переходит в огненно-красный / кармин
        if (lowDominatesOuter) {
          const innerTop = Math.max(hMid, hHigh)
          const flare = clamp01((dist - innerTop * 0.72) / Math.max(2, aOuter - innerTop * 0.55))
          if (flare > 0) {
            const redTarget = mixRgb(tipRed, tipCrimson, clamp01((u - 0.65) / 0.35))
            col = mixRgb(col, redTarget, flare * 0.78)
          }
        }

        // Зернистая/волокнистая фактура транзиентов Traktor, привязанная к binKey
        const yLogical = Math.floor(dist / dpr)
        const fiber1 = hash2(binKey, yLogical)
        const fiber2 = hash2(binKey2, yLogical + 17)
        const grain = fiber1 * 0.65 + fiber2 * 0.35

        // Плавное затенение от центра к краям
        let shade = 0.52 + 0.58 * Math.pow(1 - u, 0.75)

        if (u > 0.25) {
          const outerWeight = Math.pow((u - 0.25) / 0.75, 1.3)
          const gapStrength = outerWeight * (0.35 + transient * 0.55)
          if (grain < gapStrength * 0.62) {
            // Тёмные микроразрывы между волокнами пиков
            shade *= 0.26 + 0.55 * (1 - outerWeight)
          } else if (grain > 0.78 - outerWeight * 0.1) {
            // Яркие вертикальные искры транзиентов
            shade *= 1.18 + outerWeight * 0.16
            col = mixRgb(col, colors.core, 0.28 * outerWeight)
          }
        }

        r = col[0] * shade
        g = col[1] * shade
        b = col[2] * shade
      } else {
        // overview и mini: гладкая колоколообразная шёлковая лента без жёстких полос
        let col: [number, number, number]
        if (u < 0.45) {
          const glow = Math.pow(1 - u, 2.2) * 0.42
          col = mixRgb(colors.mid, colors.core, glow)
        } else {
          const outerT = clamp01((u - 0.45) / 0.55)
          col = mixRgb(colors.mid, colors.outer, outerT * 0.92)
        }

        // Небольшая вертикальная фактура по столбцу (silk-ribbon)
        const hairline = 0.92 + 0.16 * avgRatio
        const shade = (0.42 + 0.68 * Math.pow(1 - u, 0.85)) * hairline

        r = col[0] * shade
        g = col[1] * shade
        b = col[2] * shade
      }

      const o = (py * pw + px) * 4
      data[o] = clamp255(bgR * (1 - alpha) + r * alpha)
      data[o + 1] = clamp255(bgG * (1 - alpha) + g * alpha)
      data[o + 2] = clamp255(bgB * (1 - alpha) + b * alpha)
      data[o + 3] = 255
    }
  }

  ctx.putImageData(img, 0, topPy)
}
