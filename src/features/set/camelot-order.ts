import type { Job } from '../app/types'

type CamelotKey = { n: number; l: 'A' | 'B' }

function parseCamelotKey(raw: string | null | undefined): CamelotKey | null {
  const v = (raw ?? '').trim().toUpperCase()
  const m = /^(\d{1,2})([AB])$/.exec(v)
  if (!m) return null
  const n = Number(m[1])
  if (!Number.isFinite(n) || n < 1 || n > 12) return null
  const l = m[2] as 'A' | 'B'
  return { n, l }
}

function ringDistance(a: number, b: number) {
  const d = Math.abs(a - b)
  return Math.min(d, 12 - d)
}

function parseBpm(raw: number | string | null | undefined): number | null {
  if (raw == null) return null
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim().replace(',', '.'))
  if (!Number.isFinite(n) || n <= 0) return null
  return n
}

/** Насколько BPM неудобен для прямого перехода: 0 — идеальный half/double time прыжок, >0 — штраф. */
function bpmPenalty(a: string | number | null | undefined, b: string | number | null | undefined) {
  const x = parseBpm(a)
  const y = parseBpm(b)
  if (x == null || y == null) return 0
  if (x === y) return 0
  const ratio = Math.max(x, y) / Math.min(x, y)
  // Half/double time: 60→120, 80→160, 90→180, 100→200 — гармонично для сведения.
  if (ratio >= 1.9 && ratio <= 2.1) return 0
  const diff = Math.abs(x - y)
  if (diff <= 4) return 0.05
  if (diff <= 8) return 0.15
  // Большой разрыв по темпу: штрафуем пропорционально, но с потолком,
  // чтобы тональность всё же имела вес.
  return Math.min(1.2, diff / 40)
}

function camelotTransitionCost(a: CamelotKey, b: CamelotKey) {
  if (a.n === b.n && a.l === b.l) return 0
  // Same number (relative major/minor)
  if (a.n === b.n && a.l !== b.l) return 1
  // +/- 1 same letter
  const rd = ringDistance(a.n, b.n)
  if (rd === 1 && a.l === b.l) return 1
  // otherwise: ring steps + small penalty for letter change
  return rd + (a.l === b.l ? 0 : 0.6)
}

function transitionCost(a: { key: CamelotKey; job: Job }, b: { key: CamelotKey; job: Job }) {
  return camelotTransitionCost(a.key, b.key) + bpmPenalty(a.job.analysisBpm, b.job.analysisBpm)
}

function greedyOrderFrom(startIndex: number, keyed: Array<{ job: Job; key: CamelotKey; idx: number }>) {
  const remaining = keyed.slice()
  const out: Array<{ job: Job; key: CamelotKey; idx: number }> = []
  let cur = remaining.splice(startIndex, 1)[0]!
  out.push(cur)
  let totalCost = 0

  while (remaining.length > 0) {
    let bestI = 0
    let bestCost = Number.POSITIVE_INFINITY
    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i]!
      const cost = transitionCost(cur, cand)
      if (cost < bestCost) {
        bestCost = cost
        bestI = i
        continue
      }
      if (cost === bestCost && cand.idx < remaining[bestI]!.idx) {
        bestI = i
      }
    }
    totalCost += bestCost
    cur = remaining.splice(bestI, 1)[0]!
    out.push(cur)
  }

  return { order: out, totalCost }
}

export function orderJobsByCamelot(jobs: Job[]) {
  const keyed: Array<{ job: Job; key: CamelotKey; idx: number }> = []
  const unknown: Array<{ job: Job; idx: number }> = []

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i]!
    const key = parseCamelotKey(job.analysisCamelotKey)
    if (key) keyed.push({ job, key, idx: i })
    else unknown.push({ job, idx: i })
  }

  if (keyed.length <= 1) return jobs

  keyed.sort((a, b) => a.idx - b.idx)

  // Greedy nearest-neighbor start is highly sensitive to the starting track,
  // so try every keyed track as the start and keep the cheapest route.
  let best: { order: Array<{ job: Job; key: CamelotKey; idx: number }>; totalCost: number } | null = null
  for (let start = 0; start < keyed.length; start++) {
    const candidate = greedyOrderFrom(start, keyed)
    const better =
      best == null ||
      candidate.totalCost < best.totalCost - 1e-9 ||
      (Math.abs(candidate.totalCost - best.totalCost) <= 1e-9 &&
        candidate.order[0]!.idx < best.order[0]!.idx)
    if (better) best = candidate
  }

  const out: Job[] = best!.order.map((entry) => entry.job)

  // Unknown keys go to the end (preserve their relative order).
  unknown.sort((a, b) => a.idx - b.idx)
  for (const u of unknown) out.push(u.job)
  return out
}
