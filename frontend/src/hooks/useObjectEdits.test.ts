// @vitest-environment jsdom

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { MapObject } from '../types'
import { useObjectEdits } from './useObjectEdits'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const api = vi.hoisted(() => ({ setPosition: vi.fn(), update: vi.fn(), archive: vi.fn() }))
vi.mock('../api/client', () => ({ objects: api }))

let edits: ReturnType<typeof useObjectEdits>
let root: Root
const onFailed = vi.fn()

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  root = createRoot(document.createElement('div'))
  act(() => root.render(createElement(() => { edits = useObjectEdits(3, onFailed); return null })))
  act(() => edits.showSaved([
    { id: 7, map_id: 3, map_x: 0, map_y: 0, rotation: 0 } as MapObject,
    { id: 8, map_id: 4 } as MapObject,
  ]))
})
afterEach(() => { act(() => root.unmount()); vi.useRealTimers() })

it('follows a drag at once and saves only where it ends', async () => {
  for (let x = 1; x <= 30; x++) act(() => edits.change(7, { map_x: x, map_y: 5 }))
  expect(edits.objects).toEqual([expect.objectContaining({ id: 7, map_x: 30, map_y: 5 })])
  expect(api.setPosition).not.toHaveBeenCalled()
  await act(async () => { await vi.advanceTimersByTimeAsync(500) })
  expect(api.setPosition.mock.calls).toEqual([[7, { map_x: 30, map_y: 5 }]])
  expect(api.update).not.toHaveBeenCalled()
})

it('goes back to what is stored when saving fails, and says so', async () => {
  api.update.mockRejectedValue(new Error('offline'))
  act(() => edits.change(7, { rotation: 90 }))
  await act(async () => { edits.flush(); await vi.advanceTimersByTimeAsync(0) })
  expect(edits.objects[0].rotation).toBe(0)
  expect(onFailed).toHaveBeenCalledOnce()
})
