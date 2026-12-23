import { LoaderCircle, Sparkles, X } from 'lucide-react'
import { AppProgress } from '../../../components/ui/progress'
import { useI18n } from '../../../lib/i18n'

type AnalysisStatusBarProps = {
  analysisProgressCurrent: number
  analysisProgressTotal: number
  analysisCurrentStep: string
  analysisCurrentFileName: string
  analysisError: string | null
  onCancel: () => void
}

/**
 * Статусная строка анализа внизу приложения (под плеером). Заменяет прежнее
 * модальное окно с прогрессом: модалка выбора действий осталась, а сам ход
 * работы показывается здесь и не перекрывает таблицу.
 */
export function AnalysisStatusBar({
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
      className="setmix-pop-in mt-3 shrink-0 rounded-xl border border-[rgb(var(--accent))]/35 bg-[linear-gradient(160deg,rgba(8,12,22,0.96),rgba(12,18,30,0.9))] px-3 py-2 shadow-[0_12px_32px_rgba(2,6,23,0.4)] backdrop-blur-md"
      role="status"
      aria-live="polite"
    >
      <div className="flex items-center gap-3">
        <LoaderCircle className="h-4 w-4 shrink-0 animate-spin text-[rgb(var(--accent))]" />
        <Sparkles className="h-4 w-4 shrink-0 text-[rgb(var(--accent))]" />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-3">
            <div className="truncate text-xs font-semibold text-[rgb(var(--fg))]">
              {tr('Анализ треков', 'Analyzing tracks')}
              <span className="ml-1.5 font-mono text-[11px] font-normal text-[rgb(var(--muted))]">
                {analysisProgressCurrent}/{analysisProgressTotal}
              </span>
              <span className="mx-1.5 text-[rgb(var(--muted))]">•</span>
              <span className="font-normal text-[rgb(var(--muted))]">{analysisCurrentStep}</span>
            </div>
            <div className="shrink-0 font-mono text-[11px] tabular-nums text-[rgb(var(--muted))]">
              {Math.round(pct)}%
            </div>
          </div>
          <div className="mt-1.5">
            <AppProgress value={pct} />
          </div>
        </div>
        <div className="min-w-0 max-w-[38%] truncate text-xs text-[rgb(var(--muted))]" title={analysisCurrentFileName}>
          {analysisCurrentFileName || tr('Подготовка списка файлов…', 'Preparing file list…')}
        </div>
        <button
          type="button"
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-[rgb(var(--danger))]/45 bg-[rgb(var(--danger))]/10 px-2 text-xs text-[rgb(var(--danger))] hover:bg-[rgb(var(--danger))]/20"
          onClick={onCancel}
          title={tr('Отменить анализ после текущей операции', 'Cancel analysis after current track')}
        >
          <X className="h-3.5 w-3.5" />
          {tr('Отменить', 'Cancel')}
        </button>
      </div>
      {analysisError ? (
        <div className="mt-1.5 max-h-16 overflow-y-auto whitespace-pre-line text-[11px] text-[rgb(var(--danger))]">
          {analysisError}
        </div>
      ) : null}
    </div>
  )
}
