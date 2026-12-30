import { useCallback, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { analyzeAudioBpmAndCamelotKey, analyzeKeyFromRustPcm } from '../../../lib/audio-analysis-essentia'
import { getFileTags, setFileTags } from '../../../lib/tauri-tags'
import {
  analyzeTrack,
  getTrackAnalysis,
  saveTrackAnalysis,
} from '../../../lib/tauri-track-analysis'
import { yieldToMainThread } from '../../../lib/yield-main-thread'
import {
  loadSavedBpmRange,
  saveBpmRange,
  type BpmRange,
} from '../bpm-range'
import type { Job } from '../types'
import { useI18n } from '../../../lib/i18n'

export function isJobAnalyzed(job: { analysisBpm?: string | null; analysisCamelotKey?: string | null }) {
  const bpmOk = job.analysisBpm != null && job.analysisBpm.trim().length > 0
  const keyOk = job.analysisCamelotKey != null && job.analysisCamelotKey.trim().length > 0
  return bpmOk || keyOk
}

/**
 * Полная проверка анализа по кэшу БД: учитывает не только BPM/Key,
 * но и наличие вейвформы, длительности, binsPerSecond и features.
 */
export async function isTrackFullyAnalyzed(inputPath: string): Promise<boolean> {
  try {
    const a = await getTrackAnalysis(inputPath)
    if (!a) return false
    return (
      Number.isFinite(a.bpm) &&
      a.bpm > 0 &&
      Number.isFinite(a.durationMs) &&
      a.durationMs > 0 &&
      Number.isFinite(a.binsPerSecond) &&
      a.binsPerSecond > 0 &&
      typeof a.waveform === 'string' &&
      a.waveform.length > 0 &&
      a.features != null
    )
  } catch {
    return false
  }
}

// 2 потока дают хорошее ускорение и оставляют запас CPU для плавного UI и плеера.
const ANALYSIS_CONCURRENCY = 2

async function analyzeSingleTrack(params: {
  inputPath: string
  inputName: string
  bpmRange: BpmRange
  overwriteManual?: boolean
  getAudioCtx: () => AudioContext
  isCancelled: () => boolean
  tr: (ru: string, en: string) => string
}): Promise<{ bpm: string | null; camelotKey: string | null; tagWarning: string | null }> {
  const { inputPath, inputName, bpmRange, overwriteManual = false, getAudioCtx, isCancelled, tr } = params

  // 1) Читаем текущий кэш заранее: если трек размечен вручную и перезапись не разрешена,
  //    не вызываем Rust analyze_track с перезаписью файла — сохраняем ручную разметку.
  const prevCached = await getTrackAnalysis(inputPath).catch(() => null)
  if (!overwriteManual && prevCached?.manualEdited) {
    const existingTags = await getFileTags(inputPath).catch(() => null)
    const keptBpm =
      Number.isFinite(prevCached.bpm) && prevCached.bpm > 0
        ? String(Math.round(prevCached.bpm * 100) / 100)
        : (existingTags?.bpm ?? null)
    const keptKey = existingTags?.initialKey ?? null
    return { bpm: keptBpm, camelotKey: keptKey, tagWarning: null }
  }

  //    Rust analyze_track (BELOW_NORMAL_PRIORITY_CLASS) декодирует файл ОДИН раз,
  //    строит точную сетку + 3-полосную волну и кэширует 18с i16-сегменты.
  const fullRaw = await analyzeTrack(inputPath, null, true, bpmRange.min, bpmRange.max, bpmRange.profile ?? null)

  if (isCancelled()) return { bpm: null, camelotKey: null, tagWarning: null }

  // 2) Передаём бинарный буфер напрямую в Web Worker (0 мс нагрузки на main thread!).
  //    Fallback на AudioContext.decodeAudioData только если кэш уже был готов и Rust не декодировал.
  let keyRes = await analyzeKeyFromRustPcm(inputPath).catch(() => null)
  if (!keyRes) {
    keyRes = await analyzeAudioBpmAndCamelotKey({
      inputPath,
      webAudioCtx: getAudioCtx(),
      skipBpm: true,
    })
  }

  let full = fullRaw
  if (prevCached && !overwriteManual) {
    full = {
      ...full,
      mainCueMs: prevCached.mainCueMs ?? full.mainCueMs,
      hotCues: prevCached.hotCues?.some(Boolean) ? prevCached.hotCues : full.hotCues,
    }
  } else if (overwriteManual) {
    full = {
      ...full,
      manualEdited: false,
    }
  }
  if (full.features && keyRes.keyConfidence != null) {
    full = {
      ...full,
      features: {
        ...full.features,
        keyConfidence: keyRes.keyConfidence,
      },
    }
  }

  const finalBpm =
    Number.isFinite(full.bpm) && full.bpm > 0
      ? String(Math.round(full.bpm * 100) / 100)
      : keyRes.bpm
  const finalKey = keyRes.camelotKey

  if (isCancelled()) return { bpm: finalBpm, camelotKey: finalKey, tagWarning: null }

  // 2) Записываем теги в файл (если файл сейчас проигрывается и заблокирован ОС —
  //    не прерываем анализ, результат всё равно сохранится в кэш и интерфейс).
  let tagWarning: string | null = null
  try {
    const existing = await getFileTags(inputPath)
    const nextBpm = (finalBpm ?? existing.bpm ?? '').trim()
    const nextKey = (finalKey ?? existing.initialKey ?? '').trim()
    const prevBpm = (existing.bpm ?? '').trim()
    const prevKey = (existing.initialKey ?? '').trim()
    const tagsChanged =
      (nextBpm !== '' && nextBpm !== prevBpm) ||
      (nextKey !== '' && nextKey.toUpperCase() !== prevKey.toUpperCase())
    if (!isCancelled() && tagsChanged) {
      await setFileTags(inputPath, {
        title: existing.title ?? null,
        artist: existing.artist ?? null,
        album: existing.album ?? null,
        genre: existing.genre ?? null,
        rating: existing.rating ?? null,
        bpm: nextBpm || null,
        initialKey: nextKey || null,
      })
    }
  } catch (tagErr) {
    const msg = tagErr instanceof Error ? tagErr.message : String(tagErr)
    tagWarning = tr(`Теги не записаны для «${inputName}»: ${msg}`, `Tags were not written for «${inputName}»: ${msg}`)
  }

  // 3) Сохраняем анализ ПОСЛЕ записи тегов, чтобы подпись файла была актуальной.
  await saveTrackAnalysis(full)

  return { bpm: finalBpm, camelotKey: finalKey, tagWarning }
}

/**
 * Анализ BPM/KEY и сетки/волны: параллельный пул воркеров, отмена,
 * запись тегов в файл, без остановки текущего воспроизведения.
 */
export function useAudioAnalysis(params: {
  jobs: Job[]
  setJobs: Dispatch<SetStateAction<Job[]>>
  checkedJobIds: string[]
  isConverting: boolean
  stopPlayback: () => void
  playingJobId: string | null
  onAnalysisSaved?: (jobId: string) => void
}) {
  const { jobs, setJobs, checkedJobIds, isConverting, onAnalysisSaved } = params
  const { tr } = useI18n()
  const [isAnalyzingFiles, setIsAnalyzingFiles] = useState(false)
  const [analysisProgressCurrent, setAnalysisProgressCurrent] = useState(0)
  const [analysisProgressTotal, setAnalysisProgressTotal] = useState(0)
  const [analysisError, setAnalysisError] = useState<string | null>(null)
  const [analysisCurrentFileName, setAnalysisCurrentFileName] = useState<string>('')
  const [analysisCurrentStep, setAnalysisCurrentStep] = useState<string>(() => tr('Ожидание', 'Idle'))
  const [bpmRange, setBpmRangeState] = useState<BpmRange>(() => loadSavedBpmRange())
  const setBpmRange = useCallback((next: BpmRange) => {
    setBpmRangeState(next)
    saveBpmRange(next)
  }, [])
  const analysisCancelRef = useRef(false)
  const [analysisConfirm, setAnalysisConfirm] = useState<null | {
    jobIds: string[]
    total: number
    analyzedCount: number
    unanalyzedCount: number
    manualCount: number
  }>(null)

  const analysisTargetCount = useMemo(() => {
    const eligible = jobs.filter((job) => job.status !== 'running')
    if (checkedJobIds.length > 0) return eligible.filter((j) => checkedJobIds.includes(j.jobId)).length
    return eligible.length
  }, [jobs, checkedJobIds])

  const runAnalysisForJobIds = useCallback(
    async (jobIds: string[], analyzeMode: 'all' | 'missingOnly', overwriteManual = false) => {
      if (isConverting || isAnalyzingFiles) return

      const eligible = jobs.filter((job) => job.status !== 'running' && jobIds.includes(job.jobId))
      if (eligible.length === 0) return

      let target = eligible
      if (analyzeMode === 'missingOnly') {
        const checks = await Promise.all(
          eligible.map(async (j) => isJobAnalyzed(j) && (await isTrackFullyAnalyzed(j.inputPath))),
        )
        target = eligible.filter((_, idx) => !checks[idx])
      }
      if (target.length === 0) return

      setAnalysisError(null)
      setIsAnalyzingFiles(true)
      setAnalysisProgressCurrent(0)
      setAnalysisProgressTotal(target.length)
      setAnalysisCurrentFileName('')
      setAnalysisCurrentStep(
        tr(
          `Параллельный анализ (${Math.min(ANALYSIS_CONCURRENCY, target.length)} потока)…`,
          `Parallel analysis (${Math.min(ANALYSIS_CONCURRENCY, target.length)} threads)…`,
        ),
      )
      analysisCancelRef.current = false

      // Воспроизведение НЕ останавливаем — треки можно слушать во время анализа.
      let fallbackAudioCtx: AudioContext | null = null
      const getAudioCtx = () => {
        if (!fallbackAudioCtx) fallbackAudioCtx = new AudioContext()
        return fallbackAudioCtx
      }
      try {
        let nextIdx = 0
        let completed = 0
        const workerCount = Math.min(ANALYSIS_CONCURRENCY, target.length)

        const runWorker = async () => {
          while (!analysisCancelRef.current) {
            const i = nextIdx++
            if (i >= target.length) break
            const job = target[i]!
            setAnalysisCurrentFileName(job.inputName)
            setAnalysisCurrentStep(tr('Анализ сетки, волны и тональности…', 'Analyzing beat grid, waveform and key…'))

            try {
              const { bpm, camelotKey, tagWarning } = await analyzeSingleTrack({
                inputPath: job.inputPath,
                inputName: job.inputName,
                bpmRange,
                overwriteManual,
                getAudioCtx,
                isCancelled: () => analysisCancelRef.current,
                tr,
              })
              if (tagWarning) {
                setAnalysisError((prev) => (prev ? `${prev}\n${tagWarning}` : tagWarning))
              }
              onAnalysisSaved?.(job.jobId)
              setJobs((current) =>
                current.map((j) =>
                  j.jobId === job.jobId
                    ? { ...j, analysisBpm: bpm, analysisCamelotKey: camelotKey }
                    : j,
                ),
              )
            } catch (e) {
              const detail = (() => {
                if (e instanceof Error && e.message) return e.message
                if (typeof e === 'string') return e
                try {
                  return JSON.stringify(e)
                } catch {
                  return String(e)
                }
              })()
              const message = tr(
                `Ошибка анализа трека: ${job.inputName} (${i + 1}/${target.length}): ${detail}`,
                `Track analysis error: ${job.inputName} (${i + 1}/${target.length}): ${detail}`,
              )
              setAnalysisError((prev) => (prev ? `${prev}\n${message}` : message))
            } finally {
              completed += 1
              setAnalysisProgressCurrent(completed)
              await yieldToMainThread()
            }
          }
        }

        await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
      } finally {
        if (fallbackAudioCtx) void (fallbackAudioCtx as AudioContext).close().catch(() => {})
        setIsAnalyzingFiles(false)
        setAnalysisProgressCurrent(0)
        setAnalysisProgressTotal(0)
        setAnalysisCurrentFileName('')
        setAnalysisCurrentStep(tr('Ожидание', 'Idle'))
        analysisCancelRef.current = false
      }
    },
    [isAnalyzingFiles, isConverting, jobs, setJobs, onAnalysisSaved, bpmRange, tr],
  )

  /** Анализ произвольного списка треков библиотеки (в т.ч. из не открытых сетов). */
  const analyzeLibraryPaths = useCallback(
    async (
      items: Array<{ inputPath: string; inputName: string }>,
      onTrackResult?: (inputPath: string, bpm: string | null, camelotKey: string | null) => void,
      overwriteManual = false,
    ) => {
      if (isConverting || isAnalyzingFiles || items.length === 0) return

      setAnalysisError(null)
      setIsAnalyzingFiles(true)
      setAnalysisProgressCurrent(0)
      setAnalysisProgressTotal(items.length)
      setAnalysisCurrentFileName('')
      setAnalysisCurrentStep(
        tr(
          `Анализ библиотеки (${Math.min(ANALYSIS_CONCURRENCY, items.length)} потока)…`,
          `Library analysis (${Math.min(ANALYSIS_CONCURRENCY, items.length)} threads)…`,
        ),
      )
      analysisCancelRef.current = false

      let libFallbackAudioCtx: AudioContext | null = null
      const getLibAudioCtx = () => {
        if (!libFallbackAudioCtx) libFallbackAudioCtx = new AudioContext()
        return libFallbackAudioCtx
      }
      try {
        let nextIdx = 0
        let completed = 0
        const workerCount = Math.min(ANALYSIS_CONCURRENCY, items.length)

        const runWorker = async () => {
          while (!analysisCancelRef.current) {
            const i = nextIdx++
            if (i >= items.length) break
            const item = items[i]!
            setAnalysisCurrentFileName(item.inputName)
            setAnalysisCurrentStep(tr('Анализ библиотеки…', 'Analyzing the library…'))

            try {
              const { bpm, camelotKey, tagWarning } = await analyzeSingleTrack({
                inputPath: item.inputPath,
                inputName: item.inputName,
                bpmRange,
                overwriteManual,
                getAudioCtx: getLibAudioCtx,
                isCancelled: () => analysisCancelRef.current,
                tr,
              })
              if (tagWarning) {
                setAnalysisError((prev) => (prev ? `${prev}\n${tagWarning}` : tagWarning))
              }
              onTrackResult?.(item.inputPath, bpm, camelotKey)
            } catch (e) {
              const detail = e instanceof Error ? e.message : String(e)
              const message = tr(
                `Ошибка анализа трека: ${item.inputName}: ${detail}`,
                `Track analysis error: ${item.inputName}: ${detail}`,
              )
              setAnalysisError((prev) => (prev ? `${prev}\n${message}` : message))
            } finally {
              completed += 1
              setAnalysisProgressCurrent(completed)
              await yieldToMainThread()
            }
          }
        }

        await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
      } finally {
        if (libFallbackAudioCtx) void (libFallbackAudioCtx as AudioContext).close().catch(() => {})
        setIsAnalyzingFiles(false)
        setAnalysisProgressCurrent(0)
        setAnalysisProgressTotal(0)
        setAnalysisCurrentFileName('')
        setAnalysisCurrentStep(tr('Ожидание', 'Idle'))
        analysisCancelRef.current = false
      }
    },
    [isAnalyzingFiles, isConverting, bpmRange, tr],
  )

  const requestAnalyzeJobs = useCallback(
    async (jobIds: string[]) => {
      if (isConverting || isAnalyzingFiles) return
      if (jobIds.length === 0) return

      const eligible = jobs.filter((job) => job.status !== 'running' && jobIds.includes(job.jobId))
      if (eligible.length === 0) return

      const checks = await Promise.all(
        eligible.map(async (job) => {
          const hasTags = isJobAnalyzed(job)
          const cached = await getTrackAnalysis(job.inputPath).catch(() => null)
          const hasFull =
            cached != null &&
            Number.isFinite(cached.bpm) &&
            cached.bpm > 0 &&
            Number.isFinite(cached.durationMs) &&
            cached.durationMs > 0 &&
            Number.isFinite(cached.binsPerSecond) &&
            cached.binsPerSecond > 0 &&
            typeof cached.waveform === 'string' &&
            cached.waveform.length > 0 &&
            cached.features != null
          return { analyzed: hasTags && hasFull, manual: Boolean(cached?.manualEdited) }
        }),
      )
      const analyzedCount = checks.filter((c) => c.analyzed).length
      const manualCount = checks.filter((c) => c.manual).length
      const unanalyzedCount = eligible.length - analyzedCount

      // Всегда открываем диалог перед стартом анализа, чтобы можно было выбрать диапазон BPM.
      setAnalysisConfirm({ jobIds, total: eligible.length, analyzedCount, unanalyzedCount, manualCount })
    },
    [isAnalyzingFiles, isConverting, jobs],
  )

  const onAnalyzeFiles = useCallback(async () => {
    const eligible = jobs.filter((job) => job.status !== 'running')
    const targetIds =
      checkedJobIds.length > 0
        ? eligible.filter((j) => checkedJobIds.includes(j.jobId)).map((j) => j.jobId)
        : eligible.map((j) => j.jobId)
    if (targetIds.length === 0) return
    await requestAnalyzeJobs(targetIds)
  }, [checkedJobIds, jobs, requestAnalyzeJobs])

  const cancelAnalysis = useCallback(() => {
    analysisCancelRef.current = true
    setAnalysisCurrentStep(tr('Отмена… завершаю текущие операции', 'Cancelling… finishing current operations'))
  }, [tr])

  return {
    isAnalyzingFiles,
    analysisProgressCurrent,
    analysisProgressTotal,
    analysisError,
    analysisCurrentFileName,
    analysisCurrentStep,
    analysisConfirm,
    setAnalysisConfirm,
    bpmRange,
    setBpmRange,
    analysisTargetCount,
    runAnalysisForJobIds,
    analyzeLibraryPaths,
    requestAnalyzeJobs,
    onAnalyzeFiles,
    cancelAnalysis,
  }
}
