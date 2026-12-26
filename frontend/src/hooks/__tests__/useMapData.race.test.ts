// @vitest-environment jsdom

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useMapData, type UseMapDataReturn } from '../useMapData'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({ answer: {} as Record<string, () => void> }))

vi.mock('../../api/client', () => ({
  maps: {
    detail: (slug: string) => new Promise((resolve) => { mocks.answer[slug] = () => resolve({ slug }) }),
    items: () => Promise.resolve({ plants: [], objects: [] }),
  },
  groundZones: { list: () => Promise.resolve([]) },
  plants: {}, objects: {},
}))

let root: Root
let data: UseMapDataReturn

function Probe({ slug }: { slug: string }) {
  data = useMapData(slug)
  return null
}

const show = (slug: string) => act(async () => { root.render(createElement(Probe, { slug })) })
const answer = (slug: string) => act(async () => { mocks.answer[slug]() })

beforeEach(() => { localStorage.clear(); root = createRoot(document.createElement('div')) })
afterEach(() => { act(() => root.unmount()) })

it('keeps the map you switched to when the previous one answers late', async () => {
  await show('slow')
  await show('fast')
  await answer('fast')
  await answer('slow')
  expect(data.map?.slug).toBe('fast')
  expect(data.loading).toBe(false)
})

it('ignores a refresh asked for by a map that was left', async () => {
  await show('slow')
  const refreshSlow = data.refresh
  await show('fast')
  await answer('fast')
  await act(async () => { await refreshSlow() })
  expect(data.map?.slug).toBe('fast')
  expect(data.loading).toBe(false)
})
