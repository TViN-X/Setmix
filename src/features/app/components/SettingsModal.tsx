import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Download, Monitor, Moon, Settings, Sun, Trash2, Upload, X } from 'lucide-react'
import { useAppearance, type AppTheme, type WaveformTheme } from '../../../lib/appearance'
import { cn } from '../../../lib/cn'
import { useI18n } from '../../../lib/i18n'
import { pickBackupOpenPath, pickBackupSavePath } from '../../../lib/tauri-dialog'

type SettingsModalProps = {
  open: boolean
  onClose: () => void
  canClearLibrary: boolean
  busy: boolean
  onClearLibrary: () => Promise<void>
  onDatabaseRestored: () => Promise<void>
}

export function SettingsModal({
  open,
  onClose,
  canClearLibrary,
  busy,
  onClearLibrary,
  onDatabaseRestored,
}: SettingsModalProps) {
  const { locale, setLocale, tr } = useI18n()
  const { appTheme, setAppTheme, waveformTheme, setWaveformTheme } = useAppearance()
  const [confirmClear, setConfirmClear] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [dbBusy, setDbBusy] = useState<'backup' | 'restore' | null>(null)
  const [dbStatus, setDbStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [ctxMenuEnabled, setCtxMenuEnabled] = useState<boolean>(false)
  const [ctxMenuBusy, setCtxMenuBusy] = useState<boolean>(false)
  const [ctxMenuError, setCtxMenuError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) {
      setConfirmClear(false)
      setDbStatus(null)
      setCtxMenuError(null)
      return
    }
    void invoke<boolean>('get_context_menu_enabled')
      .then((val) => setCtxMenuEnabled(Boolean(val)))
      .catch(() => {})
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !clearing && !dbBusy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, clearing, dbBusy, onClose])

  const handleToggleContextMenu = async () => {
    if (ctxMenuBusy) return
    setCtxMenuBusy(true)
    setCtxMenuError(null)
    try {
      const next = await invoke<boolean>('set_context_menu_enabled', { enabled: !ctxMenuEnabled })
      setCtxMenuEnabled(Boolean(next))
    } catch (e) {
      setCtxMenuError(String(e))
    } finally {
      setCtxMenuBusy(false)
    }
  }

  if (!open) return null

  const handleBackupDb = async () => {
    if (dbBusy || clearing) return
    setDbStatus(null)
    try {
      const stamp = new Date().toISOString().slice(0, 10)
      const destPath = await pickBackupSavePath(`setmix-backup-${stamp}.zip`)
      if (!destPath) return
      setDbBusy('backup')
      const count = await invoke<number>('backup_library_db', { destPath })
      setDbStatus({
        kind: 'ok',
        text: tr(`Резервная копия сохранена (файлов: ${count})`, `Backup saved (files: ${count})`),
      })
    } catch (e) {
      setDbStatus({ kind: 'error', text: String(e) })
    } finally {
      setDbBusy(null)
    }
  }

  const handleRestoreDb = async () => {
    if (dbBusy || clearing) return
    setDbStatus(null)
    try {
      const srcPath = await pickBackupOpenPath()
      if (!srcPath) return
      setDbBusy('restore')
      const count = await invoke<number>('restore_library_db', { srcPath })
      await onDatabaseRestored()
      setDbStatus({
        kind: 'ok',
        text: tr(`База восстановлена (файлов: ${count})`, `Database restored (files: ${count})`),
      })
    } catch (e) {
      setDbStatus({ kind: 'error', text: String(e) })
    } finally {
      setDbBusy(null)
    }
  }

  const themeOptions: Array<{ id: AppTheme; label: string; icon: typeof Monitor }> = [
    { id: 'system', label: tr('Как в системе', 'System'), icon: Monitor },
    { id: 'dark', label: tr('Тёмная', 'Dark'), icon: Moon },
    { id: 'light', label: tr('Светлая', 'Light'), icon: Sun },
  ]

  const waveOptions: Array<{ id: WaveformTheme; label: string; hint: string }> = [
    {
      id: 'rgb',
      label: tr('RGB (спектр)', 'RGB (spectrum)'),
      hint: tr('Бас / середина / верх', 'Low / mid / high'),
    },
    {
      id: 'mono',
      label: tr('Одноцветная', 'Monochrome'),
      hint: tr('Классический голубой тон', 'Classic sky-blue tone'),
    },
  ]

  const handleConfirmClear = async () => {
    if (clearing) return
    setClearing(true)
    try {
      await onClearLibrary()
      setConfirmClear(false)
    } finally {
      setClearing(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[270] grid place-items-center bg-black/75 backdrop-blur-md"
      role="dialog"
      aria-modal="true"
      aria-label={tr('Настройки', 'Settings')}
      onMouseDown={() => {
        if (!clearing) onClose()
      }}
    >
      <div
        className="setmix-pop-in w-[min(480px,94vw)] rounded-2xl border border-white/[0.12] bg-[#0d111a]/[0.97] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.75)] backdrop-blur-xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="grid h-8 w-8 place-items-center rounded-lg border border-sky-400/25 bg-sky-500/15 text-sky-300">
              <Settings className="h-4 w-4" />
            </div>
            <div>
              <div className="text-base font-semibold text-white">{tr('Настройки', 'Settings')}</div>
              <div className="text-xs text-white/45">{tr('Внешний вид, язык и библиотека', 'Appearance, language and library')}</div>
            </div>
          </div>
          <button
            type="button"
            disabled={clearing}
            onClick={onClose}
            className="grid h-8 w-8 place-items-center rounded-lg text-white/55 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
            aria-label={tr('Закрыть', 'Close')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-5 space-y-4">
          {/* Язык */}
          <div>
            <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-white/50">
              {tr('Язык интерфейса', 'Interface language')}
            </div>
            <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-white/[0.08] bg-black/25 p-1">
              {([
                ['ru', 'Русский'],
                ['en', 'English'],
              ] as const).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setLocale(id)}
                  className={cn(
                    'h-9 rounded-lg text-xs font-semibold transition',
                    locale === id
                      ? 'bg-sky-500/20 text-sky-200 ring-1 ring-sky-400/45'
                      : 'text-white/60 hover:bg-white/[0.06] hover:text-white',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Тема оформления */}
          <div>
            <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-white/50">
              {tr('Тема оформления', 'Theme')}
            </div>
            <div className="grid grid-cols-3 gap-1.5 rounded-xl border border-white/[0.08] bg-black/25 p-1">
              {themeOptions.map((opt) => {
                const Icon = opt.icon
                const active = appTheme === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setAppTheme(opt.id)}
                    className={cn(
                      'flex h-9 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium transition',
                      active
                        ? 'bg-sky-500/20 text-sky-200 ring-1 ring-sky-400/45'
                        : 'text-white/60 hover:bg-white/[0.06] hover:text-white',
                    )}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{opt.label}</span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Отображение волны */}
          <div>
            <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-white/50">
              {tr('Отображение волны', 'Waveform style')}
            </div>
            <div className="grid grid-cols-2 gap-2">
              {waveOptions.map((opt) => {
                const active = waveformTheme === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setWaveformTheme(opt.id)}
                    className={cn(
                      'flex flex-col items-start gap-2 rounded-xl border p-3 text-left transition',
                      active
                        ? 'border-sky-400/50 bg-sky-500/15 text-white ring-1 ring-sky-400/30'
                        : 'border-white/[0.08] bg-black/20 text-white/70 hover:bg-white/[0.05] hover:text-white',
                    )}
                  >
                    <div
                      className={cn(
                        'h-5 w-full rounded-md',
                        opt.id === 'rgb'
                          ? 'bg-gradient-to-r from-[#ff2c12] via-[#24e04c] to-[#2478ff]'
                          : 'bg-gradient-to-r from-[#1a56b2] via-[#38bdf8] to-[#bae6fd]',
                      )}
                      aria-hidden
                    />
                    <div>
                      <div className="text-xs font-semibold">{opt.label}</div>
                      <div className="text-[10px] text-white/45">{opt.hint}</div>
                    </div>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Контекстное меню Windows */}
          <div className="rounded-xl border border-white/[0.08] bg-black/20 p-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wider text-white/60">
                  {tr('Контекстное меню Windows', 'Windows context menu')}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-white/55">
                  {tr(
                    'Добавляет «Открыть в Setmix» и «Конвертировать в Setmix» для аудиофайлов (без прав администратора).',
                    'Adds “Open in Setmix” and “Convert in Setmix” for audio files (no admin required).',
                  )}
                </p>
              </div>
              <button
                type="button"
                disabled={ctxMenuBusy}
                onClick={() => void handleToggleContextMenu()}
                className={cn(
                  'h-8 shrink-0 rounded-lg border px-3 text-xs font-semibold transition disabled:opacity-40',
                  ctxMenuEnabled
                    ? 'border-emerald-400/45 bg-emerald-500/20 text-emerald-200 hover:bg-emerald-500/30'
                    : 'border-white/15 bg-white/[0.06] text-white/80 hover:bg-white/12',
                )}
              >
                {ctxMenuBusy
                  ? '…'
                  : ctxMenuEnabled
                    ? tr('Включено', 'Enabled')
                    : tr('Включить', 'Enable')}
              </button>
            </div>
            {ctxMenuError ? (
              <div className="mt-2 rounded-lg border border-red-400/30 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-200">
                {ctxMenuError}
              </div>
            ) : null}
          </div>

          {/* Резервная копия БД */}
          <div className="rounded-xl border border-white/[0.08] bg-black/20 p-3">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-white/60">
              {tr('Резервная копия базы данных', 'Database backup')}
            </div>
            <p className="mt-1 text-xs leading-relaxed text-white/55">
              {tr(
                'Сохранение и восстановление всех плейлистов, папок и кэша анализа в формате ZIP.',
                'Back up and restore all playlists, folders, and the analysis cache as a ZIP archive.',
              )}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy || clearing || dbBusy !== null}
                onClick={() => void handleBackupDb()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-sky-400/35 bg-sky-500/15 px-3 text-xs font-semibold text-sky-200 transition hover:bg-sky-500/25 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Download className="h-3.5 w-3.5" />
                {dbBusy === 'backup' ? tr('Сохранение…', 'Saving…') : tr('Сохранить БД', 'Backup DB')}
              </button>
              <button
                type="button"
                disabled={busy || clearing || dbBusy !== null}
                onClick={() => void handleRestoreDb()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.06] px-3 text-xs font-semibold text-white/85 transition hover:bg-white/12 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Upload className="h-3.5 w-3.5" />
                {dbBusy === 'restore' ? tr('Восстановление…', 'Restoring…') : tr('Восстановить БД', 'Restore DB')}
              </button>
            </div>
            {dbStatus ? (
              <div
                className={cn(
                  'mt-2.5 rounded-lg border px-2.5 py-1.5 text-xs',
                  dbStatus.kind === 'ok'
                    ? 'border-emerald-400/30 bg-emerald-500/10 text-emerald-200'
                    : 'border-red-400/30 bg-red-500/10 text-red-200',
                )}
              >
                {dbStatus.text}
              </div>
            ) : null}
          </div>

          {/* Библиотека */}
          <div className="rounded-xl border border-red-500/20 bg-red-500/[0.06] p-3">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-red-300/90">
              {tr('Библиотека', 'Library')}
            </div>
            <p className="mt-1 text-xs leading-relaxed text-white/60">
              {tr(
                'Удаление всех плейлистов, папок и базы анализа. Аудиофайлы на диске останутся на месте.',
                'Deletes all playlists, folders, and the analysis database. Audio files on disk stay untouched.',
              )}
            </p>
            {!confirmClear ? (
              <button
                type="button"
                disabled={busy || clearing || !canClearLibrary}
                onClick={() => setConfirmClear(true)}
                className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-lg border border-red-400/35 bg-red-500/15 px-3 text-xs font-semibold text-red-200 transition hover:bg-red-500/25 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {tr('Очистить библиотеку и базу', 'Clear library and database')}
              </button>
            ) : (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={clearing}
                  onClick={() => void handleConfirmClear()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-red-600 px-3 text-xs font-semibold text-white transition hover:bg-red-500 disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {clearing ? tr('Удаление…', 'Deleting…') : tr('Подтвердить удаление', 'Confirm delete')}
                </button>
                <button
                  type="button"
                  disabled={clearing}
                  onClick={() => setConfirmClear(false)}
                  className="h-8 rounded-lg border border-white/12 bg-white/[0.04] px-3 text-xs font-medium text-white/80 transition hover:bg-white/10 disabled:opacity-40"
                >
                  {tr('Отмена', 'Cancel')}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
