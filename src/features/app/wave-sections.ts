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

/** Удаляет секцию `index`, а соседние секции смыкаются и заполняют освободившееся место. */
export function deleteSection(sections: TrackSection[], index: number): TrackSection[] {
  const sec = sections[index]
  if (!sec) return sections
  if (sections.length === 1) return []

  const next = sections.slice()
  const secEndBar = sec.startBar + sec.bars

  if (index === 0) {
    const right = next[1]!
    const rightEndBar = right.startBar + right.bars
    next[1] = {
      ...right,
      startMs: sec.startMs,
      startBar: sec.startBar,
      bars: Math.max(1, rightEndBar - sec.startBar),
    }
    next.splice(0, 1)
    return next
  }

  const left = next[index - 1]!
  next[index - 1] = {
    ...left,
    endMs: sec.endMs,
    bars: Math.max(1, secEndBar - left.startBar),
  }
  next.splice(index, 1)
  return next
}

/**
 * Делит секцию `index` на две в точке `splitMs` (с привязкой к такту, если `snapToBar`).
 * Обе половины остаются минимум по 1 такту.
 */
export function splitSection(
  sections: TrackSection[],
  index: number,
  splitMs: number,
  opts: MoveSectionBoundaryOptions,
): TrackSection[] | null {
  const sec = sections[index]
  if (!sec || !Number.isFinite(splitMs)) return null
  if (sec.bars < 2) return null
  const barMs = Number.isFinite(opts.barMs) && opts.barMs > 0 ? opts.barMs : 0
  const firstBeatMs = Number.isFinite(opts.firstBeatMs) ? opts.firstBeatMs : 0
  const durationMs = Math.max(0, opts.durationMs)
  const endBar = sec.startBar + sec.bars

  let boundaryBar: number
  let boundaryMs: number
  if (opts.snapToBar && barMs > 0) {
    const lo = sec.startBar + 1
    const hi = endBar - 1
    if (lo > hi) return null
    const k = Math.round((splitMs - firstBeatMs) / barMs)
    boundaryBar = Math.min(Math.max(k, lo), hi)
    boundaryMs = Math.min(Math.max(firstBeatMs + boundaryBar * barMs, 0), durationMs)
  } else {
    const minDur = Math.min(MIN_SECTION_MS, Math.max(0, (sec.endMs - sec.startMs) / 2))
    boundaryMs = Math.min(Math.max(splitMs, sec.startMs + minDur), sec.endMs - minDur)
    const rawBar = barMs > 0 ? Math.round((boundaryMs - firstBeatMs) / barMs) : sec.startBar + Math.floor(sec.bars / 2)
    boundaryBar = Math.min(Math.max(rawBar, sec.startBar + 1), endBar - 1)
  }

  const rounded = Math.round(boundaryMs * 10) / 10
  if (rounded <= sec.startMs + 1 || rounded >= sec.endMs - 1) return null

  const left: TrackSection = {
    ...sec,
    endMs: rounded,
    bars: boundaryBar - sec.startBar,
  }
  const right: TrackSection = {
    ...sec,
    startMs: rounded,
    startBar: boundaryBar,
    bars: endBar - boundaryBar,
  }
  const next = sections.slice()
  next.splice(index, 1, left, right)
  return next
}

/**
 * Смещает внешний край первой секции (`edge === 'start'`) или последней секции (`edge === 'end'`),
 * чтобы можно было вручную подправить начало интро или конец аутро после коррекции сетки.
 */
export function moveSectionEdge(
  sections: TrackSection[],
  edge: 'start' | 'end',
  targetMs: number,
  opts: MoveSectionBoundaryOptions,
): TrackSection[] | null {
  if (sections.length === 0 || !Number.isFinite(targetMs)) return null
  const durationMs = Math.max(0, opts.durationMs)
  const barMs = Number.isFinite(opts.barMs) && opts.barMs > 0 ? opts.barMs : 0
  const firstBeatMs = Number.isFinite(opts.firstBeatMs) ? opts.firstBeatMs : 0

  if (edge === 'start') {
    const sec = sections[0]!
    const endBar = sec.startBar + sec.bars
    let startMs: number
    let startBar: number
    if (opts.snapToBar && barMs > 0) {
      const minBar = Math.ceil((0 - firstBeatMs) / barMs)
      const maxBar = endBar - 1
      if (minBar > maxBar) return null
      const k = Math.min(Math.max(Math.round((targetMs - firstBeatMs) / barMs), minBar), maxBar)
      startBar = k
      startMs = Math.min(Math.max(firstBeatMs + k * barMs, 0), Math.max(0, sec.endMs - barMs))
    } else {
      const minDur = Math.min(MIN_SECTION_MS, Math.max(0, sec.endMs))
      startMs = Math.min(Math.max(targetMs, 0), Math.max(0, sec.endMs - minDur))
      startBar = barMs > 0 ? Math.min(endBar - 1, Math.round((startMs - firstBeatMs) / barMs)) : sec.startBar
    }
    const rounded = Math.round(startMs * 10) / 10
    if (Math.abs(rounded - sec.startMs) < 0.05) return sections
    const next = sections.slice()
    next[0] = { ...sec, startMs: rounded, startBar, bars: Math.max(1, endBar - startBar) }
    return next
  }

  const lastIdx = sections.length - 1
  const sec = sections[lastIdx]!
  let endMs: number
  let bars: number
  if (opts.snapToBar && barMs > 0) {
    if (targetMs >= durationMs - barMs * 0.35) {
      endMs = durationMs
      bars = Math.max(1, Math.round((durationMs - sec.startMs) / barMs))
    } else {
      const minBar = sec.startBar + 1
      const maxBar = Math.floor((durationMs - firstBeatMs) / barMs)
      if (minBar > maxBar) return null
      const k = Math.min(Math.max(Math.round((targetMs - firstBeatMs) / barMs), minBar), maxBar)
      endMs = Math.min(Math.max(firstBeatMs + k * barMs, sec.startMs + barMs), durationMs)
      bars = Math.max(1, k - sec.startBar)
    }
  } else {
    const minDur = Math.min(MIN_SECTION_MS, Math.max(0, durationMs - sec.startMs))
    endMs = Math.min(Math.max(targetMs, Math.min(durationMs, sec.startMs + minDur)), durationMs)
    bars = barMs > 0 ? Math.max(1, Math.round((endMs - sec.startMs) / barMs)) : sec.bars
  }
  const rounded = Math.round(endMs * 10) / 10
  if (Math.abs(rounded - sec.endMs) < 0.05) return sections
  const next = sections.slice()
  next[lastIdx] = { ...sec, endMs: rounded, bars }
  return next
}
