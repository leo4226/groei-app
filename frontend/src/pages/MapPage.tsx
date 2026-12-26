import { useState, useCallback, useMemo, useEffect, useRef, lazy, Suspense } from 'react'
import { createPortal } from 'react-dom'
import { useParams, useNavigate, useLocation } from 'react-router-dom'
import type { MapPlant, MapObject, CanvasData, GroundZone, WeatherWarningGroupOut } from '../types'
import MapView from '../components/map/MapView'
import type { LabelMode } from '../components/map/PlantsLayer'
import MapTopBar from '../components/map/MapTopBar'
import MapActionCluster from '../components/map/MapActionCluster'
import MapBottomSheet, { type SheetMode } from '../components/map/MapBottomSheet'
import CareNeedsList from '../components/map/CareNeedsList'
import GlobalCareSheet from '../components/map/GlobalCareSheet'
import WeatherPill from '../components/map/WeatherPill'
import FirstRunOverlay from '../components/map/FirstRunOverlay'
import GardenBiodiversityCard from '../components/GardenBiodiversityCard'
import PlantQuickSheet from '../components/sheets/PlantQuickSheet'
import ObjectQuickSheet from '../components/sheets/ObjectQuickSheet'
import FixedPlantSheet from '../components/sheets/FixedPlantSheet'
import type { FixedPlant } from '../constants/fixedPlants'
import SunControls from '../components/sun/SunControls'
import GrowHereSheet from '../components/sheets/GrowHereSheet'
import SpotInspectorSheet from '../components/sheets/SpotInspectorSheet'
import WaterLogSheet from '../components/sheets/WaterLogSheet'
import MapWateringRoundSheet from '../components/sheets/MapWateringRoundSheet'
import { useSunVisualization } from '../hooks/useSunVisualization'
import DebugSvfOverlay from '../components/sun/DebugSvfOverlay'
import SunDebugOverlay from '../components/map/SunDebugOverlay'
import { useMapData } from '../hooks/useMapData'
import { useGardenFertilize } from '../hooks/useGardenActions'
import { useMapWateringRound } from '../hooks/useMapWateringRound'
import { useUndoableRemove } from '../hooks/useUndoableRemove'
import { useFloreren } from '../store/useFloreren'
import { useCapabilities } from '../hooks/useCapabilities'
import ReadOnlyBanner from '../components/ui/ReadOnlyBanner'
import * as clientApis from '../api/client'
import type { PageContext } from '../api/chat'
import { useT } from '../context/LanguageContext'
import { CANVAS_TOP_CLASS, CHROME_TOP_CLASS, CHROME_TOP_ROW2_CLASS, CHROME_LEFT_CLASS, CHROME_RIGHT_CLASS } from '../components/safeAreaLayout'
import { bucketFor } from '../utils/lightQuality'
import { localIsoDate } from '../utils/dateFormat'
import { isInsideZone } from '../utils/svgCoords'
import { findMapPlant } from '../utils/mapPlants'
import UnplacedPlantsTray from '../components/map/UnplacedPlantsTray'
import { selectUnplacedPlants, viewboxCenter } from '../components/map/unplacedPlants'
const GameSetupSheet = lazy(() => import('../components/game/GameSetupSheet'))

