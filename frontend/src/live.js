import { useEffect, useRef } from 'react'

// Keeps a screen up to date without a page refresh, by polling:
//  - every `intervalMs` while the tab is visible (paused in background tabs),
//  - immediately when the user comes back to the tab or window.
// Never runs two refreshes at once. `refresh` may return a promise.
export const LIST_REFRESH_MS = 15_000
export const DETAIL_REFRESH_MS = 10_000

export function useLiveRefresh(refresh, { intervalMs, enabled = true }) {
  const latest = useRef(refresh)
  useEffect(() => { latest.current = refresh })

  useEffect(() => {
    if (!enabled) return undefined
    let running = false
    const tick = async () => {
      if (running || document.visibilityState !== 'visible') return
      running = true
      try { await latest.current() } catch { /* background refresh: keep showing what we have */ } finally { running = false }
    }
    const timer = setInterval(tick, intervalMs)
    const onVisible = () => { if (document.visibilityState === 'visible') tick() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [enabled, intervalMs])
}
