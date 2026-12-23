import { useEffect, useMemo, useRef, useState } from 'react'
import { decodeWaveform, getTrackAnalysis } from '../../../lib/tauri-track-analysis'

/**
 * Мини-волны для таблицы: читает УЖЕ сохранённый анализ трека
 * (`track_analysis/<sha256(path)>.json`) и декодирует его base64-волну.
 * Ничего не анализирует и не декодирует аудио — только кэш.
 *
 * `revisions[path]` — номер ревизии: когда трек проанализирован заново
 * (в таблице или в редакторе), ревизия увеличивается и волна перечитывается.
 */
export function useTrackWaves(
  paths: string[],
  revisions: Record<string, number> = {},
): Record<string, Uint8Array | null> {
  const pathsKey = useMemo(() => Array.from(new Set(paths.filter(Boolean))).sort().join('\n'), [paths])
  const [waves, setWaves] = useState<Record<string, Uint8Array | null>>({})
  /** Какую ревизию каждого пути уже обработали. */
  const knownRef = useRef(new Map<string, number>())

  const revKey = useMemo(
    () =>
      Object.entries(revisions)
        .filter(([p]) => pathsKey.split('\n').includes(p))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([p, r]) => `${p}=${r}`)
        .join('\n'),
    [revisions, pathsKey],
  )

  useEffect(() => {
    const wanted = new Set(pathsKey ? pathsKey.split('\n') : [])
    const wantedRevisions = new Map<string, number>()
    for (const line of revKey ? revKey.split('\n') : []) {
      const at = line.lastIndexOf('=')
      if (at < 0) continue
      wantedRevisions.set(line.slice(0, at), Number(line.slice(at + 1)) || 0)
    }
    // Забываем пути, ушедшие из таблицы.
    for (const p of Array.from(knownRef.current.keys())) {
      if (!wanted.has(p)) knownRef.current.delete(p)
    }
    const todo = Array.from(wanted).filter(
      (p) => knownRef.current.get(p) !== (wantedRevisions.get(p) ?? 0),
    )
    if (todo.length === 0) return
    let stopped = false
    void (async () => {
      for (const p of todo) {
        if (stopped) return
        const rev = wantedRevisions.get(p) ?? 0
        let bins: Uint8Array | null = null
        try {
          const a = await getTrackAnalysis(p)
          if (a) bins = decodeWaveform(a)
        } catch {
          bins = null
        }
        if (stopped) return
        knownRef.current.set(p, rev)
        setWaves((prev) => ({ ...prev, [p]: bins }))
      }
    })()
    return () => {
      stopped = true
    }
  }, [pathsKey, revKey])

  return waves
}
