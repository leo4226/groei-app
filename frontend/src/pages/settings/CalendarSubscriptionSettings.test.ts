// @vitest-environment jsdom

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LanguageProvider } from '../../context/LanguageContext'
import { calendarSubscription, household, outlookCalendar } from '../../api/client'
import CalendarSubscriptionSettings from './CalendarSubscriptionSettings'

vi.mock('../../api/client', () => ({
  calendarSubscription: {
    status: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    revoke: vi.fn(),
    downloadSnapshot: vi.fn(),
  },
  household: {
    calendarGrouping: vi.fn(),
  },
  outlookCalendar: { status: vi.fn(), update: vi.fn() },
}))

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

async function flush() {
  await new Promise((resolve) => window.setTimeout(resolve, 0))
}

function button(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button'))
    .find((candidate) => candidate.textContent?.includes(text))
  if (!match) throw new Error(`Button not found: ${text}`)
  return match
}

describe('CalendarSubscriptionSettings', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('floreren_lang', 'en')
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    })
    vi.mocked(calendarSubscription.status).mockResolvedValue({
      active: false,
      config: null,
      created_at: null,
    })
    vi.mocked(outlookCalendar.status).mockRejectedValue(new Error('not deployed yet'))
    vi.mocked(household.calendarGrouping).mockResolvedValue({
      rules: [],
      maps: [
        {
          id: 4,
          name: 'Back garden',
          map_type: 'outdoor',
          recurring_care_types: ['water'],
          recommended_care_types: ['water'],
        },
        {
          id: 5,
          name: 'Living room',
          map_type: 'indoor',
          recurring_care_types: ['water', 'rotate'],
          recommended_care_types: ['water', 'rotate'],
        },
      ],
      care_types: [],
      map_ids: [],
      outdoor_maps: [],
    })
    vi.mocked(calendarSubscription.create).mockResolvedValue({
      feed_url: 'https://api.floreren.app/api/calendar/feed/one-time-secret.ics',
      webcal_url: 'webcal://api.floreren.app/api/calendar/feed/one-time-secret.ics',
      config: {
        environment: 'all',
        map_ids: [],
        care_types: [],
        include_context: false,
        privacy: true,
      },
    })
    vi.mocked(calendarSubscription.update).mockResolvedValue({
      active: true,
      config: {
        environment: 'all',
        map_ids: [],
        care_types: [],
        include_context: false,
        privacy: false,
      },
      created_at: '2026-07-27T12:00:00Z',
    })
    vi.mocked(calendarSubscription.revoke).mockResolvedValue(undefined)
    vi.mocked(calendarSubscription.downloadSnapshot).mockResolvedValue(new Blob(['ics']))
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.restoreAllMocks()
  })

  it('renders the read-only security boundary, filters and provider guidance', async () => {
    await act(async () => {
      root.render(createElement(LanguageProvider, null, createElement(CalendarSubscriptionSettings)))
      await flush()
    })

    expect(container.querySelector('[data-calendar-subscription-title]')?.tagName).toBe('H3')
    expect(container.textContent).toContain('Live calendar subscription')
    expect(container.textContent).toContain('Recommended')
    expect(container.textContent).toContain('Anyone with this private link')
    expect(container.textContent).toContain('Google Calendar')
    expect(container.textContent).toContain('Outlook')
    expect(container.textContent).toContain('Apple Calendar')
    const privacyToggle = [...container.querySelectorAll('label')]
      .find((label) => label.textContent?.includes('Hide plant and space names'))
      ?.querySelector('input') as HTMLInputElement
    expect(privacyToggle.checked).toBe(true)
    expect(container.textContent).toContain('Fertilize · 7 plants')
    expect(container.textContent).toContain('For timely weather alerts, use push notifications below')
    expect(container.querySelector('fieldset[aria-label="Spaces"]')).not.toBeNull()
    expect(container.querySelector('fieldset[aria-label="Care types"]')).not.toBeNull()
    expect(container.querySelector('details')?.textContent).toContain('One-time snapshot')
    expect(container.textContent).toContain('Adding it by hand? Outlook: Add calendar → Subscribe from web')
    expect(button(container, 'Create private subscription')).not.toBeNull()
  })

  it('reveals a generated URL once and asks before revoking it', async () => {
    await act(async () => {
      root.render(createElement(LanguageProvider, null, createElement(CalendarSubscriptionSettings)))
      await flush()
    })

    await act(async () => {
      button(container, 'Create private subscription').click()
      await flush()
    })

    expect(calendarSubscription.create).toHaveBeenCalledWith(expect.objectContaining({
      include_context: false,
      privacy: true,
    }))
    expect(container.textContent).toContain('Save this link now')
    expect((container.querySelector('input[readonly]') as HTMLInputElement | null)?.value)
      .toBe('https://api.floreren.app/api/calendar/feed/one-time-secret.ics')
    await act(async () => {
      button(container, 'Copy link').click()
      await flush()
    })
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      'https://api.floreren.app/api/calendar/feed/one-time-secret.ics',
    )
    const subscribeLinks = Object.fromEntries(
      [...container.querySelectorAll('[data-calendar-subscribe-links] a')]
        .map((anchor) => [anchor.textContent, anchor.getAttribute('href')]),
    )
    const feed = encodeURIComponent('https://api.floreren.app/api/calendar/feed/one-time-secret.ics')
    expect(subscribeLinks).toEqual({
      'Outlook.com': `https://outlook.live.com/calendar/0/addfromweb?url=${feed}&name=Floreren%20care`,
      'Outlook (work or school)': `https://outlook.office.com/calendar/0/addfromweb?url=${feed}&name=Floreren%20care`,
      'Google Calendar': `https://calendar.google.com/calendar/r?cid=${encodeURIComponent('webcal://api.floreren.app/api/calendar/feed/one-time-secret.ics')}`,
      'Apple Calendar': 'webcal://api.floreren.app/api/calendar/feed/one-time-secret.ics',
    })
    expect(button(container, 'Revoke link')).not.toBeNull()

    const privacyToggle = [...container.querySelectorAll('label')]
      .find((label) => label.textContent?.includes('Hide plant and space names'))
      ?.querySelector('input') as HTMLInputElement
    await act(async () => {
      privacyToggle.click()
    })
    // Editing settings keeps the same private link, so it stays on screen.
    expect((container.querySelector('input[readonly]') as HTMLInputElement | null)?.value)
      .toBe('https://api.floreren.app/api/calendar/feed/one-time-secret.ics')

    await act(async () => {
      button(container, 'Revoke link').click()
      await flush()
    })
    // A link can't be brought back, so a stray tap must not break every calendar.
    expect(calendarSubscription.revoke).not.toHaveBeenCalled()
    await act(async () => {
      button(document.querySelector('[role="alertdialog"], [role="dialog"]') as HTMLElement, 'Revoke link').click()
      await flush()
    })
    expect(calendarSubscription.revoke).toHaveBeenCalledTimes(1)
    expect(container.querySelector('input[readonly]')).toBeNull()
  })

  it('saves active settings without rotating the private link', async () => {
    vi.mocked(calendarSubscription.status).mockResolvedValue({
      active: true,
      config: {
        environment: 'all',
        map_ids: [],
        care_types: [],
        include_context: false,
        privacy: true,
      },
      created_at: '2026-07-27T12:00:00Z',
    })

    vi.mocked(calendarSubscription.create).mockClear()

    await act(async () => {
      root.render(createElement(LanguageProvider, null, createElement(CalendarSubscriptionSettings)))
      await flush()
    })

    const privacyToggle = [...container.querySelectorAll('label')]
      .find((label) => label.textContent?.includes('Hide plant and space names'))
      ?.querySelector('input') as HTMLInputElement
    await act(async () => {
      privacyToggle.click()
      button(container, 'Save calendar settings').click()
      await flush()
    })

    expect(calendarSubscription.update).toHaveBeenCalledWith(expect.objectContaining({
      privacy: false,
    }))
    expect(calendarSubscription.create).not.toHaveBeenCalled()
  })

  it('requires explicit confirmation before regenerating the private link', async () => {
    vi.mocked(calendarSubscription.status).mockResolvedValue({
      active: true,
      config: {
        environment: 'all',
        map_ids: [],
        care_types: [],
        include_context: false,
        privacy: false,
      },
      created_at: '2026-07-27T12:00:00Z',
    })
    vi.mocked(calendarSubscription.create).mockClear()

    await act(async () => {
      root.render(createElement(LanguageProvider, null, createElement(CalendarSubscriptionSettings)))
      await flush()
    })

    await act(async () => {
      button(container, 'Regenerate private link').click()
    })
    expect(container.textContent).toContain('Outlook and Google Calendar will stop updating')
    expect(calendarSubscription.create).not.toHaveBeenCalled()

    await act(async () => {
      button(container, 'Regenerate now').click()
      await flush()
    })
    expect(calendarSubscription.create).toHaveBeenCalledTimes(1)
  })

  it('saves the choices to Outlook without making a private link', async () => {
    const config = { environment: 'indoor' as const, map_ids: [], care_types: [], include_context: false, privacy: false }
    const connected = {
      available: true, connected: true, needs_reconnect: false, error: null,
      address: null, last_synced_at: '2026-12-26T09:00:00', config,
    }
    vi.mocked(outlookCalendar.status).mockResolvedValue(connected)
    vi.mocked(outlookCalendar.update).mockResolvedValue(connected)
    await act(async () => {
      root.render(createElement(LanguageProvider, null, createElement(CalendarSubscriptionSettings)))
      await flush()
    })
    vi.mocked(calendarSubscription.create).mockClear()
    vi.mocked(calendarSubscription.update).mockClear()
    await act(async () => {
      button(container, 'Save calendar settings').click()
      await flush()
    })
    expect(outlookCalendar.update).toHaveBeenCalledWith(config)
    expect(calendarSubscription.create).not.toHaveBeenCalled()
    expect(calendarSubscription.update).not.toHaveBeenCalled()
  })
})
