import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'

export type AppTheme = 'system' | 'dark' | 'light'
export type ResolvedTheme = 'dark' | 'light'
export type WaveformTheme = 'rgb' | 'mono'
export type TrackRowLayout = 'artist-top' | 'title-top'

const APP_THEME_KEY = 'setmix:app-theme:v1'
const WAVEFORM_THEME_KEY = 'setmix:waveform-theme:v1'
const TRACK_ROW_LAYOUT_KEY = 'setmix:track-row-layout:v1'
const SHOW_TRACK_GENRE_KEY = 'setmix:show-track-genre:v1'

function readInitialAppTheme(): AppTheme {
  try {
    const raw = window.localStorage.getItem(APP_THEME_KEY)
    if (raw === 'system' || raw === 'dark' || raw === 'light') return raw
  } catch {
    /* ignore */
  }
  return 'system'
}

function readInitialWaveformTheme(): WaveformTheme {
  try {
    const raw = window.localStorage.getItem(WAVEFORM_THEME_KEY)
    if (raw === 'rgb' || raw === 'mono') return raw
  } catch {
    /* ignore */
  }
  return 'rgb'
}

function readInitialTrackRowLayout(): TrackRowLayout {
  try {
    const raw = window.localStorage.getItem(TRACK_ROW_LAYOUT_KEY)
    if (raw === 'artist-top' || raw === 'title-top') return raw
  } catch {
    /* ignore */
  }
  return 'artist-top'
}

function readInitialShowTrackGenre(): boolean {
  try {
    const raw = window.localStorage.getItem(SHOW_TRACK_GENRE_KEY)
    if (raw === '0') return false
    if (raw === '1') return true
  } catch {
    /* ignore */
  }
  return true
}

function getSystemTheme(): ResolvedTheme {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  } catch {
    return 'dark'
  }
}

interface AppearanceContextValue {
  appTheme: AppTheme
  resolvedTheme: ResolvedTheme
  setAppTheme: (next: AppTheme) => void
  waveformTheme: WaveformTheme
  setWaveformTheme: (next: WaveformTheme) => void
  trackRowLayout: TrackRowLayout
  setTrackRowLayout: (next: TrackRowLayout) => void
  showTrackGenre: boolean
  setShowTrackGenre: (next: boolean) => void
}

const AppearanceContext = createContext<AppearanceContextValue>({
  appTheme: 'system',
  resolvedTheme: 'dark',
  setAppTheme: () => {},
  waveformTheme: 'rgb',
  setWaveformTheme: () => {},
  trackRowLayout: 'artist-top',
  setTrackRowLayout: () => {},
  showTrackGenre: true,
  setShowTrackGenre: () => {},
})

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [appTheme, setAppThemeState] = useState<AppTheme>(() => readInitialAppTheme())
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(() => getSystemTheme())
  const [waveformTheme, setWaveformThemeState] = useState<WaveformTheme>(() => readInitialWaveformTheme())
  const [trackRowLayout, setTrackRowLayoutState] = useState<TrackRowLayout>(() => readInitialTrackRowLayout())
  const [showTrackGenre, setShowTrackGenreState] = useState<boolean>(() => readInitialShowTrackGenre())

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (e: MediaQueryListEvent) => {
      setSystemTheme(e.matches ? 'dark' : 'light')
    }
    setSystemTheme(mq.matches ? 'dark' : 'light')
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  const resolvedTheme: ResolvedTheme = appTheme === 'system' ? systemTheme : appTheme

  useEffect(() => {
    const root = document.documentElement
    root.dataset.theme = resolvedTheme
    root.classList.toggle('dark', resolvedTheme === 'dark')
  }, [resolvedTheme])

  const setAppTheme = useCallback((next: AppTheme) => {
    setAppThemeState(next)
    try {
      window.localStorage.setItem(APP_THEME_KEY, next)
    } catch {
      /* ignore */
    }
  }, [])

  const setWaveformTheme = useCallback((next: WaveformTheme) => {
    setWaveformThemeState(next)
    try {
      window.localStorage.setItem(WAVEFORM_THEME_KEY, next)
    } catch {
      /* ignore */
    }
  }, [])

  const setTrackRowLayout = useCallback((next: TrackRowLayout) => {
    setTrackRowLayoutState(next)
    try {
      window.localStorage.setItem(TRACK_ROW_LAYOUT_KEY, next)
    } catch {
      /* ignore */
    }
  }, [])

  const setShowTrackGenre = useCallback((next: boolean) => {
    setShowTrackGenreState(next)
    try {
      window.localStorage.setItem(SHOW_TRACK_GENRE_KEY, next ? '1' : '0')
    } catch {
      /* ignore */
    }
  }, [])

  const value = useMemo(
    () => ({
      appTheme,
      resolvedTheme,
      setAppTheme,
      waveformTheme,
      setWaveformTheme,
      trackRowLayout,
      setTrackRowLayout,
      showTrackGenre,
      setShowTrackGenre,
    }),
    [appTheme, resolvedTheme, setAppTheme, waveformTheme, setWaveformTheme, trackRowLayout, setTrackRowLayout, showTrackGenre, setShowTrackGenre],
  )

  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>
}

export function useAppearance() {
  return useContext(AppearanceContext)
}
