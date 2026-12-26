// @vitest-environment jsdom

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useEditorState } from './useEditorState'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let editor: ReturnType<typeof useEditorState>
let root: Root
const zone = (id: string, x: number) => ({ id, type: 'room' as const, shape: 'rect' as const, x, y: 0, width: 50, height: 50, label: '' })

beforeEach(() => {
  vi.useFakeTimers()
  root = createRoot(document.createElement('div'))
  act(() => root.render(createElement(() => { editor = useEditorState(); return null })))
  act(() => editor.loadCanvasData({
    zones: [zone('house', 0), zone('room', 10)],
    shadowCasters: [{ id: 'tree', label: '', type: 'circle', cx: 0, cy: 0, radius: 10, heightCm: 500, opacity: 1 }],
    scale_px_per_m: 46, canvas_w: 680, canvas_h: 680,
  }))
})
afterEach(() => { act(() => root.unmount()); vi.useRealTimers() })

const treeX = () => (editor.shadowCasters[0] as { cx: number }).cx
function drag(steps: (step: number) => void) {
  act(() => editor.beginGesture())
  for (let step = 1; step <= 100; step++) { vi.advanceTimersByTime(20); act(() => steps(step)) }
  act(() => editor.endGesture())
}

it('undoes a whole drag in one step, also when it moves several things', () => {
  drag((step) => { editor.updateZone('house', { x: step }); editor.updateZone('room', { x: 10 + step }) })
  drag((step) => editor.updateShadowCaster('tree', { cx: step }))
  act(() => editor.undo())
  expect(treeX()).toBe(0)
  expect(editor.zones.map((z) => z.x)).toEqual([100, 110])
  act(() => editor.undo())
  expect(editor.zones.map((z) => z.x)).toEqual([0, 10])
  expect(editor.canUndo).toBe(false)
})

it('keeps separate edits in the side panel apart', () => {
  act(() => editor.updateShadowCaster('tree', { heightCm: 510 }))
  act(() => editor.updateShadowCaster('tree', { heightCm: 520 }))
  vi.advanceTimersByTime(2000)
  act(() => editor.updateShadowCaster('tree', { heightCm: 900 }))
  act(() => editor.updateZone('room', { x: 40 }))
  const heights = []
  while (editor.canUndo) { act(() => editor.undo()); heights.push(editor.shadowCasters[0].heightCm) }
  expect(heights).toEqual([900, 520, 500])
})
