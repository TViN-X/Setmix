import { useEffect, useMemo, useRef, useState } from 'react'
import { getTrackCover } from '../../../lib/tauri-covers'

/** Сколько обложек запрашивается у backend одновременно. */
const COVER_CONCURRENCY = 3

/**
 * Обложки альбомов для набора треков (ключ — путь к файлу).
 * Загружаются лениво, небольшими порциями, один раз на путь; отсутствие
 * обложки тоже запоминается, чтобы не дёргать backend повторно.
 */
export function useTrackCovers(paths: string[], revisions: Record<string, number> = {}): Record<string, string | null> {
  const pathsKey = useMemo(() => Array.from(new Set(paths.filter(Boolean))).sort().join('\n'), [paths])
  const [covers, setCovers] = useState<Record<string, string | null>>({})
  const knownRef = useRef(new Set<string>())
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
    const wanted = new Set(pathsKey ? pathsKey.split('\n') : [])
    wantedRef.current = wanted

    // Забываем пути, которых больше нет в таблице (иначе кеш растёт бесконечно).
    for (const key of Array.from(knownRef.current)) {
      if (!wanted.has(key)) knownRef.current.delete(key)
    }
    for (const key of Array.from(inFlightRef.current)) {
      if (!wanted.has(key)) inFlightRef.current.delete(key)
    }
    queueRef.current = queueRef.current.filter((p) => wanted.has(p))
    const queuedNow = new Set(queueRef.current)

    // После сохранения обложки забываем только этот путь, не сбрасывая чужие загрузки.
    for (const [p, generation] of Object.entries(revisions)) {
      if (seenRevisionsRef.current[p] === generation || !wanted.has(p)) continue
      knownRef.current.delete(p)
    }
    for (const [p, generation] of Object.entries(revisions)) {
      if (wanted.has(p)) seenRevisionsRef.current[p] = generation
    }

    for (const p of wanted) {
      if (knownRef.current.has(p) || inFlightRef.current.has(p) || queuedNow.has(p)) continue
      queueRef.current.push(p)
    }

    function pump() {
      while (activeRef.current < COVER_CONCURRENCY && queueRef.current.length > 0) {
        const p = queueRef.current.shift()!
        if (!wantedRef.current.has(p) || knownRef.current.has(p) || inFlightRef.current.has(p)) continue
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
            if (!wantedRef.current.has(p)) return
            // Отсутствие обложки/ошибку тоже запоминаем, чтобы не зацикливаться.
            knownRef.current.add(p)
            if (mountedRef.current) {
              setCovers((prev) => {
                const next: Record<string, string | null> = {}
                for (const key of wantedRef.current) {
                  if (key in prev) next[key] = prev[key]
                }
                next[p] = cover
                return next
              })
            }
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
    }
    return out
  }, [covers, pathsKey])
}
