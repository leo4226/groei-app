import { useState, useRef, useEffect } from 'react'
import type { RestoreInfo } from './useMapData'

interface UseUndoableRemoveReturn {
  toast: { label: string } | null
  trigger: (info: RestoreInfo) => void
  dismiss: () => void
  undo: () => Promise<void>
}

export function useUndoableRemove(): UseUndoableRemoveReturn {
  const [toast, setToast] = useState<{ label: string } | null>(null)
  const restoreRef = useRef<(() => Promise<void>) | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const dismiss = () => {
    setToast(null)
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  const show = (info: RestoreInfo) => {
    // Clear any pending timer
    if (timerRef.current) {
      clearTimeout(timerRef.current)
    }

    // Store restore function and show toast
    restoreRef.current = info.restore
    setToast({ label: info.label })

    // Start 4-second timer
    timerRef.current = setTimeout(() => {
      dismiss()
    }, 4000)
  }

  const undo = async () => {
    const restore = restoreRef.current
    if (!restore || !toast) return
    dismiss()
    try {
      await restore()
    } catch (error) {
      // Still removed: offer it again, there is no other way to get it back.
      show({ label: toast.label, restore })
      throw error
    }
  }

  // Cleanup timer on unmount
  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
      }
    }
  }, [])

  return {
    toast,
    trigger: show,
    dismiss,
    undo,
  }
}
