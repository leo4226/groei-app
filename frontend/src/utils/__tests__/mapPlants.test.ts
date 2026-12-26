import { expect, it } from 'vitest'
import type { MapObject, MapPlant } from '../../types'
import { findMapPlant } from '../mapPlants'

it('finds plants in the ground and in pots', () => {
  const loose = { id: 1 } as MapPlant
  const potted = { id: 2 } as MapPlant
  const objects = [{ id: 1, contained_plants: [potted] } as MapObject]
  expect(findMapPlant([loose], objects, 1)).toBe(loose)
  expect(findMapPlant([loose], objects, 2)).toBe(potted)
  expect(findMapPlant([loose], objects, 3)).toBeNull()
})
