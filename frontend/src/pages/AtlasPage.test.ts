// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { atlas } from '../api/client'
import { LanguageProvider } from '../context/LanguageContext'
import type { PublicGardenSummary } from '../types'
import AtlasPage from './AtlasPage'
import { readAtlasFilters } from './atlasModel'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../api/client', () => ({ atlas: { list: vi.fn() } }))

const garden = (name: string) => ({
  slug: name, name, plant_count: 1, species_count: 2, flower_months: [],
}) as unknown as PublicGardenSummary

let container: HTMLDivElement
let root: Root
let search = ''

function Where() { search = useLocation().search; return null }

beforeEach(() => {
  window.matchMedia = vi.fn(() => ({
    matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia
  localStorage.setItem('floreren_lang', 'en')
  container = document.createElement('div')
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); vi.resetAllMocks(); localStorage.clear() })

async function open(url: string) {
  await act(async () => {
    root.render(createElement(LanguageProvider, null, createElement(
      MemoryRouter, { initialEntries: [url] }, createElement(AtlasPage), createElement(Where),
    )))
  })
}

async function pick(index: number, value: string) {
  const select = container.querySelectorAll('select')[index]
  await act(async () => {
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

it('opens with the filters from the URL and keeps new ones there', async () => {
  vi.mocked(atlas.list).mockResolvedValue([garden('A')])
  await open('/atlas?city=utrecht&month=6')
  expect(atlas.list).toHaveBeenCalledWith({ city: 'utrecht', month: 6, min_score: undefined, sort: 'score' })
  expect(container.querySelector('input')?.value).toBe('utrecht')
  await pick(2, 'name')
  expect(search).toBe('?city=utrecht&month=6&sort=name')
})

it('ignores the answer to an older filter that arrives last', async () => {
  const answers: Array<(rows: PublicGardenSummary[]) => void> = []
  vi.mocked(atlas.list).mockImplementation(() => new Promise((resolve) => { answers.push(resolve) }))
  await open('/atlas')
  await pick(0, '6')
  await act(async () => { answers[1]([garden('June garden')]) })
  await act(async () => { answers[0]([garden('Any garden')]) })
  expect(container.textContent).toContain('June garden')
  expect(container.textContent).not.toContain('Any garden')
})

it('says the filters found nothing, not that nobody shares, and clears them', async () => {
  vi.mocked(atlas.list).mockResolvedValue([])
  await open('/atlas?score=80&sort=name')
  expect(container.textContent).toContain('No gardens found')
  await act(async () => {
    Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Clear filters')?.click()
  })
  expect(search).toBe('?sort=name')
  expect(container.textContent).toContain('No public gardens yet')
})

it('treats nonsense in the URL as no filter', () => {
  expect(readAtlasFilters(new URLSearchParams('month=13&score=7&sort=x')))
    .toEqual({ city: '', month: 0, minScore: 0, sort: 'score' })
})
