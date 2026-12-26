// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { plants } from '../api/client'
import { LanguageProvider } from '../context/LanguageContext'
import { compressImage } from '../utils/compressImage'
import { IdentifyPlantPage } from './IdentifyPlant'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../api/client', () => ({
  plants: { identify: vi.fn(), identifyPlantnet: vi.fn(), commitIdentify: vi.fn() },
  weeds: { catalog: vi.fn().mockResolvedValue([]) },
  apiRequest: vi.fn().mockResolvedValue({}),
}))
vi.mock('../hooks/useCapabilities', () => ({ useCapabilities: () => ({ canEdit: true }) }))
vi.mock('../utils/compressImage', () => ({ compressImage: vi.fn() }))

const answer = {
  candidates: [{ scientific_name: 'Rosa canina', common_names_nl: [], common_names_en: ['Dog rose'], confidence: 0.4, species_id: 1, thumbnail_url: null }],
  confidence: 'medium', low_confidence: true, source: 'bioclip', identify_id: 3,
}
const failure = (status?: number, message = 'raw text for logs') => Object.assign(new Error(message), { status })

let container: HTMLDivElement
let root: Root
let place: ReturnType<typeof useLocation>

function Where() { place = useLocation(); return null }

beforeEach(async () => {
  localStorage.setItem('floreren_lang', 'en')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  // No camera, like most desktops.
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined })
  let n = 0
  vi.mocked(compressImage).mockImplementation(async () => new Blob([`photo-${++n}`], { type: 'image/jpeg' }))
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root.render(createElement(LanguageProvider, null, createElement(
      MemoryRouter, { initialEntries: ['/identify'] },
      createElement(Routes, null,
        createElement(Route, { path: '/identify', element: createElement(IdentifyPlantPage) }),
        createElement(Route, { path: '*', element: null })),
      createElement(Where),
    )))
  })
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.clearAllMocks(); vi.restoreAllMocks(); localStorage.clear() })

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)) })
async function press(text: string) {
  const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(text))
  if (!button) throw new Error(`no button "${text}" in: ${container.textContent}`)
  await act(async () => { button.click() })
  await settle()
}
async function choosePhoto() {
  const input = container.querySelector<HTMLInputElement>('input[type=file]')!
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['x'], 'p.jpg')] })
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })) })
  await settle()
}
const dataUrl = (text: string) => `data:image/jpeg;base64,${btoa(text)}`

it('works without a camera and saves the photo shown with the results', async () => {
  vi.mocked(plants.identify).mockResolvedValue(answer as never)
  vi.mocked(plants.commitIdentify).mockResolvedValue({ species_id: 1 } as never)
  expect(container.textContent).toContain('No camera access')
  await choosePhoto()
  await press('Add another angle')
  await choosePhoto()
  await press('2 photos')
  await press('Dog rose')
  expect(container.querySelector('img')?.src).toBe(dataUrl('photo-1'))
  await press('Add to garden')
  expect(vi.mocked(plants.commitIdentify).mock.calls[0][1]).toBe(dataUrl('photo-1'))
  expect(place.pathname).toBe('/plants/add')
})

it('says so when a photo cannot be read', async () => {
  vi.mocked(compressImage).mockRejectedValue(new Error('bad file'))
  await choosePhoto()
  expect(container.querySelector('[role=alert]')?.textContent).toContain("can't be read")
})

it('tries the same photo again after a failure, without showing raw errors', async () => {
  vi.mocked(plants.identify).mockRejectedValueOnce(failure()).mockResolvedValue(answer as never)
  await choosePhoto()
  await press('Identify')
  expect(container.textContent).toContain('Could not reach the identification service')
  expect(container.textContent).not.toContain('raw text')
  await press('Try again')
  expect(vi.mocked(plants.identify).mock.calls[1]).toEqual(vi.mocked(plants.identify).mock.calls[0])
  expect(container.textContent).toContain('Dog rose')
})

it('keeps the results when the second opinion or saving fails', async () => {
  vi.mocked(plants.identify).mockResolvedValue(answer as never)
  vi.mocked(plants.identifyPlantnet).mockRejectedValue(failure(429, 'Daily limit reached'))
  vi.mocked(plants.commitIdentify).mockRejectedValue(failure(500))
  await choosePhoto()
  await press('Identify')
  await press('PlantNet')
  expect(container.querySelector('[role=alert]')?.textContent).toBe('Daily limit reached')
  await press('Dog rose')
  await press('Add to garden')
  expect(container.querySelector('[role=alert]')?.textContent).toContain('Could not reach')
  expect(container.textContent).toContain('Dog rose')
})
