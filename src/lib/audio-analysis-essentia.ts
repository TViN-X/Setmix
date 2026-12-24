import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import {
  pickAnalysisSegments,
  type AnalysisSegment,
  type WorkerAnalyzeRequest,
  type WorkerAnalyzeResponse,
} from '../workers/audio-analysis-protocol'
import { yieldToMainThread } from './yield-main-thread'
import { trStatic } from './locale'

export type AudioAnalysisResult = {
  bpm: string | null
  camelotKey: string | null
  keyConfidence?: number | null
}

type Pending = {
  resolve: (result: AudioAnalysisResult) => void
  reject: (error: Error) => void
  slot: WorkerSlot
}

type WorkerSlot = {
  worker: Worker
  busy: number
}

const POOL_SIZE = 2
const workerPool: WorkerSlot[] = []
let nextRequestId = 1
const pending = new Map<number, Pending>()

// Очередь декодирования: decodeAudioData выполняется в main thread WebView,
// поэтому пропускаем по одному файлу с паузой для отрисовки UI (60 fps).
let decodeChain: Promise<void> = Promise.resolve()

function withDecodeSlot<T>(fn: () => Promise<T>): Promise<T> {
  const next = decodeChain.then(async () => {
    await yieldToMainThread()
    return fn()
  })
  decodeChain = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

function createWorkerSlot(): WorkerSlot {
  const worker = new Worker(new URL('../workers/audio-analysis.worker.ts', import.meta.url), { type: 'module' })
  const slot: WorkerSlot = { worker, busy: 0 }

  worker.onmessage = (event: MessageEvent<WorkerAnalyzeResponse>) => {
    const msg = event.data
    if (!msg || typeof msg.id !== 'number') return
    const entry = pending.get(msg.id)
    if (!entry) return
    pending.delete(msg.id)
    entry.slot.busy = Math.max(0, entry.slot.busy - 1)
    if (msg.type === 'result') {
      entry.resolve({ bpm: msg.bpm, camelotKey: msg.camelotKey, keyConfidence: msg.keyConfidence ?? null })
    } else {
      entry.reject(new Error(msg.message))
    }
  }

  worker.onerror = (event) => {
    const error = new Error(event.message || trStatic('Ошибка Web Worker анализа аудио', 'Audio analysis Web Worker error'))
    for (const [id, entry] of Array.from(pending.entries())) {
      if (entry.slot !== slot) continue
      pending.delete(id)
      entry.reject(error)
    }
    const idx = workerPool.indexOf(slot)
    if (idx >= 0) workerPool.splice(idx, 1)
    slot.worker.terminate()
  }

  return slot
}

function acquireWorkerSlot(): WorkerSlot {
  if (workerPool.length < POOL_SIZE) {
    const slot = createWorkerSlot()
    workerPool.push(slot)
    return slot
  }
  let best = workerPool[0]!
  for (let i = 1; i < workerPool.length; i++) {
    if (workerPool[i]!.busy < best.busy) best = workerPool[i]!
  }
  return best
}

/**
 * Делает моно-даунмикс ТОЛЬКО выбранных сегментов (вместо всего 6-минутного трека),
 * снижая нагрузку на main thread и память примерно в 6–8 раз.
 */
async function packSegmentsMono(
  buffer: AudioBuffer,
  rawSegments: AnalysisSegment[],
): Promise<{ mono: Float32Array; segments: AnalysisSegment[] }> {
  const channels = buffer.numberOfChannels
  const chData = Array.from({ length: channels }, (_, c) => buffer.getChannelData(c))
  const inv = channels > 0 ? 1 / channels : 1

  let totalLen = 0
  for (const seg of rawSegments) {
    totalLen += Math.max(0, seg.end - seg.start)
  }
  const mono = new Float32Array(totalLen)
  const packedSegments: AnalysisSegment[] = []

  let offset = 0
  for (let sIdx = 0; sIdx < rawSegments.length; sIdx++) {
    const seg = rawSegments[sIdx]!
    const len = Math.max(0, seg.end - seg.start)
    if (len <= 0) continue

    if (channels === 1) {
      mono.set(chData[0]!.subarray(seg.start, seg.end), offset)
    } else if (channels === 2) {
      const l = chData[0]!
      const r = chData[1]!
      for (let i = 0; i < len; i++) {
        mono[offset + i] = (l[seg.start + i]! + r[seg.start + i]!) * 0.5
      }
    } else if (channels > 0) {
      for (let i = 0; i < len; i++) {
        let sum = 0
        for (let c = 0; c < channels; c++) sum += chData[c]![seg.start + i]!
        mono[offset + i] = sum * inv
      }
    }

    packedSegments.push({ start: offset, end: offset + len })
    offset += len
    if (sIdx + 1 < rawSegments.length) await yieldToMainThread()
  }

  return { mono, segments: packedSegments }
}

/**
 * Получает уже декодированные Rust-частью i16-сегменты (22.05 kHz mono)
 * и отправляет сырой бинарный буфер напрямую в пул Web Worker.
 * В main thread выполняется 0 мс декодирования и 0 циклов по сэмплам!
 */
export async function analyzeKeyFromRustPcm(inputPath: string): Promise<AudioAnalysisResult | null> {
  const buf = await invoke<ArrayBuffer>('take_key_segments', { path: inputPath })
  if (!(buf instanceof ArrayBuffer) || buf.byteLength < 12) return null

  const id = nextRequestId++
  const slot = acquireWorkerSlot()
  slot.busy += 1
  return new Promise<AudioAnalysisResult>((resolve, reject) => {
    pending.set(id, { resolve, reject, slot })
    const request: WorkerAnalyzeRequest = {
      type: 'analyze',
      id,
      pcmI16Buffer: buf,
      sampleRate: 22050,
      segments: [],
      skipBpm: true,
    }
    slot.worker.postMessage(request, [buf])
  })
}

/**
 * Fallback: декодирует файл через общую очередь main thread (без одновременных фризов UI),
 * упаковывает в моно только анализируемые сегменты и отправляет в пул Web Worker.
 */
export async function analyzeAudioBpmAndCamelotKey(params: {
  inputPath: string
  webAudioCtx: AudioContext
  skipBpm?: boolean
}): Promise<AudioAnalysisResult> {
  const { inputPath, webAudioCtx, skipBpm = false } = params
  const url = convertFileSrc(inputPath)
  const response = await fetch(url)
  if (!response.ok) throw new Error(trStatic(`Не удалось прочитать файл (${response.status}): ${inputPath}`, `Could not read file (${response.status}): ${inputPath}`))
  const bytes = await response.arrayBuffer()

  const { mono, segments, sampleRate } = await withDecodeSlot(async () => {
    const audioBuffer = await webAudioCtx.decodeAudioData(bytes)
    await yieldToMainThread()
    const sr = audioBuffer.sampleRate
    const rawSegments = pickAnalysisSegments(audioBuffer.length, sr)
    const packed = await packSegmentsMono(audioBuffer, rawSegments)
    return { mono: packed.mono, segments: packed.segments, sampleRate: sr }
  })

  const id = nextRequestId++
  const slot = acquireWorkerSlot()
  slot.busy += 1
  const result = await new Promise<AudioAnalysisResult>((resolve, reject) => {
    pending.set(id, { resolve, reject, slot })
    const request: WorkerAnalyzeRequest = { type: 'analyze', id, mono, sampleRate, segments, skipBpm }
    slot.worker.postMessage(request, [mono.buffer])
  })
  return result
}

/** Завершает пул фоновых воркеров анализа. */
export function disposeAudioAnalysisWorker() {
  for (const entry of pending.values()) entry.reject(new Error(trStatic('Анализ отменён: воркер остановлен', 'Analysis cancelled: worker stopped')))
  pending.clear()
  for (const slot of workerPool) {
    slot.worker.terminate()
  }
  workerPool.length = 0
}
