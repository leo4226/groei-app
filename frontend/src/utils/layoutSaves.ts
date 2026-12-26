import * as client from '../api/client'
import type { CanvasData } from '../types'

/**
 * Everything the layout editor saves goes through one queue, so writes arrive
 * in the order they were made, and pages that show the layout can wait for it:
 * the editor may still be saving when the map opens.
 */
let queue: Promise<unknown> = Promise.resolve()

/** Work that could not be saved after the editor was closed. Kept until the
 *  editor opens this map again; gone when the app itself is closed. */
const unsaved = new Map<number, CanvasData>()

/** A save without an answer by then counts as failed, so the ones behind it go on. */
const MAX_SAVE_MS = 20_000

function withLimit<T>(save: (late: AbortSignal) => Promise<T>): Promise<T> {
  const late = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      late.abort()
      reject(new Error('Layout save got no answer'))
    }, MAX_SAVE_MS)
  })
  return Promise.race([save(late.signal), limit]).finally(() => clearTimeout(timer))
}

/** A save made of several requests must stop once `late` is aborted: newer
 *  saves have started by then, and its next request would undo them. */
export function queueLayoutSave<T>(save: (late: AbortSignal) => Promise<T>): Promise<T> {
  const result = queue.then(() => withLimit(save))
  queue = result.catch(() => undefined)
  return result
}

export function saveLayout(mapId: number, data: CanvasData): Promise<unknown> {
  return queueLayoutSave(() => client.maps.update(mapId, { canvas_data: JSON.stringify(data) }))
}

/** Save while the editor is closing: nobody is left to press "try again". */
export function saveLayoutOnLeave(mapId: number, data: CanvasData): void {
  unsaved.set(mapId, data)
  saveLayout(mapId, data).then(
    () => { if (unsaved.get(mapId) === data) unsaved.delete(mapId) },
    (error) => console.error('Layout save on leaving failed:', error),
  )
}

export function takeUnsavedLayout(mapId: number): CanvasData | null {
  const data = unsaved.get(mapId) ?? null
  unsaved.delete(mapId)
  return data
}

/** Settles once every save so far is done, whatever its outcome. A connection
 *  that hangs must not keep the map closed, so it waits a few seconds at most. */
export async function layoutSavesSettled(maxWaitMs = 5000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([queue, new Promise((resolve) => { timer = setTimeout(resolve, maxWaitMs) })])
  clearTimeout(timer)
}
