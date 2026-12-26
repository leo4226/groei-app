import { useRef, useState, useCallback, useMemo, useEffect } from 'react'
import { usePinch } from '@use-gesture/react'
import type { EditorZone, WallElement, ZoneStyleType, RoomEdge, ShadowCaster, MapType, MapObject, MapUnderlay } from '../../types'
import type { EditorTool, ObjectPreset } from '../../hooks/useEditorState'
import { screenToSVG } from '../../utils/svgCoords'
import {
  WALL_THICKNESS_EXTERIOR_CM,
  WALL_THICKNESS_INTERIOR_CM,
  WALL_COLOR,
} from '../../constants/mapDefaults'
import EditorDefs from './EditorDefs'
import ObjectShape from '../map/ObjectShape'
import DimensionArrows from './DimensionArrows'
import { useIsMobile } from '../../hooks/useIsMobile'
import { useIsTouch } from '../../hooks/useIsTouch'
import EditorZoneShape from './EditorZoneShape'
import RoomWallRenderer from './RoomWallRenderer'
import EditorResizeOverlay, { type ResizeHandle } from './EditorResizeOverlay'
import WallElementPlacementOverlay from './WallElementPlacementOverlay'
import { zoomAroundViewportCenter } from '../../utils/editorViewport'
import { useT } from '../../context/LanguageContext'

const CANVAS_W = 680
const CANVAS_H = 680
const MIN_ZONE_SIZE = 20
const MIN_PX = 10
const SNAP_THRESHOLD = 20   // px — snap when any edge is within this distance

// ── Snap helpers ────────────────────────────────────────────────────────────

interface SnapLine {
  axis: 'x' | 'y'   // 'x' = vertical line, 'y' = horizontal line
  value: number
}

function wallThicknessPx(zone: EditorZone, scalePxPerM: number): number {
  const cm =
    zone.type === 'structure' || zone.wallThickness !== 'interior'
      ? WALL_THICKNESS_EXTERIOR_CM
      : WALL_THICKNESS_INTERIOR_CM
  return (cm * scalePxPerM) / 100
}

/**
 * Collect all horizontal (y) and vertical (x) snap target values from
 * every zone (all types) — excluding the zone currently being dragged.
 */
function getSnapTargets(
  zones: EditorZone[],
  draggingZoneId: string,
  scalePxPerM: number,
): { xTargets: number[]; yTargets: number[] } {
  const xTargets: number[] = []
  const yTargets: number[] = []

  for (const z of zones) {
    if (z.id === draggingZoneId) continue

    // Every zone contributes its outer edges as snap targets
    xTargets.push(z.x, z.x + z.width)
    yTargets.push(z.y, z.y + z.height)

    // For structures, also add inner faces (inside the wall thickness)
    if (z.type === 'structure') {
      const t = wallThicknessPx(z, scalePxPerM)
      xTargets.push(z.x + t, z.x + z.width - t)
      yTargets.push(z.y + t, z.y + z.height - t)
    }

    // Corner-cut inner faces — so other zones snap into the notch
    if (z.cornerCut) {
      const { corner, widthPx: cw, heightPx: ch } = z.cornerCut
      switch (corner) {
        case 'tl': xTargets.push(z.x + cw);            yTargets.push(z.y + ch); break
        case 'tr': xTargets.push(z.x + z.width - cw);  yTargets.push(z.y + ch); break
        case 'br': xTargets.push(z.x + z.width - cw);  yTargets.push(z.y + z.height - ch); break
        case 'bl': xTargets.push(z.x + cw);            yTargets.push(z.y + z.height - ch); break
      }
    }
  }

  return { xTargets, yTargets }
}

/**
 * Snap newX/newY so that the nearest edge of the zone aligns with the
 * nearest snap target within SNAP_THRESHOLD.
 *
 * Also performs **dimension matching**: if one edge of the dragged zone
 * is close to the corresponding edge of another zone (e.g. left ≈ left),
 * the *opposite* edge of the dragged zone will also be offered as a snap
 * target against that zone's opposite edge (e.g. right ≈ right). This
 * makes it easy to match widths/heights without aggressive snapping.
 *
 * Returns adjusted position + which canvas-coordinate lines to draw.
 */
function snapPosition(
  newX: number, newY: number,
  zoneW: number, zoneH: number,
  zones: EditorZone[],
  draggingZoneId: string,
  xTargets: number[], yTargets: number[],
): { x: number; y: number; snapLines: SnapLine[] } {
  const snapLines: SnapLine[] = []
  let x = newX
  let y = newY

  // ── Extra targets for dimension matching ────────────────────────────────
  // If one edge of the dragged zone is near the same edge of another zone,
  // also offer a snap for the opposite edge so widths/heights match.
  const extraX: number[] = []
  const extraY: number[] = []
  for (const z of zones) {
    if (z.id === draggingZoneId) continue
    // X: left-near-left → also snap right to match z.right
    if (Math.abs(newX - z.x) < SNAP_THRESHOLD) {
      extraX.push(z.x + z.width - zoneW)
    }
    // X: right-near-right → also snap left to match z.left
    if (Math.abs((newX + zoneW) - (z.x + z.width)) < SNAP_THRESHOLD) {
      extraX.push(z.x)
    }
    // Y: top-near-top → also snap bottom to match z.bottom
    if (Math.abs(newY - z.y) < SNAP_THRESHOLD) {
      extraY.push(z.y + z.height - zoneH)
    }
    // Y: bottom-near-bottom → also snap top to match z.top
    if (Math.abs((newY + zoneH) - (z.y + z.height)) < SNAP_THRESHOLD) {
      extraY.push(z.y)
    }
  }

  // X axis — compare left edge and right edge to each target + extra
  const allX = [...xTargets, ...extraX]
  let bestX = SNAP_THRESHOLD
  let snapXVal: number | null = null
  for (const t of allX) {
    const dLeft  = Math.abs(newX - t)
    const dRight = Math.abs(newX + zoneW - t)
    if (dLeft < bestX)  { bestX = dLeft;  x = t;          snapXVal = t }
    if (dRight < bestX) { bestX = dRight; x = t - zoneW;  snapXVal = t }
  }
  if (snapXVal !== null) snapLines.push({ axis: 'x', value: snapXVal })

  // Y axis — compare top edge and bottom edge to each target + extra
  const allY = [...yTargets, ...extraY]
  let bestY = SNAP_THRESHOLD
  let snapYVal: number | null = null
  for (const t of allY) {
    const dTop    = Math.abs(newY - t)
    const dBottom = Math.abs(newY + zoneH - t)
    if (dTop < bestY)    { bestY = dTop;    y = t;          snapYVal = t }
    if (dBottom < bestY) { bestY = dBottom; y = t - zoneH;  snapYVal = t }
  }
  if (snapYVal !== null) snapLines.push({ axis: 'y', value: snapYVal })

  return { x, y, snapLines }
}

const FENCE_EDGE_SNAP_PX = 80
const FENCE_OFFSET_PX = 3

