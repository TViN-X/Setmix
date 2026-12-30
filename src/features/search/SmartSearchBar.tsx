import { useEffect, useMemo, useRef, useState } from 'react'
import { Folder, ListMusic, ListPlus, Music2, Play, Search, Tag, X } from 'lucide-react'
import { cn } from '../../lib/cn'
import { useI18n } from '../../lib/i18n'
import type { Job } from '../app/types'
import type { Playlist, PlaylistFolder } from '../playlists/playlists'
import { buildSearchIndex, runSmartSearch, type SearchTrackItem } from './smart-search'

type Category = 'all' | 'tracks' | 'playlists' | 'genres' | 'folders'

type SmartSearchBarProps = {
  playlists: Playlist[]
  folders: PlaylistFolder[]
  draftJobs: Job[]
  currentJobs: Job[]
  genresByPath: Record<string, string>
  onRequestHydrateGenres?: () => void
  onOpenPlaylist: (playlist: Playlist) => void
  onSelectFolder: (folder: PlaylistFolder) => void
  onOpenTrackInContext: (track: SearchTrackItem) => void
  onPlayTrack: (track: SearchTrackItem) => void
  onAddTrackToDraft: (track: SearchTrackItem) => void
}

export function SmartSearchBar({
  playlists,
  folders,
  draftJobs,
  currentJobs,
  genresByPath,
  onRequestHydrateGenres,
  onOpenPlaylist,
  onSelectFolder,
  onOpenTrackInContext,
  onPlayTrack,
  onAddTrackToDraft,
}: SmartSearchBarProps) {
  const { tr } = useI18n()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<Category>('all')
  const containerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const index = useMemo(
    () => buildSearchIndex({ playlists, folders, draftJobs, currentJobs, genresByPath }),
    [playlists, folders, draftJobs, currentJobs, genresByPath],
  )

  const results = useMemo(
    () => runSmartSearch(query, index, playlists, folders),
    [query, index, playlists, folders],
  )

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setOpen(true)
        onRequestHydrateGenres?.()
        inputRef.current?.focus()
        inputRef.current?.select()
      } else if (e.key === 'Escape' && open) {
        setOpen(false)
        inputRef.current?.blur()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onRequestHydrateGenres])

  useEffect(() => {
    if (!open) return
    const onMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [open])

  const showPlaylists = category === 'all' || category === 'playlists'
  const showFolders = category === 'all' || category === 'folders'
  const showGenres = category === 'all' || category === 'genres'
  const showTracks = category === 'all' || category === 'tracks'

  const totalShown =
    (showPlaylists ? results.playlists.length : 0) +
    (showFolders ? results.folders.length : 0) +
    (showGenres ? results.genres.length : 0) +
    (showTracks ? results.tracks.length : 0)

  const tabs: Array<{ id: Category; label: string }> = [
    { id: 'all', label: tr('Всё', 'All') },
    { id: 'tracks', label: tr('Треки', 'Tracks') },
    { id: 'playlists', label: tr('Сеты', 'Sets') },
    { id: 'genres', label: tr('Жанры', 'Genres') },
    { id: 'folders', label: tr('Папки', 'Folders') },
  ]

  return (
    <div
      ref={containerRef}
      className="relative z-40 w-[min(460px,40vw)]"
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <div
        className={cn(
          'flex h-9 items-center gap-2 rounded-xl border bg-black/35 px-3 backdrop-blur-md transition',
          open
            ? 'border-sky-400/50 bg-[#0b1220]/95 shadow-[0_0_20px_rgba(56,189,248,0.15)]'
            : 'border-white/[0.1] hover:border-white/[0.2]',
        )}
      >
        <Search className="h-3.5 w-3.5 shrink-0 text-white/45" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onFocus={() => {
            setOpen(true)
            onRequestHydrateGenres?.()
          }}
          onChange={(e) => {
            setQuery(e.target.value)
            if (!open) setOpen(true)
          }}
          placeholder={tr('Поиск: трек, сет, жанр, 128-132, 8A, 5*…', 'Search: track, set, genre, 128-132, 8A, 5*…')}
          className="min-w-0 flex-1 bg-transparent text-xs text-white placeholder:text-white/35 focus:outline-none"
        />
        {query ? (
          <button
            type="button"
            onClick={() => {
              setQuery('')
              inputRef.current?.focus()
            }}
            className="grid h-5 w-5 place-items-center rounded text-white/40 hover:bg-white/10 hover:text-white"
            aria-label={tr('Очистить', 'Clear')}
          >
            <X className="h-3 w-3" />
          </button>
        ) : (
          <kbd className="hidden rounded border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-white/35 sm:inline">
            Ctrl+K
          </kbd>
        )}
      </div>

      {open ? (
        <div className="absolute left-0 right-0 top-[calc(100%+6px)] max-h-[68vh] overflow-hidden rounded-xl border border-white/[0.12] bg-[#0a0f1a]/98 shadow-[0_24px_60px_rgba(0,0,0,0.65)] backdrop-blur-xl">
          <div className="flex items-center justify-between gap-2 border-b border-white/[0.08] px-2.5 py-2">
            <div className="flex items-center gap-1">
              {tabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setCategory(tab.id)}
                  className={cn(
                    'rounded-md px-2 py-0.5 text-[11px] font-medium transition',
                    category === tab.id
                      ? 'bg-sky-500/20 text-sky-200'
                      : 'text-white/50 hover:bg-white/[0.06] hover:text-white/85',
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <span className="hidden font-mono text-[10px] text-white/30 lg:inline">
              128-132 · 8A · techno · 5*
            </span>
          </div>

          <div className="max-h-[calc(68vh-44px)] overflow-y-auto p-1.5">
            {totalShown === 0 ? (
              <div className="px-3 py-8 text-center text-xs text-white/40">
                {tr('Ничего не найдено по запросу', 'Nothing found for your query')}
              </div>
            ) : null}

            {showPlaylists && results.playlists.length > 0 ? (
              <div className="mb-2">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-white/35">
                  {tr('Сеты', 'Sets')}
                </div>
                {results.playlists.map((pl) => (
                  <button
                    key={pl.id}
                    type="button"
                    onClick={() => {
                      onOpenPlaylist(pl)
                      setOpen(false)
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-white/85 transition hover:bg-white/[0.07]"
                  >
                    <ListMusic className="h-3.5 w-3.5 shrink-0 text-sky-300" />
                    <span className="min-w-0 flex-1 truncate font-medium">{pl.name}</span>
                    <span className="font-mono text-[10px] text-white/40">{pl.tracks.length}</span>
                  </button>
                ))}
              </div>
            ) : null}

            {showFolders && results.folders.length > 0 ? (
              <div className="mb-2">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-white/35">
                  {tr('Папки', 'Folders')}
                </div>
                {results.folders.map((folder) => (
                  <button
                    key={folder.id}
                    type="button"
                    onClick={() => {
                      onSelectFolder(folder)
                      setOpen(false)
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-white/85 transition hover:bg-white/[0.07]"
                  >
                    <Folder className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                    <span className="min-w-0 flex-1 truncate font-medium">{folder.name}</span>
                  </button>
                ))}
              </div>
            ) : null}

            {showGenres && results.genres.length > 0 ? (
              <div className="mb-2">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-white/35">
                  {tr('Жанры', 'Genres')}
                </div>
                <div className="flex flex-wrap gap-1 px-2 py-1">
                  {results.genres.map((g) => (
                    <button
                      key={g.name}
                      type="button"
                      onClick={() => {
                        setQuery(g.name)
                        setCategory('tracks')
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-indigo-400/25 bg-indigo-500/12 px-2 py-0.5 text-[11px] text-indigo-200 transition hover:bg-indigo-500/25"
                    >
                      <Tag className="h-2.5 w-2.5" />
                      <span>{g.name}</span>
                      <span className="font-mono text-[10px] text-indigo-300/70">{g.count}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {showTracks && results.tracks.length > 0 ? (
              <div>
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-white/35">
                  {tr('Треки', 'Tracks')}
                </div>
                {results.tracks.map((track) => {
                  const title =
                    [track.artist, track.title].filter(Boolean).join(' — ') || track.name
                  const ctxLabel = track.playlistNames[0] ?? (track.inDraft ? tr('Черновик', 'Draft') : '')
                  const allLocations = [
                    ...track.playlistNames,
                    ...(track.inDraft ? [tr('Черновик', 'Draft')] : []),
                  ]
                  const locationTooltip = allLocations.length > 0
                    ? `${tr('Находится в', 'Located in')}: ${allLocations.join(', ')}`
                    : track.path
                  return (
                    <div
                      key={track.key}
                      className="group flex items-center gap-2 rounded-lg px-2 py-1.5 transition hover:bg-white/[0.07]"
                    >
                      <button
                        type="button"
                        title={locationTooltip}
                        onClick={() => {
                          onOpenTrackInContext(track)
                          setOpen(false)
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        <Music2 className="h-3.5 w-3.5 shrink-0 text-teal-300" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-white/90">{title}</div>
                          <div className="flex items-center gap-2 text-[10px] text-white/40">
                            {track.bpmRaw ? <span className="font-mono">{track.bpmRaw} BPM</span> : null}
                            {track.camelotKey ? <span className="font-mono text-sky-300/80">{track.camelotKey}</span> : null}
                            {track.genre ? <span className="truncate text-indigo-300/80">{track.genre}</span> : null}
                            {ctxLabel ? <span className="truncate">• {ctxLabel}</span> : null}
                          </div>
                        </div>
                      </button>
                      <div className="flex shrink-0 items-center gap-0.5 opacity-75 group-hover:opacity-100">
                        <button
                          type="button"
                          onClick={() => onPlayTrack(track)}
                          title={tr('Воспроизвести', 'Play')}
                          className="grid h-6 w-6 place-items-center rounded text-white/70 hover:bg-white/15 hover:text-white"
                        >
                          <Play className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onAddTrackToDraft(track)}
                          title={tr('Добавить в черновик', 'Add to draft')}
                          className="grid h-6 w-6 place-items-center rounded text-white/70 hover:bg-emerald-500/20 hover:text-emerald-300"
                        >
                          <ListPlus className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}
