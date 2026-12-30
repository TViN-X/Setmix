import { useCallback, useEffect, useLayoutEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, Sparkles, X } from 'lucide-react'
import { useI18n } from '../../lib/i18n'

const STORAGE_KEY = 'setmix:onboarding:v1'

export type OnboardingPhase = 'welcome' | 'workspace'

export type OnboardingState = {
  phase1Done: boolean
  phase2Done: boolean
}

export function readOnboardingState(): OnboardingState {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return { phase1Done: false, phase2Done: false }
    const parsed = JSON.parse(raw) as Partial<OnboardingState>
    return {
      phase1Done: Boolean(parsed.phase1Done),
      phase2Done: Boolean(parsed.phase2Done),
    }
  } catch {
    return { phase1Done: false, phase2Done: false }
  }
}

export function writeOnboardingState(next: OnboardingState): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch {
    /* ignore */
  }
}

export type TourStep = {
  target: string
  titleRu: string
  titleEn: string
  bodyRu: string
  bodyEn: string
  placement?: 'top' | 'bottom' | 'left' | 'right'
}

export const WELCOME_TOUR_STEPS: TourStep[] = [
  {
    target: 'add-tracks',
    titleRu: 'Добавление треков',
    titleEn: 'Add tracks',
    bodyRu: 'Нажмите здесь или просто перетащите аудиофайлы в окно, чтобы начать работу с ними.',
    bodyEn: 'Click here or drag and drop audio files into the window to get started.',
    placement: 'bottom',
  },
  {
    target: 'create-playlist',
    titleRu: 'Создание плейлистов',
    titleEn: 'Create playlists',
    bodyRu: 'Создавайте плейлисты (сеты), чтобы группировать треки и готовить выступления.',
    bodyEn: 'Create playlists (sets) to organize tracks and prepare your DJ sets.',
    placement: 'right',
  },
  {
    target: 'create-folder',
    titleRu: 'Папки для коллекции',
    titleEn: 'Folders for your library',
    bodyRu: 'Добавляйте или создавайте папки, чтобы раскладывать плейлисты и треки по жанрам или событиям.',
    bodyEn: 'Add or create folders to organize playlists and tracks by genre or event.',
    placement: 'right',
  },
  {
    target: 'settings',
    titleRu: 'Настройки приложения',
    titleEn: 'Application settings',
    bodyRu: 'Здесь можно настроить язык, тему оформления, параметры анализа и интеграцию с контекстным меню Windows.',
    bodyEn: 'Configure language, theme, analysis options, and Windows context menu integration here.',
    placement: 'bottom',
  },
  {
    target: 'updates',
    titleRu: 'Проверка обновлений',
    titleEn: 'Check for updates',
    bodyRu: 'Нажмите на версию, чтобы проверить новые релизы на GitHub и автоматически обновиться.',
    bodyEn: 'Click the version badge to check GitHub for new releases and update automatically.',
    placement: 'bottom',
  },
]

export const WORKSPACE_TOUR_STEPS: TourStep[] = [
  {
    target: 'analyze',
    titleRu: 'Анализ треков',
    titleEn: 'Track analysis',
    bodyRu: 'Определяет BPM, тональность (Camelot), волновую форму, энергию и структуру треков.',
    bodyEn: 'Detects BPM, key (Camelot), waveform, energy, and club structure for your tracks.',
    placement: 'bottom',
  },
  {
    target: 'smart-set',
    titleRu: 'Сборка сета',
    titleEn: 'Smart set builder',
    bodyRu: 'Автоматически выстраивает порядок треков по тональности (Camelot), темпу, энергии и груву, оценивая плавность переходов.',
    bodyEn: 'Automatically arranges tracks by key (Camelot), tempo, energy, and groove with transition scoring.',
    placement: 'bottom',
  },
  {
    target: 'convert',
    titleRu: 'Конвертация',
    titleEn: 'Conversion',
    bodyRu: 'Конвертируйте треки в нужный формат (MP3, FLAC, WAV, AIFF, M4A и др.) с сохранением тегов.',
    bodyEn: 'Convert tracks to your preferred format (MP3, FLAC, WAV, AIFF, M4A, etc.) while keeping tags.',
    placement: 'bottom',
  },
  {
    target: 'export',
    titleRu: 'Экспорт сета',
    titleEn: 'Export set',
    bodyRu: 'Экспортируйте плейлист в папку, на флешку для Pioneer / Denon или по сети.',
    bodyEn: 'Export your playlist to a folder, a USB drive for Pioneer / Denon, or over the network.',
    placement: 'bottom',
  },
]