export default function MapPage() {
  const t = useT()
  const { slug = 'garden' } = useParams()
  const navigate = useNavigate()
  const location = useLocation()
  const maps = useFloreren((s) => s.maps)
  const loadMaps = useFloreren((s) => s.loadMaps)
  const allPlants = useFloreren((s) => s.plants)
  const loadPlantsStore = useFloreren((s) => s.loadPlants)
  const warningSummary = useFloreren((s) => s.warningSummary)
  const loadWarningSummary = useFloreren((s) => s.loadWarningSummary)
  const hasLoaded = useFloreren((s) => s.hasLoaded)
  const activeUserId = useFloreren((s) => s.activeUserId)
  const setAssistantPageContext = useFloreren((s) => s.setAssistantPageContext)
  const { canEdit, isViewer } = useCapabilities()
  // Fallback only: on a cold start the App's load() is about to fetch the
  // plants, and asking here too sent the same request twice.
  useEffect(() => {
    const store = useFloreren.getState()
    if (store.hasLoaded && !store.isLoading && store.plants.length === 0) loadPlantsStore()
  }, [loadPlantsStore])
  // Cross-garden care needs power the bottom sheet's global view.
  useEffect(() => {
    if (!warningSummary) loadWarningSummary()
  }, [loadWarningSummary])

  const mapData = useMapData(slug)
  const { refresh: refreshMapData } = mapData
  const { map, plants, objects, secondaryMarkers, groundZones, loading, patchPlant } = mapData
  const {
    data: wateringRoundData,
    isOpen: wateringRoundOpen,
    loading: wateringRoundLoading,
    saving: wateringRoundSaving,
    error: wateringRoundError,
    open: openWateringRound,
    close: closeWateringRound,
    complete: completeWateringRound,
    undo: undoWateringRound,
  } = useMapWateringRound(map?.id ?? null)
  const [wateringDate, setWateringDate] = useState(
    () => localIsoDate(),
  )

  // Persist last visited map so BottomNav can return here directly.
  useEffect(() => {
    localStorage.setItem('lastMapSlug', slug)
  }, [slug])

  // Force refresh when navigating back to this map (location.key changes on
  // popstate). Not on the first render, and not when the map itself changed:
  // useMapData loads on mount and on a new slug by itself, and this effect
  // firing then too fetched the map, its items and its ground zones twice.
  const seenLocation = useRef({ key: location.key, slug })
  useEffect(() => {
    const previous = seenLocation.current
    seenLocation.current = { key: location.key, slug }
    if (previous.key === location.key || previous.slug !== slug) return
    refreshMapData()
  }, [location.key, slug, refreshMapData])
  const fertilize = useGardenFertilize()
  const undo = useUndoableRemove()

  // Load full map list for the indoor/outdoor toggle
  // Same as the plants above: only when the app-wide load left it empty.
  useEffect(() => {
    const store = useFloreren.getState()
    if (store.hasLoaded && !store.isLoading && store.maps.length === 0) loadMaps()
  }, [loadMaps])

  const unplacedPlants = useMemo(() => selectUnplacedPlants(allPlants), [allPlants])

  const mapWaterStatus = useMemo(() => {
    const mappedPlants = [
      ...plants,
      ...objects.flatMap((object) => object.contained_plants ?? []),
    ]
    const waterWarnings = mappedPlants.flatMap((plant) => plant.warnings ?? [])
      .filter((warning) => warning.care_type === 'water')
    if (waterWarnings.some((warning) => warning.severity === 'urgent')) return 'dry' as const
    if (waterWarnings.length > 0) return 'thirsty' as const
    return 'hydrated' as const
  }, [objects, plants])

  // Any change on the map that was not saved says so; before, it only reached
  // the console and the map looked as if it had worked.
  const [notSaved, setNotSaved] = useState(false)
  const showNotSaved = useCallback(() => setNotSaved(true), [])
  useEffect(() => {
    if (!notSaved) return
    const timer = setTimeout(() => setNotSaved(false), 6000)
    return () => clearTimeout(timer)
  }, [notSaved])
  const attempt = useCallback(async (change: () => Promise<unknown>): Promise<boolean> => {
    setNotSaved(false)
    try {
      await change()
      return true
    } catch (error) {
      console.error('Change on the map was not saved:', error)
      setNotSaved(true)
      return false
    }
  }, [])

  const handlePlaceUnplaced = useCallback(async (plantId: number) => {
    if (!map) return
    const pos = viewboxCenter(map.viewbox)
    await attempt(async () => {
      await clientApis.plants.setPosition(plantId, {
        map_id: map.id,
        map_x: pos.x,
        map_y: pos.y,
        ground_zone_id: null,
      })
      await Promise.all([refreshMapData(), loadPlantsStore()])
    })
  }, [map, refreshMapData, loadPlantsStore, attempt])

  // What was tapped is only remembered; what the sheets show is looked up in
  // the map as last loaded, so they follow every change and close when it goes.
  const [tappedPlant, setSelectedPlant] = useState<MapPlant | null>(null)
  const [tappedObject, setSelectedObject] = useState<MapObject | null>(null)
  const selectedPlant = useMemo(
    () => (tappedPlant ? findMapPlant(plants, objects, tappedPlant.id) : null),
    [tappedPlant, plants, objects],
  )
  const selectedObject = useMemo(
    () => (tappedObject ? objects.find((object) => object.id === tappedObject.id) ?? null : null),
    [tappedObject, objects],
  )
  const [selectedFixedPlant, setSelectedFixedPlant] = useState<FixedPlant | null>(null)
  // Label display mode (#454): 'off' (names only on tap), 'smart' (NEW DEFAULT —
  // #451 priority + #453 zoom gate reveal meaningful names, more as you zoom),
  // 'all' (every name, decluttered). Persisted in localStorage; any missing,
  // legacy, or invalid value falls back to 'smart'. See
  // docs/plans/2026-06-27-map-density-multiplicity-plan.md
  const [labelMode, setLabelModeState] = useState<LabelMode>(() => {
    const stored = localStorage.getItem('floreren-label-mode')
    return stored === 'off' || stored === 'smart' || stored === 'all' ? stored : 'smart'
  })
  const setLabelMode = useCallback((mode: LabelMode) => {
    localStorage.setItem('floreren-label-mode', mode)
    setLabelModeState(mode)
  }, [])
  // Per-plant warning badges are capped to one (most-urgent) on the canvas; this
  // toggle hides them entirely. On by default. Full list lives in the sheets.
  const [showWarnings, setShowWarnings] = useState(true)
  const [highlightedWeatherWarningId, setHighlightedWeatherWarningId] = useState<string | null>(null)
  const [biodiversityModalOpen, setBiodiversityModalOpen] = useState(false)
  const [showGameSetup, setShowGameSetup] = useState(false)
  const [moveMode, setMoveMode] = useState(false)
  const [targetedMove, setTargetedMove] = useState<{ plantId: number; relockAfterMove: boolean } | null>(null)
  const moveModeActive = moveMode || targetedMove !== null
  // Tap-to-place: the plant we're adding an extra spot for (null = not placing).
  const [placingPlant, setPlacingPlant] = useState<MapPlant | null>(null)

  const highlightedWeatherWarning = useMemo(
    () => warningSummary?.weather_warnings?.find(
      (warning) => warning.warning_id === highlightedWeatherWarningId,
    ) ?? null,
    [warningSummary, highlightedWeatherWarningId],
  )
  const highlightedWeatherPlantIds = useMemo(
    () => highlightedWeatherWarning
      ? new Set(highlightedWeatherWarning.affected_plant_ids)
      : undefined,
    [highlightedWeatherWarning],
  )
  const handleHighlightWeatherWarning = useCallback((warning: WeatherWarningGroupOut | null) => {
    setHighlightedWeatherWarningId(warning?.warning_id ?? null)
  }, [])

  const handleAddPlacement = useCallback((plant: MapPlant) => {
    setSelectedPlant(null)
    setPlacingPlant(plant)
  }, [])

  const handlePlacementTap = useCallback(async (x: number, y: number) => {
    if (!placingPlant || !map) return
    // Stay in placing mode when it fails, so the next tap tries again.
    const saved = await attempt(async () => {
      await clientApis.plants.addPlacement(placingPlant.id, { map_id: map.id, map_x: x, map_y: y })
      await refreshMapData()
    })
    if (saved) setPlacingPlant(null)
  }, [placingPlant, map, refreshMapData, attempt])

  const handleSecondaryMarkerTap = useCallback((plantId: number) => {
    const plant = findMapPlant(plants, objects, plantId)
    if (plant) setSelectedPlant(plant)
    else navigate(`/plants/${plantId}`)
  }, [plants, objects, navigate])

  const handleDeletePlacement = useCallback(async (plantId: number, placementId: number) => {
    await attempt(async () => {
      await clientApis.plants.deletePlacement(plantId, placementId)
      await refreshMapData()
    })
  }, [refreshMapData, attempt])

  const handleUpdatePlacementPhase = useCallback(async (plantId: number, placementId: number, phase: string) => {
    await attempt(async () => {
      await clientApis.plants.updatePlacement(plantId, placementId, { phase })
      await refreshMapData()
    })
  }, [refreshMapData, attempt])

  // Arriving from another garden's care list (focusPlantId in nav state):
  // auto-open that plant's sheet once this map's plants have loaded.
  useEffect(() => {
    const focusId = (location.state as { focusPlantId?: number } | null)?.focusPlantId
    if (!focusId) return
    const plant = findMapPlant(plants, objects, focusId)
    if (plant) {
      setSelectedObject(null)
      setSelectedPlant(plant)
      navigate(location.pathname, { replace: true, state: null })
    }
  }, [location.state, plants, objects, navigate, location.pathname])

  const isOutdoor = !map || map.map_type !== 'indoor'
  const mapLat = map?.lat ?? undefined
  const mapLon = map?.lon ?? undefined
  const mapBearing = map?.bearing ?? undefined

  // Parse canvas_data (must come before any useMemo that references it)
  const canvasData = useMemo((): CanvasData | null => {
    if (!map?.canvas_data) return null
    try { return JSON.parse(map.canvas_data) as CanvasData } catch { return null }
  }, [map?.canvas_data])

  // First-run onboarding: show the overlay only for genuinely-new gardens —
  // no plants anywhere, or the user's only map has no layout drawn yet. The
  // overlay itself owns dismissal + auto-dismiss once both steps are done.
  const hasZones = (canvasData?.zones?.length ?? 0) > 0
  const showFirstRun = hasLoaded && (allPlants.length === 0 || (maps.length === 1 && !hasZones))

  // Derive plantable soil zones from canvas_data, merging soil_note from API
  const soilGroundZones = useMemo((): GroundZone[] => {
    if (!canvasData) return []
    return canvasData.zones
      .filter(z => z.type === 'soil')
      .map(z => {
        const apiZone = groundZones.find(gz => gz.id === z.id)
        return {
          id: z.id,
          map_id: map!.id,
          name: z.label || t.mapPage.soilDefaultName,
          zone_type: 'soil' as const,
          polygon: JSON.stringify([
            [z.x, z.y],
            [z.x + z.width, z.y],
            [z.x + z.width, z.y + z.height],
            [z.x, z.y + z.height],
          ]),
          soil_note: z.soil_note ?? apiZone?.soil_note ?? null,
        }
      })
  }, [canvasData, map, groundZones, t.mapPage.soilDefaultName])

  const sun = useSunVisualization({ isOutdoor, lat: mapLat, lon: mapLon, bearing: mapBearing, canvasData, plants, mapId: map?.id ?? null })

  useEffect(() => {
    const context: Partial<PageContext> = { map_slug: slug }

    const applyZone = (zone: GroundZone | null | undefined) => {
      if (!zone) return
      context.ground_zone_id = zone.id
      context.ground_zone_name = zone.name
      context.ground_zone_type = zone.zone_type
    }

    const applyPoint = (x: number, y: number) => {
      context.clicked_map_x = Math.round(x * 10) / 10
      context.clicked_map_y = Math.round(y * 10) / 10
      applyZone(isInsideZone(x, y, soilGroundZones))
    }

    if (selectedPlant) {
      context.selected_plant_id = selectedPlant.id
      applyPoint(selectedPlant.map_x, selectedPlant.map_y)
      applyZone(soilGroundZones.find((zone) => zone.id === selectedPlant.ground_zone_id))
    } else if (selectedObject) {
      context.selected_object_id = selectedObject.id
      if (selectedObject.map_x != null && selectedObject.map_y != null) {
        applyPoint(selectedObject.map_x, selectedObject.map_y)
      }
    }

    const inspectorResult = sun.inspectorResult
    if (inspectorResult) {
      applyPoint(inspectorResult.x, inspectorResult.y)
      const directSunHours = inspectorResult.sunByMonth[new Date().getMonth()] ?? 0
      context.direct_sun_hours = directSunHours
      const inspectorCell = sun.cells.find((cell) =>
        inspectorResult.x >= cell.x && inspectorResult.x <= cell.x + cell.w &&
        inspectorResult.y >= cell.y && inspectorResult.y <= cell.y + cell.h
      )
      if (inspectorCell) {
        context.sky_view_factor = inspectorCell.skyOpenness
        context.light_bucket = bucketFor(directSunHours, inspectorCell.skyOpenness)
      }
    } else if (sun.tappedCell) {
      const cell = sun.tappedCell
      const x = cell.x + cell.w / 2
      const y = cell.y + cell.h / 2
      applyPoint(x, y)
      context.direct_sun_hours = cell.sunHours
      context.sky_view_factor = cell.skyOpenness
      context.light_bucket = bucketFor(cell.sunHours, cell.skyOpenness)
    }

    setAssistantPageContext(context)
    return () => setAssistantPageContext(null)
  }, [
    selectedObject,
    selectedPlant,
    setAssistantPageContext,
    slug,
    soilGroundZones,
    sun.cells,
    sun.inspectorResult,
    sun.tappedCell,
  ])

  const attentionCount = useMemo(() => {
    const containedPlants = objects.flatMap((o) => o.contained_plants ?? [])
    const all = [...plants, ...containedPlants]
    return all.filter((plant) => {
      const warnings = plant.warnings?.length
        ? plant.warnings
        : plant.top_warning ? [plant.top_warning] : []
      return warnings.some(
        (warning) => warning.care_type !== 'heat_protect' && warning.care_type !== 'frost_protect',
      )
    }).length
  }, [plants, objects])

  // Once cross-garden warnings are loaded, the sheet shows every garden's
  // needs; until then it falls back to this map's own care list + count.
  const useGlobalCare = !!warningSummary
  const globalAttentionCount = useMemo(() => {
    if (!warningSummary) return attentionCount
    const activeWeatherWarnings = (warningSummary.weather_warnings ?? []).filter(
      (warning) => !warning.acknowledged_at,
    ).length
    return warningSummary.buckets.nu.length
      + warningSummary.buckets.vandaag.length
      + activeWeatherWarnings
  }, [warningSummary, attentionCount])

  const sheetMode: SheetMode = sun.active && isOutdoor ? 'sun' : 'care'

  const handlePlantTap = (plant: MapPlant) => {
    setSelectedObject(null)
    setSelectedPlant(plant)
  }

  // Tap a plant in the global care list: pan to it here, or jump to its garden.
  const handleGlobalPlantTap = (plantId: number, mapName: string | null) => {
    const targetMap = mapName ? maps.find((m) => m.name === mapName) : null
    if (targetMap && targetMap.slug !== slug) {
      navigate(`/map/${targetMap.slug}`, { state: { focusPlantId: plantId } })
      return
    }
    const plant = findMapPlant(plants, objects, plantId)
    if (plant) handlePlantTap(plant)
    else navigate(`/plants/${plantId}`)
  }

  const handleObjectTap = (object: MapObject) => {
    if (object.contained_plants?.length === 1) {
      setSelectedObject(null)
      setSelectedPlant(object.contained_plants[0])
      return
    }
    setSelectedPlant(null)
    setSelectedObject(object)
  }

  const handleCloseSheet = () => {
    setSelectedPlant(null)
    setSelectedObject(null)
  }

  const handleOpenDetails = (type: 'plant' | 'object', id: number) => {
    if (type === 'plant') {
      const plant = plants.find((p) => p.id === id)
      if (plant) handlePlantTap(plant)
    } else {
      const obj = objects.find((o) => o.id === id)
      if (obj) handleObjectTap(obj)
    }
  }

  const { removePlant, duplicate: mapDuplicate, refresh, loadFailed } = mapData
  const { trigger: undoTrigger } = undo

  const endMoveMode = useCallback(async () => {
    const move = targetedMove
    setMoveMode(false)
    setTargetedMove(null)
    if (move?.relockAfterMove) {
      await attempt(() => clientApis.plants.setLock(move.plantId, true))
      await refresh()
    }
  }, [targetedMove, refresh, attempt])

  const handleToggleMoveMode = useCallback(() => {
    if (moveModeActive) {
      void endMoveMode()
      return
    }
    handleCloseSheet()
    setTargetedMove(null)
    setMoveMode(true)
  }, [moveModeActive, endMoveMode])

  const handleMovePlantOnMap = useCallback(async (plant: MapPlant) => {
    handleCloseSheet()
    setMoveMode(false)
    const relockAfterMove = plant.is_locked
    if (relockAfterMove) {
      if (!await attempt(() => clientApis.plants.setLock(plant.id, false))) return
      await refresh()
    }
    setTargetedMove({ plantId: plant.id, relockAfterMove })
  }, [refresh, attempt])

  const handlePlantMoveComplete = useCallback(async (plantId: number) => {
    if (targetedMove?.plantId !== plantId) return
    const move = targetedMove
    setTargetedMove(null)
    setMoveMode(false)
    if (move.relockAfterMove) {
      await attempt(() => clientApis.plants.setLock(plantId, true))
    }
    await refresh()
  }, [targetedMove, refresh, attempt])

  const handleCareAction = useCallback(async () => {
    await refresh()
  }, [refresh])

  const handlePositionUpdate = useCallback(async () => {
    await refresh()
  }, [refresh])

  const handleObjectAction = useCallback(async () => {
    setSelectedObject(null)
    await refresh()
  }, [refresh])

  const refreshCareSurfaces = useCallback(async () => {
    await Promise.all([
      refresh(),
      loadPlantsStore(),
      loadWarningSummary(),
    ])
  }, [loadPlantsStore, loadWarningSummary, refresh])

  const handleWateringRoundOpen = useCallback(() => {
    setWateringDate(localIsoDate())
    void openWateringRound()
  }, [openWateringRound])

  const handleWateringRoundComplete = useCallback(async (
    completedAt: string,
    scheduleIds: number[],
  ) => {
    if (activeUserId == null) return
    try {
      await completeWateringRound(completedAt, activeUserId, scheduleIds)
      await refreshCareSurfaces()
    } catch {
      // The hook keeps the sheet open and exposes its error state for retry.
    }
  }, [activeUserId, completeWateringRound, refreshCareSurfaces])

  const handleWateringRoundUndo = useCallback(async (operationId: number) => {
    try {
      await undoWateringRound(operationId)
      await refreshCareSurfaces()
    } catch {
      // Conflict-safe backend rejection leaves current care state unchanged.
    }
  }, [refreshCareSurfaces, undoWateringRound])

  const handleFertilizeSave = useCallback(async () => {
    if (await attempt(fertilize.save)) await refresh()
  }, [fertilize, refresh, attempt])

  const handleFertilizeDelete = useCallback(async () => {
    if (await attempt(fertilize.deleteLast)) await refresh()
  }, [fertilize, refresh, attempt])

  const handleRemovePlant = useCallback(async (plantId: number) => {
    await attempt(async () => {
      const info = await removePlant(plantId)
      if (info) undoTrigger(info)
    })
  }, [removePlant, undoTrigger, attempt])

  const handleDuplicate = useCallback(async (plantId: number) => {
    await attempt(() => mapDuplicate(plantId))
  }, [mapDuplicate, attempt])

  if (loading && !map) {
    return (
      <div className="flex flex-col h-full p-4 overflow-hidden">
        <div className="h-8 w-32 bg-surface rounded-lg animate-pulse mb-4 shrink-0" />
        <div className="flex-1 bg-surface rounded-2xl animate-pulse" />
      </div>
    )
  }

  if (!map) {
    return (
      <div className="p-4 text-center text-text-muted">
        <p role={loadFailed ? 'alert' : undefined}>{loadFailed ? t.mapPage.loadFailed : t.mapSettings.notFound}</p>
        {loadFailed && (
          <button type="button" onClick={() => void refresh()} className="mt-3 min-h-[44px] rounded-full bg-primary px-5 text-sm font-semibold text-white">
            {t.common.retry}
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="relative h-full [@media(orientation:landscape) and (max-height:500px)]:h-dvh overflow-hidden">
      {/* Map fills safe area between top pills and bottom sheet */}
      <div className={`absolute bottom-14 left-0 right-0 ${CANVAS_TOP_CLASS}`}>
        <MapView
          map={map}
          plants={plants}
          objects={objects}
          onPlantTap={handlePlantTap}
          onObjectTap={handleObjectTap}
          onMapTap={handleCloseSheet}
          onPositionUpdate={handlePositionUpdate}
          onOpenDetails={handleOpenDetails}
          onRemoveItem={handleRemovePlant}
          onSaveFailed={showNotSaved}
          onFixedPlantTap={setSelectedFixedPlant}
          moveMode={moveMode}
          movePlantId={targetedMove?.plantId ?? null}
          onPlantMoveComplete={handlePlantMoveComplete}
          onPlantUpdated={patchPlant}
          placingPlantId={placingPlant?.id ?? null}
          onPlacementTap={handlePlacementTap}
          secondaryMarkers={secondaryMarkers}
          onSecondaryMarkerTap={handleSecondaryMarkerTap}
          labelMode={labelMode}
          showWarnings={showWarnings}
          highlightedWeatherPlantIds={highlightedWeatherPlantIds}
          sunModeActive={sun.active}
          shadows={sun.shadows}
          sunPosition={sun.sunPosition}
          heatmapCells={sun.cells}
          heatmapCalculating={sun.isCalculating}
          heatmapLayer="sun_hours"
          heatmapProfile={sun.isHeatmapActive ? sun.profile : undefined}
          onHeatmapCellTap={sun.isHeatmapActive ? sun.handleCellTap : undefined}
          gardenPerimeter={sun.gardenPerimeter}
          gardenBounds={sun.gardenBounds}
          gardenViewBox={sun.gardenViewBox}
          debugOverlay={(() => {
            const gb = sun.gardenBounds
            const boundsRect = gb
              ? { x: gb.minX, y: gb.minY, width: gb.maxX - gb.minX, height: gb.maxY - gb.minY }
              : null
            const debugParam = new URLSearchParams(window.location.search).get('debug')
            if (debugParam === 'sun' && boundsRect && mapLat != null && mapLon != null && mapBearing != null) {
              return (
                <SunDebugOverlay
                  sunPosition={sun.sunPosition}
                  bearing={mapBearing}
                  gardenBounds={boundsRect}
                  lat={mapLat}
                  lon={mapLon}
                  shadowCasters={sun.shadowCasters}
                />
              )
            }
            if (sun.isHeatmapActive && sun.tappedCell && boundsRect) {
              return (
                <DebugSvfOverlay
                  cell={sun.tappedCell}
                  obstructions={sun.gardenObstructions}
                  gardenBounds={boundsRect}
                />
              )
            }
            return undefined
          })()}
        />
      </div>

      {/* Top-left: garden pill — z-30 so its map-switch dropdown overlays the
          unplaced-plants tray (z-20) stacked directly below it */}
      <div className={`absolute z-30 landscape-mobile-hide ${CHROME_TOP_CLASS} ${CHROME_LEFT_CLASS}`}>
        <MapTopBar map={map} allMaps={maps} labelMode={labelMode} onSetLabelMode={setLabelMode} showWarnings={showWarnings} onToggleWarnings={() => setShowWarnings((v: boolean) => !v)} />
      </div>

      {/* Left, below the garden pill: unplaced-plants tray */}
      <div className={`absolute z-20 landscape-mobile-hide ${CHROME_TOP_ROW2_CLASS} ${CHROME_LEFT_CLASS}`}>
        <UnplacedPlantsTray plants={unplacedPlants} onPlace={handlePlaceUnplaced} />
      </div>

      {/* Read-only banner for viewer accounts — centered under the top chrome. */}
      {isViewer && (
        <div className={`absolute z-40 left-1/2 -translate-x-1/2 landscape-mobile-hide ${CHROME_TOP_ROW2_CLASS}`}>
          <ReadOnlyBanner className="max-w-[calc(100vw-2rem)] shadow-sm" />
        </div>
      )}

      {/* Action cluster: top-right in portrait, bottom-center in landscape */}
      <div className={`absolute z-20 flex flex-col items-end gap-2 md:gap-3 landscape-action-bottom ${CHROME_TOP_CLASS} ${CHROME_RIGHT_CLASS}`}>
        <MapActionCluster
          isOutdoor={isOutdoor}
          waterStatus={mapWaterStatus}
          lastWateredAt={wateringRoundData?.history[0]?.completed_at ?? null}
          canEdit={canEdit}
          sunActive={sun.active}
          sunAvailable={sun.available}
          inspectorMode={sun.inspectorMode}
          moveModeActive={moveModeActive}
          onWater={handleWateringRoundOpen}
          onFertilize={fertilize.togglePicker}
          onToggleSun={sun.toggle}
          onToggleInspector={sun.toggleInspectorMode}
          onToggleMoveMode={handleToggleMoveMode}
          onAddPlant={() => navigate('/plants/add', { state: { fromMap: location.pathname } })}
          onNewGame={() => setShowGameSetup(true)}
        />
        <div className="landscape-mobile-hide">
          {isOutdoor && slug && <GardenBiodiversityCard slug={slug} mode="pill" onModalOpenChange={setBiodiversityModalOpen} />}
        </div>
        {isOutdoor && mapLat != null && mapLon != null && (
          <div className="landscape-mobile-hide">
            <WeatherPill lat={mapLat} lon={mapLon} />
          </div>
        )}
      </div>

      {moveModeActive && (
        <div className="absolute bottom-16 left-0 right-0 z-40 landscape-mobile-hide bg-surface/85 backdrop-blur-lg border-t border-border/60 px-4 py-2.5 flex items-center justify-between animate-slide-up">
          <span className="text-sm font-medium text-text leading-snug">
            {targetedMove ? t.mapPage.moveOnePlantHint : t.mapPage.moveModeHint}
          </span>
          <button
            type="button"
            onClick={() => void endMoveMode()}
            className="rounded-full bg-primary px-4 py-1.5 text-sm font-semibold text-white active:scale-95 transition-transform shrink-0 min-h-[44px] flex items-center"
          >
            {t.mapPage.moveModeDone}
          </button>
        </div>
      )}

      {placingPlant && (
        <div className={`absolute left-1/2 -translate-x-1/2 z-50 landscape-mobile-hide ${CHROME_TOP_ROW2_CLASS} rounded-2xl border border-border bg-surface/95 px-3.5 py-2.5 shadow-lg flex items-center gap-3 max-w-[85vw]`} style={{ backdropFilter: 'blur(10px)' }}>
          <span className="font-heading text-xs text-text-soft leading-snug">
            {t.mapPage.placeSpotHint(placingPlant.name)}
          </span>
          <button
            type="button"
            onClick={() => setPlacingPlant(null)}
            className="rounded-full border border-border px-3 py-1.5 text-xs font-semibold text-text-soft active:scale-95 transition-transform shrink-0"
          >
            {t.common.cancel}
          </button>
        </div>
      )}

      {/* Bottom sheet — care needs OR sun controls */}
      <div className="landscape-mobile-hide">
        <MapBottomSheet
          mode={sheetMode}
          attentionCount={useGlobalCare ? globalAttentionCount : attentionCount}
          careScope={useGlobalCare ? 'global' : 'map'}
          autoExpand={sun.active}
          hidden={biodiversityModalOpen}
          careContent={
            useGlobalCare
              ? (
                <GlobalCareSheet
                  canEdit={canEdit}
                  currentMapName={map?.name ?? null}
                  onPlantTap={handleGlobalPlantTap}
                  highlightedWeatherWarningId={highlightedWeatherWarningId}
                  onHighlightWeatherWarning={handleHighlightWeatherWarning}
                />
              )
              : <CareNeedsList plants={plants} objects={objects} onPlantTap={handlePlantTap} />
          }
          sunContent={
            <SunControls
              viewMode={sun.viewMode}
              onViewModeChange={sun.setViewMode}
              selectedMonth={sun.month}
              selectedHour={sun.hour}
              sunPosition={sun.sunPosition}
              onMonthChange={sun.setMonth}
              onHourChange={sun.setHour}
              onNow={sun.setToNow}
              isCalculating={sun.isCalculating}
              tappedCell={sun.tappedCell}
              selectedProfile={sun.profile}
              onProfileChange={sun.setProfile}
              estimatePlantShade={sun.estimatePlantShade}
              onToggleEstimatePlantShade={sun.toggleEstimatePlantShade}
            />
          }
        />
      </div>

      {wateringRoundOpen && (
        <MapWateringRoundSheet
          data={wateringRoundData}
          completedAt={wateringDate}
          loading={wateringRoundLoading}
          saving={wateringRoundSaving}
          error={wateringRoundError}
          onCompletedAtChange={setWateringDate}
          onConfirm={handleWateringRoundComplete}
          onUndo={handleWateringRoundUndo}
          onRetry={openWateringRound}
          onCancel={closeWateringRound}
        />
      )}

      {/* Fertilize sheet */}
      {fertilize.showPicker && (
        <WaterLogSheet
          actionType="fertilize"
          pickerDate={fertilize.pickerDate}
          onPickerDateChange={fertilize.setPickerDate}
          busy={fertilize.fertilizing}
          hasExistingLog={!!fertilize.fertilize?.fertilized_at}
          onSave={handleFertilizeSave}
          onDelete={handleFertilizeDelete}
          onClose={fertilize.closePicker}
        />
      )}

      {/* Spot inspector hint */}
      {sun.inspectorMode && !sun.inspectorResult && !sun.inspectorLoading && (
        <div className="fixed bottom-24 left-1/2 -translate-x-1/2 z-40 bg-black/70 text-white text-xs px-4 py-2 rounded-full pointer-events-none">
          {t.mapPage.spotInspectorHint}
        </div>
      )}

      {sun.inspectorResult && (
        <SpotInspectorSheet
          result={sun.inspectorResult}
          loading={sun.inspectorLoading}
          onClose={sun.clearInspector}
        />
      )}

      {selectedPlant && map && (
        <PlantQuickSheet
          plant={selectedPlant}
          objects={objects}
          soilGroundZones={soilGroundZones}
          heatmapCells={sun.cells}
          mapId={map.id}
          mapName={map.name}
          canEdit={canEdit}
          onClose={handleCloseSheet}
          onCareAction={handleCareAction}
          onAction={handleCareAction}
          onMoveOnMap={selectedPlant.container_id == null ? handleMovePlantOnMap : undefined}
          onSaveFailed={showNotSaved}
          onDuplicate={handleDuplicate}
          onRemove={handleRemovePlant}
          placements={secondaryMarkers.filter((m) => m.plant_id === selectedPlant.id)}
          onAddPlacement={() => handleAddPlacement(selectedPlant)}
          onDeletePlacement={(placementId) => handleDeletePlacement(selectedPlant.id, placementId)}
          onUpdatePlacementPhase={(placementId, phase) => handleUpdatePlacementPhase(selectedPlant.id, placementId, phase)}
        />
      )}

      {selectedObject && (
        <ObjectQuickSheet
          object={selectedObject}
          mapPlants={plants}
          onClose={handleCloseSheet}
          onAction={handleObjectAction}
          onSaveFailed={showNotSaved}
        />
      )}

      {selectedFixedPlant && (
        <FixedPlantSheet
          plant={selectedFixedPlant}
          onClose={() => setSelectedFixedPlant(null)}
        />
      )}

      {sun.showGrowHere && sun.tappedCell && (
        <GrowHereSheet
          tappedCell={sun.tappedCell}
          selectedMonth={sun.month}
          mapPlants={plants}
          mapId={map?.id ?? null}
          onClose={sun.closeGrowHere}
        />
      )}

      {showGameSetup && map && (
        <Suspense fallback={null}>
          <GameSetupSheet
            mapId={map.id}
            mapSlug={map.slug}
            onClose={() => setShowGameSetup(false)}
            canEdit={canEdit}
          />
        </Suspense>
      )}

      {showFirstRun && map && (
        <FirstRunOverlay
          mapId={map.id}
          hasZones={hasZones}
          hasPlant={allPlants.length > 0}
          accountId={activeUserId ?? 0}
          mapType={map.map_type}
          mapLat={map.lat}
        />
      )}

      {undo.toast && (
        <div className="fixed bottom-20 left-1/2 -translate-x-1/2 z-50 bg-surface border border-border rounded-full px-4 py-2.5 flex items-center gap-3 animate-slide-up">
          <span className="text-sm text-text">{t.mapPage.deleted(undo.toast.label)}</span>
          <button
            onClick={() => void attempt(undo.undo)}
            className="text-sm font-semibold text-primary hover:underline"
          >
            {t.mapPage.undo}
          </button>
        </div>
      )}

      {/* In the body, like the sheets, so an open sheet doesn't cover it. */}
      {notSaved && createPortal(
        <div role="alert" className={`fixed left-1/2 -translate-x-1/2 z-[70] w-max max-w-[calc(100vw-2rem)] rounded-2xl border border-overdue/40 bg-surface px-4 py-3 text-sm text-text shadow-lg ${CHROME_TOP_CLASS}`}>
          {t.mapPage.notSaved}
        </div>,
        document.body,
      )}
    </div>
  )
}
