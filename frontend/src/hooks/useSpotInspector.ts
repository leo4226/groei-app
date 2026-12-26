import { useState, useCallback, useRef } from 'react'
import { apiRequest } from '../api/client'
import type { LightEngine } from '../utils/lightEngine'

export interface SpeciesSuggestion {
  species_id: number
  common_name_nl: string
  common_name_en: string | null
  latin_name: string | null
  tier: 'suitable' | 'marginal' | 'unsuitable'
  avg_shortfall_hours: number
  max_shortfall_hours: number
  sow_window: number[]
  transplant_window: number[]
  harvest_window: number[]
  frost_sensitive: boolean
  interesting_facts_nl: string
  active_months: number[]
  // Biodiversity lens
  is_native?: boolean
  pollinator_value?: number | null
  is_drachtplant?: boolean
  is_streek?: boolean
  is_moth_plant?: boolean
}

export interface SpotInspectorResult {
  x: number
  y: number
  sunByMonth: number[]
  species: SpeciesSuggestion[]
  /** The plants for this spot could not be loaded. */
  failed: boolean
}

export function useSpotInspector(engine?: LightEngine | null, mapId?: number | null) {
  const [result, setResult] = useState<SpotInspectorResult | null>(null)
  const [loading, setLoading] = useState(false)
  // Only the last tap counts: a slower answer for an earlier spot is dropped,
  // and so is one that arrives after the inspector was closed.
  const latest = useRef(0)

  const inspect = useCallback(async (x: number, y: number) => {
    const request = ++latest.current
    setLoading(true)

    const sunByMonth = Array.from({ length: 12 }, (_, i) => {
      if (engine) {
        return engine.getSunHoursAtPosition(x, y, i + 1) ?? 0
      }
      return 0
    })

    try {
      const data = await apiRequest<{ species: SpeciesSuggestion[] }>('POST', '/spots/suitability', {
        body: { x, y, map_id: mapId ?? undefined, sun_by_month: sunByMonth },
      })
      if (request === latest.current) setResult({ x, y, sunByMonth, species: data.species, failed: false })
    } catch {
      if (request === latest.current) setResult({ x, y, sunByMonth, species: [], failed: true })
    } finally {
      if (request === latest.current) setLoading(false)
    }
  }, [engine, mapId])

  const clear = useCallback(() => {
    latest.current++
    setLoading(false)
    setResult(null)
  }, [])

  return { result, loading, inspect, clear }
}
