import { X } from 'lucide-react'
import { Button } from '../../../components/ui/button'
import { AppProgress } from '../../../components/ui/progress'

type AnalysisOverlayProps = {
  analysisProgressCurrent: number
  analysisProgressTotal: number
  analysisCurrentStep: string
  analysisCurrentFileName: string
  analysisError: string | null
  onCancel: () => void
}

export function AnalysisOverlay({
  analysisProgressCurrent,
  analysisProgressTotal,
  analysisCurrentStep,
  analysisCurrentFileName,
  analysisError,
  onCancel,
}: AnalysisOverlayProps) {
  return (
    <div className="fixed inset-0 z-[235] grid place-items-center bg-black/55 backdrop-blur-sm" role="dialog" aria-modal>
      <div
        className="w-[min(560px,94vw)] rounded-2xl border border-[rgb(var(--accent))]/35 bg-[linear-gradient(160deg,rgba(10,14,25,0.96),rgba(14,20,33,0.92))] p-5 shadow-[0_20px_60px_rgba(2,6,23,0.55)]"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="text-base font-semibold">Анализ файлов</div>
            <div className="mt-1 text-xs text-[rgb(var(--muted))]">
              {analysisProgressCurrent}/{analysisProgressTotal} • {analysisCurrentStep}
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 w-8 p-0 text-[rgb(var(--muted))] hover:bg-white/10"
            onClick={onCancel}
            aria-label="Отменить анализ"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="mt-4">
          <AppProgress
            value={
              analysisProgressTotal > 0
                ? Math.max(0, Math.min(100, (analysisProgressCurrent / analysisProgressTotal) * 100))
                : 0
            }
          />
        </div>

        <div className="mt-3 rounded-lg border border-[rgb(var(--border))]/55 bg-black/20 px-3 py-2 text-sm text-[rgb(var(--fg))]">
          <div className="text-xs text-[rgb(var(--muted))]">Текущий файл</div>
          <div className="mt-1 truncate">{analysisCurrentFileName || 'Подготовка списка файлов…'}</div>
        </div>

        {analysisError ? (
          <div className="mt-3 rounded-lg border border-[rgb(var(--danger))]/45 bg-[rgb(var(--danger))]/10 px-3 py-2 text-xs text-[rgb(var(--danger))]">
            {analysisError}
          </div>
        ) : null}

        <div className="mt-4 flex justify-end">
          <Button type="button" variant="secondary" onClick={onCancel} className="h-10 rounded-lg">
            Отмена
          </Button>
        </div>
      </div>
    </div>
  )
}