function snapFenceToPerimeter(
  fenceRect: { x: number; y: number; width: number; height: number },
  perimeter: [number, number][],
): { x: number; y: number; width: number; height: number } | null {
  // Compute bounding box of perimeter
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const [px, py] of perimeter) {
    if (px < minX) minX = px; if (py < minY) minY = py
    if (px > maxX) maxX = px; if (py > maxY) maxY = py
  }
  const pW = maxX - minX, pH = maxY - minY
  const fenceCx = fenceRect.x + fenceRect.width / 2
  const fenceCy = fenceRect.y + fenceRect.height / 2
  const thin = Math.max(8, Math.min(fenceRect.width, fenceRect.height)) // keep user's thin dim
  const isHoriz = fenceRect.width >= fenceRect.height

  // Build 4 candidate sides, filtered by orientation
  interface Side { x: number; y: number; w: number; h: number; dist: number }
  const sides: Side[] = [
    isHoriz ? { x: minX, y: minY - FENCE_OFFSET_PX - thin, w: pW, h: thin, dist: Math.abs(fenceCy - minY) } : null,
    isHoriz ? { x: minX, y: maxY + FENCE_OFFSET_PX, w: pW, h: thin, dist: Math.abs(fenceCy - maxY) } : null,
    !isHoriz ? { x: minX - FENCE_OFFSET_PX - thin, y: minY, w: thin, h: pH, dist: Math.abs(fenceCx - minX) } : null,
    !isHoriz ? { x: maxX + FENCE_OFFSET_PX, y: minY, w: thin, h: pH, dist: Math.abs(fenceCx - maxX) } : null,
  ].filter((s): s is Side => s !== null)

  sides.sort((a, b) => a.dist - b.dist)
  const best = sides[0]
  if (!best || best.dist > FENCE_EDGE_SNAP_PX) return null

  return { x: Math.round(best.x), y: Math.round(best.y), width: Math.round(best.w), height: Math.round(best.h) }
}

/**
 * When drawing a wall zone, lock direction to H or V and auto-set the thin
 * dimension to the exterior wall thickness.
 */
function computeWallDrawRect(
  drawing: DrawState,
  scalePxPerM: number,
): { x: number; y: number; width: number; height: number } {
  const dx = drawing.currentX - drawing.startX
  const dy = drawing.currentY - drawing.startY
  const wallT = Math.max(4, Math.round((WALL_THICKNESS_EXTERIOR_CM * scalePxPerM) / 100))

  if (Math.abs(dx) >= Math.abs(dy)) {
    // Horizontal wall — lock height to wallT, centered on start Y
    const x = Math.min(drawing.startX, drawing.currentX)
    return { x, y: drawing.startY - wallT / 2, width: Math.abs(dx), height: wallT }
  } else {
    // Vertical wall — lock width to wallT, centered on start X
    const y = Math.min(drawing.startY, drawing.currentY)
    return { x: drawing.startX - wallT / 2, y, width: wallT, height: Math.abs(dy) }
  }
}

interface Props {
  zones: EditorZone[]
  wallElements: WallElement[]
  objects: MapObject[]
  shadowCasters: ShadowCaster[]
  selectedZoneId: string | null
  selectedWallElementId: string | null
  selectedShadowCasterId: string | null
  activeTool: EditorTool
  activeZoneType: ZoneStyleType
  objectPreset: ObjectPreset | null
  shadowCasterPreset: 'building' | 'tree'
  scalePxPerM: number
  previewMode: boolean
  mapType: MapType
  mapId: number | null
  showSunPreview?: boolean
  perimeterPolygon?: [number, number][] | null
  onAddZone: (x: number, y: number, w: number, h: number, type: ZoneStyleType) => void
  onUpdateZone: (id: string, updates: Partial<EditorZone>) => void
  onUpdateWallElement: (id: string, updates: Partial<WallElement>) => void
  onSelectZone: (id: string | null) => void
  onSelectWallElement: (id: string | null) => void
  onPlaceWallElement: (zoneId: string, type: 'door' | 'window', edge: RoomEdge, position: number) => void
  onAddShadowCaster: (caster: Omit<ShadowCaster, 'id'>) => void
  onUpdateShadowCaster: (id: string, updates: Partial<ShadowCaster>) => void
  onSelectShadowCaster: (id: string | null) => void
  selectedObjectId: number | null
  onMoveObject: (objectId: number, x: number, y: number) => void
  onSelectObject: (id: number | null) => void
  /** A pointer goes down on, or comes up from, the canvas: one undo step. */
  onGestureStart?: () => void
  onGestureEnd?: () => void
  onPlaceObject: (preset: ObjectPreset, svgX: number, svgY: number) => void
  shadowMode?: boolean
  underlay?: MapUnderlay | null
  onUpdateUnderlay?: (updates: Partial<MapUnderlay>) => void
}

interface DrawState {
  startX: number; startY: number; currentX: number; currentY: number
}

interface DragState {
  zoneId: string; startSvgX: number; startSvgY: number; origX: number; origY: number
  containedZones?: Array<{ id: string; origX: number; origY: number }>
}

// Resize applies to a zone or a shadow caster. The math works on an
// axis-aligned bounding box; the caster branch converts the box back to the
// caster's native shape (rect x/y/w/h, or circle cx/cy/radius).
type ResizeTargetKind = 'zone' | 'caster-rect' | 'caster-circle' | 'underlay'

interface ResizeState {
  kind: ResizeTargetKind
  id: string
  handle: ResizeHandle
  startSvgX: number; startSvgY: number
  origX: number; origY: number; origW: number; origH: number
}

interface WallElementDragState {
  elementId: string
  zoneId: string
  edge: RoomEdge
  origPosition: number
  startSvgX: number
  startSvgY: number
}

interface ShadowCasterDragState {
  casterId: string
  startSvgX: number
  startSvgY: number
  origX: number  // rect: x, circle: cx
  origY: number  // rect: y, circle: cy
}

interface ObjectDragState {
  objectId: number
  startSvgX: number
  startSvgY: number
  origX: number
  origY: number
}

interface UnderlayDragState {
  startSvgX: number
  startSvgY: number
  origX: number
  origY: number
}

