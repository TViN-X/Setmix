import { useEffect, useMemo, useState } from 'react'
import {
  Copy,
  Library,
  ListMusic,
  LoaderCircle,
  Pencil,
  RefreshCw,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import { Button } from '../../components/ui/button'
import { cn } from '../../lib/cn'
import { formatDuration } from '../../lib/format'
import { camelotKeyColors } from '../app/helpers'
import { useI18n } from '../../lib/i18n'
import {
  formatPlaylistDate,
  playlistDurationSeconds,
  playlistNameError,
  tracksCountLabel,
  totalDurationLabel,
  type Playlist,
  type PlaylistTrack,
} from './playlists'

type PendingAction = 'load' | 'save' | 'rename' | 'duplicate' | 'delete' | null
type ConfirmKind = 'load' | 'overwrite' | 'delete' | null

type PlaylistLibraryModalProps = {
  open: boolean
  playlists: Playlist[]
  loading: boolean
  loadError: string | null
  activePlaylistId: string | null
  activeIsDirty: boolean
  jobsCount: number
  savingId: string | null
  deletingId: string | null
  duplicating: boolean
  onClose: () => void
  onRefresh: () => void
  onLoad: (playlist: Playlist) => Promise<string | null>
  onSaveCurrent: (playlist: Playlist) => Promise<string | null>
  onRename: (playlist: Playlist, name: string) => Promise<string | null>
  onDuplicate: (playlist: Playlist) => Promise<string | null>
  onDelete: (playlist: Playlist) => Promise<string | null>
}

function trackDisplayName(track: PlaylistTrack) {
  const artist = (track.artist ?? '').trim()
  const title = (track.title ?? '').trim()
  if (artist && title) return `${artist} — ${title}`
  if (title) return title
  if (artist) return artist
  return track.inputName
}

function matchesSearch(playlist: Playlist, query: string) {
  const q = query.trim().toLocaleLowerCase('ru')
  if (!q) return true
  if (playlist.name.toLocaleLowerCase('ru').includes(q)) return true
  return playlist.tracks.some(
    (t) =>
      (t.title ?? '').toLocaleLowerCase('ru').includes(q) ||
      (t.artist ?? '').toLocaleLowerCase('ru').includes(q) ||
      t.inputName.toLocaleLowerCase('ru').includes(q),
  )
}

/**
 * Библиотека сохранённых сетов: список слева, выбранный сет справа —
 * загрузка в таблицу, перезапись текущими треками, переименование,
 * дублирование и удаление. Все действия с подтверждениями для
 * потенциально разрушительных операций.
 */
export function PlaylistLibraryModal({
  open,
  playlists,
  loading,
  loadError,
  activePlaylistId,
  activeIsDirty,
  jobsCount,
  savingId,
  deletingId,
  duplicating,
  onClose,
  onRefresh,
  onLoad,
  onSaveCurrent,
  onRename,
  onDuplicate,
  onDelete,
}: PlaylistLibraryModalProps) {
  const { tr, locale } = useI18n()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [pending, setPending] = useState<PendingAction>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConfirmKind>(null)
  const [renaming, setRenaming] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [renameError, setRenameError] = useState<string | null>(null)

  const selected = useMemo(
    () => (selectedId ? playlists.find((p) => p.id === selectedId) ?? null : null),
    [playlists, selectedId],
  )

  // Сброс локального состояния при каждом открытии библиотеки.
  useEffect(() => {
    if (!open) return
    setSearch('')
    setPending(null)
    setActionError(null)
    setConfirm(null)
    setRenaming(false)
    setRenameError(null)
    setSelectedId(activePlaylistId ?? playlists[0]?.id ?? null)
    // playlists намеренно не в зависимостях: выбор фиксируется в момент открытия.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activePlaylistId])

  // Если выбранный сет удалили (или список перезагрузился) — выбираем первый.
  useEffect(() => {
    if (!open) return
    if (selectedId != null && !playlists.some((p) => p.id === selectedId)) {
      setSelectedId(playlists[0]?.id ?? null)
    }
  }, [open, playlists, selectedId])

  // Esc закрывает библиотеку (если нет незавершённой операции).
  useEffect(() => {
    if (!open) return
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      if (renaming) {
        setRenaming(false)
        return
      }
      if (confirm) {
        setConfirm(null)
        return
      }
      if (pending == null) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, pending, renaming, confirm, onClose])

  const filtered = useMemo(
    () => playlists.filter((p) => matchesSearch(p, search)),
    [playlists, search],
  )

  const busy =
    pending != null || savingId != null || deletingId != null || duplicating

  if (!open) return null

  const isSelectedActive = selected != null && selected.id === activePlaylistId

  function selectPlaylist(id: string) {
    if (pending != null) return
    setSelectedId(id)
    setActionError(null)
    setConfirm(null)
    setRenaming(false)
    setRenameError(null)
  }

  async function runAction(kind: Exclude<PendingAction, null>, action: () => Promise<string | null>) {
    if (pending != null) return
    setPending(kind)
    setActionError(null)
    try {
      const err = await action()
      if (err) setActionError(err)
    } catch (e) {
      setActionError(String(e))
    } finally {
      setPending(null)
    }
  }

  async function performLoad() {
    if (!selected) return
    setConfirm(null)
    await runAction('load', () => onLoad(selected))
  }

  async function performSave() {
    if (!selected) return
    setConfirm(null)
    await runAction('save', () => onSaveCurrent(selected))
  }

  async function performDelete() {
    if (!selected) return
    setConfirm(null)
    await runAction('delete', () => onDelete(selected))
  }

  async function performDuplicate() {
    if (!selected) return
    await runAction('duplicate', () => onDuplicate(selected))
  }

  function startRename() {
    if (!selected) return
    setRenaming(true)
    setRenameValue(selected.name)
    setRenameError(null)
    setConfirm(null)
    setActionError(null)
  }

  async function submitRename() {
    if (!selected || pending != null) return
    const err = playlistNameError(renameValue, playlists, selected.id, locale)
    if (err) {
      setRenameError(err)
      return
    }
    setPending('rename')
    setActionError(null)
    try {
      const res = await onRename(selected, renameValue.trim())
      if (res) {
        setRenameError(res)
      } else {
        setRenaming(false)
      }
    } catch (e) {
      setRenameError(String(e))
    } finally {
      setPending(null)
    }
  }

  const busySpinner = (active: boolean) => (active ? <LoaderCircle className="h-4 w-4 animate-spin" /> : null)

  const loadNeedsConfirm = jobsCount > 0 && (!isSelectedActive || activeIsDirty)
  const selectedDuration = selected ? playlistDurationSeconds(selected) : 0

  return (
    <div
      className="fixed inset-0 z-[245] grid place-items-center bg-black/75 backdrop-blur-md"
      role="dialog"
      aria-modal
      aria-label={tr('Библиотека сетов', 'Set library')}
      onMouseDown={() => {
        if (!busy) onClose()
      }}
    >
      <div
        className="setmix-pop-in flex h-[min(620px,86vh)] w-[min(880px,94vw)] flex-col overflow-hidden rounded-2xl border border-[rgb(var(--accent))]/35 bg-[linear-gradient(160deg,rgba(10,14,25,0.97),rgba(14,20,33,0.94))] shadow-[0_20px_60px_rgba(2,6,23,0.55)]"
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[rgb(var(--border))]/60 px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="grid h-10 w-10 place-items-center rounded-xl bg-[linear-gradient(160deg,rgba(88,102,242,0.34),rgba(45,212,191,0.24))] text-white ring-1 ring-white/25">
              <Library className="h-5 w-5" />
            </div>
            <div>
              <div className="text-base font-semibold">{tr('Библиотека сетов', 'Set library')}</div>
              <div className="mt-0.5 text-xs text-[rgb(var(--muted))]">
                {tr(`Сохранённые сеты: ${playlists.length}. Собирайте, сохраняйте и возвращайтесь к ним в любой момент.`, `Saved sets: ${playlists.length}. Build, save and return to them at any time.`)}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onRefresh}
              disabled={busy || loading}
              aria-label={tr('Обновить библиотеку', 'Refresh library')}
              title={tr('Обновить библиотеку', 'Refresh library')}
              className="grid h-8 w-8 place-items-center rounded-lg text-[rgb(var(--muted))] transition hover:bg-white/10 hover:text-[rgb(var(--fg))] disabled:opacity-40"
            >
              <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
            </button>
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              aria-label={tr('Закрыть библиотеку', 'Close library')}
              className="grid h-8 w-8 place-items-center rounded-lg text-[rgb(var(--muted))] transition hover:bg-white/10 hover:text-[rgb(var(--fg))] disabled:opacity-40"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,290px)_minmax(0,1fr)]">
          {/* Left: search + list */}
          <div className="flex min-h-0 flex-col border-r border-[rgb(var(--border))]/60">
            <div className="shrink-0 p-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[rgb(var(--muted))]" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={tr('Поиск по названию или трекам', 'Search by name or tracks')}
                  aria-label={tr('Поиск по библиотеке', 'Search library')}
                  spellCheck={false}
                  className="h-9 w-full rounded-lg border border-[rgb(var(--border))]/60 bg-black/25 pl-8 pr-2 text-xs text-[rgb(var(--fg))] outline-none transition placeholder:text-[rgb(var(--muted))]/70 focus:border-[rgb(var(--accent))]/70 focus:ring-2 focus:ring-[rgb(var(--accent))]/20"
                />
              </div>
            </div>
            <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-3 pb-3">
              {loading ? (
                <div className="flex items-center gap-2 px-2 py-6 text-xs text-[rgb(var(--muted))]">
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                  {tr('Загружаю библиотеку…', 'Loading library…')}
                </div>
              ) : loadError ? (
                <div className="rounded-xl border border-[rgb(var(--danger))]/40 bg-[rgb(var(--danger))]/10 p-3 text-xs text-[rgb(var(--danger))]">
                  {loadError}
                </div>
              ) : playlists.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[rgb(var(--border))]/70 p-4 text-center">
                  <div className="text-xs font-medium text-[rgb(var(--fg))]">{tr('Библиотека пуста', 'Library is empty')}</div>
                  <div className="mt-1 text-[11px] leading-snug text-[rgb(var(--muted))]">
                    {tr('Соберите треки в таблице и нажмите «Сохранить сет» на правой панели — сохранённые сеты появятся здесь.', 'Add tracks to the table and click “Save set” in the right panel — saved sets will appear here.')}
                  </div>
                </div>
              ) : filtered.length === 0 ? (
                <div className="px-2 py-6 text-center text-xs text-[rgb(var(--muted))]">
                  {tr(`Ничего не найдено по запросу «${search.trim()}».`, `Nothing found for “${search.trim()}”.`)}
                </div>
              ) : (
                filtered.map((playlist) => {
                  const isSelected = playlist.id === selectedId
                  const isActive = playlist.id === activePlaylistId
                  return (
                    <div
                      key={playlist.id}
                      role="button"
                      tabIndex={0}
                      aria-pressed={isSelected}
                      onClick={() => selectPlaylist(playlist.id)}
                      onDoubleClick={() => {
                        if (!busy) {
                          setSelectedId(playlist.id)
                          if (jobsCount > 0 && (!isActive || activeIsDirty)) {
                            setConfirm('load')
                          } else {
                            setPending('load')
                            setActionError(null)
                            void onLoad(playlist)
                              .then((err) => {
                                if (err) setActionError(err)
                              })
                              .catch((e) => setActionError(String(e)))
                              .finally(() => setPending(null))
                          }
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          selectPlaylist(playlist.id)
                        }
                      }}
                      className={cn(
                        'group cursor-pointer rounded-xl border px-3 py-2.5 outline-none transition focus-visible:ring-2 focus-visible:ring-[rgb(var(--accent))]',
                        isSelected
                          ? 'border-[rgb(var(--accent))]/55 bg-[rgb(var(--accent))]/16 shadow-[0_8px_22px_rgba(2,6,23,0.25)]'
                          : 'border-transparent bg-white/[0.025] hover:border-[rgb(var(--border))]/70 hover:bg-white/[0.05]',
                      )}
                    >
                      <div className="flex items-center gap-2">
                        <ListMusic
                          className={cn(
                            'h-3.5 w-3.5 shrink-0',
                            isSelected ? 'text-[rgb(var(--accent))]' : 'text-[rgb(var(--muted))]',
                          )}
                        />
                        <div className="min-w-0 flex-1 truncate text-sm font-medium text-[rgb(var(--fg))]">
                          {playlist.name}
                        </div>
                        {isActive ? (
                          <span className="shrink-0 rounded-md border border-emerald-400/35 bg-emerald-400/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                            {activeIsDirty ? tr('есть изменения', 'modified') : tr('в работе', 'open')}
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-1 flex items-center gap-1.5 pl-[22px] text-[11px] text-[rgb(var(--muted))]">
                        <span>{tracksCountLabel(playlist.tracks.length, locale)}</span>
                        <span className="opacity-50">·</span>
                        <span>{totalDurationLabel(playlistDurationSeconds(playlist), locale)}</span>
                      </div>
                      <div className="mt-0.5 pl-[22px] text-[11px] text-[rgb(var(--muted))]/80">
                        {tr(`Изменён ${formatPlaylistDate(playlist.updatedAt, locale)}`, `Modified ${formatPlaylistDate(playlist.updatedAt, locale)}`)}
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </div>

          {/* Right: details */}
          <div className="flex min-h-0 min-w-0 flex-col">
            {selected == null ? (
              <div className="grid flex-1 place-items-center p-6 text-center">
                <div>
                  <div className="mx-auto grid h-14 w-14 place-items-center rounded-2xl border border-dashed border-[rgb(var(--border))]/80 text-[rgb(var(--muted))]">
                    <ListMusic className="h-6 w-6" />
                  </div>
                  <div className="mt-3 text-sm font-medium text-[rgb(var(--fg))]">{tr('Выберите сет из списка', 'Select a set from the list')}</div>
                  <div className="mt-1 text-xs text-[rgb(var(--muted))]">
                    {playlists.length === 0
                      ? tr('Сохранённых сетов пока нет.', 'No saved sets yet.')
                      : tr('Здесь появятся треки и действия с выбранным сетом.', 'Tracks and actions for the selected set will appear here.')}
                  </div>
                </div>
              </div>
            ) : (
              <>
                <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                  {/* Title / rename */}
                  {renaming ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault()
                        void submitRename()
                      }}
                    >
                      <label htmlFor="playlist-rename-input" className="text-[11px] font-medium text-[rgb(var(--muted))]">
                        {tr('Новое название', 'New name')}
                      </label>
                      <div className="mt-1 flex items-center gap-2">
                        <input
                          id="playlist-rename-input"
                          autoFocus
                          value={renameValue}
                          maxLength={80}
                          disabled={pending != null}
                          onChange={(e) => {
                            setRenameValue(e.target.value)
                            if (renameError) setRenameError(null)
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.stopPropagation()
                              setRenaming(false)
                            }
                          }}
                          className="h-10 min-w-0 flex-1 rounded-xl border border-[rgb(var(--accent))]/60 bg-black/30 px-3 text-sm text-[rgb(var(--fg))] outline-none focus:ring-2 focus:ring-[rgb(var(--accent))]/25"
                        />
                        <Button
                          type="submit"
                          size="sm"
                          disabled={pending != null}
                          className="h-10 bg-[rgb(var(--accent))] text-white hover:brightness-110"
                        >
                          {busySpinner(pending === 'rename')}
                          {tr('Сохранить', 'Save')}
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={pending != null}
                          onClick={() => setRenaming(false)}
                          className="h-10"
                        >
                          {tr('Отмена', 'Cancel')}
                        </Button>
                      </div>
                      {renameError ? (
                        <div className="mt-1.5 text-xs text-[rgb(var(--danger))]">{renameError}</div>
                      ) : (
                        <div className="mt-1.5 text-[11px] text-[rgb(var(--muted))]">
                          {tr('Название не должно совпадать с другими сетами библиотеки.', 'The name must be unique within the library.')}
                        </div>
                      )}
                    </form>
                  ) : (
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="break-words text-lg font-semibold leading-tight text-[rgb(var(--fg))]">
                          {selected.name}
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[rgb(var(--muted))]">
                          <span>{tracksCountLabel(selected.tracks.length, locale)}</span>
                          <span className="opacity-50">·</span>
                          <span>{totalDurationLabel(selectedDuration, locale)}</span>
                          <span className="opacity-50">·</span>
                          <span>{tr(`Изменён ${formatPlaylistDate(selected.updatedAt, locale)}`, `Modified ${formatPlaylistDate(selected.updatedAt, locale)}`)}</span>
                          {isSelectedActive ? (
                            <span className="rounded-md border border-emerald-400/35 bg-emerald-400/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                              {tr('открыт в таблице', 'open in the table')}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  )}

                  {isSelectedActive && activeIsDirty && !renaming ? (
                    <div className="mt-3 rounded-xl border border-amber-400/40 bg-amber-400/[0.08] px-3 py-2 text-[11px] leading-snug text-amber-200/90">
                      {tr('В таблице есть изменения, которых нет в сохранённой версии этого сета. Нажмите «Сохранить изменения», чтобы записать их, или «Загрузить», чтобы вернуться к сохранённой версии.', 'The table has changes not present in the saved version of this set. Click “Save changes” to write them, or “Load” to return to the saved version.')}
                    </div>
                  ) : null}

                  {/* Action error */}
                  {actionError ? (
                    <div className="mt-3 rounded-xl border border-[rgb(var(--danger))]/45 bg-[rgb(var(--danger))]/10 px-3 py-2 text-xs text-[rgb(var(--danger))]">
                      {actionError}
                    </div>
                  ) : null}

                  {/* Confirmations */}
                  {confirm === 'load' ? (
                    <div className="mt-3 rounded-xl border border-amber-400/45 bg-amber-400/[0.08] p-3">
                      <div className="text-xs font-semibold text-[rgb(var(--fg))]">{tr('Заменить таблицу треками сета?', 'Replace the table with this set’s tracks?')}</div>
                      <div className="mt-1 text-[11px] leading-snug text-[rgb(var(--muted))]">
                        {jobsCount > 0
                          ? tr(`В таблице сейчас ${tracksCountLabel(jobsCount, locale)}${activeIsDirty && activePlaylistId != null ? ', часть изменений не сохранена' : ', они не сохранены в этом сете'}. Загрузка «${selected.name}» заменит таблицу — несохранённые изменения будут потеряны.`, `The table currently has ${tracksCountLabel(jobsCount, locale)}${activeIsDirty && activePlaylistId != null ? ', some changes are not saved' : ', not saved in this set'}. Loading “${selected.name}” will replace the table — unsaved changes will be lost.`)
                          : tr(`Таблица будет заполнена треками сета «${selected.name}».`, `The table will be filled with tracks from “${selected.name}”.`)}
                      </div>
                      <div className="mt-3 flex gap-2">
                        <Button
                          variant="secondary"
                          size="sm"
                          className="h-8 flex-1"
                          disabled={pending != null}
                          onClick={() => setConfirm(null)}
                        >
                          {tr('Отмена', 'Cancel')}
                        </Button>
                        <Button
                          size="sm"
                          className="h-8 flex-1 bg-[rgb(var(--accent))] text-white hover:brightness-110"
                          disabled={pending != null}
                          onClick={() => void performLoad()}
                        >
                          {busySpinner(pending === 'load')}
                          {tr('Загрузить и заменить', 'Load and replace')}
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  {confirm === 'overwrite' ? (
                    <div className="mt-3 rounded-xl border border-amber-400/45 bg-amber-400/[0.08] p-3">
                      <div className="text-xs font-semibold text-[rgb(var(--fg))]">{tr('Заменить треки сета текущей таблицей?', 'Replace this set’s tracks with the current table?')}</div>
                      <div className="mt-1 text-[11px] leading-snug text-[rgb(var(--muted))]">
                        {tr(`Сохранённый состав сета «${selected.name}» (${tracksCountLabel(selected.tracks.length, locale)}) будет заменён на текущие ${tracksCountLabel(jobsCount, locale)}. Название и дата создания сета сохранятся.`, `The saved contents of “${selected.name}” (${tracksCountLabel(selected.tracks.length, locale)}) will be replaced with the current ${tracksCountLabel(jobsCount, locale)}. The set name and creation date are kept.`)}
                      </div>
                      <div className="mt-3 flex gap-2">
                        <Button
                          variant="secondary"
                          size="sm"
                          className="h-8 flex-1"
                          disabled={pending != null}
                          onClick={() => setConfirm(null)}
                        >
                          {tr('Отмена', 'Cancel')}
                        </Button>
                        <Button
                          size="sm"
                          className="h-8 flex-1 bg-[rgb(var(--accent))] text-white hover:brightness-110"
                          disabled={pending != null}
                          onClick={() => void performSave()}
                        >
                          {busySpinner(pending === 'save')}
                          {tr('Заменить треки', 'Replace tracks')}
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  {confirm === 'delete' ? (
                    <div className="mt-3 rounded-xl border border-[rgb(var(--danger))]/50 bg-[rgb(var(--danger))]/10 p-3">
                      <div className="text-xs font-semibold text-[rgb(var(--fg))]">{tr(`Удалить сет «${selected.name}»?`, `Delete the set “${selected.name}”?`)}</div>
                      <div className="mt-1 text-[11px] leading-snug text-[rgb(var(--muted))]">
                        {tr('Сет будет удалён из библиотеки без возможности восстановления. Аудиофайлы на диске не затрагиваются.', 'The set will be deleted from the library permanently. Audio files on disk are not affected.')}
                      </div>
                      <div className="mt-3 flex gap-2">
                        <Button
                          variant="secondary"
                          size="sm"
                          className="h-8 flex-1"
                          disabled={pending != null}
                          onClick={() => setConfirm(null)}
                        >
                          {tr('Отмена', 'Cancel')}
                        </Button>
                        <Button
                          size="sm"
                          className="h-8 flex-1 bg-[rgb(var(--danger))] text-white hover:brightness-110"
                          disabled={pending != null}
                          onClick={() => void performDelete()}
                        >
                          {busySpinner(pending === 'delete')}
                          {tr('Удалить сет', 'Delete set')}
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  {/* Actions */}
                  {!renaming ? (
                    <div className="mt-4 flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        onClick={() => {
                          if (loadNeedsConfirm) {
                            setConfirm('load')
                            setActionError(null)
                          } else {
                            void performLoad()
                          }
                        }}
                        disabled={busy || loading}
                        title={loadNeedsConfirm ? tr('Текущая таблица будет заменена — потребуется подтверждение', 'The current table will be replaced — confirmation required') : tr('Загрузить треки сета в таблицу', 'Load the set’s tracks into the table')}
                        className="h-9 rounded-xl bg-[linear-gradient(160deg,#5866f2,#2dd4bf)] text-white shadow-[0_12px_22px_rgba(37,99,235,0.35),inset_0_0_0_1px_rgba(255,255,255,0.34)] ring-1 ring-white/35 transition-all hover:brightness-110 active:translate-y-[1px] disabled:opacity-50"
                      >
                        {busySpinner(pending === 'load')}
                        {isSelectedActive ? tr('Загрузить сохранённую версию', 'Load saved version') : tr('Загрузить в таблицу', 'Load into table')}
                      </Button>

                      {isSelectedActive ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => void performSave()}
                          disabled={busy || !activeIsDirty || jobsCount === 0}
                          title={
                            jobsCount === 0
                              ? tr('В таблице нет треков', 'No tracks in the table')
                              : !activeIsDirty
                                ? tr('Текущая таблица совпадает с сохранённым сетом', 'The current table matches the saved set')
                                : tr('Записать изменения таблицы в этот сет', 'Write table changes to this set')
                          }
                          className={cn(
                            'h-9 rounded-xl border-[rgb(var(--accent))]/40 bg-[rgb(var(--accent))]/16 text-[rgb(var(--fg))] hover:bg-[rgb(var(--accent))]/26',
                            activeIsDirty && 'shadow-[0_8px_20px_rgba(var(--accent),0.18)]',
                          )}
                        >
                          {busySpinner(pending === 'save' || savingId === selected.id)}
                          <Save className="h-4 w-4" />
                          {tr('Сохранить изменения', 'Save changes')}
                        </Button>
                      ) : (
                        <span className="self-center text-[11px] text-[rgb(var(--muted))]">
                          {tr('Чтобы изменить этот сет, сначала загрузите его в таблицу.', 'To edit this set, load it into the table first.')}
                        </span>
                      )}

                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={startRename}
                        disabled={busy}
                        className="h-9 rounded-xl border-[rgb(var(--border))]/70 bg-black/20 hover:bg-white/10"
                      >
                        <Pencil className="h-4 w-4" />
                        {tr('Переименовать', 'Rename')}
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => void performDuplicate()}
                        disabled={busy}
                        title={tr('Создать копию сета с тем же составом треков', 'Create a copy of this set with the same tracks')}
                        className="h-9 rounded-xl border-[rgb(var(--border))]/70 bg-black/20 hover:bg-white/10"
                      >
                        {busySpinner(pending === 'duplicate')}
                        <Copy className="h-4 w-4" />
                        {tr('Дублировать', 'Duplicate')}
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setConfirm('delete')
                          setActionError(null)
                        }}
                        disabled={busy}
                        className="h-9 rounded-xl border-[rgb(var(--danger))]/35 bg-[rgb(var(--danger))]/10 text-[rgb(var(--danger))] hover:bg-[rgb(var(--danger))]/20"
                      >
                        {busySpinner(pending === 'delete' || deletingId === selected.id)}
                        <Trash2 className="h-4 w-4" />
                        {tr('Удалить', 'Delete')}
                      </Button>
                    </div>
                  ) : null}

                  {/* Tracks */}
                  <div className="mt-5 flex items-center justify-between">
                    <div className="text-xs font-semibold uppercase tracking-wide text-[rgb(var(--muted))]">
                      {tr('Треки сета', 'Set tracks')} <span className="text-[rgb(var(--fg))]">({selected.tracks.length})</span>
                    </div>
                    {isSelectedActive && jobsCount > 0 ? (
                      <div className="text-[11px] text-[rgb(var(--muted))]">{tr(`В таблице сейчас: ${jobsCount}`, `Currently in table: ${jobsCount}`)}</div>
                    ) : null}
                  </div>
                  {selected.tracks.length === 0 ? (
                    <div className="mt-2 rounded-xl border border-dashed border-[rgb(var(--border))]/70 p-5 text-center text-xs text-[rgb(var(--muted))]">
                      {tr('В этом сете пока нет треков. Добавьте треки в таблицу и нажмите «Сохранить текущий сет».', 'This set has no tracks yet. Add tracks to the table and click “Save current set”.')}
                    </div>
                  ) : (
                    <div className="mt-2 space-y-1">
                      {selected.tracks.map((track, idx) => {
                        const key = (track.analysisCamelotKey ?? '').trim()
                        const keyColors = key ? camelotKeyColors(key) : null
                        const bpm = (track.analysisBpm ?? '').trim()
                        const title = trackDisplayName(track)
                        const showFile = title !== track.inputName
                        return (
                          <div
                            key={`${track.inputPath}-${idx}`}
                            className="flex items-center gap-2 rounded-lg border border-[rgb(var(--border))]/40 bg-black/15 px-2.5 py-1.5"
                          >
                            <span className="w-5 shrink-0 text-right text-[11px] tabular-nums text-[rgb(var(--muted))]">
                              {idx + 1}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-[13px] text-[rgb(var(--fg))]" title={title}>
                                {title}
                              </div>
                              {showFile ? (
                                <div className="truncate text-[11px] text-[rgb(var(--muted))]" title={track.inputPath}>
                                  {track.inputName}
                                </div>
                              ) : null}
                            </div>
                            {bpm ? (
                              <span className="shrink-0 rounded-md border border-[rgb(var(--border))]/60 bg-black/25 px-1.5 py-0.5 text-[11px] tabular-nums text-[rgb(var(--muted))]">
                                {bpm}
                              </span>
                            ) : null}
                            {key ? (
                              <span
                                className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-semibold"
                                style={
                                  keyColors
                                    ? { backgroundColor: keyColors.bg, color: keyColors.fg, border: `1px solid ${keyColors.border}` }
                                    : { border: '1px solid rgb(var(--border))', color: 'rgb(var(--muted))' }
                                }
                              >
                                {key}
                              </span>
                            ) : null}
                            <span className="w-11 shrink-0 text-right text-[11px] tabular-nums text-[rgb(var(--muted))]">
                              {track.inputDurationSeconds && track.inputDurationSeconds > 0
                                ? formatDuration(track.inputDurationSeconds)
                                : '—'}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[rgb(var(--border))]/60 px-5 py-2.5 text-[11px] text-[rgb(var(--muted))]">
                  <span>{tr(`Создан ${formatPlaylistDate(selected.createdAt, locale)}`, `Created ${formatPlaylistDate(selected.createdAt, locale)}`)}</span>
                  <span>{tr('Сеты хранятся на этом компьютере, аудиофайлы остаются на своих местах', 'Sets are stored on this computer; audio files stay in place')}</span>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
