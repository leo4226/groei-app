// @vitest-environment jsdom

import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RecentCareSection from '../components/plants/RecentCareSection'
import { LanguageProvider } from '../context/LanguageContext'
import { useScrollMemory } from '../hooks/useScrollMemory'
import { useFloreren } from '../store/useFloreren'
import type { AccountMe } from '../api/client'
import type { Plant } from '../types'
import Plants from './Plants'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../components/plants/PlantFactCard', () => ({ default: () => null }))
vi.mock('../api/client', async (original) => ({
  ...(await original<typeof import('../api/client')>()),
  icons: { catalog: vi.fn().mockResolvedValue([]), loaded: () => [] },
}))

const plant = (id: number, name: string) => ({ id, name, map_id: null, icon_key: null, plant_type: null }) as unknown as Plant

let container: HTMLDivElement
let root: Root
let go: NavigateFunction
let url = ''
const initial = useFloreren.getState()

function Probe() {
  go = useNavigate()
  const { pathname, search } = useLocation()
  url = pathname + search
  return null
}

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))
const cards = () => [...container.querySelectorAll('.plants-grid > *')]
const button = (text: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === text)!
const click = (el: Element) => act(async () => { (el as HTMLElement).click() })

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function render(at = '/plants') {
  await act(async () => {
    root.render(createElement(LanguageProvider, null, createElement(MemoryRouter, { initialEntries: [at] },
      createElement(Probe),
      createElement(Routes, null,
        createElement(Route, { path: '/plants', element: createElement(Plants) }),
        createElement(Route, { path: '/plants/:id', element: createElement('p', null, 'detail') }),
      ),
    )))
  })
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('floreren_lang', 'en')
  // A phone: the select bar used to exist on desktop only.
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({ matches: query.includes('max-width'), addEventListener() {}, removeEventListener() {} }),
  })
  useFloreren.setState({
    ...initial,
    plants: [plant(1, 'Basil'), plant(2, 'Fern'), plant(3, 'Fennel')],
    isLoading: false,
    me: { role: 'owner', capabilities: { can_edit: true, can_manage_household: true } } as AccountMe,
    loadRecentLog: vi.fn().mockResolvedValue(undefined),
  }, true)
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  useFloreren.setState(initial, true)
  vi.restoreAllMocks()
})

describe('Plants: search and filters', () => {
  it('keeps the cards that still match instead of building them again', async () => {
    await render()
    const fern = cards()[1]
    await type(container.querySelector('input')!, 'fe')
    expect(cards()).toHaveLength(2)
    expect(cards()[0]).toBe(fern)
  })

  it('returns to the same search when going back from a plant', async () => {
    await render()
    await type(container.querySelector('input')!, 'fern')
    await wait(300)
    expect(url).toBe('/plants?q=fern')
    await act(async () => { go('/plants/2') })
    expect(container.textContent).toBe('detail')
    await act(async () => { go(-1) })
    await wait(20)
    expect(container.querySelector('input')!.value).toBe('fern')
    expect(cards()).toHaveLength(1)
  })

  it('remembers a search typed just before opening a plant', async () => {
    await render()
    await type(container.querySelector('input')!, 'fern')
    await click(cards()[0]) // well within the write delay
    expect(url).toBe('/plants/2')
    await act(async () => { go(-1) })
    await wait(20)
    expect(url).toBe('/plants?q=fern')
    expect(cards()).toHaveLength(1)
  })

  it('starts fresh when Plants is opened from the menu again', async () => {
    await render('/plants?alerts=0&q=fern')
    expect(cards()).toHaveLength(1)
    await act(async () => { go('/plants') })
    expect(cards()).toHaveLength(3)
    await wait(300)
    expect(url).toBe('/plants')
  })
})

describe('Plants: selecting on a phone', () => {
  it('archives, and keeps the selection when that fails', async () => {
    const archive = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(undefined)
    useFloreren.setState({ bulkArchivePlants: archive })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await render()
    await click(button('Select'))
    await click(cards()[0])
    await click(cards()[2])
    await click(button('Archive (2)'))
    expect(container.querySelector('[role=alert]')?.textContent).toContain('Archiving failed')
    await click(button('Archive (2)'))
    expect(archive).toHaveBeenLastCalledWith([1, 3])
    expect(button('Select')).toBeTruthy()
  })
})

describe('Plants: renaming', () => {
  it('saves once with Enter and keeps the typed name when saving fails', async () => {
    let fail: (e: Error) => void = () => {}
    const update = vi.fn(() => new Promise<void>((_, reject) => { fail = reject }))
    useFloreren.setState({ updatePlant: update })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await render()
    await click(cards()[0].querySelector('button')!)
    const input = cards()[0].querySelector('input')!
    await type(input, 'Thai basil')
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    })
    expect(update).toHaveBeenCalledTimes(1)
    await act(async () => { fail(new Error('down')) })
    expect(cards()[0].querySelector('input')!.value).toBe('Thai basil')
    expect(cards()[0].querySelector('[role=alert]')).toBeTruthy()
  })
})

describe('RecentCareSection', () => {
  it('asks once when the household has no care history', async () => {
    const load = vi.fn(async () => {
      if (load.mock.calls.length > 5) return
      useFloreren.setState({ recentLog: [] })
    })
    useFloreren.setState({ recentLog: [], loadRecentLog: load })
    await act(async () => { root.render(createElement(LanguageProvider, null, createElement(RecentCareSection))) })
    await wait(30)
    expect(load).toHaveBeenCalledTimes(1)
  })
})

describe('useScrollMemory', () => {
  it('opens a page at the top and goes back to where the last one was', async () => {
    function Shell() {
      const ref = useRef<HTMLElement>(null)
      useScrollMemory(ref)
      return createElement('main', { ref })
    }
    await act(async () => { root.render(createElement(MemoryRouter, { initialEntries: ['/plants'] }, createElement(Probe), createElement(Shell))) })
    const main = container.querySelector('main')!
    const scroll = (y: number) => { main.scrollTop = y; main.dispatchEvent(new Event('scroll')) }
    scroll(900)
    await act(async () => { go('/plants?q=a', { replace: true }) })
    expect(main.scrollTop).toBe(900)
    await act(async () => { go('/plants/1') })
    expect(main.scrollTop).toBe(0)
    scroll(40)
    await act(async () => { go(-1) })
    expect(main.scrollTop).toBe(900)
  })
})
