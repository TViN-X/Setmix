import type { TrackSection, TrackSectionKind } from '../../lib/tauri-track-analysis'

/** Минимальная длительность секции при свободном (без привязки к такту) смещении, мс. */
export const MIN_SECTION_MS = 100

export type MoveSectionBoundaryOptions = {
  /** Позиция первого бита сетки, мс. */
  firstBeatMs: number
  /** Длительность одного такта (4 доли), мс. */
  barMs: number
  durationMs: number
  /** Привязывать границу к тактовой сетке (обе секции остаются минимум по 1 такту). */
  snapToBar: boolean
}

/**
 * Смещает общую границу между секциями `index` и `index + 1` в точку `targetMs`:
 * левая секция уменьшается/увеличивается, правая — наоборот.
 * Возвращает новый массив секций (или тот же массив, если граница не изменилась),
 * либо `null`, если смещение невозможно.
 */
export function moveSectionBoundary(
  sections: TrackSection[],
  index: number,
  targetMs: number,
  opts: MoveSectionBoundaryOptions,
): TrackSection[] | null {
  const left = sections[index]
  const right = sections[index + 1]
  if (!left || !right || !Number.isFinite(targetMs)) return null
  const durationMs = Math.max(0, opts.durationMs)
  const barMs = Number.isFinite(opts.barMs) && opts.barMs > 0 ? opts.barMs : 0
  const firstBeatMs = Number.isFinite(opts.firstBeatMs) ? opts.firstBeatMs : 0
  const rightEndBar = right.startBar + right.bars
  if (rightEndBar <= left.startBar + 1) return null

  let boundaryMs: number
  let boundaryBar: number
  if (opts.snapToBar && barMs > 0) {
    // Граница — тактовая линия внутри (left.startMs, right.endMs) с запасом по такту с каждой стороны.
    const lo = Math.max(left.startBar + 1, Math.ceil((left.startMs + barMs - firstBeatMs) / barMs))
    const hi = Math.min(rightEndBar - 1, Math.floor((right.endMs - barMs - firstBeatMs) / barMs))
    if (lo > hi) return null
    const k = Math.min(Math.max(Math.round((targetMs - firstBeatMs) / barMs), lo), hi)
    boundaryBar = k
    boundaryMs = Math.min(Math.max(firstBeatMs + k * barMs, 0), durationMs)
  } else {
    const minDur = Math.min(MIN_SECTION_MS, Math.max(0, (right.endMs - left.startMs) / 2))
    boundaryMs = Math.min(Math.max(targetMs, left.startMs + minDur), right.endMs - minDur)
    boundaryMs = Math.min(Math.max(boundaryMs, 0), durationMs)
    const rawBar = barMs > 0 ? Math.round((boundaryMs - firstBeatMs) / barMs) : left.startBar + 1
    boundaryBar = Math.min(Math.max(rawBar, left.startBar + 1), rightEndBar - 1)
  }

  const rounded = Math.round(boundaryMs * 10) / 10
  if (Math.abs(rounded - left.endMs) < 0.05 && Math.abs(rounded - right.startMs) < 0.05) {
    return sections
  }

  const next = sections.slice()
  next[index] = { ...left, endMs: rounded, bars: boundaryBar - left.startBar }
  next[index + 1] = { ...right, startMs: rounded, startBar: boundaryBar, bars: rightEndBar - boundaryBar }
  return next
}

/** Соседние секции должны вплотную примыкать друг к другу, иначе общую границу двигать нельзя. */
export function areSectionsAdjacent(left: TrackSection, right: TrackSection): boolean {
  return Math.abs(left.endMs - right.startMs) < 0.5 && right.startBar === left.startBar + left.bars
}

/** Меняет тип секции `index`. Возвращает новый массив либо исходный, если тип не изменился. */
export function changeSectionKind(
  sections: TrackSection[],
  index: number,
  kind: TrackSectionKind,
): TrackSection[] {
  const sec = sections[index]
  if (!sec || sec.kind === kind) return sections
  const next = sections.slice()
  next[index] = { ...sec, kind }
  return next
}

/** Удаляет секцию `index` (её временной диапазон остаётся пустым в полосе структуры). */
export function deleteSection(sections: TrackSection[], index: number): TrackSection[] {
  if (!sections[index]) return sections
  return sections.filter((_, i) => i !== index)
}
