// @vitest-environment jsdom

import { act, createElement, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LanguageProvider } from '../context/LanguageContext'
import { outlookCalendar, type CalendarSubscriptionConfig, type OutlookStatus } from '../api/client'
import OutlookConnectedPage from './OutlookConnectedPage'
import OutlookConnection from './settings/OutlookConnection'

vi.mock('../api/client', () => ({
  outlookCalendar: { status: vi.fn(), start: vi.fn(), connect: vi.fn(), update: vi.fn(), disconnect: vi.fn() },
}))
;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const CONFIG: CalendarSubscriptionConfig = {
  environment: 'all', map_ids: [], care_types: [], include_context: false, privacy: false,
}
const CONNECTED: OutlookStatus = {
  available: true, connected: true, needs_reconnect: false, error: null,
  address: 'me@example.com', last_synced_at: '2026-12-26T09:00:00', config: CONFIG,
}
const OFF: OutlookStatus = { ...CONNECTED, connected: false, address: null, last_synced_at: null, config: null }

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.setItem('floreren_lang', 'en')
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
})

const click = (text: string) => act(async () => {
  Array.from(container.querySelectorAll('button')).find((b) => b.textContent === text)!.click()
})

describe('returning from Microsoft', () => {
  async function open(query: string) {
    window.history.replaceState(null, '', `/outlook-connected${query}`)
    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(MemoryRouter, null,
        createElement(LanguageProvider, null, createElement(OutlookConnectedPage)))))
    })
  }

  it('finishes the sign-in once and clears the code from the address', async () => {
    vi.mocked(outlookCalendar.connect).mockResolvedValue(CONNECTED)
    await open('?code=abc&state=xyz')
    expect(vi.mocked(outlookCalendar.connect).mock.calls).toEqual([['abc', 'xyz']])
    expect(window.location.search).toBe('')
    expect(container.textContent).toContain('Outlook is connected')
  })

  it.each([
    ['?error=access_denied', undefined, 'You cancelled'],
    ['?code=a&state=b', 400, 'expired'],
    ['?code=a&state=b', 502, 'did not give access'],
  ])('explains %s (%s)', async (query, status, text) => {
    vi.mocked(outlookCalendar.connect).mockRejectedValue(Object.assign(new Error(), { status }))
    await open(query)
    expect(container.textContent).toContain(text)
  })
})

describe('the Outlook card', () => {
  const onStatus = vi.fn()
  const show = (status: OutlookStatus, extra = {}) => act(async () => {
    root.render(createElement(LanguageProvider, null, createElement(OutlookConnection, {
      status, config: CONFIG, canEdit: true, feedActive: false, onStatus, ...extra,
    })))
  })

  it('starts with the choices on screen', async () => {
    vi.mocked(outlookCalendar.start).mockRejectedValue(new Error())
    await show(OFF)
    await click('Connect Outlook')
    expect(outlookCalendar.start).toHaveBeenCalledWith(CONFIG)
    expect(container.textContent).toContain('That did not work')
  })

  it('asks before disconnecting and says when the calendar stayed', async () => {
    vi.mocked(outlookCalendar.disconnect).mockResolvedValue({ calendar_removed: false })
    await show(CONNECTED)
    await click('Disconnect')
    expect(outlookCalendar.disconnect).not.toHaveBeenCalled()
    await click('Disconnect')
    expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({ connected: false }))
    expect(container.textContent).toContain('Delete “Floreren” in Outlook yourself')
  })

  it('offers to sign in again, and warns about seeing everything twice', async () => {
    await show({ ...CONNECTED, needs_reconnect: true, error: 'sign_in_expired' }, { feedActive: true })
    expect(container.textContent).toContain('sign in again')
    expect(container.textContent).toContain('everything twice')
    expect(container.textContent).toContain('Connect again')
  })

  it('keeps checking until the first fill is done', async () => {
    vi.useFakeTimers()
    vi.mocked(outlookCalendar.status).mockResolvedValue(CONNECTED)
    await show({ ...CONNECTED, last_synced_at: null })
    expect(container.textContent).toContain('Filling your calendar')
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(onStatus).toHaveBeenCalledWith(CONNECTED)
  })
})
