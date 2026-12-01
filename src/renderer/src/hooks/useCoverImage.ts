import { useEffect, useRef, useState } from 'react'

interface UseCoverImageOptions {
  size?: number
  /** When true, defer loading until the element scrolls into view. */
  lazy?: boolean
  /** Feishu attachment token, used when there is no URL or the URL fails. */
  attachmentToken?: string | null
}

/**
 * Unified cover-image loading: fetch via the main-process image service
 * (which dedupes by URL and persists to disk), expose base64 data URL plus
 * loading/error state. A Feishu attachment token covers locally uploaded
 * images, which have no public URL. Reused by the result card and the detail
 * modal.
 */
export function useCoverImage(
  url: string | null | undefined,
  options: UseCoverImageOptions = {}
): {
  containerRef: React.RefObject<HTMLDivElement | null>
  imageData: string | null
  error: boolean
  loaded: boolean
  onLoad: () => void
  onError: () => void
} {
  const { size = 160, lazy = false, attachmentToken = null } = options
  const [imageData, setImageData] = useState<string | null>(null)
  const [error, setError] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setImageData(null)
    setError(false)
    setLoaded(false)

    if (!url && !attachmentToken) {
      setError(true)
      return
    }

    let cancelled = false
    const load = async () => {
      let data: { base64: string; mimeType: string } | null = null
      if (url) {
        try {
          data = await window.electronAPI.fetchImage(url, size)
        } catch {
          // A dead CDN link may still have a usable Feishu attachment below.
        }
      }
      if (!data && attachmentToken) {
        try {
          data = await window.electronAPI.fetchListingCoverAttachment(attachmentToken)
        } catch {
          // Degrade to the placeholder; never break the whole listing page.
        }
      }
      if (cancelled) return
      if (data) {
        setImageData(`data:${data.mimeType};base64,${data.base64}`)
      } else {
        setError(true)
      }
    }

    if (!lazy) {
      load()
      return () => { cancelled = true }
    }

    const container = containerRef.current
    if (!container || typeof IntersectionObserver === 'undefined') {
      load()
      return () => { cancelled = true }
    }

    const observer = new IntersectionObserver((entries) => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect()
        load()
      }
    }, { rootMargin: '300px' })
    observer.observe(container)

    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [url, attachmentToken, size, lazy])

  return {
    containerRef,
    imageData,
    error,
    loaded,
    onLoad: () => setLoaded(true),
    onError: () => setError(true)
  }
}
