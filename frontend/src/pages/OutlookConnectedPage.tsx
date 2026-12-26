import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { outlookCalendar } from '../api/client'
import { useT } from '../context/LanguageContext'

type Result = 'busy' | 'done' | 'cancelled' | 'expired' | 'failed'

/** Where Microsoft sends the member back to after signing in. */
export default function OutlookConnectedPage() {
  const t = useT()
  const [result, setResult] = useState<Result>('busy')
  const started = useRef(false)

  useEffect(() => {
    // The code works once, so a second run of this effect must not spend it.
    if (started.current) return
    started.current = true
    const params = new URLSearchParams(window.location.search)
    const code = params.get('code')
    const state = params.get('state')
    // Out of the address bar and the history straight away.
    window.history.replaceState(window.history.state, '', window.location.pathname)
    if (!code || !state) {
      setResult(params.get('error') === 'access_denied' ? 'cancelled' : 'failed')
      return
    }
    outlookCalendar.connect(code, state)
      .then(() => setResult('done'))
      .catch((error: { status?: number }) => setResult(error?.status === 400 ? 'expired' : 'failed'))
  }, [])

  const text = {
    busy: t.settings.outlookPageBusy,
    done: t.settings.outlookPageDone,
    cancelled: t.settings.outlookPageCancelled,
    expired: t.settings.outlookPageExpired,
    failed: t.settings.outlookPageFailed,
  }[result]

  return (
    <div className="mx-auto max-w-md px-4 py-16 text-center">
      <h1 className="font-heading text-2xl font-medium text-text">{t.settings.outlookPageTitle}</h1>
      <p className="mt-4 text-sm leading-relaxed text-text-soft" role={result === 'busy' || result === 'done' ? 'status' : 'alert'}>
        {text}
      </p>
      {result !== 'busy' && (
        <Link
          to="/settings"
          className="mt-6 inline-flex min-h-11 items-center justify-center rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-white"
        >
          {t.settings.outlookPageBack}
        </Link>
      )}
    </div>
  )
}
