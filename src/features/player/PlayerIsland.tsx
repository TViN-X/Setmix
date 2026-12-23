import { Pause, Play, SkipBack, SkipForward, Volume2, VolumeX, X } from 'lucide-react'
import { PlayerWaveform } from '../../components/PlayerWaveform'
import { cn } from '../../lib/cn'
import { formatDuration } from '../../lib/format'
import { TrackCover } from '../app/components/TrackCover'
import { camelotToMusicalKey } from '../app/helpers'
import type { Job } from '../app/types'

type PlayerIslandProps = {
  playingJob: Job
  /** Путь к файлу обложки альбома играющего трека (null — обложки нет). */
  coverPath: string | null
  jobsLength: number
  playerSrcUrl: string
  playerWaveDuration: number
  audioCurrentTime: number
  isAudioPaused: boolean
  volume: number
  playingQueueIndex: number
  onSeek: (time: number) => void
  onTogglePause: () => void
  onPrev: () => void
  onNext: () => void
  onToggleMute: () => void
  onVolumeChange: (value: number) => void
  onClose: () => void
}

export function PlayerIsland({
  playingJob,
  coverPath,
  jobsLength,
  playerSrcUrl,
  playerWaveDuration,
  audioCurrentTime,
  isAudioPaused,
  volume,
  playingQueueIndex,
  onSeek,
  onTogglePause,
  onPrev,
  onNext,
  onToggleMute,
  onVolumeChange,
  onClose,
}: PlayerIslandProps) {
  const artist = (playingJob.artist ?? '').trim()
  const title = (playingJob.title ?? '').trim()
  const trackTitle = title || playingJob.inputName
  const totalSec = playerWaveDuration
  const cur = formatDuration(Math.max(0, audioCurrentTime))
  const tot = Number.isFinite(totalSec) && totalSec > 0.25 ? formatDuration(totalSec) : '—'
  const bpm =
    playingJob.analysisBpm && playingJob.analysisBpm.trim().length > 0
      ? `${playingJob.analysisBpm.trim()} BPM`
      : '—'
  const keyCamelot =
    playingJob.analysisCamelotKey && playingJob.analysisCamelotKey.trim().length > 0
      ? playingJob.analysisCamelotKey.trim().toUpperCase()
      : ''
  const keyMusical = keyCamelot ? camelotToMusicalKey(keyCamelot) : null
  const keyStr = keyCamelot ? (keyMusical ? `${keyCamelot} (${keyMusical})` : keyCamelot) : '—'

  return (
    <div
      className={cn(
        'mt-3 shrink-0 overflow-hidden rounded-xl border border-transparent bg-[linear-gradient(160deg,rgba(8,12,22,0.96),rgba(12,18,30,0.86))] px-2 py-1 shadow-[0_18px_40px_rgba(2,6,23,0.45),inset_0_0_0_1px_rgba(129,140,248,0.2)] backdrop-blur-xl sm:px-3 sm:py-1.5 lg:py-0',
        !isAudioPaused && 'island-playing',
      )}
    >
      <div className="flex flex-col gap-2 lg:h-[4.5rem] lg:min-h-[4.5rem] lg:max-h-[4.5rem] lg:flex-row lg:items-center lg:gap-2 lg:overflow-hidden">
        <div className="flex min-w-0 flex-col gap-1 sm:gap-1.5 lg:h-full lg:min-h-0 lg:max-h-full lg:flex-row lg:items-center lg:gap-x-0 lg:gap-y-0 lg:overflow-hidden">
          <div className="min-w-0 w-full max-w-full shrink lg:w-fit lg:min-w-0 lg:max-w-[min(320px,38vw)] lg:pr-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <TrackCover coverPath={coverPath} label={trackTitle} size="lg" />
              <div className="flex min-w-0 flex-col gap-0 text-left leading-tight">
                <div className="truncate text-xs font-semibold text-[rgb(var(--fg))]" title={artist || undefined}>
                  {artist || '—'}
                </div>
                <div className="truncate text-[11px] text-[rgb(var(--muted))]" title={trackTitle}>
                  {trackTitle}
                </div>
              </div>
            </div>
          </div>
          <div
            className="hidden h-10 shrink-0 self-center rounded-full bg-[linear-gradient(180deg,transparent_0%,rgba(129,140,248,0.35)_22%,rgba(255,255,255,0.22)_50%,rgba(129,140,248,0.35)_78%,transparent_100%)] shadow-[0_0_12px_rgba(129,140,248,0.12)] lg:block lg:w-px lg:min-w-px"
            aria-hidden
          />
          <div className="flex w-fit shrink-0 flex-col gap-0 border-t border-[rgb(var(--border))]/35 pt-2 text-left text-[11px] tabular-nums leading-tight lg:justify-center lg:border-t-0 lg:pl-3 lg:pt-0">
            <div>
              <span className="text-[rgb(var(--fg))]">{cur}</span>
              <span className="text-[rgb(var(--muted))]"> / {tot}</span>
            </div>
            <div className="text-[rgb(var(--muted))]">{bpm}</div>
            <div className="text-[rgb(var(--muted))]">{keyStr}</div>
          </div>
        </div>
        <PlayerWaveform
          audioUrl={playerSrcUrl}
          currentTime={audioCurrentTime}
          duration={playerWaveDuration}
          onSeek={onSeek}
          className="box-border h-[4.5rem] max-h-[4.5rem] w-full min-w-0 shrink-0 cursor-pointer overflow-hidden p-0.5 sm:p-1 lg:min-h-0 lg:min-w-0 lg:flex-1 lg:max-h-[4.5rem] lg:self-center"
        />
        <div className="flex shrink-0 flex-wrap items-center justify-center gap-0 sm:justify-end lg:flex-nowrap">
          <button
            type="button"
            className="grid h-8 w-8 place-items-center rounded-full text-[rgb(var(--fg))] hover:bg-black/10 disabled:opacity-35 dark:hover:bg-white/10"
            disabled={playingQueueIndex <= 0}
            onClick={onPrev}
            aria-label="Предыдущий трек"
          >
            <SkipBack className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            className="grid h-8 w-8 place-items-center rounded-full text-[rgb(var(--fg))] hover:bg-black/10 dark:hover:bg-white/10"
            onClick={onTogglePause}
            aria-label={isAudioPaused ? 'Воспроизвести' : 'Пауза'}
          >
            {isAudioPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            className="grid h-8 w-8 place-items-center rounded-full text-[rgb(var(--fg))] hover:bg-black/10 disabled:opacity-35 dark:hover:bg-white/10"
            disabled={playingQueueIndex < 0 || playingQueueIndex >= jobsLength - 1}
            onClick={onNext}
            aria-label="Следующий трек"
          >
            <SkipForward className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            className="grid h-8 w-8 place-items-center rounded-full text-[rgb(var(--muted))] hover:bg-black/10 hover:text-[rgb(var(--fg))] dark:hover:bg-white/10"
            onClick={onToggleMute}
            aria-label={volume <= 0 ? 'Включить звук' : 'Выключить звук'}
          >
            {volume <= 0 ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
          </button>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={volume}
            onChange={(e) => onVolumeChange(Number(e.target.value))}
            className="h-1 w-[4.5rem] shrink-0 cursor-pointer appearance-none rounded-full bg-white/10 [&::-webkit-slider-thumb]:h-2 [&::-webkit-slider-thumb]:w-2 [&::-webkit-slider-thumb]:cursor-pointer [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-[rgb(var(--accent))]"
          />
          <button
            type="button"
            className="grid h-8 w-8 place-items-center rounded-full text-[rgb(var(--muted))] hover:bg-black/10 hover:text-[rgb(var(--fg))] dark:hover:bg-white/10"
            onClick={onClose}
            aria-label="Закрыть плеер"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  )
}
