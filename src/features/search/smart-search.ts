import type { Job } from '../app/types'
import type { Playlist, PlaylistFolder, PlaylistTrack } from '../playlists/playlists'

export interface SearchTrackItem {
  key: string
  path: string
  name: string
  artist: string
  title: string
  genre: string
  bpm: number | null
  bpmRaw: string | null
  camelotKey: string | null
  rating: number | null
  durationSeconds: number | null
  playlistIds: string[]
  playlistNames: string[]
  inDraft: boolean
  trackSnapshot: PlaylistTrack
}

export interface SearchGenreItem {
  name: string
  count: number
}

export interface SmartSearchResults {
  playlists: Playlist[]
  folders: PlaylistFolder[]
  genres: SearchGenreItem[]
  tracks: SearchTrackItem[]
}

interface ParsedQuery {
  bpmMin: number | null
  bpmMax: number | null
  keys: string[]
  minRating: number | null
  terms: string[]
}

const EN_LAYOUT = "`qwertyuiop[]asdfghjkl;'zxcvbnm,./"
const RU_LAYOUT = "ёйцукенгшщзхъфывапролджэячсмитьбю."

const EN_TO_RU = new Map<string, string>()
const RU_TO_EN = new Map<string, string>()
for (let i = 0; i < EN_LAYOUT.length; i++) {
  EN_TO_RU.set(EN_LAYOUT[i]!, RU_LAYOUT[i]!)
  RU_TO_EN.set(RU_LAYOUT[i]!, EN_LAYOUT[i]!)
}

export function swapKeyboardLayout(text: string): string {
  let out = ''
  for (const ch of text.toLowerCase()) {
    out += RU_TO_EN.get(ch) ?? EN_TO_RU.get(ch) ?? ch
  }
  return out
}

export function matchesWithLayout(haystack: string, needle: string): boolean {
  const lowHay = haystack.toLowerCase()
  const lowNeed = needle.toLowerCase()
  if (!lowNeed) return true
  if (lowHay.includes(lowNeed)) return true
  const swapped = swapKeyboardLayout(lowNeed)
  return swapped !== lowNeed && lowHay.includes(swapped)
}

export function parseSmartQuery(raw: string): ParsedQuery {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .filter(Boolean)

  let bpmMin: number | null = null
  let bpmMax: number | null = null
  const keys: string[] = []
  let minRating: number | null = null
  const terms: string[] = []

  for (const tok of tokens) {
    const low = tok.toLowerCase()

    // Range: 124-132 or 124..132
    const rangeMatch = /^(\d{2,3})(?:-|\.\.)(\d{2,3})$/.exec(low)
    if (rangeMatch) {
      const a = Number(rangeMatch[1])
      const b = Number(rangeMatch[2])
      if (a >= 40 && a <= 250 && b >= 40 && b <= 250) {
        bpmMin = Math.min(a, b)
        bpmMax = Math.max(a, b)
        continue
      }
    }

    // Single BPM: 128bpm
    const bpmSuffix = /^(\d{2,3})bpm$/.exec(low)
    if (bpmSuffix) {
      const v = Number(bpmSuffix[1])
      if (v >= 40 && v <= 250) {
        bpmMin = v - 2
        bpmMax = v + 2
        continue
      }
    }

    // Bare integer 60..220 → matches BPM ±2 or text
    if (/^\d{2,3}$/.test(low)) {
      const v = Number(low)
      if (v >= 60 && v <= 220) {
        bpmMin = v - 2
        bpmMax = v + 2
        continue
      }
    }

    // Camelot key: 1A..12B (также с русской раскладкой: 8а / 8в → 8A / 8B)
    const keyCandidate = low.replace(/а$/, 'a').replace(/в$/, 'b')
    const keyMatch = /^(1[0-2]|[1-9])([ab])$/.exec(keyCandidate)
    if (keyMatch) {
      keys.push(`${keyMatch[1]}${keyMatch[2].toUpperCase()}`)
      continue
    }

    // Rating: 4* or 5★
    const starMatch = /^([1-5])[*★]$/.exec(low)
    if (starMatch) {
      minRating = Number(starMatch[1])
      continue
    }

    terms.push(low)
  }

  return { bpmMin, bpmMax, keys, minRating, terms }
}

function normPath(p: string) {
  return p.replace(/\\/g, '/').toLowerCase()
}

function parseNum(raw: string | null | undefined): number | null {
  if (!raw) return null
  const n = Number(raw.trim().replace(',', '.'))
  return Number.isFinite(n) && n > 0 ? n : null
}

