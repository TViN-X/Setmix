import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { getTrackCover } from '../../../lib/tauri-covers'
import { getFileTags, setFileTags } from '../../../lib/tauri-tags'
import type { Job, TagEditorFormState } from '../types'
import { useI18n } from '../../../lib/i18n'

const EMPTY_TAG_FORM: TagEditorFormState = {
  title: '',
  artist: '',
  album: '',
  genre: '',
  rating: '',
  bpm: '',
  initialKey: '',
  coverPath: null,
  coverDraft: null,
  coverChanged: false,
  coverUnsupported: false,
}

/**
 * Редактор тегов: модальное окно, форма, сохранение в файл и синхронизация
 * таблицы, а также выставление рейтинга звёздами прямо в таблице.
 */
export function useTagEditor(params: {
  jobs: Job[]
  setJobs: Dispatch<SetStateAction<Job[]>>
  playingJobId: string | null
  stopPlayback: () => void
  isConverting: boolean
  isAnalyzingFiles: boolean
}) {
  const { jobs, setJobs, playingJobId, stopPlayback, isConverting, isAnalyzingFiles } = params
  const { tr } = useI18n()
  const [tagEditorOpen, setTagEditorOpen] = useState(false)
  const [tagEditorJobId, setTagEditorJobId] = useState<string | null>(null)
  const [tagEditorLoading, setTagEditorLoading] = useState(false)
  const [tagEditorSaving, setTagEditorSaving] = useState(false)
  const [tagEditorError, setTagEditorError] = useState<string | null>(null)
  const [tagForm, setTagForm] = useState<TagEditorFormState>(EMPTY_TAG_FORM)
  const [genreFilterActive, setGenreFilterActive] = useState(false)
  const genreInitialValueRef = useRef('')
  const tagEditorJobIdRef = useRef<string | null>(null)
  const [genreDropdownOpen, setGenreDropdownOpen] = useState(false)
  const [ratingBusyJobId, setRatingBusyJobId] = useState<string | null>(null)
  /** Версия обложки для конкретного пути: перерисовывает миниатюры после сохранения. */
  const [coverRevisions, setCoverRevisions] = useState<Record<string, number>>({})

  const refreshCoverArt = useCallback(async (inputPath: string) => {
    try {
      const coverPath = await getTrackCover(inputPath)
      setCoverRevisions((current) => ({ ...current, [inputPath]: (current[inputPath] ?? 0) + 1 }))
      return coverPath
    } catch (err) {
      console.warn('[covers] не удалось обновить обложку', inputPath, err)
      return undefined
    }
  }, [])

  const persistRatingForJob = useCallback(
    async (job: Job, star: number, e: React.MouseEvent) => {
      e.stopPropagation()
      e.preventDefault()
      if (job.status === 'running' || isConverting || isAnalyzingFiles || ratingBusyJobId === job.jobId) return
      const nextVal = String(star)
      const nextRating = job.rating?.trim() === nextVal ? '' : nextVal

      setRatingBusyJobId(job.jobId)
      try {
        const ex = await getFileTags(job.inputPath)
        await setFileTags(job.inputPath, {
          title: ex.title ?? null,
          artist: ex.artist ?? null,
          album: ex.album ?? null,
          genre: ex.genre ?? null,
          rating: nextRating,
          bpm: ex.bpm ?? null,
          initialKey: ex.initialKey ?? null,
        })
        const updated = await getFileTags(job.inputPath)
        setJobs((cur) =>
          cur.map((j) => (j.jobId === job.jobId ? { ...j, rating: updated.rating ?? null } : j)),
        )
      } catch (err) {
        console.error(err)
      } finally {
        setRatingBusyJobId(null)
      }
    },
    [isAnalyzingFiles, isConverting, ratingBusyJobId, setJobs],
  )

  const openTagEditor = useCallback(
    async (jobId: string) => {
      const job = jobs.find((j) => j.jobId === jobId)
      if (!job) return

      tagEditorJobIdRef.current = jobId
      setTagEditorJobId(jobId)
      setTagForm(EMPTY_TAG_FORM)
      setTagEditorOpen(true)
      setTagEditorError(null)
      setTagEditorSaving(false)
      setTagEditorLoading(true)
      setGenreFilterActive(false)

      const openJobId = jobId
      try {
        const [tags, coverPath] = await Promise.all([
          getFileTags(job.inputPath),
          getTrackCover(job.inputPath).catch((err) => {
            console.warn('[covers] не удалось показать обложку в редакторе', job.inputPath, err)
            return null
          }),
        ])
        if (tagEditorJobIdRef.current !== openJobId) return
        setTagForm({
          title: tags.title ?? '',
          artist: tags.artist ?? '',
          album: tags.album ?? '',
          genre: tags.genre ?? '',
          rating: tags.rating ?? '',
          bpm: tags.bpm ?? '',
          initialKey: tags.initialKey ?? '',
          coverPath,
          coverDraft: null,
          coverChanged: false,
          coverUnsupported: /\.wav$/i.test(job.inputPath),
        })
        genreInitialValueRef.current = (tags.genre ?? '').trim()
      } catch (e) {
        const message = e instanceof Error ? e.message : tr('Не удалось загрузить теги', 'Could not load tags')
        setTagEditorError(message)
      } finally {
        setTagEditorLoading(false)
      }
    },
    [jobs, tr],
  )

  const onSaveTags = useCallback(async () => {
    if (!tagEditorJobId) return
    const job = jobs.find((j) => j.jobId === tagEditorJobId)
    if (!job) return

    setTagEditorSaving(true)
    setTagEditorError(null)

    try {
      // Если этот файл сейчас играет — останавливаем плеер, чтобы избежать блокировки файла на Windows.
      if (playingJobId === job.jobId) stopPlayback()

      await setFileTags(job.inputPath, {
        title: tagForm.title.trim(),
        artist: tagForm.artist.trim(),
        album: tagForm.album.trim(),
        genre: tagForm.genre.trim(),
        rating: tagForm.rating.trim(),
        bpm: tagForm.bpm.trim(),
        initialKey: tagForm.initialKey.trim(),
        ...(tagForm.coverChanged && !tagForm.coverUnsupported
          ? { coverArt: tagForm.coverDraft }
          : {}),
      })

      if (tagForm.coverChanged) await refreshCoverArt(job.inputPath)
      const updated = await getFileTags(job.inputPath)
      setJobs((current) =>
        current.map((j) => {
          if (j.jobId !== job.jobId) return j
          return {
            ...j,
            artist: updated.artist ?? null,
            title: updated.title ?? null,
            rating: updated.rating ?? null,
            genre: updated.genre ?? null,
            analysisBpm: updated.bpm ?? null,
            analysisCamelotKey: updated.initialKey ?? null,
          }
        }),
      )

      setTagEditorOpen(false)
    } catch (e) {
      const message = e instanceof Error ? e.message : tr('Не удалось сохранить теги', 'Could not save tags')
      setTagEditorError(message)
    } finally {
      setTagEditorSaving(false)
    }
  }, [jobs, playingJobId, refreshCoverArt, setJobs, stopPlayback, tagEditorJobId, tagForm, tr])

  const closeTagEditor = useCallback(() => {
    if (tagEditorSaving) return
    tagEditorJobIdRef.current = null
    setTagEditorOpen(false)
    setTagEditorJobId(null)
    setTagEditorError(null)
  }, [tagEditorSaving])

  return {
    tagEditorOpen,
    tagEditorJobId,
    tagEditorLoading,
    tagEditorSaving,
    tagEditorError,
    tagForm,
    setTagForm,
    genreFilterActive,
    setGenreFilterActive,
    genreInitialValueRef,
    genreDropdownOpen,
    setGenreDropdownOpen,
    ratingBusyJobId,
    coverRevisions,
    persistRatingForJob,
    openTagEditor,
    onSaveTags,
    closeTagEditor,
  }
}
