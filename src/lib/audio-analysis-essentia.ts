import { convertFileSrc } from '@tauri-apps/api/core'
import {
  downmixToMono,
  pickAnalysisSegments,
  type WorkerAnalyzeRequest,
  type WorkerAnalyzeResponse,
} from '../workers/audio-analysis-protocol'

export type AudioAnalysisResult = {
  bpm: string | null
  camelotKey: string | null
}

type Pending = {
  resolve: (result: AudioAnalysisResult) => void
  reject: (error: Error) => void
}

let worker: Worker | null = null
let nextRequestId = 1
const pending = new Map<number, Pending>()

function getWorker(): Worker {
  if (worker) return worker
  worker = new Worker(new URL('../workers/audio-analysis.worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (event: MessageEvent<WorkerAnalyzeResponse>) => {
    const msg = event.data
    if (!msg || typeof msg.id !== 'number') return
    const entry = pending.get(msg.id)
    if (!entry) return
    pending.delete(msg.id)
    if (msg.type === 'result') {
      entry.resolve({ bpm: msg.bpm, camelotKey: msg.camelotKey })
    } else {
      entry.reject(new Error(msg.message))
    }
  }
  worker.onerror = (event) => {
    const error = new Error(event.message || 'Ошибка Web Worker анализа аудио')
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
    // Пересоздадим воркер при следующем запросе.
    worker?.terminate()
    worker = null
  }
  return worker
}

/**
 * Декодирует файл в main thread (AudioContext недоступен в Worker),
 * делает моно-даунмикс и отправляет PCM в Web Worker, где Essentia WASM
 * считает BPM и тональность. UI-поток не блокируется тяжёлыми WASM-вызовами.
 */
export async function analyzeAudioBpmAndCamelotKey(params: {
  inputPath: string
  webAudioCtx: AudioContext
}): Promise<AudioAnalysisResult> {
  const { inputPath, webAudioCtx } = params
  const url = convertFileSrc(inputPath)
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Не удалось прочитать файл (${response.status}): ${inputPath}`)
  const bytes = await response.arrayBuffer()
  const audioBuffer = await webAudioCtx.decodeAudioData(bytes)
  const sampleRate = audioBuffer.sampleRate
  const mono = downmixToMono(audioBuffer)
  const segments = pickAnalysisSegments(mono.length, sampleRate)

  const id = nextRequestId++
  const activeWorker = getWorker()
  const result = await new Promise<AudioAnalysisResult>((resolve, reject) => {
    pending.set(id, { resolve, reject })
    const request: WorkerAnalyzeRequest = { type: 'analyze', id, mono, sampleRate, segments }
    activeWorker.postMessage(request, [mono.buffer])
  })
  return result
}

/** Завершает фоновый воркер анализа (например, при закрытии окна). */
export function disposeAudioAnalysisWorker() {
  for (const entry of pending.values()) entry.reject(new Error('Анализ отменён: воркер остановлен'))
  pending.clear()
  worker?.terminate()
  worker = null
}
