import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'

export type AppTheme = 'system' | 'dark' | 'light'
export type ResolvedTheme = 'dark' | 'light'
export type WaveformTheme = 'rgb' | 'mono'

const APP_THEME_KEY = 'setmix:app-theme:v1'
const WAVEFORM_THEME_KEY = 'setmix:waveform-theme:v1'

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
}

const AppearanceContext = createContext<AppearanceContextValue>({
  appTheme: 'system',
  resolvedTheme: 'dark',
  setAppTheme: () => {},
  waveformTheme: 'rgb',
  setWaveformTheme: () => {},
})

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [appTheme, setAppThemeState] = useState<AppTheme>(() => readInitialAppTheme())
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(() => getSystemTheme())
  const [waveformTheme, setWaveformThemeState] = useState<WaveformTheme>(() => readInitialWaveformTheme())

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

  const value = useMemo(
    () => ({ appTheme, resolvedTheme, setAppTheme, waveformTheme, setWaveformTheme }),
    [appTheme, resolvedTheme, setAppTheme, waveformTheme, setWaveformTheme],
  )

  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>
}

export function useAppearance() {
  return useContext(AppearanceContext)
}