export function buildSearchIndex(params: {
  playlists: Playlist[]
  folders: PlaylistFolder[]
  draftJobs: Job[]
  currentJobs: Job[]
  genresByPath: Record<string, string>
}): { tracks: SearchTrackItem[]; genres: SearchGenreItem[] } {
  const { playlists, folders, draftJobs, currentJobs, genresByPath } = params
  const byPath = new Map<string, SearchTrackItem>()

  const upsert = (
    t: PlaylistTrack,
    ctx: { playlistId?: string; playlistName?: string; folderName?: string; inDraft?: boolean },
  ) => {
    const key = normPath(t.inputPath)
    const genre = (t.genre ?? genresByPath[t.inputPath] ?? genresByPath[key] ?? '').trim()
    const existing = byPath.get(key)
    if (existing) {
      if (ctx.playlistId && !existing.playlistIds.includes(ctx.playlistId)) {
        existing.playlistIds.push(ctx.playlistId)
        if (ctx.playlistName) existing.playlistNames.push(ctx.playlistName)
      }
      if (ctx.folderName && !existing.playlistNames.includes(ctx.folderName)) {
        existing.playlistNames.push(ctx.folderName)
      }
      if (ctx.inDraft) existing.inDraft = true
      if (!existing.genre && genre) existing.genre = genre
      if (existing.bpm == null && t.analysisBpm) {
        existing.bpm = parseNum(t.analysisBpm)
        existing.bpmRaw = t.analysisBpm
      }
      if (!existing.camelotKey && t.analysisCamelotKey) {
        existing.camelotKey = t.analysisCamelotKey.trim().toUpperCase()
      }
      if (existing.rating == null && t.rating) existing.rating = parseNum(t.rating)
      return
    }
    byPath.set(key, {
      key,
      path: t.inputPath,
      name: t.inputName,
      artist: (t.artist ?? '').trim(),
      title: (t.title ?? '').trim(),
      genre,
      bpm: parseNum(t.analysisBpm),
      bpmRaw: t.analysisBpm ?? null,
      camelotKey: t.analysisCamelotKey ? t.analysisCamelotKey.trim().toUpperCase() : null,
      rating: parseNum(t.rating),
      durationSeconds: t.inputDurationSeconds ?? null,
      playlistIds: ctx.playlistId ? [ctx.playlistId] : [],
      playlistNames: ctx.playlistName ? [ctx.playlistName] : ctx.folderName ? [ctx.folderName] : [],
      inDraft: Boolean(ctx.inDraft),
      trackSnapshot: { ...t, genre: genre || t.genre || null },
    })
  }

  for (const pl of playlists) {
    for (const t of pl.tracks) {
      upsert(t, { playlistId: pl.id, playlistName: pl.name })
    }
  }
  for (const folder of folders) {
    for (const t of folder.tracks ?? []) {
      upsert(t, { folderName: folder.name })
    }
  }
  for (const j of draftJobs) {
    upsert(
      {
        inputPath: j.inputPath,
        inputName: j.inputName,
        inputBytes: j.inputBytes,
        inputDurationSeconds: j.inputDurationSeconds ?? null,
        artist: j.artist ?? null,
        title: j.title ?? null,
        analysisBpm: j.analysisBpm ?? null,
        analysisCamelotKey: j.analysisCamelotKey ?? null,
        rating: j.rating ?? null,
        genre: j.genre ?? null,
      },
      { inDraft: true },
    )
  }
  for (const j of currentJobs) {
    upsert(
      {
        inputPath: j.inputPath,
        inputName: j.inputName,
        inputBytes: j.inputBytes,
        inputDurationSeconds: j.inputDurationSeconds ?? null,
        artist: j.artist ?? null,
        title: j.title ?? null,
        analysisBpm: j.analysisBpm ?? null,
        analysisCamelotKey: j.analysisCamelotKey ?? null,
        rating: j.rating ?? null,
        genre: j.genre ?? null,
      },
      {},
    )
  }

  const tracks = Array.from(byPath.values())
  const genreCounts = new Map<string, { name: string; count: number }>()
  for (const trk of tracks) {
    if (!trk.genre) continue
    const gk = trk.genre.toLowerCase()
    const prev = genreCounts.get(gk)
    if (prev) prev.count += 1
    else genreCounts.set(gk, { name: trk.genre, count: 1 })
  }
  const genres = Array.from(genreCounts.values()).sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ru'),
  )
  return { tracks, genres }
}

export function runSmartSearch(
  rawQuery: string,
  index: { tracks: SearchTrackItem[]; genres: SearchGenreItem[] },
  playlists: Playlist[],
  folders: PlaylistFolder[],
): SmartSearchResults {
  const q = parseSmartQuery(rawQuery)
  const hasFilters = q.bpmMin != null || q.bpmMax != null || q.keys.length > 0 || q.minRating != null
  const hasTerms = q.terms.length > 0

  if (!hasFilters && !hasTerms) {
    return {
      playlists: playlists.slice(0, 6),
      folders: folders.slice(0, 4),
      genres: index.genres.slice(0, 8),
      tracks: index.tracks.slice(0, 8),
    }
  }

  const matchTerms = (haystack: string) => q.terms.every((t) => matchesWithLayout(haystack, t))

  const matchedPlaylists =
    hasFilters
      ? []
      : playlists.filter((p) => matchTerms(p.name.toLowerCase())).slice(0, 8)

  const matchedFolders =
    hasFilters
      ? []
      : folders.filter((f) => matchTerms(f.name.toLowerCase())).slice(0, 6)

  const matchedGenres =
    hasFilters
      ? []
      : index.genres.filter((g) => matchTerms(g.name.toLowerCase())).slice(0, 10)

  const matchedTracks = index.tracks
    .filter((t) => {
      if (q.bpmMin != null && q.bpmMax != null) {
        if (t.bpm == null || t.bpm < q.bpmMin || t.bpm > q.bpmMax) return false
      }
      if (q.keys.length > 0) {
        if (!t.camelotKey || !q.keys.includes(t.camelotKey)) return false
      }
      if (q.minRating != null) {
        if (t.rating == null || t.rating < q.minRating) return false
      }
      if (hasTerms) {
        const hay = [
          t.artist,
          t.title,
          t.name,
          t.genre,
          t.playlistNames.join(' '),
        ]
          .join(' ')
          .toLowerCase()
        if (!matchTerms(hay)) return false
      }
      return true
    })
    .slice(0, 40)

  return {
    playlists: matchedPlaylists,
    folders: matchedFolders,
    genres: matchedGenres,
    tracks: matchedTracks,
  }
}
