/// <reference lib="webworker" />
/**
 * Web Worker: Essentia WASM (инициализация, RhythmExtractor2013, KeyExtractor).
 * Один экземпляр воркера переиспользуется для всей пачки треков.
 */
import essentiaWasmUrl from 'essentia.js/dist/essentia-wasm.web.wasm?url'
import type { WorkerAnalyzeRequest, WorkerAnalyzeResponse } from './audio-analysis-protocol'
import { trStatic } from '../lib/locale'

type EssentiaVector = { delete?: () => void }
type RhythmResult = { bpm?: number | string; confidence?: number | string; delete?: () => void }
type KeyResult = {
  key?: string
  scale?: string
  strength?: number
  strengthValue?: number
  delete?: () => void
}
type EssentiaInstance = {
  arrayToVector: (inputArray: Float32Array) => EssentiaVector
  RhythmExtractor2013: (signal: EssentiaVector, maxTempo?: number, method?: string, minTempo?: number) => RhythmResult
  KeyExtractor: (
    signal: EssentiaVector,
    averageDetuningCorrection?: boolean,
    frameSize?: number,
    hopSize?: number,
    hpcpSize?: number,
    maxFrequency?: number,
    maximumSpectralPeaks?: number,
    minFrequency?: number,
    pcpThreshold?: number,
    profileType?: string,
    sampleRate?: number,
    spectralPeaksThreshold?: number,
    tuningFrequency?: number,
    weightType?: string,
    windowType?: string,
  ) => KeyResult
}
// essentia-wasm.web.js — сборка «для окна»: при инициализации она читает document.currentScript.src,
// а в Web Worker глобального document нет. Даём минимальный шим до первой загрузки модуля.
const workerScope = globalThis as unknown as {
  document?: { title: string; currentScript?: { src: string } }
  location: { href: string }
}
if (typeof workerScope.document === 'undefined') {
  workerScope.document = { title: '', currentScript: { src: workerScope.location.href } }
}

let essentiaInstancePromise: Promise<EssentiaInstance> | null = null

async function getEssentia(): Promise<EssentiaInstance> {
  if (essentiaInstancePromise) return essentiaInstancePromise
  essentiaInstancePromise = (async () => {
    const EssentiaModule = await import('essentia.js/dist/essentia.js-core.es.js')
    const wasmModule = await import('essentia.js/dist/essentia-wasm.web.js')

    const coreModule = EssentiaModule as unknown as { default?: unknown; Essentia?: unknown }
    const wasmExports = wasmModule as unknown as { EssentiaWASM?: unknown; default?: unknown; wasmFactory?: unknown }
    const EssentiaClass = coreModule.default ?? coreModule.Essentia
    const wasmFactory = wasmExports.EssentiaWASM ?? wasmExports.default ?? wasmExports.wasmFactory

    if (typeof EssentiaClass !== 'function') {
      throw new Error(trStatic('Не удалось загрузить essentia.js-core (нет default export класса)', 'Could not load essentia.js-core (no default class export)'))
    }
    if (typeof wasmFactory !== 'function') {
      throw new Error(trStatic('Не удалось загрузить essentia-wasm.web (не найден factory/constructor)', 'Could not load essentia-wasm.web (factory/constructor not found)'))
    }

    const maybe = (wasmFactory as (opts: { locateFile: (fileName: string) => string }) => unknown)({
      locateFile: (fileName: string) => {
        const f = fileName.toLowerCase()
        if (f.includes('essentia-wasm.web.wasm')) return essentiaWasmUrl
        return fileName
      },
    })
    const EssentiaWasm = typeof (maybe as { then?: unknown } | null)?.then === 'function' ? await maybe : maybe
    return new (EssentiaClass as new (wasm: unknown) => EssentiaInstance)(EssentiaWasm)
  })()
  // При ошибке инициализации даём шанс повторить (например, после сетевого сбоя).
  essentiaInstancePromise.catch(() => {
    essentiaInstancePromise = null
  })
  return essentiaInstancePromise
}

function safeDelete(maybeWithDelete: { delete?: () => void } | null | undefined) {
  if (maybeWithDelete && typeof maybeWithDelete.delete === 'function') {
    try {
      maybeWithDelete.delete()
    } catch {
      // ignore
    }
  }
}

function parseKeyToSemitone(key: string): number | null {
  const s = key.trim().replace('♭', 'b').replace('♯', '#')
  if (!s) return null
  const first = s[0]?.toUpperCase()
  if (!first) return null
  const accidental = s.slice(1).toLowerCase()

  const base: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }
  let semi = base[first]
  if (semi == null) return null
  if (accidental.includes('#')) semi = (semi + 1) % 12
  else if (accidental.includes('b')) semi = (semi + 11) % 12
  return semi
}

function keyToCamelot(key: string, scale: string): string | null {
  const semi = parseKeyToSemitone(key)
  if (semi == null) return null
  const isMinor = scale.trim().toLowerCase() === 'minor'
  const minorMap = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10]
  const majorMap = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1]
  const n = isMinor ? minorMap[semi] : majorMap[semi]
  return `${n}${isMinor ? 'A' : 'B'}`
}

