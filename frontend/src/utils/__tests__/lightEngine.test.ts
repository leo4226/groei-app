import { describe, expect, it } from 'vitest'
import { createLightEngine } from '../lightEngine'
import { mapScalePxPerM } from '../gardenFromCanvas'

/** The same 10 x 10 m garden with a 2 m wall on its left side, at any scale. */
function garden(scalePxPerM: number) {
  const m = (metres: number) => metres * scalePxPerM
  return createLightEngine({
    lat: 52.3731, lon: 4.8926, bearing: 0, scalePxPerM, gardenPerimeter: null,
    gardenBounds: { minX: 0, minY: 0, maxX: m(10), maxY: m(10) },
    shadowCasters: [{ id: 'wall', label: '', type: 'rect', x: 0, y: 0, width: m(0.2), height: m(10), heightCm: 200, opacity: 1 }],
  })
}

describe('light engine', () => {
  it('gives the same sun in the same garden, whatever scale it was drawn at', () => {
    for (const metres of [0.5, 1.5, 3, 6]) {
      const reference = garden(46).getSunHoursAtPosition(metres * 46, 5 * 46, 6)!
      expect(garden(20).getSunHoursAtPosition(metres * 20, 5 * 20, 6)).toBeCloseTo(reference, 5)
    }
    const shadowEnd = (scale: number) => {
      const engine = garden(scale)
      const path = engine.getShadows({ isUp: true, altitudeDeg: 45, azimuthDeg: 270 } as never)[0].pathD
      return Math.max(...[...path.matchAll(/([\d.-]+),/g)].map((x) => Number(x[1]))) / scale
    }
    expect(shadowEnd(20)).toBeCloseTo(shadowEnd(46), 1)
    expect(shadowEnd(46)).toBeCloseTo(2.2, 1)
  })

  it('reads one point without computing the map, and equals the map there', async () => {
    const engine = garden(46)
    const direct = engine.getSunHoursAtPosition
    const cell = (await engine.computeHeatmap(6)).find((c) => c.x > 60 && c.y > 200)!
    expect(direct(cell.x + cell.w / 2, cell.y + cell.h / 2, 6)).toBeCloseTo(cell.sunHours, 10)
    expect(direct(-5, 10, 6)).toBeNull()
  })

  it('falls back to the default scale for maps without one', () => {
    expect(mapScalePxPerM(null)).toBe(46)
    expect(mapScalePxPerM({ scale_px_per_m: 0 })).toBe(46)
    expect(mapScalePxPerM({ scale_px_per_m: 20 })).toBe(20)
  })
})
