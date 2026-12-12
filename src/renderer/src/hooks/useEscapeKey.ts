import { useEffect } from 'react'

/**
 * Escape is the keyboard equivalent of a dialog's close button: overlay clicks
 * are intentionally ignored. Only registered while the dialog is open.
 */
export function useEscapeKey(enabled: boolean, onClose: () => void): void {
  useEffect(() => {
    if (!enabled) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [enabled, onClose])
}
