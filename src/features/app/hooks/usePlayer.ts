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
export function usePlayer(jobs: Job[]) {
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
  const [audioCurrentTime, setAudioCurrentTime] = useState(0)
  const [audioDuration, setAudioDuration] = useState(0)
  const [volume, setVolume] = useState(() => readSavedPlayerVolume())
  const prevVolumeRef = useRef(1)
  const audioRef = useRef<HTMLAudioElement>(null)
  const pendingSeekTailRef = useRef(false)
  const auditionToJobRef = useRef<Job | null>(null)
  const [auditioningPairId, setAuditioningPairId] = useState<string | null>(null)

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
    if (!playingJob || !audioRef.current) return
    const el = audioRef.current
    const url = convertFileSrc(playingJob.inputPath)
    el.src = url
    queueMicrotask(() => {
      setAudioCurrentTime(0)
      setAudioDuration(playingJob.inputDurationSeconds ?? 0)
    })
    el.play().catch((err) => {
      // При быстрой смене треков браузер иногда прерывает play вызовом pause.
      if (err instanceof DOMException && err.name === 'AbortError') return
      if (err instanceof Error && err.name === 'AbortError') return
      console.error('[player] play failed', err, url, playingJob.inputPath)
      setPlayingJob(null)
    })
    queueMicrotask(() => setIsAudioPaused(false))
  }, [playingJob])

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
      const el = audioRef.current
      if (el) {
        el.pause()
        el.removeAttribute('src')
        queueMicrotask(() => {
          setAudioCurrentTime(0)
          setAudioDuration(0)
        })
      }
    }
  }, [playingJob])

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
      if (pendingSeekTailRef.current && Number.isFinite(el.duration) && el.duration > 0) {
        pendingSeekTailRef.current = false
        const target = Math.max(0, el.duration - 12)
        el.currentTime = target
        setAudioCurrentTime(target)
      }
    }
    const onDurationChange = () => setAudioDuration(el.duration)
    el.addEventListener('ended', onEnded)
    el.addEventListener('timeupdate', onTimeUpdate)
    el.addEventListener('loadedmetadata', onLoadedMetadata)
    el.addEventListener('durationchange', onDurationChange)
    return () => {
      el.removeEventListener('ended', onEnded)
      el.removeEventListener('timeupdate', onTimeUpdate)
      el.removeEventListener('loadedmetadata', onLoadedMetadata)
      el.removeEventListener('durationchange', onDurationChange)
    }
  }, [])

  useEffect(() => {
    const el = audioRef.current
    if (!el || !playingJob) return
    if (isAudioPaused) el.pause()
    else el.play().catch(() => {})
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

  /** Полная остановка: глушим звук и сбрасываем текущий трек. */
  const stopPlayback = useCallback(() => {
    setIsAudioPaused(true)
    setPlayingJob(null)
    const el = audioRef.current
    if (el) {
      el.pause()
      el.removeAttribute('src')
    }
  }, [])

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
    auditioningPairId,
  }
}
