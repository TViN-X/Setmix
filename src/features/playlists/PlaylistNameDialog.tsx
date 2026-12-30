import { useEffect, useRef, useState } from 'react'
import { LoaderCircle, X } from 'lucide-react'
import { Button } from '../../components/ui/button'
import {
  MAX_PLAYLIST_NAME_LENGTH,
  normalizePlaylistName,
  validatePlaylistName,
  type PlaylistGroup,
} from './playlists'
import { useI18n } from '../../lib/i18n'

type PlaylistNameDialogProps = {
  open: boolean
  title: string
  description?: string
  initialName: string
  confirmLabel: string
  groups?: PlaylistGroup[]
  initialGroupId?: string | null
  onCancel: () => void
  /** Возвращает текст ошибки или null, если сет успешно сохранён. */
  onSubmit: (name: string, groupId: string | null) => Promise<string | null>
}

/** Диалог ввода названия сета: используется для сохранения нового сета. */
export function PlaylistNameDialog({
  open,
  title,
  description,
  initialName,
  confirmLabel,
  groups = [],
  initialGroupId = null,
  onCancel,
  onSubmit,
}: PlaylistNameDialogProps) {
  const { tr, locale } = useI18n()
  const [name, setName] = useState(initialName)
  const [groupId, setGroupId] = useState<string>(initialGroupId ?? '')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setName(initialName)
    setGroupId(initialGroupId ?? '')
    setError(null)
    setSubmitting(false)
    const timer = window.setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [open, initialName, initialGroupId])

  if (!open) return null

  async function submit() {
    if (submitting) return
    const validation = validatePlaylistName(name, locale)
    if (validation) {
      setError(validation)
      inputRef.current?.focus()
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const err = await onSubmit(normalizePlaylistName(name), groupId || null)
      if (err) setError(err)
    } catch (e) {
      setError(String(e))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[247] grid place-items-center bg-black/75 backdrop-blur-md"
      role="dialog"
      aria-modal
      aria-label={title}
      onMouseDown={() => {
        if (!submitting) onCancel()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !submitting) {
          e.stopPropagation()
          onCancel()
        }
      }}
    >
      <div
        className="setmix-pop-in w-[min(480px,92vw)] rounded-2xl border border-white/[0.12] bg-[#0d111a]/[0.97] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="text-base font-semibold">{title}</div>
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            aria-label={tr('Закрыть', 'Close')}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-[rgb(var(--muted))] transition hover:bg-white/10 hover:text-[rgb(var(--fg))] disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        {description ? (
          <div className="mt-1.5 text-sm leading-snug text-[rgb(var(--muted))]">{description}</div>
        ) : null}

        <form
          className="mt-4"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <label
            className="text-xs font-medium text-[rgb(var(--muted))]"
            htmlFor="playlist-name-input"
          >
            {tr('Название сета', 'Set name')}
          </label>
          <input
            id="playlist-name-input"
            ref={inputRef}
            value={name}
            onChange={(e) => {
              setName(e.target.value)
              if (error) setError(null)
            }}
            maxLength={MAX_PLAYLIST_NAME_LENGTH}
            placeholder={tr('Например: Friday Night Mix #12', 'For example: Friday Night Mix #12')}
            disabled={submitting}
            autoComplete="off"
            spellCheck={false}
            className="mt-1.5 h-11 w-full rounded-xl border border-[rgb(var(--border))]/70 bg-black/30 px-3 text-sm text-[rgb(var(--fg))] outline-none transition placeholder:text-[rgb(var(--muted))]/70 focus:border-[rgb(var(--accent))]/70 focus:ring-2 focus:ring-[rgb(var(--accent))]/25 disabled:opacity-60"
          />
          <div className="mt-1.5 flex items-start justify-between gap-2 text-[11px]">
            <span className={error ? 'text-[rgb(var(--danger))]' : 'text-[rgb(var(--muted))]'}>
              {error ?? tr('Название можно изменить позже в библиотеке.', 'You can rename it later in the library.')}
            </span>
            <span className="shrink-0 tabular-nums text-[rgb(var(--muted))]">
              {normalizePlaylistName(name).length}/{MAX_PLAYLIST_NAME_LENGTH}
            </span>
          </div>

          <div className="mt-3.5">
            <label
              className="text-xs font-medium text-[rgb(var(--muted))]"
              htmlFor="playlist-group-select"
            >
              {tr('Группа плейлистов', 'Playlist group')}
            </label>
            <select
              id="playlist-group-select"
              value={groupId}
              onChange={(e) => setGroupId(e.target.value)}
              disabled={submitting}
              className="mt-1.5 h-10 w-full rounded-xl border border-[rgb(var(--border))]/70 bg-[#0b1019] px-3 text-sm text-[rgb(var(--fg))] outline-none transition focus:border-[rgb(var(--accent))]/70 focus:ring-2 focus:ring-[rgb(var(--accent))]/25 disabled:opacity-60"
            >
              <option value="">{tr('Без группы', 'No group')}</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
            {groups.length === 0 ? (
              <div className="mt-1 text-[11px] text-[rgb(var(--muted))]/80">
                {tr(
                  'Создать группу (например, «Техно») можно в разделе «Плейлисты» слева.',
                  'You can create a group (e.g. “Techno”) in the Playlists section on the left.',
                )}
              </div>
            ) : null}
          </div>

          <div className="mt-5 flex gap-2">
            <Button
              type="button"
              variant="secondary"
              className="flex-1"
              onClick={onCancel}
              disabled={submitting}
            >
              {tr('Отмена', 'Cancel')}
            </Button>
            <Button
              type="submit"
              className="flex-1 bg-[rgb(var(--accent))] text-white hover:brightness-110"
              disabled={submitting}
            >
              {submitting ? <LoaderCircle className="h-4 w-4 animate-spin" /> : null}
              {submitting ? tr('Сохраняю…', 'Saving…') : confirmLabel}
            </Button>
          </div>
        </form>
      </div>
    </div>
  )
}
