// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { notifications } from '../api/client'
import { isPushSubscribedHere, releasePush } from './push'

vi.mock('../api/client', () => ({
  notifications: { pushStatus: vi.fn(), pushUnsubscribe: vi.fn(), pushSubscribe: vi.fn() },
}))

const unsubscribe = vi.fn()
let subscription: { endpoint: string; unsubscribe: typeof unsubscribe } | null

describe('push on this device', () => {
  beforeEach(() => {
    unsubscribe.mockReset().mockResolvedValue(true)
    subscription = { endpoint: 'https://push.test/device', unsubscribe }
    vi.stubGlobal('PushManager', class {})
    vi.stubGlobal('Notification', class {})
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        // Like a browser where no worker could be registered.
        ready: new Promise(() => undefined),
        getRegistration: async () => ({ pushManager: { getSubscription: async () => subscription } }),
      },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.clearAllMocks()
    Reflect.deleteProperty(navigator, 'serviceWorker')
  })

  it('is off when the subscription belongs to whoever was signed in before', async () => {
    vi.mocked(notifications.pushStatus).mockResolvedValue({ registered: false })
    expect(await isPushSubscribedHere()).toBe(false)
    vi.mocked(notifications.pushStatus).mockResolvedValue({ registered: true })
    expect(await isPushSubscribedHere()).toBe(true)
  })

  it('is off without asking the server when the browser has no subscription', async () => {
    subscription = null
    expect(await isPushSubscribedHere()).toBe(false)
    expect(notifications.pushStatus).not.toHaveBeenCalled()
  })

  it('stops reminders in the browser even when the server cannot be reached', async () => {
    vi.mocked(notifications.pushUnsubscribe).mockRejectedValue(new Error('offline'))
    await releasePush()
    expect(notifications.pushUnsubscribe).toHaveBeenCalledWith('https://push.test/device')
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('leaves the server alone once the session is gone', async () => {
    await releasePush(false)
    expect(notifications.pushUnsubscribe).not.toHaveBeenCalled()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('never keeps someone from signing out', async () => {
    vi.useFakeTimers()
    unsubscribe.mockReturnValue(new Promise(() => undefined))
    let done = false
    void releasePush(false).then(() => { done = true })
    await vi.advanceTimersByTimeAsync(3000)
    expect(done).toBe(true)
  })
})
