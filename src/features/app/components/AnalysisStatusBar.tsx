import { LoaderCircle, X } from 'lucide-react'
import { useI18n } from '../../../lib/i18n'

type AnalysisStatusBarProps = {
  isAnalyzing: boolean
  analysisProgressCurrent: number
  analysisProgressTotal: number
  analysisCurrentStep: string
  analysisCurrentFileName: string
  analysisError: string | null
  onCancel: () => void
}

/**
 * Компактная фиксированная статусная строка внизу приложения.
 * Всегда занимает одну высоту (h-7), чтобы интерфейс не дёргался при старте/окончании анализа.
 */
export function AnalysisStatusBar({
  isAnalyzing,
  analysisProgressCurrent,
  analysisProgressTotal,
  analysisCurrentStep,
  analysisCurrentFileName,
  analysisError,
  onCancel,
}: AnalysisStatusBarProps) {
  const { tr } = useI18n()
  const pct =
    analysisProgressTotal > 0
      ? Math.max(0, Math.min(100, (analysisProgressCurrent / analysisProgressTotal) * 100))
      : 0

  return (
    <div
      className="mt-1.5 flex h-7 shrink-0 items-center gap-2.5 rounded-lg border border-white/[0.07] bg-[#0a0e16]/90 px-2.5 text-[11px] text-white/60"
      role="status"
      aria-live="polite"
    >
      {isAnalyzing ? (
        <>
          <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
          <span className="shrink-0 font-medium text-white/90">
            {tr('Анализ', 'Analyzing')}{' '}
            <span className="font-mono font-normal text-white/60 tabular-nums">
              {analysisProgressCurrent}/{analysisProgressTotal}
            </span>
          </span>
          {analysisCurrentStep ? (
            <>
              <span className="text-white/20">•</span>
              <span className="shrink-0 truncate max-w-[200px] text-white/55">{analysisCurrentStep}</span>
            </>
          ) : null}
          <div className="h-1.5 w-32 shrink-0 overflow-hidden rounded-full bg-white/[0.08]">
            <div
              className="h-full rounded-full bg-gradient-to-r from-sky-400 to-indigo-400 transition-[width] duration-200"
              style={{ width: `${pct}%` }}
            />
          </div>
          <span className="shrink-0 font-mono text-[10px] text-white/65 tabular-nums">
            {Math.round(pct)}%
          </span>
          <span
            className="min-w-0 flex-1 truncate text-right text-white/50"
            title={analysisCurrentFileName}
          >
            {analysisCurrentFileName || tr('Подготовка списка файлов…', 'Preparing file list…')}
          </span>
          <button
            type="button"
            className="inline-flex h-5 shrink-0 items-center gap-1 rounded border border-red-400/35 bg-red-500/10 px-1.5 text-[10px] font-medium text-red-300 transition hover:bg-red-500/20"
            onClick={onCancel}
            title={tr('Отменить анализ после текущей операции', 'Cancel analysis after current track')}
          >
            <X className="h-3 w-3" />
            {tr('Отменить', 'Cancel')}
          </button>
        </>
      ) : analysisError ? (
        <>
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-400" />
          <span className="min-w-0 flex-1 truncate text-red-300" title={analysisError}>
            {analysisError}
          </span>
        </>
      ) : (
        <>
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400/80" />
          <span className="text-white/55">{tr('Готово', 'Ready')}</span>
          <span className="ml-auto hidden text-[10px] text-white/30 sm:inline">
            {tr('Анализ запускается в фоне и не блокирует работу с треками', 'Analysis runs in the background without blocking your workflow')}
          </span>
        </>
      )}
    </div>
  )
}
