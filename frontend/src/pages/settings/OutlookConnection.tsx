import { useEffect, useState } from 'react'
import { outlookCalendar, type CalendarSubscriptionConfig, type OutlookStatus } from '../../api/client'
import { useT } from '../../context/LanguageContext'

const PRIMARY = 'inline-flex min-h-11 w-full items-center justify-center rounded-full bg-primary px-4 py-2.5 text-sm font-semibold text-white transition-transform active:scale-[0.98] disabled:opacity-50 sm:w-auto'
const SECONDARY = 'inline-flex min-h-11 items-center justify-center rounded-xl border border-border bg-surface px-4 py-2.5 text-sm font-semibold text-text transition-colors hover:border-primary/50 disabled:opacity-50'
const DANGER = 'min-h-11 rounded-xl border border-red-400/40 px-4 text-sm font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50 dark:text-red-300 dark:hover:bg-red-950/20'

const FILL_CHECK_MS = 3000
const FILL_CHECKS = 40

/** The server sends naive UTC timestamps. */
function parseUtc(iso: string): Date {
  return new Date(/(Z|[+-]\d\d:\d\d)$/.test(iso) ? iso : `${iso}Z`)
}

interface Props {
  status: OutlookStatus
  /** The choices in the form around this card: what to show, names or not. */
  config: CalendarSubscriptionConfig
  canEdit: boolean
  /** The older subscription link is on too, which would show everything twice. */
  feedActive: boolean
  onStatus: (status: OutlookStatus) => void
}

export default function OutlookConnection({ status, config, canEdit, feedActive, onStatus }: Props) {
  const t = useT()
  const [busy, setBusy] = useState<'connect' | 'disconnect' | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [problem, setProblem] = useState<'action' | 'left_behind' | null>(null)

  // The first fill runs in the background; show when it is done.
  const filling = status.connected && !status.needs_reconnect && !status.last_synced_at
  useEffect(() => {
    if (!filling) return
    let checks = 0
    const timer = window.setInterval(() => {
      checks += 1
      if (checks >= FILL_CHECKS) window.clearInterval(timer)
      outlookCalendar.status().then(onStatus).catch(() => undefined)
    }, FILL_CHECK_MS)
    return () => window.clearInterval(timer)
  }, [filling, onStatus])

  async function connect() {
    setBusy('connect')
    setProblem(null)
    try {
      const { authorize_url } = await outlookCalendar.start(config)
      window.location.assign(authorize_url)
    } catch {
      setProblem('action')
      setBusy(null)
    }
  }

  async function disconnect() {
    setBusy('disconnect')
    setProblem(null)
    try {
      const { calendar_removed } = await outlookCalendar.disconnect()
      setConfirming(false)
      if (!calendar_removed) setProblem('left_behind')
      onStatus({
        ...status, connected: false, needs_reconnect: false, error: null,
        address: null, last_synced_at: null, config: null,
      })
    } catch {
      setProblem('action')
    } finally {
      setBusy(null)
    }
  }

  const notice = status.error === 'sign_in_expired'
    ? t.settings.outlookSignInExpired
    : status.error === 'calendar_removed'
      ? t.settings.outlookCalendarRemoved
      : status.error === 'temporary'
        ? t.settings.outlookTemporary
        : null

  return (
    <section className="mb-5 rounded-2xl border border-primary/25 bg-primary/5 p-4" data-outlook-connection>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-heading text-base font-medium text-text">{t.settings.outlookTitle}</h3>
        {status.connected && !status.needs_reconnect && (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-primary">
            <span className="h-1.5 w-1.5 rounded-full bg-primary" aria-hidden="true" />
            {t.settings.outlookConnected}
          </span>
        )}
      </div>
      <p className="mt-1 max-w-2xl text-xs leading-relaxed text-text-muted">{t.settings.outlookDescription}</p>

      {status.connected && (
        <div className="mt-3 space-y-1 text-xs leading-relaxed text-text-soft">
          {status.address && <p>{t.settings.outlookConnectedAs(status.address)}</p>}
          {filling && !notice && <p role="status">{t.settings.outlookFilling}</p>}
          {status.last_synced_at && (
            <p>
              {t.settings.outlookUpdated(parseUtc(status.last_synced_at).toLocaleString(t.locale, {
                day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
              }))}
            </p>
          )}
        </div>
      )}
      {notice && (
        <p role="alert" className="mt-3 rounded-xl border border-amber-500/25 bg-amber-500/10 p-3 text-xs leading-relaxed text-text-soft">
          {notice}
        </p>
      )}
      {status.connected && feedActive && (
        <p className="mt-3 rounded-xl border border-amber-500/25 bg-amber-500/10 p-3 text-xs leading-relaxed text-text-soft" role="note">
          {t.settings.outlookDouble}
        </p>
      )}

      {confirming ? (
        <div className="mt-3 rounded-2xl border border-red-400/30 bg-red-50 p-3 dark:bg-red-950/20" role="alert">
          <p className="text-xs leading-relaxed text-red-800 dark:text-red-200">{t.settings.outlookDisconnectWarning}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className={DANGER} disabled={busy !== null} onClick={() => void disconnect()}>
              {busy === 'disconnect' ? t.settings.outlookDisconnecting : t.settings.outlookDisconnect}
            </button>
            <button type="button" className={SECONDARY} disabled={busy !== null} onClick={() => setConfirming(false)}>
              {t.common.cancel}
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          {status.available && (!status.connected || status.needs_reconnect) && (
            <button type="button" className={PRIMARY} disabled={busy !== null || !canEdit} onClick={() => void connect()}>
              {busy === 'connect'
                ? t.settings.outlookOpening
                : status.connected ? t.settings.outlookReconnect : t.settings.outlookConnect}
            </button>
          )}
          {/* Not editor-only: it is their own Outlook. */}
          {status.connected && (
            <button type="button" className={SECONDARY} disabled={busy !== null} onClick={() => setConfirming(true)}>
              {t.settings.outlookDisconnect}
            </button>
          )}
        </div>
      )}
      {problem && (
        <p role="alert" className="mt-3 text-xs text-red-600">
          {problem === 'action' ? t.settings.outlookActionError : t.settings.outlookLeftBehind}
        </p>
      )}
    </section>
  )
}
