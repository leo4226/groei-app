// @vitest-environment jsdom

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useUndoableRemove } from './useUndoableRemove'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('useUndoableRemove', () => {
  let root: Root
  let state: ReturnType<typeof useUndoableRemove>
  function Harness() {
    state = useUndoableRemove()
    return null
  }

  beforeEach(() => {
    vi.useFakeTimers()
    root = createRoot(document.createElement('div'))
    act(() => root.render(createElement(Harness)))
  })
  afterEach(() => {
    act(() => root.unmount())
    vi.useRealTimers()
  })

  it('offers the undo again when putting it back failed', async () => {
    const restore = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined)
    act(() => state.trigger({ label: 'Rose', restore }))

    let failure: unknown
    await act(async () => { await state.undo().catch(error => { failure = error }) })
    expect(failure).toBeInstanceOf(Error)
    expect(state.toast).toEqual({ label: 'Rose' })

    await act(async () => state.undo())
    expect(restore).toHaveBeenCalledTimes(2)
    expect(state.toast).toBeNull()
  })

  it('withdraws the offer after four seconds', () => {
    act(() => state.trigger({ label: 'Rose', restore: vi.fn() }))
    act(() => vi.advanceTimersByTime(4000))
    expect(state.toast).toBeNull()
  })
})
