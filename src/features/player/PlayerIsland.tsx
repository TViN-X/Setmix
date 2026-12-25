import { Pause, Play, SkipBack, SkipForward, Volume2, VolumeX, X } from 'lucide-react'
import { PlayerWaveform } from '../../components/PlayerWaveform'
import { cn } from '../../lib/cn'
import { formatDuration } from '../../lib/format'
import { useI18n } from '../../lib/i18n'
import { TrackCover } from '../app/components/TrackCover'
import { camelotKeyColors, camelotToMusicalKey } from '../app/helpers'
import type { Job } from '../app/types'

type PlayerIslandProps = {
  playingJob: Job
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
  const { tr } = useI18n()
  const artist = (playingJob.artist ?? '').trim()
  const title = (playingJob.title ?? '').trim()
  const trackTitle = title || playingJob.inputName
  const totalSec = playerWaveDuration
  const cur = formatDuration(Math.max(0, audioCurrentTime))
  const tot = Number.isFinite(totalSec) && totalSec > 0.25 ? formatDuration(totalSec) : '—'
  const bpm =
    playingJob.analysisBpm && playingJob.analysisBpm.trim().length > 0
      ? playingJob.analysisBpm.trim()
      : null
  const keyCamelot =
    playingJob.analysisCamelotKey && playingJob.analysisCamelotKey.trim().length > 0
      ? playingJob.analysisCamelotKey.trim().toUpperCase()
      : ''
  const keyMusical = keyCamelot ? camelotToMusicalKey(keyCamelot) : null
  const keyColors = keyCamelot ? camelotKeyColors(keyCamelot) : null

  return (
    <div className="mt-1.5 shrink-0 overflow-hidden rounded-xl border border-white/[0.08] bg-[#0d111a]/95 px-2.5 py-0.5 shadow-[0_12px_32px_rgba(0,0,0,0.45)] backdrop-blur-xl">
      <div className="flex flex-col gap-1 lg:h-[3.25rem] lg:flex-row lg:items-center lg:gap-2.5">
        {/* Обложка + название + метаданные */}
        <div className="flex min-w-0 shrink-0 items-center gap-2.5 lg:w-[260px]">
          <div className="grid h-10 w-10 shrink-0 place-items-center overflow-hidden rounded-lg ring-1 ring-white/[0.1]">
            <TrackCover coverPath={coverPath} label={trackTitle} size="sm" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5 text-left leading-tight">
            <div className="truncate text-xs font-semibold text-white" title={artist || undefined}>
              {artist || '—'}
            </div>
            <div className="truncate text-[11px] text-white/55" title={trackTitle}>
              {trackTitle}
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[10px] tabular-nums">
              <span className="text-white/85">{cur}</span>
              <span className="text-white/30">/ {tot}</span>
              {bpm ? (
                <span className="rounded border border-white/10 bg-white/[0.04] px-1 py-0.25 text-sky-300">
                  {bpm}
                </span>
              ) : null}
              {keyCamelot ? (
                <span
                  className="rounded border px-1 py-0.25 font-semibold"
                  style={
                    keyColors
                      ? { backgroundColor: keyColors.bg, color: keyColors.fg, borderColor: keyColors.border }
                      : undefined
                  }
                  title={keyMusical ? `${keyCamelot} (${keyMusical})` : keyCamelot}
                >
                  {keyCamelot}
                </span>
              ) : null}
            </div>
          </div>
        </div>

        {/* Утопленная дорожка волны (padding на внешней обёртке, canvas ровно 1:1 с областью клика) */}
        <div className="box-border h-[3rem] w-full min-w-0 shrink-0 overflow-hidden rounded-lg border border-white/[0.06] bg-[#070a10] px-2 py-0 lg:h-full lg:flex-1">
          <PlayerWaveform
            audioUrl={playerSrcUrl}
            currentTime={audioCurrentTime}
            duration={playerWaveDuration}
            onSeek={onSeek}
            className="h-full w-full cursor-pointer"
          />
        </div>

        {/* Кнопки транспорта и громкость */}
        <div className="flex shrink-0 items-center justify-center gap-1 sm:justify-end">
          <button
            type="button"
            className="grid h-8 w-8 place-items-center rounded-lg text-white/70 transition hover:bg-white/[0.08] hover:text-white disabled:opacity-30"
            disabled={playingQueueIndex <= 0}
            onClick={onPrev}
            aria-label={tr('Предыдущий трек', 'Previous track')}
          >
            <SkipBack className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            className={cn(
              'grid h-9 w-9 place-items-center rounded-full transition',
              isAudioPaused
                ? 'bg-sky-500 text-white shadow-[0_0_12px_rgba(14,165,233,0.3)] hover:bg-sky-400 dark:text-slate-950'
                : 'bg-slate-900 text-white shadow-[0_4px_12px_rgba(15,23,42,0.22)] hover:bg-slate-800 dark:bg-white dark:text-slate-950 dark:shadow-[0_0_12px_rgba(255,255,255,0.2)] dark:hover:bg-white/90',
            )}
            onClick={onTogglePause}
            aria-label={isAudioPaused ? tr('Воспроизвести', 'Play') : tr('Пауза', 'Pause')}
          >
            {isAudioPaused ? <Play className="ml-0.5 h-4 w-4 fill-current" /> : <Pause className="h-4 w-4 fill-current" />}
          </button>
          <button
            type="button"
            className="grid h-8 w-8 place-items-center rounded-lg text-white/70 transition hover:bg-white/[0.08] hover:text-white disabled:opacity-30"
            disabled={playingQueueIndex < 0 || playingQueueIndex >= jobsLength - 1}
            onClick={onNext}
            aria-label={tr('Следующий трек', 'Next track')}
          >
            <SkipForward className="h-3.5 w-3.5" />
          </button>

          <div className="mx-1.5 h-5 w-px bg-white/[0.08]" />

          <button
            type="button"
            className="grid h-7 w-7 place-items-center rounded-lg text-white/60 transition hover:bg-white/[0.08] hover:text-white"
            onClick={onToggleMute}
            aria-label={volume <= 0 ? tr('Включить звук', 'Unmute') : tr('Выключить звук', 'Mute')}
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
            className="h-1 w-[4.5rem] shrink-0 cursor-pointer appearance-none rounded-full bg-slate-300 dark:bg-white/15 [&::-webkit-slider-thumb]:h-2.5 [&::-webkit-slider-thumb]:w-2.5 [&::-webkit-slider-thumb]:cursor-pointer [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-sky-500 dark:[&::-webkit-slider-thumb]:bg-sky-400"
          />
          <button
            type="button"
            className="ml-1 grid h-7 w-7 place-items-center rounded-lg text-white/50 transition hover:bg-white/[0.08] hover:text-white"
            onClick={onClose}
            aria-label={tr('Закрыть плеер', 'Close player')}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  )
}
