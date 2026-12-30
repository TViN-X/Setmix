import type { Dispatch, SetStateAction } from 'react'
import { convertFileSrc } from '@tauri-apps/api/core'
import { ImagePlus, LoaderCircle, PenLine, RefreshCw, Star, Trash2, X } from 'lucide-react'
import { Button } from '../../../components/ui/button'
import { pickCoverImage } from '../../../lib/tauri-dialog'
import { STATIC_GENRES } from '../constants'
import { matchesWithLayout } from '../../search/smart-search'
import { useI18n } from '../../../lib/i18n'
import type { TagEditorFormState } from '../types'

type TagEditorModalProps = {
  open: boolean
  tagForm: TagEditorFormState
  setTagForm: Dispatch<SetStateAction<TagEditorFormState>>
  loading: boolean
  saving: boolean
  error: string | null
  genreFilterActive: boolean
  setGenreFilterActive: (value: boolean) => void
  genreDropdownOpen: boolean
  setGenreDropdownOpen: (value: boolean) => void
  onBackdropClose: () => void
  onDismiss: () => void
  onSave: () => void
}

export function TagEditorModal({
  open,
  tagForm,
  setTagForm,
  loading,
  saving,
  error,
  genreFilterActive,
  setGenreFilterActive,
  genreDropdownOpen,
  setGenreDropdownOpen,
  onBackdropClose,
  onDismiss,
  onSave,
}: TagEditorModalProps) {
  const { tr } = useI18n()
  if (!open) return null

  const hasCover = Boolean(tagForm.coverPath)
  const previewCover = tagForm.coverDraft ?? (tagForm.coverChanged ? null : tagForm.coverPath)
  const selectCover = async () => {
    if (saving || tagForm.coverUnsupported) return
    try {
      const path = await pickCoverImage()
      if (!path) return
      setTagForm((current) => ({ ...current, coverDraft: path, coverChanged: true }))
    } catch (err) {
      console.warn('[covers] не удалось выбрать файл обложки', err)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[240] grid place-items-center bg-black/75 backdrop-blur-md"
      role="dialog"
      aria-modal
      onMouseDown={() => {
        if (!saving) onBackdropClose()
      }}
    >
      <div
        className="max-h-[94vh] w-[min(600px,94vw)] overflow-y-auto rounded-2xl border border-white/[0.12] bg-[#0d111a]/[0.97] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <PenLine className="h-4 w-4 text-[rgb(var(--accent))]" />
              <div className="text-base font-semibold">{tr('Редактор тегов', 'Tag editor')}</div>
            </div>
            <div className="mt-1 text-xs text-[rgb(var(--muted))]">{tr('Изменения сохраняются в исходный файл', 'Changes are saved to the original file')}</div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 w-8 p-0 text-[rgb(var(--muted))] hover:bg-white/10"
            onClick={() => {
              if (saving) return
              onDismiss()
            }}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        {loading ? (
          <div className="mt-4 flex items-center gap-2 text-sm text-[rgb(var(--muted))]">
            <LoaderCircle className="h-4 w-4 animate-spin text-[rgb(var(--accent))]" />
            <span>{tr('Загрузка тегов…', 'Loading tags…')}</span>
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            <div className="flex items-center gap-4 rounded-xl border border-[rgb(var(--border))]/60 bg-black/20 p-3">
              <div className="grid h-28 w-28 shrink-0 place-items-center overflow-hidden rounded-xl border border-[rgb(var(--border))]/70 bg-[linear-gradient(145deg,rgba(129,140,248,0.18),rgba(15,20,34,0.9))] text-[rgb(var(--muted))]">
                {previewCover ? (
                  <img
                    key={previewCover}
                    src={convertFileSrc(previewCover)}
                    alt={tr('Обложка альбома', 'Album cover')}
                    className="h-full w-full object-cover"
                    draggable={false}
                  />
                ) : (
                  <ImagePlus className="h-9 w-9 opacity-70" aria-hidden />
                )}
              </div>
              <div className="min-w-0 flex-1 space-y-2">
                <div>
                  <div className="text-xs font-medium text-[rgb(var(--fg))]">{tr('Обложка альбома', 'Album cover')}</div>
                  <p className="mt-1 text-xs leading-relaxed text-[rgb(var(--muted))]">
                    {tagForm.coverUnsupported
                      ? tr('Формат WAV не хранит встроенные обложки. Доступно редактирование остальных тегов.', 'WAV files cannot store embedded covers. Other tags can still be edited.')
                      : tagForm.coverChanged
                        ? tagForm.coverDraft
                          ? tr('Новое изображение будет встроено после сохранения.', 'The new image will be embedded after saving.')
                          : tr('Обложка будет удалена из файла после сохранения.', 'The cover will be removed from the file after saving.')
                        : hasCover
                          ? tr('Обложка из файла. Можно заменить или удалить.', 'Cover from the file. You can replace or remove it.')
                          : tr('Нет обложки. Добавьте изображение JPG или PNG.', 'No cover. Add a JPG or PNG image.')}
                  </p>
                </div>
                {!tagForm.coverUnsupported ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="h-8 px-2.5 text-xs"
                      disabled={saving}
                      onClick={() => void selectCover()}
                    >
                      {previewCover ? <RefreshCw className="h-3.5 w-3.5" /> : <ImagePlus className="h-3.5 w-3.5" />}
                      {previewCover ? tr('Заменить', 'Replace') : tr('Выбрать изображение', 'Choose image')}
                    </Button>
                    {tagForm.coverDraft || (hasCover && tagForm.coverChanged) ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-8 px-2.5 text-xs text-[rgb(var(--muted))]"
                        disabled={saving}
                        onClick={() =>
                          setTagForm((current) => ({
                            ...current,
                            coverDraft: null,
                            coverChanged: false,
                          }))
                        }
                      >
                        {tagForm.coverDraft ? tr('Убрать', 'Remove') : tr('Вернуть исходную', 'Restore original')}
                      </Button>
                    ) : null}
                    {hasCover && previewCover ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-8 px-2 text-xs text-[rgb(var(--danger))] hover:bg-red-500/10"
                        disabled={saving}
                        title={tr('Удалить обложку — сохранение запишет изменение в файл', 'Remove cover — saving will write the change to the file')}
                        aria-label={tr('Удалить обложку', 'Remove cover')}
                        onClick={() =>
                          setTagForm((current) => ({ ...current, coverDraft: null, coverChanged: true }))
                        }
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1.5 text-xs text-[rgb(var(--muted))]">
                {tr('Название', 'Title')}
                <input
                  value={tagForm.title}
                  onChange={(e) => setTagForm((cur) => ({ ...cur, title: e.target.value }))}
                  className="w-full rounded-lg border border-[rgb(var(--border))]/55 bg-black/20 px-3 py-2 text-sm text-[rgb(var(--fg))] outline-none focus:border-[rgb(var(--accent))]/60"
                  type="text"
                />
              </label>
              <label className="space-y-1.5 text-xs text-[rgb(var(--muted))]">
                {tr('Исполнитель', 'Artist')}
                <input
                  value={tagForm.artist}
                  onChange={(e) => setTagForm((cur) => ({ ...cur, artist: e.target.value }))}
                  className="w-full rounded-lg border border-[rgb(var(--border))]/55 bg-black/20 px-3 py-2 text-sm text-[rgb(var(--fg))] outline-none focus:border-[rgb(var(--accent))]/60"
                  type="text"
                />
              </label>
            </div>
            <label className="space-y-1.5 text-xs text-[rgb(var(--muted))]">
              {tr('Альбом', 'Album')}
              <input
                value={tagForm.album}
                onChange={(e) => setTagForm((cur) => ({ ...cur, album: e.target.value }))}
                className="w-full rounded-lg border border-[rgb(var(--border))]/55 bg-black/20 px-3 py-2 text-sm text-[rgb(var(--fg))] outline-none focus:border-[rgb(var(--accent))]/60"
                type="text"
              />
            </label>
            <label className="space-y-1.5 text-xs text-[rgb(var(--muted))]">
              {tr('Жанр', 'Genre')}
              <div className="relative">
                <input
                  value={tagForm.genre}
                  onChange={(e) => {
                    setTagForm((cur) => ({ ...cur, genre: e.target.value }))
                    setGenreFilterActive(true)
                  }}
                  onFocus={() => setGenreDropdownOpen(true)}
                  onBlur={() => window.setTimeout(() => setGenreDropdownOpen(false), 120)}
                  className="w-full rounded-lg border border-[rgb(var(--border))]/55 bg-black/20 px-3 py-2 text-sm text-[rgb(var(--fg))] outline-none focus:border-[rgb(var(--accent))]/60"
                  placeholder={tr('Введите жанр', 'Enter genre')}
                  type="text"
                />
                {genreDropdownOpen ? (
                  <div className="absolute left-0 right-0 mt-2 max-h-56 overflow-y-auto rounded-lg border border-[rgb(var(--accent))]/30 bg-[linear-gradient(165deg,rgba(10,14,24,0.96),rgba(15,20,32,0.9))] p-1 shadow-[0_20px_50px_rgba(2,6,23,0.45)]">
                    <button
                      type="button"
                      className="w-full rounded-md px-3 py-2 text-left text-sm text-[rgb(var(--fg))] hover:bg-[rgb(var(--accent))]/20"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setGenreFilterActive(true)
                        setTagForm((cur) => ({ ...cur, genre: '' }))
                      }}
                    >
                      {tr('Без жанра', 'No genre')}
                    </button>
                    {(() => {
                      const q = tagForm.genre.trim().toLowerCase()
                      const base =
                        genreFilterActive && q ? STATIC_GENRES.filter((g) => matchesWithLayout(g, q)) : STATIC_GENRES
                      const typed = tagForm.genre.trim()
                      const typedNorm = typed.toLowerCase()
                      const hasTypedInBase = typedNorm.length > 0 && base.some((g) => g.toLowerCase() === typedNorm)
                      const unique = typed && !hasTypedInBase ? [typed, ...base] : base
                      return unique.map((g) => (
                        <button
                          key={g}
                          type="button"
                          className="mt-1 w-full rounded-md px-3 py-2 text-left text-sm text-[rgb(var(--fg))] hover:bg-[rgb(var(--accent))]/20"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setGenreFilterActive(true)
                            setTagForm((cur) => ({ ...cur, genre: g }))
                          }}
                        >
                          {g}
                        </button>
                      ))
                    })()}
                  </div>
                ) : null}
              </div>
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1.5 text-xs text-[rgb(var(--muted))]">
                {tr('Оценка', 'Rating')}
                {(() => {
                  const ratingNumber = Number(tagForm.rating)
                  const active = Number.isFinite(ratingNumber) ? Math.max(0, Math.min(5, Math.round(ratingNumber))) : 0
                  return (
                    <div className="flex items-center gap-2 pt-1">
                      <div className="flex items-center gap-1">
                        {[1, 2, 3, 4, 5].map((n) => {
                          const filled = n <= active
                          return (
                            <button
                              key={n}
                              type="button"
                              className="grid h-8 w-8 place-items-center rounded-md hover:bg-white/5"
                              onClick={() =>
                                setTagForm((cur) => ({
                                  ...cur,
                                  rating: cur.rating === String(n) ? '' : String(n),
                                }))
                              }
                              aria-label={tr(`Оценка ${n}`, `Rating ${n}`)}
                            >
                              <Star
                                className="h-4 w-4"
                                fill={filled ? 'currentColor' : 'transparent'}
                                style={{
                                  color: filled ? 'rgb(251 191 36)' : 'rgb(var(--muted))',
                                }}
                              />
                            </button>
                          )
                        })}
                      </div>
                      <span className="text-xs text-[rgb(var(--muted))]">{active > 0 ? `${active}/5` : tr('Без оценки', 'Unrated')}</span>
                    </div>
                  )
                })()}
              </label>
              <label className="space-y-1.5 text-xs text-[rgb(var(--muted))]">
                BPM
                <input
                  value={tagForm.bpm}
                  onChange={(e) => setTagForm((cur) => ({ ...cur, bpm: e.target.value }))}
                  className="w-full rounded-lg border border-[rgb(var(--border))]/55 bg-black/20 px-3 py-2 text-sm text-[rgb(var(--fg))] outline-none focus:border-[rgb(var(--accent))]/60"
                  type="text"
                />
              </label>
            </div>
            <label className="space-y-1.5 text-xs text-[rgb(var(--muted))]">
              KEY (Camelot)
              <input
                value={tagForm.initialKey}
                onChange={(e) => setTagForm((cur) => ({ ...cur, initialKey: e.target.value }))}
                className="w-full rounded-lg border border-[rgb(var(--border))]/55 bg-black/20 px-3 py-2 text-sm text-[rgb(var(--fg))] outline-none focus:border-[rgb(var(--accent))]/60"
                placeholder={tr('например 8B', 'e.g. 8B')}
                type="text"
              />
            </label>

            {error ? (
              <div className="rounded-lg border border-[rgb(var(--danger))]/40 bg-[rgb(var(--danger))]/10 px-3 py-2 text-xs text-[rgb(var(--danger))]">
                {error}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-3 pt-2">
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  if (saving) return
                  onDismiss()
                }}
                className="h-10 px-4"
              >
                {tr('Отмена', 'Cancel')}
              </Button>
              <Button
                type="button"
                onClick={onSave}
                disabled={saving}
                className="h-10 px-4 bg-[rgb(var(--accent))] text-white hover:brightness-110"
              >
                {saving ? tr('Сохраняю…', 'Saving…') : tr('Сохранить', 'Save')}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
