import { useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'

export type PlantFilters = {
  query: string
  area: 'all' | 'tuin' | 'huis'
  type: string
  form: string
}

const NONE: PlantFilters = { query: '', area: 'all', type: 'all', form: 'all' }
const WRITE_DELAY_MS = 250

function read(params: URLSearchParams): PlantFilters {
  const area = params.get('area')
  return {
    query: params.get('q') ?? '',
    area: area === 'tuin' || area === 'huis' ? area : 'all',
    type: params.get('type') || 'all',
    form: params.get('form') || 'all',
  }
}

function write(params: URLSearchParams, filters: PlantFilters): URLSearchParams {
  const next = new URLSearchParams(params)
  const set = (key: string, value: string, none: string) => {
    if (value === none) next.delete(key)
    else next.set(key, value)
  }
  set('q', filters.query, '')
  set('area', filters.area, 'all')
  set('type', filters.type, 'all')
  set('form', filters.form, 'all')
  return next
}

const same = (a: PlantFilters, b: PlantFilters) =>
  a.query === b.query && a.area === b.area && a.type === b.type && a.form === b.form

/**
 * Search and filters of the Plants page. They live in the URL as well, so
 * going back from a plant returns to the same list, and opening Plants from
 * the menu again starts fresh. Call `flush` before leaving for a plant: the
 * URL runs slightly behind the typing.
 */
export function usePlantFilters() {
  const [params, setParams] = useSearchParams()
  const [filters, setFilters] = useState(() => read(params))
  // What the URL holds as far as we know: tells our own writes from navigation.
  const inUrl = useRef(filters)

  useEffect(() => {
    const now = read(params)
    if (same(now, inUrl.current)) return
    inUrl.current = now
    setFilters(now)
  }, [params])

  const flush = useCallback(() => {
    if (same(filters, inUrl.current)) return
    inUrl.current = filters
    setParams((prev) => write(prev, filters), { replace: true })
  }, [filters, setParams])

  // Written after a pause: browsers limit how often the URL may change.
  useEffect(() => {
    const timer = setTimeout(flush, WRITE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [flush])

  const setFilter = useCallback(<K extends keyof PlantFilters>(key: K, value: PlantFilters[K]) => {
    setFilters((prev) => ({ ...prev, [key]: value }))
  }, [])
  const clearFilters = useCallback(() => setFilters(NONE), [])

  return { filters, setFilter, clearFilters, flush }
}
