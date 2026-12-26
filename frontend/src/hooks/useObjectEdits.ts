import { useCallback, useEffect, useRef, useState } from 'react'
import * as client from '../api/client'
import type { MapObject } from '../types'
import { queueLayoutSave } from '../utils/layoutSaves'

type ObjectChange = Partial<Pick<MapObject, 'map_x' | 'map_y' | 'rotation' | 'width_cm' | 'depth_cm' | 'diameter_cm'>>

const SAVE_DELAY_MS = 400

/**
 * Pots and furniture in the layout editor. A drag or a slider changes one many
 * times a second: the screen follows at once, the server gets the end result.
 */
export function useObjectEdits(mapId: number | null, onFailed: () => void) {
  const [objects, setObjects] = useState<MapObject[]>([])
  const saved = useRef(new Map<number, MapObject>())
  const waiting = useRef(new Map<number, { change: ObjectChange; timer: ReturnType<typeof setTimeout> }>())
  const reportFailure = useRef(onFailed)
  useEffect(() => { reportFailure.current = onFailed })

  const showSaved = useCallback((all: MapObject[]) => {
    const here = all.filter((object) => object.map_id === mapId)
    saved.current = new Map(here.map((object) => [object.id, object]))
    setObjects(here.map((object) => ({ ...object, ...waiting.current.get(object.id)?.change })))
  }, [mapId])

  const save = useCallback((objectId: number) => {
    const entry = waiting.current.get(objectId)
    if (!entry) return
    clearTimeout(entry.timer)
    waiting.current.delete(objectId)
    const { map_x, map_y, ...rest } = entry.change
    queueLayoutSave(async (late) => {
      if (map_x != null && map_y != null) await client.objects.setPosition(objectId, { map_x, map_y })
      late.throwIfAborted()
      if (Object.keys(rest).length > 0) await client.objects.update(objectId, rest)
    }).then(() => {
      const before = saved.current.get(objectId)
      if (before) saved.current.set(objectId, { ...before, ...entry.change })
    }, (error) => {
      console.error('Object was not saved:', error)
      const before = saved.current.get(objectId)
      if (before) {
        const newer = waiting.current.get(objectId)?.change
        setObjects((prev) => prev.map((object) => (object.id === objectId ? { ...before, ...newer } : object)))
      }
      reportFailure.current()
    })
  }, [])

  const change = useCallback((objectId: number, part: ObjectChange) => {
    setObjects((prev) => prev.map((object) => (object.id === objectId ? { ...object, ...part } : object)))
    const entry = waiting.current.get(objectId)
    if (entry) clearTimeout(entry.timer)
    waiting.current.set(objectId, {
      change: { ...entry?.change, ...part },
      timer: setTimeout(() => save(objectId), SAVE_DELAY_MS),
    })
  }, [save])

  const flush = useCallback(() => {
    for (const objectId of [...waiting.current.keys()]) save(objectId)
  }, [save])

  const remove = useCallback(async (objectId: number) => {
    const entry = waiting.current.get(objectId)
    if (entry) clearTimeout(entry.timer)
    waiting.current.delete(objectId)
    try {
      await queueLayoutSave(() => client.objects.archive(objectId))
    } catch (error) {
      // It stays, so the change made just before still has to be saved.
      if (entry) change(objectId, { ...entry.change, ...waiting.current.get(objectId)?.change })
      throw error
    }
    saved.current.delete(objectId)
    setObjects((prev) => prev.filter((object) => object.id !== objectId))
  }, [change])

  return { objects, showSaved, change, flush, remove }
}
