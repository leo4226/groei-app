// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { draftFeedback, sendChatMessage, submitFeedback } from '../api/chat'
import { LanguageProvider } from '../context/LanguageContext'
import HelpAssistant from './HelpAssistant'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const access = vi.hoisted(() => ({ canEdit: true }))
vi.mock('../hooks/useCapabilities', () => ({ useCapabilities: () => access }))
vi.mock('../api/chat', () => ({ sendChatMessage: vi.fn(), draftFeedback: vi.fn(), submitFeedback: vi.fn() }))

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  access.canEdit = true
  localStorage.setItem('floreren_lang', 'nl')
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) as unknown as typeof window.matchMedia
  Element.prototype.scrollIntoView = vi.fn()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers(); vi.resetAllMocks(); localStorage.clear() })

const render = () => act(async () => {
  root.render(createElement(LanguageProvider, null,
    createElement(MemoryRouter, { initialEntries: ['/plants'] }, createElement(HelpAssistant))))
})
const byLabel = (label: string) => container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!
const launcher = () => container.querySelector<HTMLElement>('.help-assistant-launcher')!
const byText = (text: string) => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(text))!
const click = (el: HTMLElement) => act(async () => { el.click() })
async function type(text: string) {
  const box = container.querySelector('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text)
    box.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function ask(text: string) {
  await type(text)
  await click(byLabel('Verstuur'))
}

it('talks Dutch to a Dutch reader', async () => {
  vi.useFakeTimers()
  await render()
  await act(async () => { vi.advanceTimersByTime(5000) })
  expect(container.textContent).toMatch(/plant (nodig heeft|\?)|nieuwe plant|Stekkie!/)
  expect(container.textContent).not.toMatch(/Want|Curious|Having/)
})

it('is not offered to someone who can only look', async () => {
  access.canEdit = false
  await render()
  expect(container.innerHTML).toBe('')
})

it('puts an unanswered question back and leaves it out of the next one', async () => {
  vi.mocked(sendChatMessage)
    .mockRejectedValueOnce(Object.assign(new Error(), { status: 503 }))
    .mockResolvedValue({ response: 'Ja', suggestedAction: null })
  await render()
  await click(launcher())
  await ask('Leeft hij nog?')
  expect(container.textContent).toContain('offline')
  expect(container.querySelector('textarea')!.value).toBe('Leeft hij nog?')
  await click(byLabel('Verstuur'))
  expect(vi.mocked(sendChatMessage).mock.calls[1].slice(0, 2)).toEqual(['Leeft hij nog?', []])
})

it('says a report is public and only adds the chat when asked', async () => {
  vi.mocked(sendChatMessage).mockResolvedValue({ response: 'Hoi', suggestedAction: null })
  vi.mocked(draftFeedback).mockResolvedValue({ kind: 'bug', title: 'T', body: 'B', difficulty: null, composed_by: 'llm' })
  vi.mocked(submitFeedback).mockResolvedValue({ success: true, issue_url: null, issue_number: 1, error: null, kind: 'bug' })
  await render()
  await click(launcher())
  await ask('Hallo')
  for (const share of [false, true]) {
    await click(byText('Bug of idee'))
    if (share) await click(container.querySelector<HTMLElement>('input[type=checkbox]')!)
    await type('Knop stuk')
    await click(byText('Volgende'))
    expect(container.textContent).toContain('openbaar op GitHub')
    await click(byText('Versturen'))
    expect(vi.mocked(submitFeedback).mock.lastCall![2]).toHaveLength(share ? 2 : 0)
    await click(byLabel('Annuleren'))
  }
})
