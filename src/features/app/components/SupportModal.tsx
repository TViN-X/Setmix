import { useEffect, useState } from 'react'
import { Check, Coffee, Copy, ExternalLink, X } from 'lucide-react'
import { useI18n } from '../../../lib/i18n'
import { openExternalUrl } from '../../../lib/tauri-updater'

export const CLOUDTIPS_URL = 'https://pay.cloudtips.ru/p/d0ada6de'

type SupportModalProps = {
  open: boolean
  onClose: () => void
}

export function SupportModal({ open, onClose }: SupportModalProps) {
  const { tr } = useI18n()
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!open) {
      setCopied(false)
      return
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(CLOUDTIPS_URL)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      /* ignore */
    }
  }

  return (
    <div
      className="fixed inset-0 z-[285] grid place-items-center bg-black/70 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={tr('Поддержать Setmix', 'Support Setmix')}
      onMouseDown={onClose}
    >
      <div
        className="setmix-pop-in w-[min(390px,92vw)] rounded-2xl border border-amber-400/20 bg-[#0d1424]/95 p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/30">
              <Coffee className="h-4.5 w-4.5" />
            </span>
            <div>
              <h2 className="text-sm font-semibold text-white">
                {tr('Угостить автора кофе', 'Buy me a coffee')}
              </h2>
              <p className="text-[11px] text-white/50">
                {tr('Поддержка развития Setmix', 'Support Setmix development')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={tr('Закрыть', 'Close')}
            className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-white/45 transition hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-3 text-xs leading-relaxed text-white/65">
          {tr(
            'Setmix полностью бесплатный. Если приложение экономит вам время при подготовке сетов, можно поддержать проект через CloudTips (СБП или карта).',
            'Setmix is completely free. If it saves you time preparing DJ sets, you can support the project via CloudTips.',
          )}
        </p>

        <div className="mt-4 flex flex-col items-center">
          <div className="overflow-hidden rounded-2xl bg-white p-2.5 shadow-lg">
            <img
              src="/cloudtips-qr.png"
              alt="CloudTips QR"
              className="block h-44 w-44 object-contain"
              draggable={false}
            />
          </div>
          <span className="mt-2 text-[11px] text-white/40">
            {tr('Отсканируйте QR-код камерой телефона', 'Scan the QR code with your phone')}
          </span>
        </div>

        <div className="mt-4 flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.05] px-3 text-xs font-medium text-white/80 transition hover:bg-white/10 hover:text-white"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{copied ? tr('Скопировано', 'Copied') : tr('Ссылка', 'Copy link')}</span>
          </button>
          <button
            type="button"
            onClick={() => void openExternalUrl(CLOUDTIPS_URL)}
            className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg bg-gradient-to-r from-amber-500 to-orange-500 px-3 text-xs font-semibold text-slate-950 shadow-[0_0_16px_rgba(245,158,11,0.25)] transition hover:brightness-110"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            <span>{tr('Открыть CloudTips', 'Open CloudTips')}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
