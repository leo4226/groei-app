// @vitest-environment jsdom

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { MapObject, MapPlant } from '../types'
import { useMapInteraction, type MapInteraction } from './useMapInteraction'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const api = vi.hoisted(() => ({ setPosition: vi.fn(), setContainer: vi.fn() }))
vi.mock('../api/client', () => ({ plants: api, objects: {} }))
vi.mock('../utils/svgCoords', async (original) => ({
  ...(await original<typeof import('../utils/svgCoords')>()),
  screenToSVG: (_svg: unknown, x: number, y: number) => ({ x, y }),
}))

const plant = { id: 1, map_x: 100, map_y: 100, is_locked: false } as MapPlant
const pot = { id: 7, map_x: 300, map_y: 300, shape: 'circle', diameter_cm: 60, object_type: 'pot', rotation: 0 } as MapObject
const callbacks = { onPlantUpdated: vi.fn(), onPositionUpdate: vi.fn(), onSaveFailed: vi.fn() }

let map: MapInteraction
let marker: SVGGElement
let host: HTMLDivElement
let root: Root

function Probe() {
  map = useMapInteraction({
    svgRef: { current: document.createElementNS('http://www.w3.org/2000/svg', 'svg') },
    plants: [plant], objects: [pot], soilGroundZones: [], mapId: 3, isHouseMap: false,
    canvasData: null, isMobile: false, moveMode: true, ...callbacks,
  })
  return null
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  marker = document.createElementNS('http://www.w3.org/2000/svg', 'g')
  marker.setAttribute('transform', 'translate(100, 100)')
  host = document.createElement('div')
  root = createRoot(host)
  act(() => root.render(createElement(Probe)))
})
afterEach(() => act(() => root.unmount()))

async function dragTo(x: number, y: number) {
  const event = (cx: number, cy: number) =>
    ({ pointerId: 5, clientX: cx, clientY: cy, stopPropagation() {}, preventDefault() {} }) as unknown as React.PointerEvent
  act(() => map.handlePlantPointerDown(event(100, 100), plant, marker))
  act(() => map.handlePointerMove(event(x, y)))
  expect(marker.getAttribute('transform')).toBe(`translate(${x}, ${y})`)
  await act(async () => { await (map.handlePointerUp as (e: React.PointerEvent) => Promise<void>)(event(x, y)) })
}

it('puts the marker back and says so when a move is not saved', async () => {
  api.setPosition.mockRejectedValue(new Error('offline'))
  await dragTo(200, 150)
  expect(marker.getAttribute('transform')).toBe('translate(100, 100)')
  expect(callbacks.onSaveFailed).toHaveBeenCalledOnce()
  expect(callbacks.onPlantUpdated).not.toHaveBeenCalled()
})

it('leaves no drag position behind after a saved move', async () => {
  api.setPosition.mockResolvedValue({ icon_key: null, container_id: null })
  await dragTo(200, 150)
  expect(callbacks.onPlantUpdated).toHaveBeenCalledWith(1, expect.objectContaining({ map_x: 200, map_y: 150 }))
  expect(map.dragPositions).toEqual({})
  expect(callbacks.onSaveFailed).not.toHaveBeenCalled()
})

it('reloads the map when a plant is dropped in a pot', async () => {
  api.setContainer.mockResolvedValue({ icon_key: null, container_id: 7 })
  await dragTo(300, 300)
  expect(api.setContainer).toHaveBeenCalledWith(1, 7)
  expect(callbacks.onPositionUpdate).toHaveBeenCalledOnce()
})