type Rect = { top: number; left: number; width: number; height: number }

const POPOVER_W = 320
const POPOVER_GAP = 14
const VIEWPORT_PAD = 12
const SPOTLIGHT_PAD = 6

function computePopoverStyle(rect: Rect, placement: TourStep['placement']): React.CSSProperties {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const approxH = 185

  const clampLeft = (x: number) => Math.max(VIEWPORT_PAD, Math.min(vw - POPOVER_W - VIEWPORT_PAD, x))
  const clampTop = (y: number) => Math.max(VIEWPORT_PAD, Math.min(vh - approxH - VIEWPORT_PAD, y))

  const centerX = rect.left + rect.width / 2
  const centerY = rect.top + rect.height / 2

  const preferred = placement ?? 'bottom'

  if (preferred === 'right' && rect.left + rect.width + POPOVER_GAP + POPOVER_W + VIEWPORT_PAD <= vw) {
    return { left: rect.left + rect.width + POPOVER_GAP, top: clampTop(centerY - approxH / 2), width: POPOVER_W }
  }
  if (preferred === 'left' && rect.left - POPOVER_GAP - POPOVER_W >= VIEWPORT_PAD) {
    return { left: rect.left - POPOVER_GAP - POPOVER_W, top: clampTop(centerY - approxH / 2), width: POPOVER_W }
  }
  if (preferred === 'top' && rect.top - POPOVER_GAP - approxH >= VIEWPORT_PAD) {
    return { left: clampLeft(centerX - POPOVER_W / 2), top: rect.top - POPOVER_GAP - approxH, width: POPOVER_W }
  }
  if (rect.top + rect.height + POPOVER_GAP + approxH <= vh - VIEWPORT_PAD) {
    return { left: clampLeft(centerX - POPOVER_W / 2), top: rect.top + rect.height + POPOVER_GAP, width: POPOVER_W }
  }
  if (rect.top - POPOVER_GAP - approxH >= VIEWPORT_PAD) {
    return { left: clampLeft(centerX - POPOVER_W / 2), top: rect.top - POPOVER_GAP - approxH, width: POPOVER_W }
  }
  return { left: clampLeft(centerX - POPOVER_W / 2), top: clampTop(centerY - approxH / 2), width: POPOVER_W }
}

type OnboardingTourProps = {
  open: boolean
  phase: OnboardingPhase
  onFinish: (phase: OnboardingPhase) => void
  onSkip: (phase: OnboardingPhase) => void
}

