import { useEffect } from 'react'
import { Keyboard, X } from 'lucide-react'
import { useI18n } from '../../../lib/i18n'

type ShortcutsModalProps = {
  open: boolean
  onClose: () => void
}

type ShortcutItem = {
  keys: string[]
  descRu: string
  descEn: string
}

const SHORTCUTS: ShortcutItem[] = [
  { keys: ['Space'], descRu: 'Воспроизведение / пауза текущего трека', descEn: 'Play / pause current track' },
  { keys: ['←', '→'], descRu: 'Предыдущий / следующий трек', descEn: 'Previous / next track' },
  { keys: ['↑', '↓'], descRu: 'Громкость ±5%', descEn: 'Volume ±5%' },
  { keys: ['Ctrl', 'K'], descRu: 'Умный поиск по всей библиотеке', descEn: 'Smart search across library' },
  { keys: ['Double-click'], descRu: 'Запустить воспроизведение трека', descEn: 'Start track playback' },
  { keys: ['Drag & Drop'], descRu: 'Порядок треков, перенос в сеты/группы/папки', descEn: 'Reorder tracks, move to sets/groups/folders' },
  { keys: ['Right-click'], descRu: 'Контекстное меню (теги, сетка, группа, анализ)', descEn: 'Context menu (tags, beatgrid, group, analyze)' },
  { keys: ['?'], descRu: 'Открыть эту справку по клавишам', descEn: 'Open this shortcuts reference' },
]

export function ShortcutsModal({ open, onClose }: ShortcutsModalProps) {
  const { tr } = useI18n()

  useEffect(() => {
    if (!open) return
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

  return (
    <div
      className="fixed inset-0 z-[260] grid place-items-center bg-black/70 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={tr('Горячие клавиши', 'Keyboard shortcuts')}
      onMouseDown={onClose}
    >
      <div
        className="setmix-pop-in w-[min(460px,92vw)] rounded-2xl border border-white/[0.12] bg-[#0d1424]/95 p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-sky-500/15 text-sky-300 ring-1 ring-sky-400/25">
              <Keyboard className="h-4 w-4" />
            </span>
            <div>
              <h2 className="text-sm font-semibold text-white">
                {tr('Горячие клавиши и управление', 'Keyboard shortcuts & controls')}
              </h2>
              <p className="text-[11px] text-white/45">
                {tr('Быстрые действия в Setmix', 'Quick actions in Setmix')}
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

        <div className="space-y-1.5">
          {SHORTCUTS.map((item) => (
            <div
              key={item.keys.join('+')}
              className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-white/[0.025] px-3 py-2"
            >
              <span className="text-xs text-white/80">{tr(item.descRu, item.descEn)}</span>
              <div className="flex shrink-0 items-center gap-1">
                {item.keys.map((k, i) => (
                  <span key={k} className="flex items-center gap-1">
                    {i > 0 ? <span className="text-[10px] text-white/30">+</span> : null}
                    <kbd className="rounded-md border border-white/[0.14] bg-white/[0.07] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-sky-200">
                      {k}
                    </kbd>
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>

        <div className="mt-4 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="h-8 rounded-lg border border-white/12 bg-white/[0.05] px-3.5 text-xs font-medium text-white/85 transition hover:bg-white/10 hover:text-white"
          >
            {tr('Понятно', 'Got it')}
          </button>
        </div>
      </div>
    </div>
  )
}
