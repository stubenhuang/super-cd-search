import { useEffect, useState } from 'react'
import type { RefObject } from 'react'
import { isValidResolution, type ImageResolution } from '../../../shared/image-resolution'
import { measureLocalImageResolution } from '../localImageResolution'

const CACHE_LIMIT = 300

/** One in-flight / completed size read per source, shared across dialog reopens. */
const coverResolutions = new Map<string, Promise<ImageResolution | null>>()
const localResolutions = new Map<string, Promise<ImageResolution | null>>()

function remember<K, V>(cache: Map<K, V>, key: K, value: V): V {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  return value
}

export interface ResolutionState {
  resolution: ImageResolution | null
  checking: boolean
}

/**
 * Lazily read one candidate cover's size when its thumbnail scrolls into view.
 * `containerRef` is shared with `useCoverImage` so both loads trigger on the
 * same element (the image area is a small scroll container).
 */
export function useCoverResolution(url: string, containerRef: RefObject<HTMLElement | null>): ResolutionState {
  const [resolution, setResolution] = useState<ImageResolution | null>(null)
  const [checking, setChecking] = useState(true)

  useEffect(() => {
    let cancelled = false
    setResolution(null)
    setChecking(true)
    const load = async () => {
      let promise = coverResolutions.get(url)
      if (!promise) {
        promise = window.electronAPI.getImageResolution(url)
          .then(result => (result && isValidResolution(result) ? result : null))
          .catch(() => null)
        remember(coverResolutions, url, promise)
      }
      const result = await promise
      if (!cancelled) {
        setResolution(result)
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

  return { resolution, checking }
}

/** Browser-decoded size for the current local-image draft (no IPC). */
export function useLocalResolution(dataUrl: string | null | undefined): ResolutionState {
  const [resolution, setResolution] = useState<ImageResolution | null>(null)
  const [checking, setChecking] = useState(true)

  useEffect(() => {
    let cancelled = false
    setResolution(null)
    setChecking(!!dataUrl)
    if (!dataUrl) return () => { cancelled = true }

    let promise = localResolutions.get(dataUrl)
    if (!promise) {
      promise = measureLocalImageResolution(dataUrl)
      remember(localResolutions, dataUrl, promise)
    }
    void promise.then(result => {
      if (!cancelled) {
        setResolution(result)
        setChecking(false)
      }
    })
    return () => { cancelled = true }
  }, [dataUrl])

  return { resolution, checking }
}