export function OnboardingTour({ open, phase, onFinish, onSkip }: OnboardingTourProps) {
  const { tr } = useI18n()
  const steps = phase === 'welcome' ? WELCOME_TOUR_STEPS : WORKSPACE_TOUR_STEPS

  const [stepIndex, setStepIndex] = useState(0)
  const [rect, setRect] = useState<Rect | null>(null)
  const [availableSteps, setAvailableSteps] = useState<TourStep[]>(steps)

  useEffect(() => {
    if (!open) return
    setStepIndex(0)
    const timer = window.setTimeout(() => {
      const found = steps.filter((s) => document.querySelector(`[data-tour="${s.target}"]`) != null)
      setAvailableSteps(found.length > 0 ? found : steps)
    }, 80)
    return () => window.clearTimeout(timer)
  }, [open, phase, steps])

  const currentStep = availableSteps[stepIndex] ?? availableSteps[0]

  const measure = useCallback(() => {
    if (!open || !currentStep) {
      setRect(null)
      return
    }
    const el = document.querySelector(`[data-tour="${currentStep.target}"]`) as HTMLElement | null
    if (!el) {
      setRect(null)
      return
    }
    const r = el.getBoundingClientRect()
    if (r.width === 0 && r.height === 0) {
      setRect(null)
      return
    }
    setRect({ top: r.top, left: r.left, width: r.width, height: r.height })
  }, [open, currentStep])

  useLayoutEffect(() => {
    if (!open) return
    measure()
    const raf = window.requestAnimationFrame(measure)
    const t = window.setTimeout(measure, 120)
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    return () => {
      window.cancelAnimationFrame(raf)
      window.clearTimeout(t)
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
    }
  }, [open, measure, stepIndex])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onSkip(phase)
      } else if (e.key === 'ArrowRight' || e.key === 'Enter') {
        e.preventDefault()
        if (stepIndex >= availableSteps.length - 1) onFinish(phase)
        else setStepIndex((i) => Math.min(availableSteps.length - 1, i + 1))
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        setStepIndex((i) => Math.max(0, i - 1))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, phase, stepIndex, availableSteps.length, onFinish, onSkip])

  if (!open || !currentStep || !rect) return null

  const isFirst = stepIndex === 0
  const isLast = stepIndex >= availableSteps.length - 1
  const spotLeft = Math.max(0, rect.left - SPOTLIGHT_PAD)
  const spotTop = Math.max(0, rect.top - SPOTLIGHT_PAD)
  const spotW = rect.width + SPOTLIGHT_PAD * 2
  const spotH = rect.height + SPOTLIGHT_PAD * 2

  return (
    <div className="fixed inset-0 z-[120]" role="dialog" aria-modal="true">
      {/* Перехват кликов по фону */}
      <div className="fixed inset-0 bg-transparent" onClick={() => onSkip(phase)} />

      {/* Выделение (spotlight) через огромную тень */}
      <div
        className="pointer-events-none fixed rounded-xl border border-sky-400/90 transition-all duration-200 ease-out"
        style={{
          left: spotLeft,
          top: spotTop,
          width: spotW,
          height: spotH,
          boxShadow: '0 0 0 9999px rgba(4, 8, 18, 0.72), 0 0 22px rgba(56, 189, 248, 0.45)',
        }}
      />

      {/* Карточка подсказки */}
      <div
        className="fixed z-[121] rounded-2xl border border-sky-400/30 bg-[#0d1424]/95 p-4 text-white shadow-[0_20px_50px_rgba(0,0,0,0.65)] backdrop-blur-md transition-all duration-200 ease-out"
        style={computePopoverStyle(rect, currentStep.placement)}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-2 flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="grid h-6 w-6 shrink-0 place-items-center rounded-lg bg-sky-500/20 text-sky-300 ring-1 ring-sky-400/30">
              <Sparkles className="h-3.5 w-3.5" />
            </span>
            <h3 className="text-sm font-semibold leading-tight text-white">
              {tr(currentStep.titleRu, currentStep.titleEn)}
            </h3>
          </div>
          <button
            type="button"
            onClick={() => onSkip(phase)}
            className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-white/45 transition hover:bg-white/10 hover:text-white"
            title={tr('Закрыть подсказки', 'Close tour')}
            aria-label={tr('Закрыть подсказки', 'Close tour')}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <p className="text-xs leading-relaxed text-white/75">
          {tr(currentStep.bodyRu, currentStep.bodyEn)}
        </p>

        <div className="mt-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="font-mono text-[11px] text-white/45 tabular-nums">
              {stepIndex + 1} / {availableSteps.length}
            </span>
            <button
              type="button"
              onClick={() => onSkip(phase)}
              className="text-[11px] font-medium text-white/45 transition hover:text-white/80"
            >
              {tr('Пропустить', 'Skip')}
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            {!isFirst ? (
              <button
                type="button"
                onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
                className="inline-flex h-8 items-center gap-1 rounded-lg border border-white/12 bg-white/[0.05] px-2.5 text-xs font-medium text-white/80 transition hover:bg-white/10 hover:text-white"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                <span>{tr('Назад', 'Back')}</span>
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => {
                if (isLast) onFinish(phase)
                else setStepIndex((i) => Math.min(availableSteps.length - 1, i + 1))
              }}
              className="inline-flex h-8 items-center gap-1 rounded-lg bg-gradient-to-r from-sky-500 to-indigo-500 px-3 text-xs font-semibold text-white shadow-[0_0_12px_rgba(56,189,248,0.25)] transition hover:from-sky-400 hover:to-indigo-400"
            >
              <span>{isLast ? tr('Готово', 'Done') : tr('Далее', 'Next')}</span>
              {!isLast ? <ChevronRight className="h-3.5 w-3.5" /> : null}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
