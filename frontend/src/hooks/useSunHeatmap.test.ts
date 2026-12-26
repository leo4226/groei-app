// @vitest-environment jsdom

import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import type { HeatmapCell } from '../utils/heatmapCalc'
import type { LightEngine } from '../utils/lightEngine'
import { useSunHeatmap } from './useSunHeatmap'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('ignores a month that is ready only after another one was chosen, or the view was closed', async () => {
  const ready = new Map<number, (cells: HeatmapCell[]) => void>()
  const engine = {
    computeHeatmap: (month: number) => new Promise<HeatmapCell[]>((resolve) => ready.set(month, resolve)),
  } as unknown as LightEngine
  const cellsOf = (month: number) => [{ sunHours: month }] as HeatmapCell[]
  let shown: ReturnType<typeof useSunHeatmap>
  const Probe = ({ month, active }: { month: number; active: boolean }) => {
    shown = useSunHeatmap(month, active, engine)
    return null
  }
  const root = createRoot(document.createElement('div'))
  const render = (month: number, active = true) => act(async () => root.render(createElement(Probe, { month, active })))

  await render(1)
  await render(6)
  await act(async () => ready.get(6)!(cellsOf(6)))
  await act(async () => ready.get(1)!(cellsOf(1)))
  expect(shown!.cells).toEqual(cellsOf(6))
  expect(shown!.isCalculating).toBe(false)

  await render(3)
  await render(3, false)
  await act(async () => ready.get(3)!(cellsOf(3)))
  expect(shown!.cells).toEqual([])
  expect(shown!.isCalculating).toBe(false)
  act(() => root.unmount())
})
