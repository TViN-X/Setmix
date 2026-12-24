/**
 * Протокол общения main thread ↔ Web Worker анализа аудио.
 * Декодирование PCM происходит в main thread (AudioContext недоступен в Worker),
 * а тяжёлая работа Essentia WASM (RhythmExtractor2013 / KeyExtractor) — в Worker.
 */

export interface AnalysisSegment {
  /** Смещение начала сегмента в моно-PCM (в сэмплах). */
  start: number
  /** Конец сегмента (исключительно), в сэмплах. */
  end: number
}

export interface WorkerAnalyzeRequest {
  type: 'analyze'
  id: number
  /** Моно-сигнал (усреднение всех каналов). Буфер передаётся через transfer. */
  mono?: Float32Array
  /** Бинарный буфер от Rust `take_key_segments`: [u32 sr][u32 count][u32 lens...][i16 samples...] */
  pcmI16Buffer?: ArrayBuffer
  sampleRate: number
  segments: AnalysisSegment[]
  /** Пропустить RhythmExtractor2013 (когда BPM уже считается на стороне Rust). */
  skipBpm?: boolean
}

export interface WorkerAnalyzeResult {
  type: 'result'
  id: number
  bpm: string | null
  camelotKey: string | null
  /** Уверенность детектора тональности 0..1. */
  keyConfidence?: number | null
  /** Для диагностики: сколько сегментов реально проанализировано. */
  segmentsAnalyzed: number
  /** Декодированная длительность в секундах (для сообщения об ошибке). */
  decodedSeconds: number
}

export interface WorkerAnalyzeError {
  type: 'error'
  id: number
  message: string
}

export type WorkerAnalyzeResponse = WorkerAnalyzeResult | WorkerAnalyzeError

/** Сколько секунд сигнала анализировать в одном сегменте. */
export const ANALYSIS_SEGMENT_SECONDS = 18

/**
 * Выбор сегментов для анализа. Для длинных треков (3 сегмента) берём
 * начало/середину/конец с отступом от краёв (центры на 20%, 50%, 80%),
 * чтобы не попасть в тихие интро/аутро.
 */
export function pickAnalysisSegments(
  totalSamples: number,
  sampleRate: number,
  segmentSeconds = ANALYSIS_SEGMENT_SECONDS,
): AnalysisSegment[] {
  if (totalSamples <= 0 || sampleRate <= 0) return [{ start: 0, end: Math.max(0, totalSamples) }]
  const decodedSeconds = totalSamples / sampleRate
  const segLen = Math.max(1, Math.floor(segmentSeconds * sampleRate))
  const segCount = decodedSeconds > segmentSeconds * 2.5 ? 3 : decodedSeconds > segmentSeconds ? 2 : 1

  if (segCount === 1) return [{ start: 0, end: totalSamples }]

  const centers =
    segCount === 3 ? [0.2, 0.5, 0.8] : [0.25, 0.75]
  const seen = new Set<number>()
  const segments: AnalysisSegment[] = []
  for (const center of centers) {
    let start = Math.max(0, Math.floor(totalSamples * center - segLen / 2))
    if (start + segLen > totalSamples) start = Math.max(0, totalSamples - segLen)
    start = Math.min(start, Math.max(0, totalSamples - 1))
    if (seen.has(start)) continue
    seen.add(start)
    segments.push({ start, end: Math.min(totalSamples, start + segLen) })
  }
  return segments
}

/** Усреднение всех каналов AudioBuffer в один моно Float32Array. */
export function downmixToMono(buffer: AudioBuffer): Float32Array {
  const channels = buffer.numberOfChannels
  const length = buffer.length
  const mono = new Float32Array(length)
  if (channels <= 0) return mono
  if (channels === 1) {
    mono.set(buffer.getChannelData(0))
    return mono
  }
  for (let ch = 0; ch < channels; ch++) {
    const data = buffer.getChannelData(ch)
    for (let i = 0; i < length; i++) mono[i] += data[i]
  }
  const inv = 1 / channels
  for (let i = 0; i < length; i++) mono[i] *= inv
  return mono
}
