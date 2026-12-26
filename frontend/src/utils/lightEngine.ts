import { getSunPosition } from './sunCalc'
import { computeShadows } from './shadowGeometry'
import { computeHeatmap, sampleSunDay, sunMinutesAt } from './heatmapCalc'
import { pointInPolygon } from './svgCoords'
import type { SunPosition } from './sunCalc'
import type { ShadowPolygon } from './shadowGeometry'
import type { HeatmapCell, GardenBounds } from './heatmapCalc'
import type { ShadowCaster } from './gardenStructures'

export interface MapLightConfig {
  lat: number
  lon: number
  bearing: number
  shadowCasters: ShadowCaster[]
  gardenBounds: GardenBounds
  gardenPerimeter: [number, number][] | null
  /** The map's own scale; heights are stored in cm, positions in px. */
  scalePxPerM: number
}

export interface LightEngine {
  getSunPosition(month: number, hour: number): SunPosition | null
  getShadows(sunPosition: SunPosition): ShadowPolygon[]
  computeHeatmap(month: number): Promise<HeatmapCell[]>
  /** Sun at one point, without computing the whole map. Null outside the garden. */
  getSunHoursAtPosition(x: number, y: number, month: number): number | null
}

const INTERVAL_MIN = 10

export function createLightEngine(config: MapLightConfig): LightEngine {
  const { lat, lon, bearing, shadowCasters, gardenBounds, gardenPerimeter, scalePxPerM } = config
  const pxPerCm = scalePxPerM / 100
  const cache = new Map<number, HeatmapCell[]>()

  function isInGarden(x: number, y: number): boolean {
    if (gardenPerimeter && gardenPerimeter.length >= 3) return pointInPolygon(x, y, gardenPerimeter)
    return x >= gardenBounds.minX && x <= gardenBounds.maxX && y >= gardenBounds.minY && y <= gardenBounds.maxY
  }

  return {
    getSunPosition(month, hour) {
      const h = Math.floor(hour)
      const m = Math.round((hour - h) * 60)
      const date = new Date(new Date().getFullYear(), month - 1, 15, h, m, 0, 0)
      return getSunPosition(date, lat, lon)
    },

    getShadows(sunPosition) {
      return computeShadows(sunPosition, shadowCasters, bearing, pxPerCm)
    },

    computeHeatmap(month) {
      if (cache.has(month)) return Promise.resolve(cache.get(month)!)
      return new Promise(resolve =>
        setTimeout(() => {
          const cells = computeHeatmap(month, 0.15, INTERVAL_MIN, lat, lon, bearing, shadowCasters, gardenBounds, gardenPerimeter ?? undefined, pxPerCm)
          cache.set(month, cells)
          resolve(cells)
        }, 0)
      )
    },

    getSunHoursAtPosition(x, y, month) {
      if (!isInGarden(x, y)) return null
      const samples = sampleSunDay(month, INTERVAL_MIN, lat, lon, bearing, shadowCasters, pxPerCm)
      return sunMinutesAt(x, y, samples, INTERVAL_MIN) / 60
    },
  }
}
