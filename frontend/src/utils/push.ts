/** Web-push subscribe/unsubscribe helpers (#139).
 *  Requires the push-only service worker in public/sw.js (registered in main.tsx,
 *  prod only — push is not testable against the dev server). */
import { notifications } from '../api/client'

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4)
  const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = window.atob(b64)
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)))
}

export function pushSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
}

/** `serviceWorker.ready` never settles when no worker could be registered,
 *  which left the toggle busy for good. */
const READY_TIMEOUT_MS = 10_000

function readyRegistration(): Promise<ServiceWorkerRegistration> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('service-worker-missing')), READY_TIMEOUT_MS)
    navigator.serviceWorker.ready
      .then(resolve, reject)
      .finally(() => clearTimeout(timer))
  })
}

async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null
  try {
    const registration = await navigator.serviceWorker.getRegistration()
    return (await registration?.pushManager.getSubscription()) ?? null
  } catch {
    return null
  }
}

/** Whether the signed-in account gets pushes on *this* device.
 *  The browser's own subscription is not enough: it outlives a session, so it
 *  can belong to whoever was signed in here before. */
export async function isPushSubscribedHere(): Promise<boolean> {
  const subscription = await currentSubscription()
  if (!subscription) return false
  try {
    return (await notifications.pushStatus(subscription.endpoint)).registered
  } catch {
    return true
  }
}

/** Signing out: this device must stop showing the account's care reminders.
 *  Never throws and never holds the sign-out up for long. `serverToo` is false
 *  when the session is already gone: the server then drops the row by itself, once
 *  the push service answers that the subscription is gone. */
export async function releasePush(serverToo = true): Promise<void> {
  const release = async () => {
    const subscription = await currentSubscription()
    if (!subscription) return
    await Promise.allSettled([
      serverToo ? notifications.pushUnsubscribe(subscription.endpoint) : null,
      subscription.unsubscribe(),
    ])
  }
  await Promise.race([
    release().catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ])
}

export type PushAvailabilityState =
  | 'supported'
  | 'ios-not-standalone'
  | 'ios-standalone-unsupported'
  | 'unsupported'

export interface PushAvailability {
  state: PushAvailabilityState
  diagnostic: string
}

/** Returns structured info about why push is/isn't available on this device,
 *  so the Settings page can show a targeted message. */
export function pushAvailabilityInfo(): PushAvailability {
  const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent)
  const standalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

  if (isIos && !standalone) {
    return { state: 'ios-not-standalone', diagnostic: 'iOS=true standalone=false pushSupported=' + supported }
  }
  if (isIos && standalone && !supported) {
    return { state: 'ios-standalone-unsupported', diagnostic: 'iOS=true standalone=true pushSupported=false' }
  }
  if (!supported) {
    return { state: 'unsupported', diagnostic: 'iOS=' + isIos + ' standalone=' + standalone + ' pushSupported=false' }
  }
  return { state: 'supported', diagnostic: 'iOS=' + isIos + ' standalone=' + standalone + ' pushSupported=true' }
}

/** Ask permission, subscribe the browser, register the subscription server-side.
 *  Throws Error('permission-denied') when the user refuses. */
export async function enablePush(): Promise<void> {
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') throw new Error('permission-denied')

  const { key } = await notifications.vapidKey()
  const registration = await readyRegistration()
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(key) as BufferSource,
  })
  const json = subscription.toJSON()
  await notifications.pushSubscribe({
    endpoint: subscription.endpoint,
    keys: { p256dh: json.keys?.p256dh ?? '', auth: json.keys?.auth ?? '' },
  })
}

/** Unsubscribe the browser and remove the subscription server-side. */
export async function disablePush(): Promise<void> {
  const subscription = await currentSubscription()
  if (subscription) {
    await notifications.pushUnsubscribe(subscription.endpoint)
    await subscription.unsubscribe()
  }
}
