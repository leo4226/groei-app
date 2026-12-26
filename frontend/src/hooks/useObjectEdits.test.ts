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

it('still saves the last change when deleting right after it fails', async () => {
  api.archive.mockRejectedValue(new Error('offline'))
  act(() => edits.change(7, { rotation: 90 }))
  await act(async () => { await edits.remove(7).catch(() => {}) })
  await act(async () => { await vi.advanceTimersByTimeAsync(500) })
  expect(api.update).toHaveBeenCalledWith(7, { rotation: 90 })
  expect(edits.objects[0].rotation).toBe(90)
})

it('goes on with later saves when one never gets an answer', async () => {
  api.update.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(undefined)
  act(() => edits.change(7, { rotation: 10 }))
  await act(async () => { edits.flush(); await vi.advanceTimersByTimeAsync(0) })
  act(() => edits.change(7, { rotation: 20 }))
  await act(async () => { edits.flush(); await vi.advanceTimersByTimeAsync(0) })
  expect(api.update).toHaveBeenCalledTimes(1)
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
  expect(api.update).toHaveBeenLastCalledWith(7, { rotation: 20 })
  expect(onFailed).toHaveBeenCalledOnce()
})

it('does not finish an old save over a newer one once the old one was too slow', async () => {
  let answer = () => {}
  api.setPosition.mockReturnValueOnce(new Promise<void>((resolve) => { answer = resolve }))
  api.update.mockResolvedValue(undefined)
  act(() => edits.change(7, { map_x: 1, map_y: 1, rotation: 10 }))
  await act(async () => { edits.flush(); await vi.advanceTimersByTimeAsync(20_000) })
  act(() => edits.change(7, { rotation: 20 }))
  await act(async () => { edits.flush(); await vi.advanceTimersByTimeAsync(0) })
  await act(async () => { answer(); await vi.advanceTimersByTimeAsync(0) })
  expect(api.update.mock.calls).toEqual([[7, { rotation: 20 }]])
})