function unpackI16Segments(buf: ArrayBuffer): { mono: Float32Array; sampleRate: number; segments: { start: number; end: number }[] } | null {
  if (buf.byteLength < 12) return null
  const view = new DataView(buf)
  const sampleRate = view.getUint32(0, true)
  const segCount = view.getUint32(4, true)
  const headerBytes = 8 + segCount * 4
  if (segCount === 0 || segCount > 16 || buf.byteLength < headerBytes) return null
  const segments: { start: number; end: number }[] = []
  let offset = 0
  for (let i = 0; i < segCount; i++) {
    const len = view.getUint32(8 + i * 4, true)
    segments.push({ start: offset, end: offset + len })
    offset += len
  }
  const pcmBytes = buf.byteLength - headerBytes
  const sampleCount = Math.min(offset, Math.floor(pcmBytes / 2))
  if (sampleCount <= 0) return null
  const mono = new Float32Array(sampleCount)
  const inv = 1 / 32767
  for (let i = 0; i < sampleCount; i++) {
    mono[i] = view.getInt16(headerBytes + i * 2, true) * inv
  }
  return { mono, sampleRate, segments }
}

function analyzeMono(essentia: EssentiaInstance, req: WorkerAnalyzeRequest) {
  let mono: Float32Array
  let sampleRate: number
  let segments: { start: number; end: number }[]

  if (req.pcmI16Buffer) {
    const unpacked = unpackI16Segments(req.pcmI16Buffer)
    if (!unpacked) {
      return { bpm: null, camelotKey: null, segmentsAnalyzed: 0, decodedSeconds: 0 }
    }
    mono = unpacked.mono
    sampleRate = unpacked.sampleRate
    segments = unpacked.segments
  } else {
    mono = req.mono ?? new Float32Array(0)
    sampleRate = req.sampleRate
    segments = req.segments
  }
  let bestBpm: string | null = null
  let bestBpmConfidence = -1
  let bestCamelotKey: string | null = null
  let bestKeyStrength = -1
  let segmentsAnalyzed = 0

  for (const { start, end } of segments) {
    const s = Math.max(0, Math.min(mono.length, start))
    const e = Math.max(s, Math.min(mono.length, end))
    if (e <= s) continue
    segmentsAnalyzed++

    const signalVec = essentia.arrayToVector(mono.subarray(s, e))
    let rhythm: RhythmResult | null = null
    let keyRes: KeyResult | null = null
    try {
      if (!req.skipBpm) {
        rhythm = essentia.RhythmExtractor2013(signalVec, 208, 'multifeature', 40)
        const rawBpmNum = typeof rhythm?.bpm === 'number' ? rhythm.bpm : Number(rhythm?.bpm)
        const rawBpm = Number.isFinite(rawBpmNum) && rawBpmNum > 0 ? rawBpmNum : null
        const confidenceNum = Number(rhythm?.confidence ?? 0)
        const confidence = Number.isFinite(confidenceNum) ? confidenceNum : 0

        // RhythmExtractor2013 в текущей сборке essentia.js ведёт себя как «в предположении 44100 Hz».
        const adjustedBpm = rawBpm != null ? rawBpm * ((sampleRate > 0 ? sampleRate : 44100) / 44100) : null
        const bpm =
          adjustedBpm != null && Number.isFinite(adjustedBpm) && adjustedBpm > 0 ? `${Math.round(adjustedBpm)}` : null
        if (bpm != null && confidence >= bestBpmConfidence) {
          bestBpmConfidence = confidence
          bestBpm = bpm
        }
      }

      keyRes = essentia.KeyExtractor(signalVec, true, 4096, 4096, 12, 3500, 60, 25, 0.2, 'bgate', sampleRate)
      const camelotKey = keyRes?.key && keyRes?.scale ? keyToCamelot(String(keyRes.key), String(keyRes.scale)) : null
      const strengthNum = Number(keyRes?.strength ?? keyRes?.strengthValue ?? 0)
      const strength = Number.isFinite(strengthNum) ? strengthNum : 0
      if (camelotKey != null && strength >= bestKeyStrength) {
        bestKeyStrength = strength
        bestCamelotKey = camelotKey
      }
    } finally {
      safeDelete(rhythm)
      safeDelete(keyRes)
      safeDelete(signalVec)
    }
  }

  return {
    bpm: bestBpm,
    camelotKey: bestCamelotKey,
    keyConfidence: bestKeyStrength >= 0 ? Math.min(1, Math.max(0, bestKeyStrength)) : null,
    segmentsAnalyzed,
    decodedSeconds: mono.length / Math.max(1, sampleRate),
  }
}

self.onmessage = async (event: MessageEvent<WorkerAnalyzeRequest>) => {
  const req = event.data
  if (!req || req.type !== 'analyze') return
  const respond = (msg: WorkerAnalyzeResponse) => {
    ;(self as unknown as DedicatedWorkerGlobalScope).postMessage(msg)
  }
  try {
    const essentia = await getEssentia()
    const result = analyzeMono(essentia, req)
    if (result.bpm == null && result.camelotKey == null && result.decodedSeconds > 1) {
      throw new Error(
        trStatic(
          `Essentia: не удалось определить BPM/Key (декодировано ~${result.decodedSeconds.toFixed(1)}s)`,
          `Essentia: could not determine BPM/Key (decoded ~${result.decodedSeconds.toFixed(1)}s)`,
        ),
      )
    }
    respond({
      type: 'result',
      id: req.id,
      bpm: result.bpm,
      camelotKey: result.camelotKey,
      keyConfidence: result.keyConfidence,
      segmentsAnalyzed: result.segmentsAnalyzed,
      decodedSeconds: result.decodedSeconds,
    })
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    respond({ type: 'error', id: req.id, message })
  }
}
