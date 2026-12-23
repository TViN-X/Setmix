import { useEffect, useMemo, useRef, useState } from 'react'
import { getTrackCover } from '../../../lib/tauri-covers'

/** Сколько обложек запрашивается у backend одновременно. */
const COVER_CONCURRENCY = 10

/** Глобальный кэш обложек на время сессии (мгновенный показ при переключении сетов/папок). */
const coverSessionCache = new Map<string, string | null>()

/**
 * Обложки альбомов для набора треков (ключ — путь к файлу).
 * Загружаются параллельно, с кэшем на сессию; отсутствие обложки тоже
 * запоминается, чтобы не дёргать backend повторно.
 */
export function useTrackCovers(paths: string[], revisions: Record<string, number> = {}): Record<string, string | null> {
  const pathsKey = useMemo(() => Array.from(new Set(paths.filter(Boolean))).sort().join('\n'), [paths])
  const [covers, setCovers] = useState<Record<string, string | null>>({})
  const inFlightRef = useRef(new Set<string>())
  const queueRef = useRef<string[]>([])
  const activeRef = useRef(0)
  const wantedRef = useRef(new Set<string>())
  const seenRevisionsRef = useRef<Record<string, number>>({})
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const wantedList = pathsKey ? pathsKey.split('\n') : []
    const wanted = new Set(wantedList)
    wantedRef.current = wanted

    // После сохранения обложки сбрасываем кэш только для этого пути.
    for (const [p, generation] of Object.entries(revisions)) {
      if (seenRevisionsRef.current[p] === generation) continue
      seenRevisionsRef.current[p] = generation
      coverSessionCache.delete(p)
    }

    // Мгновенно подставляем уже закэшированные обложки.
    const immediate: Record<string, string | null> = {}
    let hasImmediate = false
    for (const p of wantedList) {
      if (coverSessionCache.has(p)) {
        immediate[p] = coverSessionCache.get(p) ?? null
        hasImmediate = true
      }
    }
    if (hasImmediate) {
      setCovers((prev) => {
        let changed = false
        for (const [k, v] of Object.entries(immediate)) {
          if (prev[k] !== v) {
            changed = true
            break
          }
        }
        return changed ? { ...prev, ...immediate } : prev
      })
    }

    queueRef.current = queueRef.current.filter((p) => wanted.has(p))
    const queuedNow = new Set(queueRef.current)

    for (const p of wantedList) {
      if (coverSessionCache.has(p) || inFlightRef.current.has(p) || queuedNow.has(p)) continue
      queueRef.current.push(p)
    }

    let pendingBatch: Record<string, string | null> = {}
    let flushScheduled = false

    const flush = () => {
      flushScheduled = false
      if (!mountedRef.current) return
      const keys = Object.keys(pendingBatch)
      if (keys.length === 0) return
      const batch = pendingBatch
      pendingBatch = {}
      setCovers((prev) => ({ ...prev, ...batch }))
    }

    const scheduleFlush = () => {
      if (flushScheduled) return
      flushScheduled = true
      queueMicrotask(flush)
    }

    function pump() {
      while (activeRef.current < COVER_CONCURRENCY && queueRef.current.length > 0) {
        const p = queueRef.current.shift()!
        if (!wantedRef.current.has(p) || coverSessionCache.has(p) || inFlightRef.current.has(p)) continue
        inFlightRef.current.add(p)
        activeRef.current += 1
        void getTrackCover(p)
          .then((cover) => cover ?? null)
          .catch((err) => {
            console.warn('[covers] не удалось получить обложку', p, err)
            return null
          })
          .then((cover) => {
            inFlightRef.current.delete(p)
            coverSessionCache.set(p, cover)
            if (!wantedRef.current.has(p)) return
            pendingBatch[p] = cover
            scheduleFlush()
          })
          .finally(() => {
            activeRef.current -= 1
            pump()
          })
      }
    }

    pump()
  }, [pathsKey, revisions])

  return useMemo(() => {
    const out: Record<string, string | null> = {}
    for (const p of pathsKey ? pathsKey.split('\n') : []) {
      if (p in covers) out[p] = covers[p]
      else if (coverSessionCache.has(p)) out[p] = coverSessionCache.get(p) ?? null
    }
    return out
  }, [covers, pathsKey])
}
