import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { care, plants } from './client'

/** A connection that drops may have dropped after the server did the work. */
describe('resending after a dropped connection', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockReset()
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  async function attempts(request: Promise<unknown>) {
    const settled = request.catch(() => {})
    await vi.runAllTimersAsync()
    await settled
    return fetchMock.mock.calls.length
  }

  it('resends reads', async () => {
    expect(await attempts(plants.list())).toBe(3)
  })

  it('does not create a plant twice', async () => {
    expect(await attempts(plants.create({ name: 'Rose' } as never))).toBe(1)
  })

  it('resends care, which the server recognises, and names the schedule', async () => {
    expect(await attempts(care.skip(1, 'water', 1, 7))).toBe(3)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).schedule_id).toBe(7)
  })
})