export default function EditorCanvas({
  zones, wallElements, shadowCasters, objects,
  selectedZoneId, selectedWallElementId, selectedShadowCasterId,
  activeTool, activeZoneType, objectPreset, scalePxPerM, previewMode,
  perimeterPolygon,
  onAddZone, onUpdateZone, onUpdateWallElement, onSelectZone, onSelectWallElement, onPlaceWallElement,
  onAddShadowCaster, onUpdateShadowCaster, onSelectShadowCaster,
  selectedObjectId, onMoveObject, onSelectObject, onGestureStart, onGestureEnd,
  onPlaceObject,
  shadowCasterPreset,
  shadowMode = false,
  underlay = null,
  onUpdateUnderlay,
}: Props) {
  const svgRef = useRef<SVGSVGElement>(null)
  const [drawing, setDrawing] = useState<DrawState | null>(null)
  const [dragging, setDragging] = useState<DragState | null>(null)
  const [resizing, setResizing] = useState<ResizeState | null>(null)
  const [wallElementDragging, setWallElementDragging] = useState<WallElementDragState | null>(null)
  const [shadowCasterDragging, setShadowCasterDragging] = useState<ShadowCasterDragState | null>(null)
  const [objectDragging, setObjectDragging] = useState<ObjectDragState | null>(null)
  const [underlayDragging, setUnderlayDragging] = useState<UnderlayDragState | null>(null)
  const [underlaySelected, setUnderlaySelected] = useState(false)
  const [svgPointer, setSvgPointer] = useState<{ x: number; y: number } | null>(null)
  const [snapLines, setSnapLines] = useState<SnapLine[]>([])
  const t = useT()
  const isMobile = useIsMobile()
  const isTouch = useIsTouch()
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [panning, setPanning] = useState<{ startX: number; startY: number; origPanX: number; origPanY: number } | null>(null)
  const [zoom, setZoom] = useState(1)
  const [vbScale, setVbScale] = useState(1)   // viewBox→screen scale (for constant-size handles)
  const MIN_ZOOM = 0.25
  const MAX_ZOOM = 4
  const ZOOM_STEP = 0.25

  function changeZoom(getRequestedZoom: (currentZoom: number) => number) {
    setZoom((currentZoom) => {
      const requestedZoom = getRequestedZoom(currentZoom)
      const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, +requestedZoom.toFixed(2)))
      setPan((currentPan) => zoomAroundViewportCenter(
        currentPan,
        currentZoom,
        nextZoom,
        CANVAS_W,
        CANVAS_H,
      ))
      return nextZoom
    })
  }

  // Two-finger pinch-zoom (#15), anchored on the pinch midpoint. Native non-passive
  // listeners (target: svgRef) so we can preventDefault the browser's page-zoom.
  // While a pinch is active, isPinching suppresses the single-finger handlers so the
  // two don't fight — that fight was the cause of the zoom flicker.
  const isPinching = useRef(false)
  usePinch(
    ({ origin: [ox, oy], offset: [scale], memo, first, last }) => {
      if (first) {
        isPinching.current = true
        setDrawing(null); setDragging(null); setResizing(null)
        setWallElementDragging(null); setShadowCasterDragging(null); setObjectDragging(null); setPanning(null)
        setSnapLines([])
      }
      const svg = svgRef.current
      if (!svg) return memo
      // Anchor in SVG viewBox space (same space as `pan` / the transform group),
      // NOT client pixels — mixing the two made the view jump back and forth.
      const m =
        first || !memo
          ? (() => {
              const mid = screenToSVG(svg, ox, oy)
              return { startZoom: zoom, startPan: { ...pan }, mx: mid?.x ?? 0, my: mid?.y ?? 0 }
            })()
          : memo
      const k = scale / m.startZoom
      setZoom(+scale.toFixed(3))
      setPan({
        x: m.mx - (m.mx - m.startPan.x) * k,
        y: m.my - (m.my - m.startPan.y) * k,
      })
      if (last) isPinching.current = false
      return m
    },
    {
      target: svgRef,
      eventOptions: { passive: false },
      scaleBounds: { min: MIN_ZOOM, max: MAX_ZOOM },
      from: () => [zoom, 0],
    },
  )

  const zoneBbox = useMemo(() => {
    if (zones.length === 0) return null
    // Exclude fences — they're thin perimeter strips, not part of the garden surface
    const measurable = zones.filter(z => z.type !== 'fence')
    if (measurable.length === 0) return null
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const z of measurable) {
      if (z.x < minX) minX = z.x
      if (z.y < minY) minY = z.y
      if (z.x + z.width > maxX) maxX = z.x + z.width
      if (z.y + z.height > maxY) maxY = z.y + z.height
    }
    return { zoneMinX: minX, zoneMinY: minY, zoneMaxX: maxX, zoneMaxY: maxY }
  }, [zones])

  // Fit the garden's bounding box into the canvas so it opens at a useful size
  // (instead of a tiny shape in the middle of the 680×680 canvas).
  const fitToContent = useCallback(() => {
    if (!zoneBbox) return
    const bw = zoneBbox.zoneMaxX - zoneBbox.zoneMinX
    const bh = zoneBbox.zoneMaxY - zoneBbox.zoneMinY
    if (bw <= 0 || bh <= 0) return
    const z = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.min(CANVAS_W / bw, CANVAS_H / bh) * 0.9))
    const bcx = (zoneBbox.zoneMinX + zoneBbox.zoneMaxX) / 2
    const bcy = (zoneBbox.zoneMinY + zoneBbox.zoneMaxY) / 2
    setZoom(+z.toFixed(3))
    setPan({ x: CANVAS_W / 2 - z * bcx, y: CANVAS_H / 2 - z * bcy })
  }, [zoneBbox])

  // Auto-fit once on open, as soon as zones are available.
  const didFit = useRef(false)
  useEffect(() => {
    if (didFit.current || !zoneBbox) return
    fitToContent()
    didFit.current = true
  }, [zoneBbox, fitToContent])

  // Track the viewBox→screen scale so resize handles can be a constant on-screen size.
  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const measure = () => {
      const ctm = svg.getScreenCTM()
      if (ctm && ctm.a > 0) setVbScale(ctm.a)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(svg)
    return () => ro.disconnect()
  }, [])

  const getSvgPoint = useCallback((e: React.PointerEvent) => {
    if (!svgRef.current) return null
    const p = screenToSVG(svgRef.current, e.clientX, e.clientY)
    if (!p) return null
    // screenToSVG gives outer viewBox coords; convert to inner content space so points
    // land under the finger regardless of pan/zoom (auto-fit makes these non-identity).
    return { x: (p.x - pan.x) / zoom, y: (p.y - pan.y) / zoom }
  }, [pan, zoom])
  // Outer (viewBox) point — pan-independent. Use for panning deltas (pan lives in this
  // space); getSvgPoint above is for absolute placement inside the transform group.
  const getOuterPoint = useCallback((e: React.PointerEvent) =>
    svgRef.current ? screenToSVG(svgRef.current, e.clientX, e.clientY) : null
  , [])
  const selectedZone = zones.find((z) => z.id === selectedZoneId) ?? null
  const selectedCaster = shadowCasters.find((s) => s.id === selectedShadowCasterId) ?? null
  const isPlacingWallElement = activeTool === 'place_door' || activeTool === 'place_window'

  // The element currently offered resize handles (a zone, or a rect/circle
  // shadow caster). Returns its kind + axis-aligned bounding box.
  function resizeTarget(): { kind: ResizeTargetKind; id: string; bbox: { x: number; y: number; width: number; height: number } } | null {
    if (selectedZone) {
      return { kind: 'zone', id: selectedZone.id, bbox: { x: selectedZone.x, y: selectedZone.y, width: selectedZone.width, height: selectedZone.height } }
    }
    if (selectedCaster && selectedCaster.type === 'rect') {
      return { kind: 'caster-rect', id: selectedCaster.id, bbox: { x: selectedCaster.x, y: selectedCaster.y, width: selectedCaster.width, height: selectedCaster.height } }
    }
    if (selectedCaster && selectedCaster.type === 'circle') {
      const { cx, cy, radius } = selectedCaster
      return { kind: 'caster-circle', id: selectedCaster.id, bbox: { x: cx - radius, y: cy - radius, width: radius * 2, height: radius * 2 } }
    }
    if (underlay && !underlay.locked && underlaySelected) {
      return { kind: 'underlay', id: 'underlay', bbox: { x: underlay.x, y: underlay.y, width: underlay.width, height: underlay.height } }
    }
    return null
  }

  function handlePointerDown(e: React.PointerEvent) {
    if (isPinching.current) return
    const pt = getSvgPoint(e)
    if (!pt) return

    if (isPlacingWallElement) {
      // handled by WallElementPlacementOverlay click
      return
    }

    // Any press that starts on empty canvas clears the underlay selection.
    setUnderlaySelected(false)

    if (activeTool === 'draw' || activeTool === 'shadow_caster') {
      e.preventDefault()
      ;(e.target as Element).setPointerCapture(e.pointerId)
      setDrawing({ startX: pt.x, startY: pt.y, currentX: pt.x, currentY: pt.y })
      onSelectZone(null)
      onSelectShadowCaster(null)
    } else if (activeTool === 'select') {
      const o = getOuterPoint(e)
      if (o) setPanning({ startX: o.x, startY: o.y, origPanX: pan.x, origPanY: pan.y })
      onSelectZone(null)
      onSelectWallElement(null)
      onSelectShadowCaster(null)
    } else if (activeTool === 'place_object' && objectPreset) {
      e.preventDefault()
      onPlaceObject(objectPreset, pt.x, pt.y)
      onSelectZone(null)
      onSelectWallElement(null)
      onSelectShadowCaster(null)
    } else {
      onSelectZone(null)
      onSelectWallElement(null)
      onSelectShadowCaster(null)
    }
  }

  function handleZonePointerDown(e: React.PointerEvent, zoneId: string) {
    if (isPlacingWallElement) return
    e.stopPropagation()
    setUnderlaySelected(false)
    const pt = getSvgPoint(e)
    if (!pt) return
    if (activeTool === 'select') {
      // On touch, a drag only MOVES a zone that's already selected; otherwise it pans the
      // canvas (so you don't accidentally drag zones while navigating). A tap still selects.
      if (isTouch && selectedZoneId !== zoneId) {
        onSelectZone(zoneId)
        const o = getOuterPoint(e)
        if (o) setPanning({ startX: o.x, startY: o.y, origPanX: pan.x, origPanY: pan.y })
        return
      }
      onSelectZone(zoneId)
      const zone = zones.find((z) => z.id === zoneId)
      if (zone) {
        ;(e.target as Element).setPointerCapture(e.pointerId)
        const containedZones = zone.type === 'structure'
          ? zones
              .filter(z => z.id !== zoneId && z.x >= zone.x && z.y >= zone.y && z.x + z.width <= zone.x + zone.width && z.y + z.height <= zone.y + zone.height)
              .map(z => ({ id: z.id, origX: z.x, origY: z.y }))
          : undefined
        setDragging({ zoneId, startSvgX: pt.x, startSvgY: pt.y, origX: zone.x, origY: zone.y, containedZones })
      }
    } else {
      onSelectZone(zoneId)
    }
  }

  function handleWallElementPointerDown(e: React.PointerEvent, elementId: string) {
    if (activeTool !== 'select') return
    const pt = getSvgPoint(e)
    if (!pt) return
    const el = wallElements.find((w) => w.id === elementId)
    if (!el) return
    setWallElementDragging({
      elementId,
      zoneId: el.zoneId,
      edge: el.edge,
      origPosition: el.position,
      startSvgX: pt.x,
      startSvgY: pt.y,
    })
  }

  function handleShadowCasterPointerDown(e: React.PointerEvent, casterId: string) {
    if (isPlacingWallElement) return
    e.stopPropagation()
    setUnderlaySelected(false)
    const pt = getSvgPoint(e)
    if (!pt) return
    onSelectShadowCaster(casterId)
    onSelectZone(null)
    onSelectWallElement(null)
    onSelectObject(null)
    if (activeTool === 'select') {
      const caster = shadowCasters.find((sc) => sc.id === casterId)
      if (caster) {
        ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
        const origX = caster.type === 'rect' ? caster.x : caster.type === 'circle' ? caster.cx : (caster.points[0]?.[0] ?? 0)
        const origY = caster.type === 'rect' ? caster.y : caster.type === 'circle' ? caster.cy : (caster.points[0]?.[1] ?? 0)
        setShadowCasterDragging({ casterId, startSvgX: pt.x, startSvgY: pt.y, origX, origY })
      }
    }
  }

  function handleObjectPointerDown(e: React.PointerEvent, objectId: number) {
    if (isPlacingWallElement) return
    e.stopPropagation()
    setUnderlaySelected(false)
    const pt = getSvgPoint(e)
    if (!pt) return
    onSelectObject(objectId)
    onSelectZone(null)
    onSelectWallElement(null)
    onSelectShadowCaster(null)
    if (activeTool === 'select') {
      const object = objects.find((o) => o.id === objectId)
      if (object && object.map_x != null && object.map_y != null) {
        ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
        setObjectDragging({ objectId, startSvgX: pt.x, startSvgY: pt.y, origX: object.map_x, origY: object.map_y })
      }
    }
  }

  function handleUnderlayPointerDown(e: React.PointerEvent) {
    if (!underlay || underlay.locked || activeTool !== 'select') return
    e.stopPropagation()
    const pt = getSvgPoint(e)
    if (!pt) return
    setUnderlaySelected(true)
    onSelectZone(null)
    onSelectWallElement(null)
    onSelectShadowCaster(null)
    onSelectObject(null)
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    setUnderlayDragging({ startSvgX: pt.x, startSvgY: pt.y, origX: underlay.x, origY: underlay.y })
  }

  function handleResizeHandlePointerDown(e: React.PointerEvent, handle: ResizeHandle) {
    const target = resizeTarget()
    if (!target) return
    const pt = getSvgPoint(e)
    if (!pt) return
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    setResizing({
      kind: target.kind,
      id: target.id,
      handle,
      startSvgX: pt.x, startSvgY: pt.y,
      origX: target.bbox.x, origY: target.bbox.y,
      origW: target.bbox.width, origH: target.bbox.height,
    })
  }

  function handlePointerMove(e: React.PointerEvent) {
    if (isPinching.current) return
    const pt = getSvgPoint(e)
    if (!pt) return

    // Always track pointer for placement overlay
    setSvgPointer(pt)

    if (drawing) {
      // Size-match snap: if current width/height is close to any zone's dimension, lock to it
      const SIZE_SNAP = 15
      const rawW = Math.abs(pt.x - drawing.startX)
      const rawH = Math.abs(pt.y - drawing.startY)
      let snapX = pt.x
      let snapY = pt.y
      let bestW = SIZE_SNAP
      let bestH = SIZE_SNAP
      const drawSnapLines: SnapLine[] = []
      for (const z of zones) {
        if (z.type === 'wall') continue
        const dW = Math.abs(rawW - z.width)
        if (dW < bestW) {
          bestW = dW
          snapX = drawing.startX + (pt.x >= drawing.startX ? z.width : -z.width)
        }
        const dH = Math.abs(rawH - z.height)
        if (dH < bestH) {
          bestH = dH
          snapY = drawing.startY + (pt.y >= drawing.startY ? z.height : -z.height)
        }
      }
      if (bestW < SIZE_SNAP) drawSnapLines.push({ axis: 'x', value: snapX })
      if (bestH < SIZE_SNAP) drawSnapLines.push({ axis: 'y', value: snapY })
      setSnapLines(drawSnapLines)
      setDrawing((d) => d ? { ...d, currentX: snapX, currentY: snapY } : null)
      return
    }

    if (shadowCasterDragging) {
      const caster = shadowCasters.find((sc) => sc.id === shadowCasterDragging.casterId)
      if (caster) {
        const dx = pt.x - shadowCasterDragging.startSvgX
        const dy = pt.y - shadowCasterDragging.startSvgY
        const newX = Math.round(shadowCasterDragging.origX + dx)
        const newY = Math.round(shadowCasterDragging.origY + dy)
        if (caster.type === 'rect') {
          onUpdateShadowCaster(shadowCasterDragging.casterId, { x: newX, y: newY })
        } else if (caster.type === 'circle') {
          onUpdateShadowCaster(shadowCasterDragging.casterId, { cx: newX, cy: newY })
        }
      }
      return
    }

    if (objectDragging) {
      const object = objects.find((o) => o.id === objectDragging.objectId)
      if (object) {
        const dx = pt.x - objectDragging.startSvgX
        const dy = pt.y - objectDragging.startSvgY
        const newX = Math.round(objectDragging.origX + dx)
        const newY = Math.round(objectDragging.origY + dy)
        onMoveObject(objectDragging.objectId, newX, newY)
      }
      return
    }

    if (underlayDragging && onUpdateUnderlay) {
      const dx = pt.x - underlayDragging.startSvgX
      const dy = pt.y - underlayDragging.startSvgY
      onUpdateUnderlay({ x: Math.round(underlayDragging.origX + dx), y: Math.round(underlayDragging.origY + dy) })
      return
    }

    if (wallElementDragging) {
      const zone = zones.find((z) => z.id === wallElementDragging.zoneId)
      const el   = wallElements.find((w) => w.id === wallElementDragging.elementId)
      if (zone && el) {
        const isH = wallElementDragging.edge === 'top' || wallElementDragging.edge === 'bottom'
        const edgeLen = isH ? zone.width : zone.height
        const delta = isH
          ? (pt.x - wallElementDragging.startSvgX) / edgeLen
          : (pt.y - wallElementDragging.startSvgY) / edgeLen
        const halfW = (el.widthCm * scalePxPerM) / 100 / 2
        const margin = halfW / edgeLen
        const newPos = Math.max(margin, Math.min(1 - margin, wallElementDragging.origPosition + delta))
        onUpdateWallElement(wallElementDragging.elementId, { position: newPos })
      }
      return
    }

    if (dragging) {
      const dx = pt.x - dragging.startSvgX
      const dy = pt.y - dragging.startSvgY
      const zone = zones.find((z) => z.id === dragging.zoneId)
      if (zone) {
        const rawX = Math.max(0, Math.min(CANVAS_W - zone.width,  dragging.origX + dx))
        const rawY = Math.max(0, Math.min(CANVAS_H - zone.height, dragging.origY + dy))
        // Exclude contained zones so the structure doesn't snap to its own interior rooms
        const excludeIds = new Set([dragging.zoneId, ...(dragging.containedZones?.map(cz => cz.id) ?? [])])
        const snapZones = zones.filter(z => !excludeIds.has(z.id))
        const { xTargets, yTargets } = getSnapTargets(snapZones, dragging.zoneId, scalePxPerM)
        const { x, y, snapLines: lines } = snapPosition(rawX, rawY, zone.width, zone.height, snapZones, dragging.zoneId, xTargets, yTargets)
        setSnapLines(lines)
        const newX = Math.round(x)
        const newY = Math.round(y)
        onUpdateZone(dragging.zoneId, { x: newX, y: newY })
        if (dragging.containedZones) {
          const actualDX = newX - dragging.origX
          const actualDY = newY - dragging.origY
          for (const cz of dragging.containedZones) {
            onUpdateZone(cz.id, { x: cz.origX + actualDX, y: cz.origY + actualDY })
          }
        }
      }
      return
    }

    if (resizing) {
      const dx = pt.x - resizing.startSvgX
      const dy = pt.y - resizing.startSvgY
      const h = resizing.handle
      let { origX: x, origY: y, origW: w, origH: hh } = resizing

      if (h.includes('e')) { w = Math.max(MIN_PX, w + dx) }
      if (h.includes('s')) { hh = Math.max(MIN_PX, hh + dy) }
      if (h.includes('w')) { const dw = Math.min(dx, w - MIN_PX); x += dw; w -= dw }
      if (h.includes('n')) { const dh = Math.min(dy, hh - MIN_PX); y += dh; hh -= dh }

      x = Math.max(0, x); y = Math.max(0, y)
      w = Math.min(w, CANVAS_W - x); hh = Math.min(hh, CANVAS_H - y)

      // Shadow casters resize without zone-edge snapping; convert the box back
      // to the caster's native shape.
      if (resizing.kind === 'caster-rect') {
        onUpdateShadowCaster(resizing.id, { x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(hh) })
        return
      }
      if (resizing.kind === 'caster-circle') {
        const radius = Math.max(MIN_PX, Math.round(Math.min(w, hh) / 2))
        const cx = Math.round(x + w / 2)
        const cy = Math.round(y + hh / 2)
        onUpdateShadowCaster(resizing.id, { cx, cy, radius })
        return
      }
      if (resizing.kind === 'underlay') {
        onUpdateUnderlay?.({ x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(hh) })
        return
      }

      // Snap resize edges to other zone edges
      const { xTargets, yTargets } = getSnapTargets(zones, resizing.id, scalePxPerM)
      const snapLines: SnapLine[] = []

      // Fixed opposite edges (don't move for this handle)
      const fixedRight  = resizing.origX + resizing.origW
      const fixedBottom = resizing.origY + resizing.origH

      // X-axis: snap the moving left/right edge to nearest target
      let snapXval: number | null = null
      if (h.includes('e')) {
        let best = SNAP_THRESHOLD
        for (const t of xTargets) {
          const d = Math.abs(x + w - t)
          if (d <= best) { best = d; snapXval = t }
        }
        if (snapXval !== null) { w = snapXval - x; snapLines.push({ axis: 'x', value: snapXval }) }
      } else if (h.includes('w')) {
        let best = SNAP_THRESHOLD
        for (const t of xTargets) {
          const d = Math.abs(x - t)
          if (d <= best) { best = d; snapXval = t }
        }
        if (snapXval !== null) { x = snapXval; w = fixedRight - snapXval; snapLines.push({ axis: 'x', value: snapXval }) }
      }

      // Y-axis: snap the moving top/bottom edge to nearest target
      let snapYval: number | null = null
      if (h.includes('s')) {
        let best = SNAP_THRESHOLD
        for (const t of yTargets) {
          const d = Math.abs(y + hh - t)
          if (d <= best) { best = d; snapYval = t }
        }
        if (snapYval !== null) { hh = snapYval - y; snapLines.push({ axis: 'y', value: snapYval }) }
      } else if (h.includes('n')) {
        let best = SNAP_THRESHOLD
        for (const t of yTargets) {
          const d = Math.abs(y - t)
          if (d <= best) { best = d; snapYval = t }
        }
        if (snapYval !== null) { y = snapYval; hh = fixedBottom - snapYval; snapLines.push({ axis: 'y', value: snapYval }) }
      }

      // Re-clamp after snap
      x = Math.max(0, x); y = Math.max(0, y)
      w = Math.max(MIN_PX, Math.min(w, CANVAS_W - x))
      hh = Math.max(MIN_PX, Math.min(hh, CANVAS_H - y))

      setSnapLines(snapLines)
      onUpdateZone(resizing.id, { x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(hh) })
    }

    if (panning) {
      const o = getOuterPoint(e)
      if (o) setPan({
        x: panning.origPanX + (o.x - panning.startX),
        y: panning.origPanY + (o.y - panning.startY),
      })
      return
    }
  }

  function handlePointerLeave() {
    setSvgPointer(null)
    setSnapLines([])
  }

  function handlePointerUp() {
    if (objectDragging) {
      setObjectDragging(null)
      return
    }
    if (underlayDragging) {
      setUnderlayDragging(null)
      return
    }
    if (drawing) {
      if (activeTool === 'shadow_caster') {
        if (shadowCasterPreset === 'tree' || shadowCasterPreset === 'building') {
          const x = Math.min(drawing.startX, drawing.currentX)
          const y = Math.min(drawing.startY, drawing.currentY)
          const w = Math.abs(drawing.currentX - drawing.startX)
          const h = Math.abs(drawing.currentY - drawing.startY)
          if (w >= MIN_ZONE_SIZE && h >= MIN_ZONE_SIZE) {
            if (shadowCasterPreset === 'tree') {
              // Draw circle — use the center and half the average as radius
              const cx = Math.round(x + w / 2)
              const cy = Math.round(y + h / 2)
              const radius = Math.max(10, Math.round((w + h) / 4))
              onAddShadowCaster({
                label: '',
                type: 'circle',
                cx: Math.max(0, Math.min(cx, CANVAS_W)),
                cy: Math.max(0, Math.min(cy, CANVAS_H)),
                radius: Math.min(radius, CANVAS_W / 2, CANVAS_H / 2),
                heightCm: 500,
                opacity: 1,
              } as unknown as Omit<ShadowCaster, 'id'>)
            } else {
              // Building — draw rect
              onAddShadowCaster({
                label: '',
                type: 'rect',
                x: Math.max(0, Math.round(x)),
                y: Math.max(0, Math.round(y)),
                width: Math.round(Math.min(w, CANVAS_W - Math.max(0, x))),
                height: Math.round(Math.min(h, CANVAS_H - Math.max(0, y))),
                heightCm: 500,
                opacity: 1,
              } as unknown as Omit<ShadowCaster, 'id'>)
            }
          }
        }
      } else if (activeZoneType === 'wall' || activeZoneType === 'fence') {
        let wr = computeWallDrawRect(drawing, scalePxPerM)
        let didPerimeterSnap = false
        if (activeZoneType === 'fence' && perimeterPolygon && perimeterPolygon.length >= 3) {
          const perimeterSnapped = snapFenceToPerimeter(wr, perimeterPolygon)
          if (perimeterSnapped) {
            wr = perimeterSnapped
            didPerimeterSnap = true
          }
        }
        const length = Math.max(wr.width, wr.height)
        if (length >= MIN_ZONE_SIZE) {
          let wx = Math.max(0, Math.round(wr.x))
          let wy = Math.max(0, Math.round(wr.y))
          const ww = Math.round(Math.min(wr.width,  CANVAS_W - Math.max(0, wr.x)))
          const wh = Math.round(Math.min(wr.height, CANVAS_H - Math.max(0, wr.y)))
          if (didPerimeterSnap) {
            // Already snapped to perimeter edge; skip zone snapping to avoid fighting with perimeter
            onAddZone(wx, wy, ww, wh, activeZoneType)
          } else {
            // Snap new wall/fence to existing zone edges on creation
            const { xTargets, yTargets } = getSnapTargets(zones, '', scalePxPerM)
            const snapped = snapPosition(wx, wy, ww, wh, zones, '', xTargets, yTargets)
            onAddZone(snapped.x, snapped.y, ww, wh, activeZoneType)
          }
        }
      } else {
        const x = Math.min(drawing.startX, drawing.currentX)
        const y = Math.min(drawing.startY, drawing.currentY)
        const w = Math.abs(drawing.currentX - drawing.startX)
        const h = Math.abs(drawing.currentY - drawing.startY)
        if (w >= MIN_ZONE_SIZE && h >= MIN_ZONE_SIZE) {
          let px = Math.max(0, Math.round(x))
          let py = Math.max(0, Math.round(y))
          const pw = Math.round(Math.min(w, CANVAS_W - Math.max(0, x)))
          const ph = Math.round(Math.min(h, CANVAS_H - Math.max(0, y)))
          // Snap new zone to existing zone edges on creation
          const { xTargets, yTargets } = getSnapTargets(zones, '', scalePxPerM)
          const snapped = snapPosition(px, py, pw, ph, zones, '', xTargets, yTargets)
          onAddZone(snapped.x, snapped.y, pw, ph, activeZoneType)
        }
      }
      setDrawing(null)
      setSnapLines([])
    }
    if (shadowCasterDragging) setShadowCasterDragging(null)
    if (wallElementDragging) setWallElementDragging(null)
    if (dragging) { setDragging(null); setSnapLines([]) }
    if (resizing) { setResizing(null); setSnapLines([]) }
    if (panning) setPanning(null)
  }

  function handleWheel(e: React.WheelEvent<SVGSVGElement>) {
    if (e.deltaY === 0) return
    e.preventDefault()
    const dir = e.deltaY < 0 ? 1 : -1
    changeZoom((currentZoom) => currentZoom + dir * ZOOM_STEP)
  }

  // Standard draw preview (non-wall, non-fence zone types)
  const drawRect = drawing && activeTool === 'draw' && activeZoneType !== 'wall' && activeZoneType !== 'fence' ? {
    x: Math.max(0, Math.min(drawing.startX, drawing.currentX)),
    y: Math.max(0, Math.min(drawing.startY, drawing.currentY)),
    width: Math.min(Math.abs(drawing.currentX - drawing.startX), CANVAS_W),
    height: Math.min(Math.abs(drawing.currentY - drawing.startY), CANVAS_H),
  } : null

  // Wall/fence draw preview — direction-locked, auto-thickness
  const wallDrawRect = drawing && activeTool === 'draw' && (activeZoneType === 'wall' || activeZoneType === 'fence')
    ? computeWallDrawRect(drawing, scalePxPerM)
    : null

  // Shadow caster draw preview
  const shadowCasterDrawRect = drawing && activeTool === 'shadow_caster' ? {
    x: Math.max(0, Math.min(drawing.startX, drawing.currentX)),
    y: Math.max(0, Math.min(drawing.startY, drawing.currentY)),
    width: Math.min(Math.abs(drawing.currentX - drawing.startX), CANVAS_W),
    height: Math.min(Math.abs(drawing.currentY - drawing.startY), CANVAS_H),
  } : null

  const shadowCasterDrawCircle = drawing && activeTool === 'shadow_caster' && shadowCasterPreset === 'tree' ? {
    cx: Math.max(0, Math.min((drawing.startX + drawing.currentX) / 2, CANVAS_W)),
    cy: Math.max(0, Math.min((drawing.startY + drawing.currentY) / 2, CANVAS_H)),
    r: Math.max(5, Math.min(
      Math.abs(drawing.currentX - drawing.startX) / 2,
      Math.abs(drawing.currentY - drawing.startY) / 2,
      CANVAS_W / 2, CANVAS_H / 2
    )),
  } : null

  return (
    <div className="flex-1 flex items-center justify-center bg-bg overflow-hidden p-2 relative">
      <svg
        ref={svgRef}
        viewBox={`0 0 ${CANVAS_W} ${CANVAS_H}`}
        className="w-full h-full border border-border rounded-lg bg-[#f5f3ee]"
        style={{ touchAction: 'none', cursor: isPlacingWallElement ? 'crosshair' : activeTool === 'shadow_caster' || activeTool === 'place_object' ? 'crosshair' : 'default' }}
        onPointerDownCapture={onGestureStart}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={() => { handlePointerUp(); onGestureEnd?.() }}
        onPointerCancel={() => { handlePointerUp(); onGestureEnd?.() }}
        onPointerLeave={handlePointerLeave}
        onWheel={handleWheel}
      >
        <g transform={`translate(${pan.x}, ${pan.y}) scale(${zoom})`}>
          <EditorDefs />
          <rect width={CANVAS_W} height={CANVAS_H} fill="url(#editor-grid)" />

          {/* Trace-over background (#647) — behind all zones. Editor-only; never
              rendered on the map view / share / export. Locked = not selectable. */}
          {underlay && (
            <g>
              <image
                href={underlay.url}
                x={underlay.x} y={underlay.y}
                width={underlay.width} height={underlay.height}
                opacity={underlay.opacity}
                preserveAspectRatio="none"
                style={{ cursor: !previewMode && !underlay.locked && activeTool === 'select' ? 'move' : 'default',
                         pointerEvents: !previewMode && !underlay.locked && activeTool === 'select' ? 'auto' : 'none' }}
                onPointerDown={handleUnderlayPointerDown}
              />
              {!previewMode && underlaySelected && !underlay.locked && (
                <rect
                  x={underlay.x} y={underlay.y}
                  width={underlay.width} height={underlay.height}
                  fill="none" stroke="#4A90D9" strokeWidth={1.5} strokeDasharray="6 3"
                  pointerEvents="none"
                />
              )}
            </g>
          )}

          {/* Shadow casters — drawn below zones when shadowMode is off (normal layer order) */}
          {!shadowMode && shadowCasters.map((sc) => {
            const isSelected = !previewMode && sc.id === selectedShadowCasterId
            const fill = 'rgba(107, 114, 128, 0.18)'
            const stroke = isSelected ? '#4A90D9' : '#6b7280'
            const strokeWidth = isSelected ? 2 : 1.5
            const strokeDasharray = isSelected ? undefined : '6 3'
            const cursor = activeTool === 'select' ? 'move' : 'default'
            if (sc.type === 'rect') {
              return (
                <rect
                  key={sc.id}
                  x={sc.x} y={sc.y}
                  width={sc.width} height={sc.height}
                  fill={fill}
                  stroke={stroke}
                  strokeWidth={strokeWidth}
                  strokeDasharray={strokeDasharray}
                  style={{ cursor }}
                  onPointerDown={(e) => handleShadowCasterPointerDown(e, sc.id)}
                />
              )
            } else if (sc.type === 'circle') {
              return (
                <circle
                  key={sc.id}
                  cx={sc.cx} cy={sc.cy}
                  r={sc.radius}
                  fill={fill}
                  stroke={stroke}
                  strokeWidth={strokeWidth}
                  strokeDasharray={strokeDasharray}
                  style={{ cursor }}
                  onPointerDown={(e) => handleShadowCasterPointerDown(e, sc.id)}
                />
              )
            }
            return null
          })}

          {zones.map((zone) => {
            const isIndoorZone = zone.type === 'room' || zone.type === 'structure'
            return isIndoorZone ? (
              <RoomWallRenderer
                key={zone.id}
                zone={zone}
                zones={zones}
                isSelected={!previewMode && zone.id === selectedZoneId}
                scalePxPerM={scalePxPerM}
                wallElements={wallElements}
                selectedWallElementId={previewMode ? null : selectedWallElementId}
                onPointerDown={handleZonePointerDown}
                onSelectWallElement={onSelectWallElement}
                onWallElementPointerDown={handleWallElementPointerDown}
              />
            ) : (
              <EditorZoneShape
                key={zone.id}
                zone={zone}
                zones={zones}
                isSelected={!previewMode && zone.id === selectedZoneId}
                scalePxPerM={scalePxPerM}
                wallElements={wallElements}
                selectedWallElementId={previewMode ? null : selectedWallElementId}
                onPointerDown={handleZonePointerDown}
                onSelectWallElement={onSelectWallElement}
                onWallElementPointerDown={handleWallElementPointerDown}
              />
            )
          })}

          {/* Shadow casters highlight — drawn ABOVE zones when shadowMode is active */}
          {shadowMode && shadowCasters.map((sc) => {
            const isSelected = !previewMode && sc.id === selectedShadowCasterId
            const fill = 'rgba(251, 191, 36, 0.15)'
            const stroke = isSelected ? '#f59e0b' : '#fbbf24'
            const strokeWidth = isSelected ? 2.5 : 2
            const cursor = activeTool === 'select' ? 'move' : 'default'
            if (sc.type === 'rect') {
              return (
                <rect
                  key={sc.id}
                  x={sc.x} y={sc.y}
                  width={sc.width} height={sc.height}
                  fill={fill}
                  stroke={stroke}
                  strokeWidth={strokeWidth}
                  filter="url(#shadow-glow)"
                  style={{ cursor }}
                  onPointerDown={(e) => handleShadowCasterPointerDown(e, sc.id)}
                />
              )
            } else if (sc.type === 'circle') {
              return (
                <circle
                  key={sc.id}
                  cx={sc.cx} cy={sc.cy}
                  r={sc.radius}
                  fill={fill}
                  stroke={stroke}
                  strokeWidth={strokeWidth}
                  filter="url(#shadow-glow)"
                  style={{ cursor }}
                  onPointerDown={(e) => handleShadowCasterPointerDown(e, sc.id)}
                />
              )
            }
            return null
          })}

          {/* Objects — rendered above shadow casters and zones */}
          {!previewMode && objects.map((obj) => {
            const isSelected = obj.id === selectedObjectId
            return (
              <g key={obj.id}>
                <ObjectShape
                  object={obj}
                  x={obj.map_x ?? 0}
                  y={obj.map_y ?? 0}
                  showLabel={true}
                  isDragging={objectDragging?.objectId === obj.id}
                  // Tapping an object selects it whatever the active tool is,
                  // the same way tapping a zone does (#844). A tap in draw mode
                  // creates nothing anyway — anything under MIN_ZONE_SIZE is
                  // discarded — so gating selection on the tool only meant the
                  // object's own controls, its size fields included, were
                  // unreachable on a freshly opened map. Dragging stays gated
                  // so a stroke starting over an object still draws.
                  onTap={() => onSelectObject(obj.id)}
                  onPointerDown={activeTool === 'select' ? (e) => handleObjectPointerDown(e, obj.id) : undefined}
                />
                {isSelected && (
                  <circle
                    cx={obj.map_x ?? 0}
                    cy={obj.map_y ?? 0}
                    r={24}
                    fill="none"
                    stroke="var(--color-primary)"
                    strokeWidth={2}
                    strokeDasharray="4 3"
                    pointerEvents="none"
                  />
                )}
              </g>
            )
          })}

          {/* Resize overlay on the selected zone or shadow caster */}
          {!previewMode && activeTool === 'select' && (() => {
            const target = resizeTarget()
            return target ? (
              <EditorResizeOverlay
                bbox={target.bbox}
                pxPerUnit={vbScale * zoom}
                onHandlePointerDown={handleResizeHandlePointerDown}
              />
            ) : null
          })()}

          {/* Dimension arrows — after zones so they render on top in SVG */}
          {!previewMode && zoneBbox && (
            <DimensionArrows {...zoneBbox} pxPerM={scalePxPerM} zones={zones} compact={isMobile} />
          )}

          {/* Wall element placement overlay */}
          {!previewMode && isPlacingWallElement && (
            <WallElementPlacementOverlay
              zones={zones}
              activeTool={activeTool}
              scalePxPerM={scalePxPerM}
              svgPoint={svgPointer}
              onPlace={(zoneId, edge, position) => {
                const type = activeTool === 'place_door' ? 'door' : 'window'
                onPlaceWallElement(zoneId, type, edge, position)
              }}
            />
          )}

          {/* Snap indicator lines */}
          {snapLines.map((line, i) =>
            line.axis === 'x'
              ? <line key={i} x1={line.value} y1={0} x2={line.value} y2={CANVAS_H}
                  stroke="#4AE8A0" strokeWidth={1.5} strokeDasharray="5 4" opacity={0.65} pointerEvents="none" />
              : <line key={i} x1={0} y1={line.value} x2={CANVAS_W} y2={line.value}
                  stroke="#4AE8A0" strokeWidth={1.5} strokeDasharray="5 4" opacity={0.65} pointerEvents="none" />
          )}

          {/* Draw preview (regular zones) */}
          {drawRect && drawRect.width > 2 && drawRect.height > 2 && (
            <rect
              x={drawRect.x} y={drawRect.y}
              width={drawRect.width} height={drawRect.height}
              fill="rgba(74,144,217,0.15)" stroke="#4A90D9"
              strokeWidth={1.5} strokeDasharray="6 3" pointerEvents="none"
            />
          )}

          {/* Draw preview (wall zone — direction-locked solid bar) */}
          {wallDrawRect && Math.max(wallDrawRect.width, wallDrawRect.height) > 4 && (
            <rect
              x={wallDrawRect.x} y={wallDrawRect.y}
              width={wallDrawRect.width} height={wallDrawRect.height}
              fill={WALL_COLOR} opacity={0.55}
              stroke="#4A90D9" strokeWidth={1} strokeDasharray="4 2"
              pointerEvents="none"
            />
          )}

          {/* Draw preview (shadow caster) */}
          {shadowCasterDrawRect && shadowCasterDrawRect.width > 2 && shadowCasterDrawRect.height > 2 && shadowCasterPreset !== 'tree' && (
            <rect
              x={shadowCasterDrawRect.x} y={shadowCasterDrawRect.y}
              width={shadowCasterDrawRect.width} height={shadowCasterDrawRect.height}
              fill="rgba(107,114,128,0.2)" stroke="#6b7280"
              strokeWidth={1.5} strokeDasharray="6 3" pointerEvents="none"
            />
          )}
          {shadowCasterDrawCircle && (
            <circle
              cx={shadowCasterDrawCircle.cx} cy={shadowCasterDrawCircle.cy}
              r={shadowCasterDrawCircle.r}
              fill="rgba(74,222,128,0.15)" stroke="#4ade80"
              strokeWidth={1.5} strokeDasharray="6 3" pointerEvents="none"
            />
          )}

          {/* Garden perimeter preview (sun polygon) */}
          {perimeterPolygon && perimeterPolygon.length >= 3 && (
            <polygon
              points={perimeterPolygon.map(([x, y]) => `${x},${y}`).join(' ')}
              fill="rgba(251,191,36,0.08)"
              stroke="#fbbf24"
              strokeWidth={2}
              strokeDasharray="8 4"
              pointerEvents="none"
            />
          )}
        </g>
      </svg>
      {/* Zoom. On touch this is a vertical stack on the right edge, not a pill
          in the top row: at 44px per control the horizontal pill collided with
          the save chip and the action icons on a 390px screen, and the right
          edge puts zoom in thumb reach. Sits at a third of the height so the
          selection sheet (38dvh, bottom-anchored) never covers it. */}
      <div className={`absolute flex gap-1 bg-surface/90 border border-border rounded-lg shadow-md backdrop-blur-sm p-1 ${
        isTouch
          ? `flex-col items-center top-1/3 -translate-y-1/2 right-[var(--chrome-right)]`
          : 'flex-row items-center bottom-3 right-3'
      }`}>
        <button onClick={() => changeZoom((currentZoom) => currentZoom - ZOOM_STEP)}
          aria-label={t.editor.zoom.out}
          className={`${isTouch ? "w-11 h-11 text-base" : "w-7 h-7 text-sm"} flex items-center justify-center rounded-md text-text-muted hover:bg-bg hover:text-text transition-colors font-bold`}>{'−'}</button>
        <span className={`${isTouch ? "text-sm w-12" : "text-xs w-10"} text-text-muted font-medium text-center select-none`}>{`${Math.round(zoom * 100)}%`}</span>
        <button onClick={() => changeZoom((currentZoom) => currentZoom + ZOOM_STEP)}
          aria-label={t.editor.zoom.in}
          className={`${isTouch ? "w-11 h-11 text-base" : "w-7 h-7 text-sm"} flex items-center justify-center rounded-md text-text-muted hover:bg-bg hover:text-text transition-colors font-bold`}>{'+'}</button>
        <button onClick={fitToContent}
          className={`${isTouch ? "w-11 h-11" : "w-7 h-7"} flex items-center justify-center rounded-md text-text-muted hover:bg-bg hover:text-text transition-colors text-xs border-l border-border ml-0.5 pl-1.5`}
          aria-label={t.editor.zoom.fit}
          title={t.editor.zoom.fit}>{'⟲'}</button>
      </div>
    </div>
  )
}
