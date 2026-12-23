import { useCallback, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { analyzeAudioBpmAndCamelotKey } from '../../../lib/audio-analysis-essentia'
import { getFileTags, setFileTags } from '../../../lib/tauri-tags'
import {
  analyzeTrack,
  getTrackAnalysis,
  saveTrackAnalysis,
} from '../../../lib/tauri-track-analysis'
import type { Job } from '../types'

export function isJobAnalyzed(job: Job) {
  const bpmOk = job.analysisBpm != null && job.analysisBpm.trim().length > 0
  const keyOk = job.analysisCamelotKey != null && job.analysisCamelotKey.trim().length > 0
  return bpmOk || keyOk
}

/**
 * Анализ BPM/KEY: прогресс, отмена, запись тегов в файл, подтверждение
 * повторного анализа уже проанализированных треков.
 */
export function useAudioAnalysis(params: {
  jobs: Job[]
  setJobs: Dispatch<SetStateAction<Job[]>>
  checkedJobIds: string[]
  isConverting: boolean
  stopPlayback: () => void
  playingJobId: string | null
  /**
   * Единая система анализа: после того как трек проанализирован в таблице,
   * его сохранённый анализ (BPM + волна) изменился — таблице нужно
   * перечитать мини-волну.
   */
  onAnalysisSaved?: (jobId: string) => void
}) {
  const { jobs, setJobs, checkedJobIds, isConverting, stopPlayback, playingJobId, onAnalysisSaved } = params
  const [isAnalyzingFiles, setIsAnalyzingFiles] = useState(false)
  const [analysisProgressCurrent, setAnalysisProgressCurrent] = useState(0)
  const [analysisProgressTotal, setAnalysisProgressTotal] = useState(0)
  const [analysisError, setAnalysisError] = useState<string | null>(null)
  const [analysisCurrentFileName, setAnalysisCurrentFileName] = useState<string>('')
  const [analysisCurrentStep, setAnalysisCurrentStep] = useState<string>('Ожидание')
  const analysisCancelRef = useRef(false)
  const [analysisConfirm, setAnalysisConfirm] = useState<null | {
    jobIds: string[]
    total: number
    analyzedCount: number
    unanalyzedCount: number
  }>(null)

  const analysisTargetCount = useMemo(() => {
    const eligible = jobs.filter((job) => job.status !== 'running')
    if (checkedJobIds.length > 0) return eligible.filter((j) => checkedJobIds.includes(j.jobId)).length
    return eligible.length
  }, [jobs, checkedJobIds])

  const runAnalysisForJobIds = useCallback(
    async (jobIds: string[], analyzeMode: 'all' | 'missingOnly') => {
      if (isConverting || isAnalyzingFiles) return

      const eligible = jobs.filter((job) => job.status !== 'running' && jobIds.includes(job.jobId))
      if (eligible.length === 0) return

      const target = analyzeMode === 'missingOnly' ? eligible.filter((j) => !isJobAnalyzed(j)) : eligible
      if (target.length === 0) return

      setAnalysisError(null)
      setIsAnalyzingFiles(true)
      setAnalysisProgressCurrent(0)
      setAnalysisProgressTotal(target.length)
      setAnalysisCurrentFileName('')
      setAnalysisCurrentStep('Подготовка')
      analysisCancelRef.current = false

      // На время анализа выключаем плеер, чтобы избежать конкуренции за файл на Windows.
      if (playingJobId != null) stopPlayback()

      try {
        // Один AudioContext на все треки.
        const audioCtx = new AudioContext()
        try {
          for (let i = 0; i < target.length; i++) {
            if (analysisCancelRef.current) break
            const job = target[i]
            setAnalysisCurrentFileName(job.inputName)
            setAnalysisCurrentStep('Декодирование и анализ BPM/KEY')
            try {
              const res = await analyzeAudioBpmAndCamelotKey({ inputPath: job.inputPath, webAudioCtx: audioCtx })
              if (analysisCancelRef.current) break

              // 1) Теги в файл (BPM/KEY). Пишем ДО сохранения полного анализа:
              // запись тегов меняет размер/время файла, и подпись кэша должна
              // сниматься уже после неё, иначе анализ тут же станет «устаревшим».
              try {
                setAnalysisCurrentStep('Запись тегов в файл')
                const existing = await getFileTags(job.inputPath)
                if (analysisCancelRef.current) break
                const hasNewBpm = res.bpm != null && res.bpm.trim() !== ''
                const hasNewKey = res.camelotKey != null && res.camelotKey.trim() !== ''
                if (hasNewBpm || hasNewKey) {
                  await setFileTags(job.inputPath, {
                    title: existing.title ?? null,
                    artist: existing.artist ?? null,
                    album: existing.album ?? null,
                    genre: existing.genre ?? null,
                    rating: existing.rating ?? null,
                    bpm: hasNewBpm ? res.bpm : existing.bpm ?? null,
                    initialKey: hasNewKey ? res.camelotKey : existing.initialKey ?? null,
                  })
                }
              } catch (tagErr) {
                const msg = tagErr instanceof Error ? tagErr.message : String(tagErr)
                const line = `Теги не записаны для «${job.inputName}»: ${msg}`
                setAnalysisError((prev) => (prev ? `${prev}\n${line}` : line))
              }
              if (analysisCancelRef.current) break

              // 2) Единая система анализа: полный анализ трека (BPM, сетка,
              // волна) сохраняется в тот же кэш, который читает редактор.
              // Таким образом после анализа в таблице редактор открывает трек
              // уже с готовыми битами и волной, а не пересчитывает заново.
              try {
                setAnalysisCurrentStep('Сохранение анализа и волны')
                // Ориентир для сетки — свежий BPM из этого же анализа (Essentia),
                // а не устаревшее значение строки таблицы: сетка и фаза должны
                // строиться под тот BPM, который затем будет показан в таблице.
                const freshNum = res.bpm != null ? Number(String(res.bpm).trim().replace(',', '.')) : NaN
                const oldNum = Number((job.analysisBpm ?? '').trim().replace(',', '.'))
                const hint =
                  Number.isFinite(freshNum) && freshNum > 0
                    ? freshNum
                    : Number.isFinite(oldNum) && oldNum > 0
                      ? oldNum
                      : null
                let full = await getTrackAnalysis(job.inputPath)
                if (!full || !full.waveform) {
                  full = await analyzeTrack(job.inputPath, hint)
                }
                if (analysisCancelRef.current) break
                // Единственный источник истины для BPM — сетка сохранённого
                // анализа (full.bpm): ровно под этот темп построены биты.
                // В таблицу и в теги уходит именно он, чтобы подписи и сетка
                // не разошлись (Essentia могла дать 125.29, сетка — 125.0).
                await saveTrackAnalysis(full)
                const gridBpm =
                  Number.isFinite(full.bpm) && full.bpm > 0
                    ? String(Math.round(full.bpm * 100) / 100)
                    : res.bpm
                if (gridBpm !== res.bpm) {
                  try {
                    const existing = await getFileTags(job.inputPath)
                    await setFileTags(job.inputPath, {
                      title: existing.title ?? null,
                      artist: existing.artist ?? null,
                      album: existing.album ?? null,
                      genre: existing.genre ?? null,
                      rating: existing.rating ?? null,
                      bpm: gridBpm,
                      initialKey: res.camelotKey ?? existing.initialKey ?? null,
                    })
                  } catch {
                    /* теги уже пытались записать выше; расхождение не критично */
                  }
                }
                res.bpm = gridBpm ?? res.bpm
                onAnalysisSaved?.(job.jobId)
              } catch (anErr) {
                const msg = anErr instanceof Error ? anErr.message : String(anErr)
                setAnalysisError((prev) => (prev ? `${prev}\n${msg}` : `Анализ трека не сохранён для «${job.inputName}»: ${msg}`))
              }

              setJobs((current) =>
                current.map((j) =>
                  j.jobId === job.jobId
                    ? {
                        ...j,
                        analysisBpm: res.bpm,
                        analysisCamelotKey: res.camelotKey,
                      }
                    : j,
                ),
              )
            } catch (e) {
              const detail = (() => {
                if (e instanceof Error) return e.stack ?? e.message
                if (typeof e === 'string') return e
                try {
                  return JSON.stringify(e)
                } catch {
                  return String(e)
                }
              })()
              const message = `Ошибка анализа трека: ${job.inputName} (${i + 1}/${target.length}): ${detail}`
              setAnalysisError(message)
              setJobs((current) =>
                current.map((j) =>
                  j.jobId === job.jobId
                    ? { ...j, analysisBpm: null, analysisCamelotKey: null }
                    : j,
                ),
              )
            }

            setAnalysisProgressCurrent(i + 1)
            setAnalysisCurrentStep('Готово')
          }
        } finally {
          // Некоторые WebAudio-реализации бросают исключение при close; игнорируем.
          void audioCtx.close().catch(() => {})
        }
      } finally {
        setIsAnalyzingFiles(false)
        setAnalysisProgressCurrent(0)
        setAnalysisProgressTotal(0)
        setAnalysisCurrentFileName('')
        setAnalysisCurrentStep('Ожидание')
        analysisCancelRef.current = false
      }
    },
    [isAnalyzingFiles, isConverting, jobs, playingJobId, setJobs, stopPlayback, onAnalysisSaved],
  )

  const requestAnalyzeJobs = useCallback(
    async (jobIds: string[]) => {
      if (isConverting || isAnalyzingFiles) return
      if (jobIds.length === 0) return

      const eligible = jobs.filter((job) => job.status !== 'running' && jobIds.includes(job.jobId))
      if (eligible.length === 0) return

      const analyzedCount = eligible.filter(isJobAnalyzed).length
      const unanalyzedCount = eligible.length - analyzedCount

      if (analyzedCount === 0) {
        await runAnalysisForJobIds(jobIds, 'missingOnly')
        return
      }

      // Есть уже проанализированные треки — спрашиваем, что делать.
      setAnalysisConfirm({ jobIds, total: eligible.length, analyzedCount, unanalyzedCount })
    },
    [isAnalyzingFiles, isConverting, jobs, runAnalysisForJobIds],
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
    setAnalysisCurrentStep('Отмена… завершаю текущую операцию')
  }, [])

  return {
    isAnalyzingFiles,
    analysisProgressCurrent,
    analysisProgressTotal,
    analysisError,
    analysisCurrentFileName,
    analysisCurrentStep,
    analysisConfirm,
    setAnalysisConfirm,
    analysisTargetCount,
    runAnalysisForJobIds,
    requestAnalyzeJobs,
    onAnalyzeFiles,
    cancelAnalysis,
  }
}
