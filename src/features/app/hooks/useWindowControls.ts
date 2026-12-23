import { useEffect, useMemo, useRef, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'

/**
 * Управление окном: maximize/minimize/close и перетаскивание
 * за произвольную неинтерактивную область шапки.
 */
export function useWindowControls() {
  const appWindow = useMemo(() => getCurrentWindow(), [])
  const [isWindowMaximized, setIsWindowMaximized] = useState(false)
  const windowDragStartRef = useRef<{ x: number; y: number } | null>(null)

  useEffect(() => {
    let mounted = true
    let unlisten: (() => void) | null = null
    void appWindow.isMaximized().then((maximized) => {
      if (mounted) setIsWindowMaximized(maximized)
    })
    void appWindow
      .onResized(async () => {
        const maximized = await appWindow.isMaximized()
        if (mounted) setIsWindowMaximized(maximized)
      })
      .then((fn) => {
        unlisten = fn
      })
    return () => {
      mounted = false
      if (unlisten) unlisten()
    }
  }, [appWindow])

  useEffect(() => {
    function isInteractiveTarget(target: EventTarget | null) {
      const el = target as HTMLElement | null
      if (!el) return false
      return Boolean(
        el.closest(
          'button, input, select, textarea, option, a, canvas, [role="button"], [role="slider"], [contenteditable="true"], .no-window-drag, [data-no-window-drag]',
        ),
      )
    }

    function onMouseDown(e: MouseEvent) {
      if (e.button !== 0) return
      const el = e.target as HTMLElement | null
      // Перетаскивать окно можно только за верхнюю шапку с data-window-drag-region
      if (!el?.closest('[data-window-drag-region]')) return
      if (isInteractiveTarget(e.target)) return
      windowDragStartRef.current = { x: e.clientX, y: e.clientY }
    }

    function onMouseMove(e: MouseEvent) {
      const start = windowDragStartRef.current
      if (!start) return
      if ((e.buttons & 1) !== 1) {
        windowDragStartRef.current = null
        return
      }
      const dx = Math.abs(e.clientX - start.x)
      const dy = Math.abs(e.clientY - start.y)
      if (dx + dy < 3) return
      windowDragStartRef.current = null
      void appWindow.startDragging()
    }

    function resetDrag() {
      windowDragStartRef.current = null
    }

    window.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('mousemove', onMouseMove, true)
    window.addEventListener('mouseup', resetDrag, true)
    window.addEventListener('mouseleave', resetDrag, true)

    return () => {
      window.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('mousemove', onMouseMove, true)
      window.removeEventListener('mouseup', resetDrag, true)
      window.removeEventListener('mouseleave', resetDrag, true)
    }
  }, [appWindow])

  async function onMinimizeWindow() {
    await appWindow.minimize()
  }

  async function onToggleMaximizeWindow() {
    await appWindow.toggleMaximize()
    setIsWindowMaximized(await appWindow.isMaximized())
  }

  async function onCloseWindow() {
    await appWindow.close()
  }

  return {
    isWindowMaximized,
    onMinimizeWindow,
    onToggleMaximizeWindow,
    onCloseWindow,
  }
}
