// @vitest-environment jsdom

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LanguageProvider } from '../context/LanguageContext'
import LayoutEditorPage from './LayoutEditorPage'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({ navigate: vi.fn(), update: vi.fn() }))

vi.mock('react-router-dom', () => ({ useParams: () => ({ id: '1' }), useNavigate: () => mocks.navigate }))
vi.mock('../api/client', () => ({
  maps: {
    byId: async () => ({
      id: 1, name: 'Garden', slug: 'garden', viewbox: '0 0 100 100', map_type: 'outdoor', bearing: 0,
      canvas_data: JSON.stringify({ zones: [], scale_px_per_m: 46, mapType: 'outdoor' }),
    }),
    update: mocks.update,
  },
  objects: { list: async () => [] },
}))
vi.mock('../hooks/useCapabilities', () => ({ useCapabilities: () => ({ canEdit: true }) }))
vi.mock('../hooks/useIsTouch', () => ({ useIsTouch: () => false }))
vi.mock('../hooks/useEditorTour', () => ({
  useEditorTour: () => ({ isActive: false, currentStep: 0, steps: [], start: vi.fn(), next: vi.fn(), skip: vi.fn() }),
  hasTourBeenSeen: () => true,
  markTourSeen: () => {},
}))
// The canvas only has to offer an edit; the real editor state does the rest.
vi.mock('../components/editor/EditorCanvas', () => ({
  default: (props: { onAddZone?: (...args: unknown[]) => void }) =>
    createElement('button', { onClick: () => props.onAddZone?.(10, 10, 50, 50, 'terrace') }, 'draw'),
}))

let container: HTMLDivElement
let root: Root

beforeEach(async () => {
  localStorage.clear()
  localStorage.setItem('floreren_lang', 'en')
  mocks.navigate.mockReset()
  mocks.update.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => { root.render(createElement(LanguageProvider, null, createElement(LayoutEditorPage))) })
})
afterEach(() => { act(() => root.unmount()); container.remove() })

const press = (label: string) => act(async () => {
  [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(label))!.click()
})

it('stays in the editor when saving on exit fails, and leaves once it succeeds', async () => {
  mocks.update.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({})
  await press('draw')
  await press('Back')
  expect(mocks.navigate).not.toHaveBeenCalled()
  expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain('Your changes are not saved')

  await press('Try again')
  expect(mocks.update).toHaveBeenCalledTimes(2)
  expect(JSON.parse(mocks.update.mock.calls[1][1].canvas_data).zones).toHaveLength(1)
  expect(mocks.navigate).toHaveBeenCalledWith('/maps')
})

it('leaves without saving only when asked to', async () => {
  mocks.update.mockRejectedValue(new Error('offline'))
  await press('draw')
  await press('Back')
  await press('Keep editing')
  expect(container.querySelector('[role="alertdialog"]')).toBeNull()
  expect(mocks.navigate).not.toHaveBeenCalled()
  await press('Back')
  await press('Leave without saving')
  expect(mocks.navigate).toHaveBeenCalledWith('/maps')
})

const zonesSent = (call: number) => JSON.parse(mocks.update.mock.calls[call][1].canvas_data).zones.length
const reopen = async () => {
  root = createRoot(container)
  await act(async () => { root.render(createElement(LanguageProvider, null, createElement(LayoutEditorPage))) })
}

it('saves when left through the browser instead of its own buttons', async () => {
  mocks.update.mockResolvedValue({})
  await press('draw')
  await act(async () => root.unmount())
  expect(mocks.update).toHaveBeenCalledOnce()
  expect(zonesSent(0)).toBe(1)
  await reopen()
})

it('does not save twice, nor what was left on purpose', async () => {
  mocks.update.mockResolvedValueOnce({}).mockRejectedValue(new Error('offline'))
  await press('draw')
  await press('Back')
  await act(async () => root.unmount())
  expect(mocks.update).toHaveBeenCalledOnce()

  await reopen()
  await press('draw')
  await press('Back')
  await press('Leave without saving')
  await act(async () => root.unmount())
  expect(mocks.update).toHaveBeenCalledTimes(2)
  await reopen()
})

it('keeps work that could not be saved on leaving, for when the editor opens again', async () => {
  mocks.update.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({})
  await press('draw')
  await act(async () => root.unmount())
  await reopen()
  await press('Back')
  expect(mocks.update).toHaveBeenCalledTimes(2)
  expect(zonesSent(1)).toBe(1)
})

it('saves when the app goes to the background, and stays unsaved if edited meanwhile', async () => {
  let finish = (_: unknown) => {}
  mocks.update.mockReturnValueOnce(new Promise((resolve) => { finish = resolve })).mockResolvedValue({})
  const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  await press('draw')
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  hidden.mockRestore()
  expect(zonesSent(0)).toBe(1)
  await press('draw')
  await act(async () => finish({}))
  await press('Back')
  expect(zonesSent(1)).toBe(2)
})
