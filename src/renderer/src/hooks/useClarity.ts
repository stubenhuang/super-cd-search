import { useEffect, useState } from 'react'
import type { RefObject } from 'react'
import type { CoverClarity } from '../../../shared/image-clarity'
import { measureLocalImageClarity } from '../localImageClarity'

const CACHE_LIMIT = 300

/** One in-flight / completed IPC verdict per URL, shared across dialog reopens. */
const coverClarity = new Map<string, Promise<CoverClarity | null>>()
const localClarity = new Map<string, Promise<CoverClarity>>()

function remember<K, V>(cache: Map<K, V>, key: K, value: V): V {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  return value
}

function clarityFor(url: string): Promise<CoverClarity | null> {
  const existing = coverClarity.get(url)
  if (existing) return existing
  const promise = window.electronAPI.getImageClarity(url).catch(() => null)
  return remember(coverClarity, url, promise)
}

export interface ClarityState {
  clarity: CoverClarity | null
  checking: boolean
}

/**
 * Lazily inspect one candidate cover when its thumbnail scrolls into view.
 * `containerRef` is shared with `useCoverImage` so both loads trigger on the
 * same element (the image area is a small scroll container).
 */
export function useCoverClarity(url: string, containerRef: RefObject<HTMLElement | null>): ClarityState {
  const [clarity, setClarity] = useState<CoverClarity | null>(null)
  const [checking, setChecking] = useState(true)

  useEffect(() => {
    let cancelled = false
    setClarity(null)
    setChecking(true)
    const load = async () => {
      const result = await clarityFor(url)
      if (!cancelled) {
        setClarity(result)
        setChecking(false)
      }
    }

    const container = containerRef.current
    if (!container || typeof IntersectionObserver === 'undefined') {
      void load()
      return () => { cancelled = true }
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect()
        void load()
      }
    }, { rootMargin: '200px' })
    observer.observe(container)
    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [url, containerRef])

  return { clarity, checking }
}

/** Canvas-only verdict for the current local-image draft (no IPC). */
export function useLocalClarity(dataUrl: string | null | undefined): ClarityState {
  const [clarity, setClarity] = useState<CoverClarity | null>(null)
  const [checking, setChecking] = useState(true)

  useEffect(() => {
    let cancelled = false
    setClarity(null)
    setChecking(!!dataUrl)
    if (!dataUrl) return () => { cancelled = true }

    let promise = localClarity.get(dataUrl)
    if (!promise) {
      promise = measureLocalImageClarity(dataUrl)
      remember(localClarity, dataUrl, promise)
    }
    void promise.then(result => {
      if (!cancelled) {
        setClarity(result)
        setChecking(false)
      }
    })
    return () => { cancelled = true }
  }, [dataUrl])

  return { clarity, checking }
}
