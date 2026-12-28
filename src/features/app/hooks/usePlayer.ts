import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { convertFileSrc } from '@tauri-apps/api/core'
import { PLAYER_VOLUME_STORAGE_KEY } from '../constants'
import { readSavedPlayerVolume } from '../helpers'
import type { Job } from '../types'

const normalizePathKey = (p: string) => p.replace(/\\/g, '/').toLowerCase()

function sameTrack(a: Pick<Job, 'jobId' | 'inputPath'>, b: Pick<Job, 'jobId' | 'inputPath'>) {
  return a.jobId === b.jobId || normalizePathKey(a.inputPath) === normalizePathKey(b.inputPath)
}

/**
 * Управление плеером: <audio>, громкость (localStorage), перемотка,
 * очередь предыдущий/следующий, MediaSession-хоткеи.
 */
export function usePlayer(jobs: Job[], options?: { disableAutoAdvance?: boolean }) {
  const disableAutoAdvanceRef = useRef(Boolean(options?.disableAutoAdvance))
  useEffect(() => {
    disableAutoAdvanceRef.current = Boolean(options?.disableAutoAdvance)
  }, [options?.disableAutoAdvance])
  const jobsRef = useRef(jobs)
  const [playingJob, setPlayingJob] = useState<Job | null>(null)
  const playingJobRef = useRef<Job | null>(playingJob)
  useEffect(() => {
    jobsRef.current = jobs
  }, [jobs])
  useEffect(() => {
    playingJobRef.current = playingJob
  }, [playingJob])
  const [isAudioPaused, setIsAudioPaused] = useState(false)
  const isAudioPausedRef = useRef(isAudioPaused)
  useEffect(() => {
    isAudioPausedRef.current = isAudioPaused
  }, [isAudioPaused])
  const [audioCurrentTime, setAudioCurrentTime] = useState(0)
  const [audioDuration, setAudioDuration] = useState(0)
  const [volume, setVolume] = useState(() => readSavedPlayerVolume())
  const prevVolumeRef = useRef(1)
  const audioRef = useRef<HTMLAudioElement>(null)
  const pendingSeekTailRef = useRef(false)
  const pendingResumeRef = useRef<{ time: number; resume: boolean } | null>(null)
  const lastRecoveryAtRef = useRef(0)
  const activeBlobUrlRef = useRef<string | null>(null)
  const activeBlobPathRef = useRef<string | null>(null)
  const loadedTrackKeyRef = useRef<string | null>(null)
  const pendingBlobHandoffRef = useRef<{ pathKey: string; blobUrl: string } | null>(null)
  const auditionToJobRef = useRef<Job | null>(null)
  const [auditioningPairId, setAuditioningPairId] = useState<string | null>(null)

  /** Полностью сбрасывает текущий буфер <audio> и освобождает Blob URL из памяти. */
  const unloadAudioElement = useCallback((el: HTMLAudioElement | null) => {
    loadedTrackKeyRef.current = null
    if (activeBlobUrlRef.current) {
      URL.revokeObjectURL(activeBlobUrlRef.current)
      activeBlobUrlRef.current = null
    }
    activeBlobPathRef.current = null
    if (el) {
      el.pause()
      el.removeAttribute('src')
      el.load()
    }
  }, [])

  const playerSrcUrl = useMemo(
    () => (playingJob ? convertFileSrc(playingJob.inputPath) : ''),
    [playingJob],
  )
  const playerWaveDuration = useMemo(() => {
    const d = audioDuration
    const j = playingJob?.inputDurationSeconds ?? 0
    if (Number.isFinite(d) && d > 0.25) return d
    if (j > 0) return j
    return 0
  }, [audioDuration, playingJob])

  const playingQueueIndex = useMemo(() => {
    if (!playingJob) return -1
    return jobs.findIndex((j) => sameTrack(j, playingJob))
  }, [jobs, playingJob])

  useEffect(() => {
    const el = audioRef.current
    if (!playingJob || !el) return
    const assetUrl = convertFileSrc(playingJob.inputPath)
    const pathKey = normalizePathKey(playingJob.inputPath)
    const controller = new AbortController()
    let cancelled = false

    const startWithUrl = (src: string, isBlob: boolean) => {
      if (cancelled) return
      loadedTrackKeyRef.current = pathKey
      if (isBlob) {
        activeBlobUrlRef.current = src
        activeBlobPathRef.current = pathKey
      }
      el.src = src
      queueMicrotask(() => {
        setAudioCurrentTime(0)
        setAudioDuration(playingJob.inputDurationSeconds ?? 0)
      })
      if (!isAudioPausedRef.current) {
        el.play().catch((err) => {
          // При быстрой смене треков браузер иногда прерывает play вызовом pause.
          if (err instanceof DOMException && err.name === 'AbortError') return
          if (err instanceof Error && err.name === 'AbortError') return
          console.error('[player] play failed', err, src, playingJob.inputPath)
          setPlayingJob(null)
        })
      }
    }

    // Немедленно выгружаем предыдущий трек из памяти и сбрасываем буфер <audio>,
    // чтобы старый трек не мог начать играть, пока загружается новый Blob.
    unloadAudioElement(el)

    // Если редактор сетки передал готовый Blob URL — запускаем мгновенно без повторного fetch.
    const handoff = pendingBlobHandoffRef.current
    if (handoff && handoff.pathKey === pathKey) {
      pendingBlobHandoffRef.current = null
      startWithUrl(handoff.blobUrl, true)
      return () => {
        cancelled = true
        controller.abort()
      }
    }

    // Загружаем текущий трек в память (Blob URL), чтобы запись тегов, звёзд или завершение анализа
    // не обрывали и не заикали воспроизведение при замене файла на диске.
    void fetch(assetUrl, { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.blob()
      })
      .then((blob) => {
        if (cancelled) return
        const blobUrl = URL.createObjectURL(blob)
        startWithUrl(blobUrl, true)
      })
      .catch((err) => {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) return
        // Фоллбек на прямой поток, если не удалось закэшировать файл в памяти.
        startWithUrl(assetUrl, false)
      })

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [playingJob, unloadAudioElement])

  useEffect(() => {
    const el = audioRef.current
    if (!el) return
    el.volume = volume
  }, [volume])

  useEffect(() => {
    try {
      window.localStorage.setItem(PLAYER_VOLUME_STORAGE_KEY, String(volume))
    } catch {
      // ignore storage errors
    }
  }, [volume])

  const onPlayRow = useCallback((job: Job) => {
    setPlayingJob((current) => (current && sameTrack(current, job) ? current : job))
    setIsAudioPaused(false)
  }, [])

  const playPrevTrack = useCallback(() => {
    setPlayingJob((cur) => {
      if (!cur) return null
      const list = jobsRef.current
      const idx = list.findIndex((j) => sameTrack(j, cur))
      if (idx <= 0) return cur
      return list[idx - 1]!
    })
    setIsAudioPaused(false)
  }, [])

  const playNextTrack = useCallback(() => {
    setPlayingJob((cur) => {
      if (!cur) return null
      const list = jobsRef.current
      const idx = list.findIndex((j) => sameTrack(j, cur))
      if (idx < 0 || idx >= list.length - 1) return cur
      return list[idx + 1]!
    })
    setIsAudioPaused(false)
  }, [])

  const onToggleRowPlayback = useCallback(
    (job: Job) => {
      if (playingJob && sameTrack(playingJob, job)) {
        setIsAudioPaused((p) => !p)
        return
      }
      onPlayRow(job)
    },
    [onPlayRow, playingJob],
  )

  const onToggleMute = useCallback(() => {
    setVolume((current) => {
      if (current <= 0) {
        const next = prevVolumeRef.current > 0 ? prevVolumeRef.current : 1
        return Math.min(1, Math.max(0, next))
      }
      prevVolumeRef.current = current
      return 0
    })
  }, [])

  const changeVolume = useCallback((next: number) => {
    if (next > 0) prevVolumeRef.current = next
    setVolume(next)
  }, [])

  const bumpVolume = useCallback((dir: number, step: number) => {
    setVolume((cur) => {
      const next = Math.max(0, Math.min(1, cur + dir * step))
      if (next > 0) prevVolumeRef.current = next
      return next
    })
  }, [])

  useEffect(() => {
    if (!playingJob) {
      unloadAudioElement(audioRef.current)
      queueMicrotask(() => {
        setAudioCurrentTime(0)
        setAudioDuration(0)
      })
    }
  }, [playingJob, unloadAudioElement])

  useEffect(() => {
    const el = audioRef.current
    if (!el) return
    const onEnded = () => {
      if (auditionToJobRef.current) {
        const nextJob = auditionToJobRef.current
        auditionToJobRef.current = null
        pendingSeekTailRef.current = false
        setAuditioningPairId(null)
        setPlayingJob(nextJob)
        setIsAudioPaused(false)
        return
      }
      const pj = playingJobRef.current
      const list = jobsRef.current
      if (!pj) {
        setPlayingJob(null)
        return
      }
      if (disableAutoAdvanceRef.current) {
        isAudioPausedRef.current = true
        setIsAudioPaused(true)
        return
      }
      const idx = list.findIndex((j) => j.jobId === pj.jobId)
      if (idx >= 0 && idx < list.length - 1) {
        setPlayingJob(list[idx + 1]!)
        setIsAudioPaused(false)
      } else {
        setPlayingJob(null)
      }
    }
    const onTimeUpdate = () => setAudioCurrentTime(el.currentTime)
    const onLoadedMetadata = () => {
      setAudioDuration(el.duration)
      if (pendingResumeRef.current) {
        const pending = pendingResumeRef.current
        pendingResumeRef.current = null
        const target = Number.isFinite(el.duration) && el.duration > 0
          ? Math.min(Math.max(0, pending.time), Math.max(0, el.duration - 0.1))
          : Math.max(0, pending.time)
        el.currentTime = target
        setAudioCurrentTime(target)
        if (pending.resume) {
          el.play().catch(() => {})
        }
        return
      }
      if (pendingSeekTailRef.current && Number.isFinite(el.duration) && el.duration > 0) {
        pendingSeekTailRef.current = false
        const target = Math.max(0, el.duration - 12)
        el.currentTime = target
        setAudioCurrentTime(target)
      }
    }
    const reloadCurrentStream = () => {
      const pj = playingJobRef.current
      if (!pj) return
      const now = Date.now()
      if (now - lastRecoveryAtRef.current < 350) return
      lastRecoveryAtRef.current = now
      pendingResumeRef.current = { time: el.currentTime || 0, resume: !el.paused }
      const baseUrl = convertFileSrc(pj.inputPath)
      el.src = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}v=${now}`
      el.load()
    }
    const onFileUpdated = (ev: Event) => {
      const updatedPath = (ev as CustomEvent<string>).detail
      const pj = playingJobRef.current
      if (!pj || !updatedPath) return
      const key = normalizePathKey(updatedPath)
      if (normalizePathKey(pj.inputPath) !== key) return
      // Если трек играет из Blob-кэша в памяти — запись тегов/звёзд никак не влияет на звук.
      if (activeBlobUrlRef.current && activeBlobPathRef.current === key) return
      reloadCurrentStream()
    }
    const onError = () => {
      const pj = playingJobRef.current
      if (!pj) return
      if (Date.now() - lastRecoveryAtRef.current < 1500) return
      reloadCurrentStream()
    }
    const onDurationChange = () => setAudioDuration(el.duration)
    const onPlay = () => {
      if (loadedTrackKeyRef.current) {
        isAudioPausedRef.current = false
        setIsAudioPaused(false)
      }
    }
    const onPause = () => {
      if (loadedTrackKeyRef.current && !el.ended) {
        isAudioPausedRef.current = true
        setIsAudioPaused(true)
      }
    }
    el.addEventListener('ended', onEnded)
    el.addEventListener('timeupdate', onTimeUpdate)
    el.addEventListener('loadedmetadata', onLoadedMetadata)
    el.addEventListener('durationchange', onDurationChange)
    el.addEventListener('error', onError)
    el.addEventListener('play', onPlay)
    el.addEventListener('pause', onPause)
    window.addEventListener('setmix:file-updated', onFileUpdated)
    return () => {
      el.removeEventListener('ended', onEnded)
      el.removeEventListener('timeupdate', onTimeUpdate)
      el.removeEventListener('loadedmetadata', onLoadedMetadata)
      el.removeEventListener('durationchange', onDurationChange)
      el.removeEventListener('error', onError)
      el.removeEventListener('play', onPlay)
      el.removeEventListener('pause', onPause)
      window.removeEventListener('setmix:file-updated', onFileUpdated)
    }
  }, [])

  useEffect(() => {
    const el = audioRef.current
    if (!el || !playingJob) return
    if (isAudioPaused) {
      el.pause()
      return
    }
    // Не вызываем play(), пока новый трек не подменил источник (иначе может пискнуть старый буфер).
    if (loadedTrackKeyRef.current !== normalizePathKey(playingJob.inputPath)) return
    el.play().catch(() => {})
  }, [isAudioPaused, playingJob])

  useEffect(() => {
    const ms = 'mediaSession' in navigator ? navigator.mediaSession : undefined
    if (!ms) return

    if (!playingJob) {
      try {
        ms.playbackState = 'none'
        ms.metadata = null
      } catch {
        // ignore
      }
      return
    }

    const displayTitle = (() => {
      const line = [playingJob.artist ?? '', playingJob.title ?? ''].join(' - ').trim()
      return line && line !== ' - ' ? line : playingJob.inputName
    })()

    try {
      ms.metadata = new MediaMetadata({
        title: displayTitle,
        artist: (playingJob.artist ?? '').trim() || undefined,
        album: undefined,
      })
      ms.playbackState = isAudioPaused ? 'paused' : 'playing'
      ms.setActionHandler('play', () => {
        if (!playingJob) return
        setIsAudioPaused(false)
      })
      ms.setActionHandler('pause', () => {
        if (!playingJob) return
        setIsAudioPaused(true)
      })
      ms.setActionHandler('stop', () => {
        setIsAudioPaused(true)
        setPlayingJob(null)
        const el = audioRef.current
        if (el) {
          el.pause()
          el.removeAttribute('src')
        }
      })
      ms.setActionHandler('previoustrack', () => playPrevTrack())
      ms.setActionHandler('nexttrack', () => playNextTrack())
    } catch {
      // MediaSession sometimes throws in some webviews.
    }
  }, [playingJob, isAudioPaused, playPrevTrack, playNextTrack])

  /** Полная остановка: глушим звук, сбрасываем буфер <audio> и освобождаем Blob URL. */
  const stopPlayback = useCallback(() => {
    isAudioPausedRef.current = true
    setIsAudioPaused(true)
    setPlayingJob(null)
    auditionToJobRef.current = null
    pendingSeekTailRef.current = false
    pendingResumeRef.current = null
    setAuditioningPairId(null)
    unloadAudioElement(audioRef.current)
  }, [unloadAudioElement])

  const seek = useCallback(
    (t: number) => {
      setAudioCurrentTime(t)
      const el = audioRef.current
      if (el) {
        el.currentTime = t
        // Клик по волне в паузе должен сразу запустить проигрывание.
        setIsAudioPaused((p) => (p ? false : p))
      }
    },
    [],
  )

  const togglePause = useCallback(() => setIsAudioPaused((p) => !p), [])

  /** Быстрое прослушивание стыка: последние 12 сек `fromJob`, затем старт `toJob`. */
  const auditionTransition = useCallback((fromJob: Job, toJob: Job) => {
    auditionToJobRef.current = toJob
    setAuditioningPairId(`${fromJob.jobId}->${toJob.jobId}`)
    const el = audioRef.current
    const cur = playingJobRef.current
    if (cur && sameTrack(cur, fromJob) && el && Number.isFinite(el.duration) && el.duration > 0) {
      pendingSeekTailRef.current = false
      const target = Math.max(0, el.duration - 12)
      el.currentTime = target
      setAudioCurrentTime(target)
      setIsAudioPaused(false)
      el.play().catch(() => {})
      return
    }
    pendingSeekTailRef.current = true
    setPlayingJob(fromJob)
    setIsAudioPaused(false)
  }, [])

  /** Восстанавливает воспроизведение трека с конкретной позиции (например, при закрытии редактора сетки). */
  const resumeJobAt = useCallback((job: Job, timeMs: number, playing: boolean, blobUrl?: string | null) => {
    pendingResumeRef.current = { time: Math.max(0, timeMs / 1000), resume: playing }
    if (blobUrl) {
      pendingBlobHandoffRef.current = { pathKey: normalizePathKey(job.inputPath), blobUrl }
    } else {
      pendingBlobHandoffRef.current = null
    }
    setPlayingJob(job)
    setIsAudioPaused(!playing)
  }, [])

  /** Готовит трек в общем <audio> на паузе (если этот же трек уже открыт — ничего не прерываем). */
  const prepareJobPaused = useCallback((job: Job) => {
    const cur = playingJobRef.current
    if (cur && sameTrack(cur, job)) return
    isAudioPausedRef.current = true
    setIsAudioPaused(true)
    setPlayingJob(job)
  }, [])

  return {
    audioRef,
    playingJob,
    setPlayingJob,
    playingJobRef,
    isAudioPaused,
    setIsAudioPaused,
    audioCurrentTime,
    audioDuration,
    volume,
    playerSrcUrl,
    playerWaveDuration,
    playingQueueIndex,
    onPlayRow,
    playPrevTrack,
    playNextTrack,
    onToggleRowPlayback,
    onToggleMute,
    changeVolume,
    bumpVolume,
    stopPlayback,
    seek,
    togglePause,
    auditionTransition,
    resumeJobAt,
    prepareJobPaused,
    auditioningPairId,
  }
}
