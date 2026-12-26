import type { MapObject, MapPlant } from '../types'

/** A plant on the map, whether it stands on its own or in a pot. */
export function findMapPlant(plants: MapPlant[], objects: MapObject[], plantId: number): MapPlant | null {
  return plants.find((plant) => plant.id === plantId)
    ?? objects.flatMap((object) => object.contained_plants ?? []).find((plant) => plant.id === plantId)
    ?? null
}
