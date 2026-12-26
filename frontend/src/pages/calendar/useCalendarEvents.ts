import { useCallback, useEffect, useRef, useState } from 'react'
import { calendar } from '../../api/client'
import { useFloreren } from '../../store/useFloreren'
import type { CalendarEvent } from './calendarTypes'
import { firstOfMonth, lastOfMonth } from './dateUtils'
import { CARE_RHYTHM_CHANGED_EVENT } from '../../utils/careRhythmEvents'
import { useCareRevision } from './useCareRevision'

/** Ranges looked at since the app opened, so paging through the months doesn't
 *  blank the page each time. Always refreshed behind the scenes, and forgotten
 *  when care changes or someone else signs in. */
const seen = { owner: '', ranges: new Map<string, CalendarEvent[]>() }
const MAX_SEEN = 24

function seenRanges(owner: string) {
  if (seen.owner !== owner) {
    seen.owner = owner
    seen.ranges.clear()
  }
  return seen.ranges
}

export function useCalendarEventRange(
  from: string,
  to: string,
  env?: string,
  pinOverdue = false,
  includeHistory = false,
) {
  const [events, setEvents] = useState<CalendarEvent[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [reloadVersion, setReloadVersion] = useState(0)
  const loadedRangeRef = useRef<string | null>(null)

  const careRevision = useCareRevision()
  const accountId = useFloreren(s => s.me?.id ?? null)
  // Read when a range arrives; the profile arriving is no reason to fetch again.
  const accountIdRef = useRef(accountId)
  accountIdRef.current = accountId
  const retry = useCallback(() => setReloadVersion(version => version + 1), [])
  const rangeKey = `${from}|${to}|${env ?? ''}|${pinOverdue}|${includeHistory}`

  useEffect(() => {
    window.addEventListener(CARE_RHYTHM_CHANGED_EVENT, retry)
    return () => window.removeEventListener(CARE_RHYTHM_CHANGED_EVENT, retry)
  }, [retry])

  useEffect(() => {
    let cancelled = false
    const account = accountIdRef.current
    const ranges = account === null ? null : seenRanges(`${account}|${careRevision}|${reloadVersion}`)
    const earlier = loadedRangeRef.current === rangeKey ? undefined : ranges?.get(rangeKey)
    if (earlier) {
      loadedRangeRef.current = rangeKey
      setEvents(earlier)
    }
    const backgroundRefresh = loadedRangeRef.current === rangeKey
    setLoading(!backgroundRefresh)
    setRefreshing(backgroundRefresh)
    setError(null)
    setRefreshError(null)
    calendar.events(from, to, env, pinOverdue, includeHistory)
      .then(data => {
        if (!cancelled) {
          loadedRangeRef.current = rangeKey
          if (ranges && ranges.size >= MAX_SEEN) ranges.clear()
          ranges?.set(rangeKey, data)
          setEvents(data)
          setLoading(false)
          setRefreshing(false)
        }
      })
      .catch(fetchError => {
        if (!cancelled) {
          const message = String(fetchError?.message ?? fetchError)
          if (backgroundRefresh) setRefreshError(message)
          else setError(message)
          setLoading(false)
          setRefreshing(false)
        }
      })
    return () => { cancelled = true }
  }, [from, to, env, pinOverdue, includeHistory, rangeKey, careRevision, reloadVersion])

  return { events, loading, refreshing, error, refreshError, retry }
}

export function useCalendarEvents(year: number, month1: number, env?: string) {
  return useCalendarEventRange(
    firstOfMonth(year, month1),
    lastOfMonth(year, month1),
    env,
    false,
    true,
  )
}
