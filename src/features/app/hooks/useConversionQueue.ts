import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import {
  cancelConvert,
  listenConvertCancelled,
  listenConvertDone,
  listenConvertError,
  listenConvertProgress,
  startConvert,
} from '../../../lib/tauri-convert'
import type { Job } from '../types'

export interface ConvertRequest {
  jobIds: string[]
  outputFormat: string
  quality: string
  outputDir: string | null
  replaceInTable: boolean
}

/**
 * Очередь конвертации: запуск/отмена пакета, подписка на convert://*,
 * прогресс, ETA, замена исходных треков результатами.
 */
export function useConversionQueue(params: {
  jobs: Job[]
  setJobs: Dispatch<SetStateAction<Job[]>>
  onReplaceFinished: (replacedIds: Set<string>, outputPaths: string[]) => void
}) {
  const { jobs, setJobs, onReplaceFinished } = params
  const [isConverting, setIsConverting] = useState(false)
  const [currentEtaSeconds, setCurrentEtaSeconds] = useState<number | null>(null)
  const conversionStartTimeRef = useRef<number | null>(null)
  const etaStateRef = useRef<{ value: number; ts: number } | null>(null)
  const convertingBatchIdsRef = useRef<Set<string>>(new Set())
  const batchCancelledRef = useRef(false)
  const replaceAfterConvertRef = useRef<{ enabled: boolean; jobIds: Set<string> } | null>(null)
  const onReplaceFinishedRef = useRef(onReplaceFinished)
  onReplaceFinishedRef.current = onReplaceFinished

  const hasRunningJobs = jobs.some((j) => j.status === 'running')

  useEffect(() => {
    if (!hasRunningJobs && conversionStartTimeRef.current != null) {
      setCurrentEtaSeconds(null)
      conversionStartTimeRef.current = null
      etaStateRef.current = null
    }
  }, [hasRunningJobs])

  useEffect(() => {
    if (!isConverting) return
    const batchIds = convertingBatchIdsRef.current
    if (batchIds.size === 0) return
    const allFinished = Array.from(batchIds).every((jobId) => {
      const job = jobs.find((item) => item.jobId === jobId)
      return job != null && (job.status === 'done' || job.status === 'error')
    })
    if (!allFinished) return
    setIsConverting(false)
    convertingBatchIdsRef.current = new Set()
  }, [isConverting, jobs])

  useEffect(() => {
    if (!isConverting) {
      setCurrentEtaSeconds(null)
      etaStateRef.current = null
      return
    }

    const recalcEta = () => {
      const batchIds = convertingBatchIdsRef.current
      if (batchIds.size === 0) return
      const batchJobs = jobs.filter((job) => batchIds.has(job.jobId))
      const runningJobs = batchJobs.filter((job) => job.status === 'running')
      const activeJobs = batchJobs.filter((job) => job.status === 'running' || job.status === 'queued')
      if (activeJobs.length === 0) {
        setCurrentEtaSeconds(null)
        etaStateRef.current = null
        return
      }

      const totalRemaining = activeJobs.reduce((sum, job) => {
        const duration = job.inputDurationSeconds ?? 0
        if (!(duration > 0)) return sum
        if (job.status === 'queued') return sum + duration
        const remaining = duration * (1 - Math.max(0, Math.min(100, job.progressPercent)) / 100)
        return sum + Math.max(0, remaining)
      }, 0)
      if (!(totalRemaining > 0)) return

      const totalMedia = batchJobs.reduce((sum, job) => {
        const duration = job.inputDurationSeconds ?? 0
        return duration > 0 ? sum + duration : sum
      }, 0)
      const completedMedia = batchJobs.reduce((sum, job) => {
        const duration = job.inputDurationSeconds ?? 0
        if (!(duration > 0)) return sum
        if (job.status === 'done') return sum + duration
        if (job.status === 'running') {
          const processed = duration * (Math.max(0, Math.min(100, job.progressPercent)) / 100)
          return sum + Math.max(0, processed)
        }
        return sum
      }, 0)

      const now = Date.now()
      const elapsedFromBatchStart =
        conversionStartTimeRef.current != null ? Math.max(1, (now - conversionStartTimeRef.current) / 1000) : 1
      const measuredThroughput = completedMedia > 0 ? completedMedia / elapsedFromBatchStart : 0
      const workers = Math.max(1, runningJobs.length)
      const fallbackThroughput = workers * 1.25
      const throughput = measuredThroughput > 0.1 ? measuredThroughput : fallbackThroughput

      let rawEta = totalRemaining / throughput
      if (totalMedia > 0) {
        rawEta = Math.min(rawEta, totalRemaining)
      }
      const prev = etaStateRef.current
      let nextEta = rawEta
      if (prev) {
        const elapsedSec = Math.max(0, (now - prev.ts) / 1000)
        const expected = Math.max(0, prev.value - elapsedSec)
        const boundedRaw = Math.min(rawEta, expected + 6)
        nextEta = expected * 0.72 + boundedRaw * 0.28
      }

      etaStateRef.current = { value: nextEta, ts: now }
      setCurrentEtaSeconds(nextEta)
    }

    recalcEta()
    const timer = window.setInterval(recalcEta, 1000)
    return () => window.clearInterval(timer)
  }, [isConverting, jobs])

  useEffect(() => {
    const unlistenPromises = [
      listenConvertProgress((payload) => {
        setJobs((current) =>
          current.map((job) =>
            job.jobId === payload.jobId
              ? { ...job, status: 'running', progressPercent: payload.percent }
              : job,
          ),
        )
      }),
      listenConvertDone((payload) => {
        setJobs((current) =>
          current.map((job) =>
            job.jobId === payload.jobId
              ? { ...job, status: 'done', progressPercent: 100, outputPath: payload.outputPath }
              : job,
          ),
        )
      }),
      listenConvertError((payload) => {
        setJobs((current) =>
          current.map((job) =>
            job.jobId === payload.jobId
              ? { ...job, status: 'error', errorMessage: payload.message }
              : job,
          ),
        )
      }),
      listenConvertCancelled((payload) => {
        // Отменённая задача возвращается в исходное состояние «в очереди»,
        // чтобы её можно было снова запустить в конвертацию.
        const batch = convertingBatchIdsRef.current
        batch.delete(payload.jobId)
        setJobs((current) =>
          current.map((job) =>
            job.jobId === payload.jobId && job.status === 'running'
              ? { ...job, status: 'queued', progressPercent: 0, errorMessage: undefined }
              : job,
          ),
        )
        if (batch.size === 0) {
          convertingBatchIdsRef.current = new Set()
          replaceAfterConvertRef.current = null
          setIsConverting(false)
        }
      }),
    ]

    return () => {
      void Promise.all(unlistenPromises).then((unlisteners) => unlisteners.forEach((unlisten) => unlisten()))
    }
  }, [setJobs])

  // Замена исходников результатами после завершения пакета.
  useEffect(() => {
    if (isConverting) return
    const pending = replaceAfterConvertRef.current
    if (!pending?.enabled || pending.jobIds.size === 0) return

    const ids = new Set(pending.jobIds)
    replaceAfterConvertRef.current = null

    const outputPaths = jobs
      .filter((j) => ids.has(j.jobId))
      .map((j) => j.outputPath)
      .filter((p): p is string => typeof p === 'string' && p.length > 0)
    if (outputPaths.length === 0) return

    onReplaceFinishedRef.current(ids, outputPaths)
  }, [isConverting, jobs])

  /** Запускает пакетную конвертацию. Возвращает false, если старт невозможен. */
  const startConvertBatch = useCallback(
    async (request: ConvertRequest) => {
      const { jobIds, outputFormat, quality, outputDir, replaceInTable } = request
      const idSet = new Set(jobIds)
      const runnable = jobs.filter((job) => job.status !== 'running' && idSet.has(job.jobId))
      if (runnable.length === 0) return false

      setCurrentEtaSeconds(null)
      conversionStartTimeRef.current = Date.now()
      etaStateRef.current = null
      setIsConverting(true)

      const runnableIds = new Set(runnable.map((job) => job.jobId))
      batchCancelledRef.current = false
      convertingBatchIdsRef.current = runnableIds
      replaceAfterConvertRef.current = { enabled: replaceInTable, jobIds: runnableIds }

      setJobs((current) =>
        current.map((job) =>
          runnableIds.has(job.jobId)
            ? { ...job, status: 'queued', progressPercent: 0, errorMessage: undefined, outputPath: undefined }
            : job,
        ),
      )

      try {
        for (const job of runnable) {
          // Если пользователь отменил партию, пока запускались предыдущие задачи — не стартуем оставшиеся.
          if (batchCancelledRef.current || !convertingBatchIdsRef.current.has(job.jobId)) break
          setJobs((current) =>
            current.map((j) => (j.jobId === job.jobId ? { ...j, status: 'running', progressPercent: 0 } : j)),
          )
          await startConvert(
            {
              jobId: job.jobId,
              inputPath: job.inputPath,
              inputName: job.inputName,
              inputBytes: job.inputBytes,
            },
            { outputFormat, quality, outputDir },
          )
        }
      } catch (error) {
        // Сбой запуска одного из файлов не должен оставлять уже запущенные задачи
        // в подвешенном состоянии: помечаем незапущенные как ошибку и закрываем партию.
        setJobs((current) =>
          current.map((j) =>
            runnableIds.has(j.jobId) && (j.status === 'running' || j.status === 'queued')
              ? { ...j, status: 'error', errorMessage: String(error) }
              : j,
          ),
        )
        setIsConverting(false)
        convertingBatchIdsRef.current = new Set()
        replaceAfterConvertRef.current = null
        console.error('[convert] start failed', error)
      }
      return true
    },
    [jobs, setJobs],
  )

  /** Отменяет все активные конвертации текущей партии: ffmpeg убивается, .part удаляется. */
  const cancelConversions = useCallback(async () => {
    batchCancelledRef.current = true
    const ids = Array.from(convertingBatchIdsRef.current)
    await Promise.all(ids.map((jobId) => cancelConvert(jobId).catch(() => false)))
    // Для задач, которые не успели стартовать в backend (гонка), завершаем UI локально.
    const batch = convertingBatchIdsRef.current
    if (batch.size > 0) {
      setJobs((current) =>
        current.map((job) => (batch.has(job.jobId) ? { ...job, status: 'queued', progressPercent: 0 } : job)),
      )
      convertingBatchIdsRef.current = new Set()
      replaceAfterConvertRef.current = null
      setIsConverting(false)
    }
  }, [setJobs])

  return {
    isConverting,
    currentEtaSeconds,
    convertingBatchIdsRef,
    startConvertBatch,
    cancelConversions,
  }
}
