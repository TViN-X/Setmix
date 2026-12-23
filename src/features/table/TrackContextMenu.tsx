import { useEffect, useRef } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { Job, TaskContextMenuState } from '../app/types'

type TrackContextMenuProps = {
  menu: TaskContextMenuState | null
  setMenu: Dispatch<SetStateAction<TaskContextMenuState | null>>
  contextJob: Job | null
  checkedJobIds: string[]
  playingJobId: string | null
  isAudioPaused: boolean
  onOpenTagEditor: (jobId: string) => void
  onOpenBeatGridEditor: (jobId: string) => void
  onToggleRowPlayback: (job: Job) => void
  onToggleJobChecked: (jobId: string) => void
  onAnalyzeJobs: (jobIds: string[]) => void
  onRemoveChecked: () => void
  onRemoveJob: (jobId: string) => void
}

export function TrackContextMenu({
  menu,
  setMenu,
  contextJob,
  checkedJobIds,
  playingJobId,
  isAudioPaused,
  onOpenTagEditor,
  onOpenBeatGridEditor,
  onToggleRowPlayback,
  onToggleJobChecked,
  onAnalyzeJobs,
  onRemoveChecked,
  onRemoveJob,
}: TrackContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!menu) return
    const pad = 10
    const id = window.requestAnimationFrame(() => {
      const el = menuRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      let newX = menu.x
      let newY = menu.y

      if (rect.width > 0) {
        if (newX + rect.width + pad > window.innerWidth) newX = Math.max(pad, window.innerWidth - rect.width - pad)
        if (newX < pad) newX = pad
      }
      if (rect.height > 0) {
        if (newY + rect.height + pad > window.innerHeight) newY = Math.max(pad, window.innerHeight - rect.height - pad)
        if (newY < pad) newY = pad
      }

      if (newX !== menu.x || newY !== menu.y) {
        setMenu((cur) => (cur ? { ...cur, x: newX, y: newY } : cur))
      }
    })
    return () => window.cancelAnimationFrame(id)
  }, [menu, setMenu])

  if (!menu || !contextJob) return null

  const isChecked = checkedJobIds.includes(contextJob.jobId)
  const checkedCount = checkedJobIds.length
  const displayName = (() => {
    const artist = (contextJob.artist ?? '').trim()
    const title = (contextJob.title ?? '').trim()
    const line = [artist, title].filter(Boolean).join(' - ')
    return line ? line : contextJob.inputName
  })()

  const close = () => setMenu(null)

  return (
    <div
      ref={menuRef}
      className="task-context-menu fixed z-[220] min-w-[220px] overflow-hidden rounded-xl border border-[rgb(var(--accent))]/35 bg-[linear-gradient(160deg,rgba(10,14,25,0.96),rgba(14,20,33,0.92))] p-1 shadow-[0_16px_40px_rgba(2,6,23,0.55)] backdrop-blur-md"
      style={{ left: menu.x, top: menu.y }}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className="block w-full rounded-md px-3 py-2 text-left text-sm text-[rgb(var(--fg))] hover:bg-white/10"
        onClick={() => {
          void navigator.clipboard.writeText(displayName).catch(() => {})
          close()
        }}
      >
        Копировать имя
      </button>
      <button
        type="button"
        className="block w-full rounded-md px-3 py-2 text-left text-sm text-[rgb(var(--fg))] hover:bg-white/10"
        onClick={() => {
          const analyzeJobIds =
            checkedJobIds.length > 0 && checkedJobIds.includes(contextJob.jobId) ? checkedJobIds : [contextJob.jobId]
          onAnalyzeJobs(analyzeJobIds)
          close()
        }}
      >
        Анализ файла
      </button>
      <button
        type="button"
        className="block w-full rounded-md px-3 py-2 text-left text-sm text-[rgb(var(--fg))] hover:bg-white/10"
        onClick={() => {
          close()
          void onOpenTagEditor(contextJob.jobId)
        }}
      >
        Редактировать теги
      </button>
      <button
        type="button"
        className="block w-full rounded-md px-3 py-2 text-left text-sm text-[rgb(var(--fg))] hover:bg-white/10"
        onClick={() => {
          close()
          onOpenBeatGridEditor(contextJob.jobId)
        }}
      >
        Волна, сетка и cue
      </button>
      <button
        type="button"
        className="block w-full rounded-md px-3 py-2 text-left text-sm text-[rgb(var(--fg))] hover:bg-white/10"
        onClick={() => {
          onToggleRowPlayback(contextJob)
          close()
        }}
      >
        {playingJobId === contextJob.jobId && !isAudioPaused ? 'Пауза' : 'Воспроизвести'}
      </button>
      <button
        type="button"
        className="block w-full rounded-md px-3 py-2 text-left text-sm text-[rgb(var(--fg))] hover:bg-white/10"
        onClick={() => {
          onToggleJobChecked(contextJob.jobId)
          close()
        }}
      >
        {isChecked ? 'Снять выбор' : 'Выбрать'}
      </button>
      {checkedCount > 0 ? (
        <button
          type="button"
          className="block w-full rounded-md px-3 py-2 text-left text-sm text-[rgb(var(--danger))] transition-colors hover:bg-red-500/25 hover:text-red-300"
          onClick={() => {
            onRemoveChecked()
            close()
          }}
        >
          {checkedCount > 1 ? `Удалить выбранные (${checkedCount})` : 'Удалить выбранный'}
        </button>
      ) : null}
      <button
        type="button"
        className="block w-full rounded-md px-3 py-2 text-left text-sm text-[rgb(var(--danger))] transition-colors hover:bg-red-500/25 hover:text-red-300"
        onClick={() => {
          onRemoveJob(contextJob.jobId)
          close()
        }}
      >
        Удалить файл
      </button>
    </div>
  )
}
