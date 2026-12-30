import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Coffee, Database, Download, Monitor, Moon, Palette, Plug, RefreshCw, Settings, SlidersHorizontal, Sparkles, Sun, Trash2, Upload, X } from 'lucide-react'
import { APP_VERSION } from '../../../lib/tauri-updater'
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
  onRestartTour?: () => void
  onOpenSupport?: () => void
  onCheckUpdates?: () => void
  latestVersion?: string | null
  hasUpdate?: boolean
}

export function SettingsModal({
  open,
  onClose,
  canClearLibrary,
  busy,
  onClearLibrary,
  onDatabaseRestored,
  onRestartTour,
  onOpenSupport,
  onCheckUpdates,
  latestVersion = null,
  hasUpdate = false,
}: SettingsModalProps) {
  const { locale, setLocale, tr } = useI18n()
  const { appTheme, setAppTheme, waveformTheme, setWaveformTheme, trackRowLayout, setTrackRowLayout, showTrackGenre, setShowTrackGenre } = useAppearance()
  const [confirmClear, setConfirmClear] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [dbBusy, setDbBusy] = useState<'backup' | 'restore' | null>(null)
  const [dbStatus, setDbStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [ctxMenuEnabled, setCtxMenuEnabled] = useState<boolean>(false)
  const [ctxMenuBusy, setCtxMenuBusy] = useState<boolean>(false)
  const [ctxMenuError, setCtxMenuError] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<'general' | 'appearance' | 'integration' | 'data'>('general')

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

  const tabs: Array<{ id: 'general' | 'appearance' | 'integration' | 'data'; label: string; icon: typeof Settings }> = [
    { id: 'general', label: tr('Основные', 'General'), icon: SlidersHorizontal },
    { id: 'appearance', label: tr('Оформление', 'Appearance'), icon: Palette },
    { id: 'integration', label: tr('Интеграция', 'Integration'), icon: Plug },
    { id: 'data', label: tr('Данные', 'Data'), icon: Database },
  ]

  return (
    <div
      className="fixed inset-0 z-[270] grid place-items-center bg-black/75 p-4 backdrop-blur-md"
      role="dialog"
      aria-modal="true"
      aria-label={tr('Настройки', 'Settings')}
      onMouseDown={() => {
        if (!clearing) onClose()
      }}
    >
      <div
        className="setmix-pop-in flex h-[min(700px,90vh)] w-[min(860px,94vw)] flex-col overflow-hidden rounded-2xl border border-white/[0.12] bg-[#0d111a]/[0.97] shadow-[0_28px_72px_rgba(0,0,0,0.8)] backdrop-blur-xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* Заголовок */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-white/[0.08] bg-[#0b0f17] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="grid h-8 w-8 place-items-center rounded-lg border border-sky-400/25 bg-sky-500/15 text-sky-300">
              <Settings className="h-4 w-4" />
            </div>
            <div>
              <div className="text-sm font-semibold text-white">{tr('Настройки', 'Settings')}</div>
              <div className="text-[11px] text-white/45">
                {tr('Параметры приложения, оформление и библиотека', 'App preferences, appearance and library')}
              </div>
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

        {/* Основная область: разделы слева + контент справа */}
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          <nav className="flex shrink-0 gap-1 overflow-x-auto border-b border-white/[0.07] bg-[#090d15] p-2.5 sm:w-[196px] sm:flex-col sm:border-b-0 sm:border-r">
            {tabs.map((tab) => {
              const Icon = tab.icon
              const active = activeTab === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={cn(
                    'flex h-9 shrink-0 items-center gap-2.5 rounded-xl px-3 text-left text-xs font-medium transition',
                    active
                      ? 'bg-sky-500/15 text-sky-200 ring-1 ring-sky-400/30'
                      : 'text-white/60 hover:bg-white/[0.05] hover:text-white',
                  )}
                >
                  <Icon className={cn('h-4 w-4 shrink-0', active ? 'text-sky-300' : 'text-white/45')} />
                  <span className="truncate">{tab.label}</span>
                </button>
              )
            })}
          </nav>

          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
            {activeTab === 'general' ? (
              <>
                <div className="rounded-xl border border-white/[0.08] bg-black/20 p-4">
                  <div className="text-xs font-semibold text-white">
                    {tr('Язык интерфейса', 'Interface language')}
                  </div>
                  <p className="mt-1 text-[11px] text-white/50">
                    {tr('Применяется мгновенно ко всем разделам приложения.', 'Applied immediately across the entire app.')}
                  </p>
                  <div className="mt-3 grid grid-cols-2 gap-1.5 rounded-xl border border-white/[0.08] bg-black/30 p-1">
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

                {onRestartTour ? (
                  <div className="rounded-xl border border-sky-400/20 bg-sky-500/[0.05] p-4">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="text-xs font-semibold text-white">
                          {tr('Обучение', 'Interactive tour')}
                        </div>
                        <p className="mt-1 text-[11px] leading-relaxed text-white/55">
                          {tr(
                            'Показать пошаговые подсказки по основным функциям приложения заново.',
                            'Show the step-by-step tour of key features again.',
                          )}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          onClose()
                          onRestartTour()
                        }}
                        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-sky-400/35 bg-sky-500/15 px-3 text-xs font-semibold text-sky-200 transition hover:bg-sky-500/25"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        {tr('Пройти заново', 'Restart tour')}
                      </button>
                    </div>
                  </div>
                ) : null}
              </>
            ) : null}

            {activeTab === 'appearance' ? (
              <>
                <div className="rounded-xl border border-white/[0.08] bg-black/20 p-4">
                  <div className="text-xs font-semibold text-white">
                    {tr('Тема оформления', 'Theme')}
                  </div>
                  <div className="mt-3 grid grid-cols-3 gap-1.5 rounded-xl border border-white/[0.08] bg-black/30 p-1">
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

                <div className="rounded-xl border border-white/[0.08] bg-black/20 p-4">
                  <div className="text-xs font-semibold text-white">
                    {tr('Отображение волны', 'Waveform style')}
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-2">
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
                              : 'border-white/[0.08] bg-black/25 text-white/70 hover:bg-white/[0.05] hover:text-white',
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

                <div className="rounded-xl border border-white/[0.08] bg-black/20 p-4">
                  <div className="text-xs font-semibold text-white">
                    {tr('Порядок строк трека в таблице', 'Track row order in table')}
                  </div>
                  <p className="mt-1 text-[11px] text-white/50">
                    {tr('Выбор первой и второй строки в колонке «Имя». Жанр отображается тегом.', 'Choose the primary and secondary line in the Name column. Genre is shown as a tag.')}
                  </p>
                  <div className="mt-3 grid grid-cols-2 gap-2">
                    {(
                      [
                        {
                          id: 'artist-top',
                          label: tr('Исполнитель / Название', 'Artist / Title'),
                          hint: tr('Сначала артист, ниже трек и жанр', 'Artist first, title & genre below'),
                        },
                        {
                          id: 'title-top',
                          label: tr('Название / Исполнитель', 'Title / Artist'),
                          hint: tr('Сначала трек, ниже артист и жанр', 'Title first, artist & genre below'),
                        },
                      ] as const
                    ).map((opt) => {
                      const active = trackRowLayout === opt.id
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setTrackRowLayout(opt.id)}
                          className={cn(
                            'flex flex-col items-start gap-0.5 rounded-xl border px-3 py-2.5 text-left transition',
                            active
                              ? 'border-sky-400/50 bg-sky-500/15 text-white ring-1 ring-sky-400/30'
                              : 'border-white/[0.08] bg-black/25 text-white/70 hover:bg-white/[0.05] hover:text-white',
                          )}
                        >
                          <div className="text-xs font-semibold">{opt.label}</div>
                          <div className="text-[10px] text-white/45">{opt.hint}</div>
                        </button>
                      )
                    })}
                  </div>
                  <div className="mt-3 flex items-center justify-between gap-3 border-t border-white/[0.07] pt-3">
                    <div>
                      <div className="text-xs font-medium text-white">
                        {tr('Отображать жанр', 'Show genre')}
                      </div>
                      <div className="text-[10px] text-white/45">
                        {tr('Показывать тег жанра рядом со второй строкой', 'Show genre tag next to the secondary line')}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowTrackGenre(!showTrackGenre)}
                      className={cn(
                        'h-7 shrink-0 rounded-lg border px-2.5 text-xs font-semibold transition',
                        showTrackGenre
                          ? 'border-emerald-400/45 bg-emerald-500/20 text-emerald-200 hover:bg-emerald-500/30'
                          : 'border-white/15 bg-white/[0.06] text-white/70 hover:bg-white/12',
                      )}
                    >
                      {showTrackGenre ? tr('Включено', 'On') : tr('Выключено', 'Off')}
                    </button>
                  </div>
                </div>
              </>
            ) : null}

            {activeTab === 'integration' ? (
              <div className="rounded-xl border border-white/[0.08] bg-black/20 p-4">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <div className="text-xs font-semibold text-white">
                      {tr('Контекстное меню Windows', 'Windows context menu')}
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-white/55">
                      {tr(
                        'Добавляет пункты «Открыть в Setmix» и «Конвертировать в Setmix» для аудиофайлов в проводнике (без прав администратора).',
                        'Adds “Open in Setmix” and “Convert in Setmix” entries for audio files in Windows Explorer (no admin required).',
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
                  <div className="mt-3 rounded-lg border border-red-400/30 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-200">
                    {ctxMenuError}
                  </div>
                ) : null}
              </div>
            ) : null}

            {activeTab === 'data' ? (
              <>
                <div className="rounded-xl border border-white/[0.08] bg-black/20 p-4">
                  <div className="text-xs font-semibold text-white">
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

                <div className="rounded-xl border border-red-500/25 bg-red-500/[0.06] p-4">
                  <div className="text-xs font-semibold text-red-300">
                    {tr('Очистка библиотеки', 'Clear library')}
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
              </>
            ) : null}
          </div>
        </div>

        {/* Нижняя строка: версия и проверка обновлений */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-white/[0.08] bg-[#090d15] px-5 py-2.5">
          <div className="flex items-center gap-2 text-xs text-white/55">
            <span className="font-semibold text-white/80">Setmix</span>
            <span className="rounded-md border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[11px] text-white/75 tabular-nums">
              v{APP_VERSION}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {onOpenSupport ? (
              <button
                type="button"
                onClick={() => {
                  onClose()
                  onOpenSupport()
                }}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-amber-400/25 bg-amber-500/[0.08] px-3 text-xs font-medium text-amber-200/90 transition hover:border-amber-400/45 hover:bg-amber-500/15 hover:text-amber-100"
              >
                <Coffee className="h-3.5 w-3.5" />
                <span>{tr('Угостить кофе', 'Buy me a coffee')}</span>
              </button>
            ) : null}
            {onCheckUpdates ? (
              <button
                type="button"
                onClick={() => {
                  onClose()
                  onCheckUpdates()
                }}
                className={cn(
                  'inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition',
                  hasUpdate
                    ? 'border-emerald-400/50 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
                    : 'border-white/12 bg-white/[0.05] text-white/80 hover:bg-white/10 hover:text-white',
                )}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>
                  {hasUpdate && latestVersion
                    ? tr(`Обновить до v${latestVersion}`, `Update to v${latestVersion}`)
                    : tr('Проверить обновления', 'Check for updates')}
                </span>
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}
