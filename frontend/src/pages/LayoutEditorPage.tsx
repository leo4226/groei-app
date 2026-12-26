import { useEffect, useMemo, useRef, useState, useCallback } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import * as client from '../api/client'
import { useEditorState, type ObjectPreset } from '../hooks/useEditorState'
import { useObjectEdits } from '../hooks/useObjectEdits'
import { layoutSavesSettled, queueLayoutSave, saveLayout, saveLayoutOnLeave, takeUnsavedLayout } from '../utils/layoutSaves'
import type { CanvasData, EditorZone, MapInfo, MapType } from '../types'
import EditorCanvas from '../components/editor/EditorCanvas'
import EditorToolbar from '../components/editor/EditorToolbar'
import EditorLegendPanel from '../components/editor/EditorLegendPanel'
import ZonePropertiesPanel from '../components/editor/ZonePropertiesPanel'
import WallElementPropertiesPanel from '../components/editor/WallElementPropertiesPanel'
import ShadowCasterPropertiesPanel from '../components/editor/ShadowCasterPropertiesPanel'
import ObjectPropertiesPanel from '../components/editor/ObjectPropertiesPanel'
import { useT } from '../context/LanguageContext'
import Glyph from '../components/ui/Glyph'
import { deriveGardenBounds, deriveGardenPerimeter } from '../utils/gardenFromCanvas'
import { useEditorTour, hasTourBeenSeen, markTourSeen } from '../hooks/useEditorTour'
import EditorTour from '../components/editor/EditorTour'
import SelectionSheet from '../components/editor/SelectionSheet'
import StarterWizard, { type StarterWizardResult } from './editor/StarterWizard'
import { useIsTouch } from '../hooks/useIsTouch'
import { useCapabilities } from '../hooks/useCapabilities'
import ReadOnlyBanner from '../components/ui/ReadOnlyBanner'
import { CHROME_TOP_CLASS, CHROME_TOP_ROW3_CLASS, CHROME_LEFT_CLASS, CHROME_RIGHT_CLASS, CHROME_BOTTOM_CLASS } from '../components/safeAreaLayout'

export default function LayoutEditorPage() {
  const t = useT()
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const mapId = id ? parseInt(id, 10) : null
  const { canEdit } = useCapabilities()

  const [map, setMap] = useState<MapInfo | null>(null)
  // Something other than the layout itself failed: an object, the background,
  // or loading. The layout has its own dialog.
  const [notice, setNotice] = useState<string | null>(null)
  const showNotSaved = useCallback(() => setNotice(t.editor.notSaved), [t.editor.notSaved])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), 6000)
    return () => clearTimeout(timer)
  }, [notice])
  const {
    objects: mapObjects, showSaved: showSavedObjects, change: changeObject, flush: flushObjects, remove: removeObject,
  } = useObjectEdits(mapId, showNotSaved)
  const [selectedObjectId, setSelectedObjectId] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<'missing' | 'failed' | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [saveStatus, setSaveStatus] = useState<'saved' | 'saving' | 'unsaved'>('saved')
  /** Where the user was going when the save failed; they decide what happens. */
  const [failedExit, setFailedExit] = useState<string | null>(null)
  /** The stored layout could not be read. Editing would overwrite it. */
  const [unreadable, setUnreadable] = useState(false)
  const [previewMode, setPreviewMode] = useState(false)
  const [showSunPreview, setShowSunPreview] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [showMoreActions, setShowMoreActions] = useState(false)
  const [shadowMode, setShadowMode] = useState(false)
  const [showWizard, setShowWizard] = useState(false)
  const [underlayBusy, setUnderlayBusy] = useState(false)

  const editor = useEditorState()
  const isTouch = useIsTouch()
  /** Choosing a tool is the last thing you do in the palette — the next step is
   *  drawing, which needs the canvas visible. On desktop the panel is a
   *  permanent sidebar, so it stays put. */
  const closeDrawerOnTouch = useCallback(() => { if (isTouch) setSidebarOpen(false) }, [isTouch])
  const tour = useEditorTour(mapId, editor.mapType, t.editor.tour)
  const gardenBounds = useMemo(
    () => deriveGardenBounds(editor.zones),
    [editor.zones],
  )
  const gardenPerimeter = useMemo(
    () => deriveGardenPerimeter(editor.zones),
    [editor.zones],
  )
  // React 19 StrictMode simulates Activity (off-screen) by remounting with preserved state.
  // This ref prevents re-fetching and re-calling loadCanvasData on those remounts,
  // which would overwrite the user's unsaved changes with stale server data.
  const loadedMapIdRef = useRef<number | null>(null)

  useEffect(() => {
    if (!mapId) return
    // Skip if already loaded for this map. The check inside `.then()` handles the
    // StrictMode initial double-mount (where the ref isn't set yet when both
    // effects start); this top-level check handles Activity remounts that fire
    // after the editor has real data.
    if (loadedMapIdRef.current === mapId) return
    let cancelled = false
    // Leaving and coming straight back: read the layout after its last save.
    layoutSavesSettled().then(() => Promise.all([
      client.maps.byId(mapId),
      client.objects.list(),
    ])).then(([m, objs]) => {
        if (cancelled) return
        // Guard again inside .then() to handle the StrictMode double-mount race:
        // both effects start before the ref is written, but only the first to
        // complete should load.
        if (loadedMapIdRef.current === mapId) return
        loadedMapIdRef.current = mapId
        setMap(m)
        showSavedObjects(objs)
        const normaliseType = (raw: string | undefined | null): MapType =>
          (raw === 'indoor' || raw === 'house') ? 'indoor' : 'outdoor'
        if (m.canvas_data) {
          try {
            const data = JSON.parse(m.canvas_data) as CanvasData
            // Normalise mapType to 'outdoor'|'indoor', mapping legacy 'garden'/'house' values
            data.mapType = normaliseType((data.mapType as string) || m.map_type)
            editor.loadCanvasData(data)
          } catch (error) {
            // Never start blank here: saving would replace the real layout.
            console.error('Stored layout could not be read:', error)
            setUnreadable(true)
          }
        } else {
          // A map with no canvas_data has nothing to load, and the editor's
          // default is 'outdoor' — so a brand-new *indoor* map opened with the
          // garden palette, garden zone types and the sun controls, and the
          // first-run wizard asked it for a compass bearing. The map's own
          // type has to be seeded from the record.
          editor.setMapTypeSilently(normaliseType(m.map_type))
        }
        const unsaved = takeUnsavedLayout(mapId)
        if (unsaved) {
          editor.loadCanvasData(unsaved)
          editor.markDirty()
        }
      })
      .catch((error) => {
        if (cancelled) return
        console.error('Editor could not load the map:', error)
        setLoadError((error as { status?: number } | null)?.status === 404 ? 'missing' : 'failed')
      })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [mapId, loadAttempt])

  // First open of an empty map: outdoor maps get the starter wizard (#646),
  // indoor maps keep the original auto-tour. Fires once per map.
  const autoIntroRef = useRef<number | null>(null)
  useEffect(() => {
    if (loading || !mapId || !map || unreadable) return
    if (autoIntroRef.current === mapId) return
    if (editor.zones.length > 0 || hasTourBeenSeen(mapId)) {
      autoIntroRef.current = mapId
      return
    }
    autoIntroRef.current = mapId
    // Indoor used to fall straight through to the tour on an empty canvas —
    // the harder of the two models got the weaker onboarding (#841 F1). Both
    // now open the wizard; it asks two questions for a floor plan and four
    // for a garden, and "Draw my own" still lands on the tour.
    setShowWizard(true)
  }, [loading, mapId, map, editor.mapType, unreadable])

  // Wizard finished: seed the chosen template + persist the bearing, or fall
  // back to the freehand + tour flow when the user picks "Draw my own".
  const handleWizardComplete = useCallback(async (result: StarterWizardResult | null) => {
    setShowWizard(false)
    if (!mapId) return
    if (!result) {
      tour.start()   // blank canvas — the original intro tour
      return
    }
    markTourSeen(mapId)   // the wizard was the intro; don't also auto-start the tour
    const now = Date.now()
    const zones: EditorZone[] = result.rects.map((r, i) => ({
      id: `zone_${i + 1}_${now}`,
      type: r.type,
      shape: 'rect',
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
      label: '',
    }))
    const canvasData: CanvasData = {
      zones,
      wallElements: [],
      shadowCasters: [],
      scale_px_per_m: result.scalePxPerM,
      canvas_w: 680,
      canvas_h: 680,
      mapType: editor.mapType,
    }
    editor.loadCanvasData(canvasData)
    // A floor plan has no sun model, so the indoor wizard never asks for a
    // bearing or a location and must not write the step's default 0 bearing
    // over whatever the map already has.
    const isIndoor = editor.mapType === 'indoor'
    const hasLocation = !isIndoor && typeof result.lat === 'number' && typeof result.lon === 'number'
    try {
      await client.maps.update(mapId, {
        canvas_data: JSON.stringify(canvasData),
        ...(isIndoor ? {} : { bearing: result.bearing }),
        ...(hasLocation ? { lat: result.lat, lon: result.lon } : {}),
      })
      setMap((prev) => (
        prev
          ? {
              ...prev,
              ...(isIndoor ? {} : { bearing: result.bearing }),
              ...(hasLocation ? { lat: result.lat!, lon: result.lon! } : {}),
            }
          : prev
      ))
    } catch {
      // Persist failed — the seeded outline is still in the editor. Loading it
      // left the editor "clean", so mark it for saving on exit; the bearing can
      // be re-set from Map Settings if needed.
      editor.markDirty()
    }
  }, [mapId, editor.loadCanvasData, editor.markDirty, editor.mapType, tour])

  // ── Trace-over background (#647) ──────────────────────────────────────────
  const handleAddUnderlayFile = useCallback(async (file: File) => {
    if (!mapId || underlayBusy) return
    setUnderlayBusy(true)
    try {
      // Read natural aspect ratio locally so the placed image isn't distorted.
      const aspect = await new Promise<number>((resolve) => {
        const img = new Image()
        const url = URL.createObjectURL(file)
        img.onload = () => { URL.revokeObjectURL(url); resolve(img.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : 1) }
        img.onerror = () => { URL.revokeObjectURL(url); resolve(1) }
        img.src = url
      })
      const { url } = await client.maps.uploadUnderlay(mapId, file)
      // Fit the image into the 680×680 canvas with a small margin.
      const CANVAS = 680
      const maxW = CANVAS * 0.85
      const width = aspect >= 1 ? maxW : maxW * aspect
      const height = width / aspect
      editor.setUnderlay({
        url,
        x: Math.round((CANVAS - width) / 2),
        y: Math.round((CANVAS - height) / 2),
        width: Math.round(width),
        height: Math.round(height),
        opacity: 0.5,
        locked: false,
      })
    } catch (error) {
      console.error('Background upload failed:', error)
      showNotSaved()
    } finally {
      setUnderlayBusy(false)
    }
  }, [mapId, underlayBusy, editor.setUnderlay, showNotSaved])

  // Calibration: interpret the underlay's current pixel width as `metres` of
  // real distance, and set the map scale accordingly so traced zones are sized.
  const handleCalibrateWidthM = useCallback((metres: number) => {
    if (!editor.underlay || metres <= 0) return
    editor.setScalePxPerM(Math.max(4, Math.round((editor.underlay.width / metres) * 10) / 10))
  }, [editor.underlay, editor.setScalePxPerM])

  const isSavingRef = useRef(false)
  const openRef = useRef(true)
  /** A second tap before the first object is stored would place two. */
  const placingRef = useRef(false)
  // What is on screen now, for saves that happen outside a render.
  const current = useRef({ isDirty: false, toCanvasData: editor.toCanvasData })
  useEffect(() => {
    current.current = { isDirty: editor.isDirty, toCanvasData: editor.toCanvasData }
  }, [editor.isDirty, editor.toCanvasData])

  useEffect(() => {
    setSaveStatus(editor.isDirty ? 'unsaved' : 'saved')
  }, [editor.isDirty])

  // Save + navigate helper — used by back/exit buttons
  const handleExit = useCallback(
    async (url: string) => {
      // A second tap while saving must not leave before the outcome is known.
      if (isSavingRef.current) return
      if (!editor.isDirty || !mapId) {
        flushObjects()
        navigate(url)
        return
      }
      isSavingRef.current = true
      setFailedExit(null)
      setSaveStatus('saving')
      flushObjects()
      try {
        await saveLayout(mapId, editor.toCanvasData())
        current.current.isDirty = false   // leaving now must not save it again
        editor.markClean()
        setSaveStatus('saved')
      } catch (error) {
        // Stay: leaving now would throw the work away.
        console.error('Layout save failed:', error)
        setSaveStatus('unsaved')
        setFailedExit(url)
        return
      } finally {
        isSavingRef.current = false
      }
      // Gone already through the browser's back button: stay where they went.
      if (openRef.current) navigate(url)
    },
    [mapId, editor.isDirty, editor.markClean, editor.toCanvasData, navigate, flushObjects],
  )

  // The other ways out: the browser's back button or swipe, a link, and a phone
  // that closes the app once it is in the background. Saving on every change
  // instead would redraw the map's thumbnail on the server each time.
  useEffect(() => {
    if (!mapId) return
    const onHidden = () => {
      if (document.visibilityState !== 'hidden') return
      flushObjects()
      const { isDirty, toCanvasData } = current.current
      if (!isDirty || isSavingRef.current) return
      setSaveStatus('saving')
      saveLayout(mapId, toCanvasData()).then(() => {
        // Edited again in the meantime: that part is still unsaved.
        if (current.current.toCanvasData === toCanvasData) editor.markClean()
        else setSaveStatus('unsaved')
      }, () => setSaveStatus('unsaved'))
    }
    document.addEventListener('visibilitychange', onHidden)
    return () => document.removeEventListener('visibilitychange', onHidden)
  }, [mapId, flushObjects, editor.markClean])

  useEffect(() => {
    openRef.current = true
    return () => { openRef.current = false }
  }, [])

  useEffect(() => () => {
    flushObjects()
    // Read at the end on purpose: this is about what was on screen last.
    const { isDirty, toCanvasData } = current.current
    if (mapId && isDirty) saveLayoutOnLeave(mapId, toCanvasData())
  }, [mapId, flushObjects])

  // Warn on tab close / refresh when unsaved
  useEffect(() => {
    if (!editor.isDirty) return
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault() }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [editor.isDirty])

  const removeSelectedObject = useCallback((objectId: number) => {
    removeObject(objectId).then(() => {
      setSelectedObjectId(null)
      editor.setTool('select')
    }, showNotSaved)
  }, [removeObject, editor.setTool, showNotSaved])

  const handlePlaceObject = useCallback(async (preset: ObjectPreset, x: number, y: number) => {
    if (!mapId || placingRef.current) return
    placingRef.current = true
    try {
      await queueLayoutSave(() => client.objects.create({
        name: t.addObject.presets[preset.label] ?? preset.label,
        object_type: preset.object_type,
        shape: preset.shape,
        category: preset.category,
        material: preset.material,
        color: preset.color,
        map_id: mapId,
        map_x: Math.round(x),
        map_y: Math.round(y),
        ...(preset.diameter_cm != null ? { diameter_cm: preset.diameter_cm } : {}),
        ...(preset.width_cm != null ? { width_cm: preset.width_cm } : {}),
        ...(preset.depth_cm != null ? { depth_cm: preset.depth_cm } : {}),
      }))
      editor.setObjectPreset(null)
      showSavedObjects(await client.objects.list())
    } catch (error) {
      console.error('Object was not placed:', error)
      showNotSaved()
    } finally {
      placingRef.current = false
    }
  }, [mapId, t.addObject.presets, editor.setObjectPreset, showSavedObjects, showNotSaved])

  function handleDelete() {
    if (editor.selectedWallElementId) {
      editor.deleteWallElement(editor.selectedWallElementId)
    } else if (editor.selectedZoneId) {
      editor.deleteZone(editor.selectedZoneId)
    } else if (editor.selectedShadowCasterId) {
      editor.deleteShadowCaster(editor.selectedShadowCasterId)
    } else if (selectedObjectId !== null) {
      removeSelectedObject(selectedObjectId)
    }
  }

  // Auto-fence: add 4 fence segments fully enclosing the garden's bounding box (#21).
  function fenceTheGarden() {
    if (!gardenBounds) return
    if (editor.zones.some((z) => z.type === 'fence') &&
        !window.confirm(t.editor.fenceExists)) return
    const { minX, minY, maxX, maxY } = gardenBounds
    const OFFSET = 3   // gap between the garden edge and the fence
    const THIN = 10    // fence footprint thickness (px)
    const W = maxX - minX
    const top = minY - OFFSET - THIN
    const left = minX - OFFSET - THIN
    const right = maxX + OFFSET
    const outerH = (maxY - minY) + 2 * (OFFSET + THIN)   // verticals span past the corners
    editor.addZone(minX, top, W, THIN, 'fence')          // top
    editor.addZone(minX, maxY + OFFSET, W, THIN, 'fence') // bottom
    editor.addZone(left, top, THIN, outerH, 'fence')     // left
    editor.addZone(right, top, THIN, outerH, 'fence')    // right
    editor.setTool('select')
  }

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      const tag = (e.target as HTMLElement).tagName

      // Ctrl+Z / Cmd+Z — undo
      if ((e.ctrlKey || e.metaKey) && e.key === 'z') {
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
        e.preventDefault()
        editor.undo()
        return
      }

      // Delete / Backspace — remove selected element
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
        if (editor.selectedWallElementId) {
          e.preventDefault()
          editor.deleteWallElement(editor.selectedWallElementId)
        } else if (editor.selectedZoneId) {
          e.preventDefault()
          editor.deleteZone(editor.selectedZoneId)
        } else if (editor.selectedShadowCasterId) {
          e.preventDefault()
          editor.deleteShadowCaster(editor.selectedShadowCasterId)
        } else if (selectedObjectId !== null) {
          e.preventDefault()
          removeSelectedObject(selectedObjectId)
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [editor.selectedZoneId, editor.selectedWallElementId, editor.selectedShadowCasterId, selectedObjectId, editor.deleteZone, editor.deleteWallElement, editor.deleteShadowCaster, editor.undo, removeSelectedObject])

  const selectedZone = editor.zones.find((z) => z.id === editor.selectedZoneId) ?? null
  const selectedWallElement = editor.wallElements.find((w) => w.id === editor.selectedWallElementId) ?? null
  const selectedShadowCaster = editor.shadowCasters.find((s) => s.id === editor.selectedShadowCasterId) ?? null
  const selectedObject = mapObjects.find((o) => o.id === selectedObjectId) ?? null

  // The four properties panels, rendered once and placed either in the desktop
  // sidebar or — on touch — in the SelectionSheet above the tool dock. They used
  // to live only in the sidebar, which on a phone buried them ~1400px down the
  // drawing palette behind a drawer covering 57% of the screen.
  const propertiesPanel = selectedZone && !selectedWallElement ? (
    <ZonePropertiesPanel
      zone={selectedZone}
      scalePxPerM={editor.scalePxPerM}
      onUpdate={(updates) => editor.updateZone(selectedZone.id, updates)}
      onSetScale={editor.setScalePxPerM}
      onDelete={handleDelete}
    />
  ) : selectedWallElement ? (
    <WallElementPropertiesPanel
      element={selectedWallElement}
      onUpdate={(updates) => editor.updateWallElement(selectedWallElement.id, updates)}
      onDelete={handleDelete}
    />
  ) : selectedShadowCaster ? (
    <ShadowCasterPropertiesPanel
      caster={selectedShadowCaster}
      scalePxPerM={editor.scalePxPerM}
      gardenBounds={gardenBounds ?? { minX: 0, minY: 0, maxX: 680, maxY: 680 }}
      onUpdate={(updates) => editor.updateShadowCaster(selectedShadowCaster.id, updates)}
      onDelete={handleDelete}
    />
  ) : selectedObject ? (
    <ObjectPropertiesPanel
      object={selectedObject}
      onRotate={(rotation) => changeObject(selectedObject.id, { rotation })}
      onResize={(dims) => changeObject(selectedObject.id, dims)}
      onDelete={handleDelete}
    />
  ) : null

  const selectionTitle = selectedZone?.label
    || (selectedWallElement ? t.editor.selection.wallElement : '')
    || (selectedShadowCaster ? t.editor.selection.shadowCaster : '')
    || selectedObject?.name
    || ''

  function clearSelection() {
    editor.selectZone(null)
    editor.selectWallElement(null)
    editor.selectShadowCaster(null)
    setSelectedObjectId(null)
  }


  if (!canEdit) {
    // The layout editor is a pure write surface — there is nothing read-only to
    // see in it (the map view is the read surface). Viewers get a calm block
    // screen instead of a palette of tools that would all 403.
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
        <ReadOnlyBanner />
        <div>
          <p className="font-heading text-lg font-medium text-text">{t.editor.readOnlyTitle}</p>
          <p className="mx-auto mt-1 max-w-sm text-sm leading-relaxed text-text-muted">{t.editor.readOnlyBody}</p>
        </div>
        <div className="flex gap-3">
          {map && (
            <button
              onClick={() => navigate(`/map/${map.slug}`)}
              className="rounded-full border border-border px-4 py-2 text-sm font-medium text-text hover:bg-surface"
            >
              {t.editor.viewMap}
            </button>
          )}
          <button
            onClick={() => navigate('/maps')}
            className="rounded-full bg-primary px-4 py-2 text-sm font-medium text-white"
          >
            {t.editor.toolbar.back}
          </button>
        </div>
      </div>
    )
  }

  if (loading) return <div className="p-6 text-text-muted text-center">{t.editor.loading}</div>
  if (loadError === 'failed') {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
        <p role="alert" className="mx-auto max-w-sm text-sm leading-relaxed text-text">{t.mapPage.loadFailed}</p>
        <div className="flex gap-3">
          <button onClick={() => navigate('/maps')} className="rounded-full border border-border px-4 py-2 text-sm font-medium text-text">
            {t.editor.toolbar.back}
          </button>
          <button
            onClick={() => { setLoadError(null); setLoading(true); setLoadAttempt((n) => n + 1) }}
            className="rounded-full bg-primary px-4 py-2 text-sm font-medium text-white"
          >
            {t.common.retry}
          </button>
        </div>
      </div>
    )
  }
  if (!map) return <div className="p-6 text-overdue text-center">{t.editor.notFound}</div>
  if (unreadable) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
        <p role="alert" className="mx-auto max-w-sm text-sm leading-relaxed text-text">{t.editor.unreadable}</p>
        <button
          onClick={() => navigate('/maps')}
          className="rounded-full bg-primary px-4 py-2 text-sm font-medium text-white"
        >
          {t.editor.toolbar.back}
        </button>
      </div>
    )
  }

  return (
    <div className="flex flex-col h-dvh relative">{/* full viewport — app chrome hidden on the editor route */}
      {notice && (
        <div role="alert" className={`fixed left-1/2 -translate-x-1/2 z-[70] w-max max-w-[calc(100vw-2rem)] rounded-2xl border border-overdue/40 bg-surface px-4 py-3 text-sm text-text shadow-lg ${CHROME_TOP_ROW3_CLASS}`}>
          {notice}
        </div>
      )}
      {failedExit && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4">
          <div role="alertdialog" aria-modal="true" aria-labelledby="save-failed-title" className="w-full max-w-sm rounded-2xl border border-border bg-surface p-5 shadow-xl">
            <p id="save-failed-title" className="font-heading text-lg font-medium text-text">{t.editor.saveFailed.title}</p>
            <p className="mt-1 text-sm leading-relaxed text-text-muted">{t.editor.saveFailed.body}</p>
            <div className="mt-4 flex flex-col gap-2">
              <button
                autoFocus
                onClick={() => handleExit(failedExit)}
                className="rounded-full bg-primary px-4 py-2.5 text-sm font-medium text-white"
              >
                {t.common.retry}
              </button>
              <button
                onClick={() => setFailedExit(null)}
                className="rounded-full border border-border px-4 py-2.5 text-sm font-medium text-text"
              >
                {t.editor.saveFailed.keepEditing}
              </button>
              <button onClick={() => { current.current.isDirty = false; navigate(failedExit) }} className="px-4 py-2 text-sm text-overdue">
                {t.editor.saveFailed.leave}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Header — desktop only; mobile uses floating chrome (below) */}
      <div className={`flex items-center gap-3 px-4 py-2 bg-surface border-b border-border ${isTouch ? 'hidden' : ''}`}>
        <button onClick={() => handleExit('/maps')} className="text-text-muted text-sm shrink-0">
          {t.editor.toolbar.back}
        </button>
        <h1 className="text-sm font-semibold text-text flex-1 truncate">{map.name}</h1>

        {/* Desktop: "Bekijken →" button */}
        <button
          onClick={() => handleExit(`/map/${map.slug}`)}
          className="text-xs px-2.5 py-1 rounded-lg border border-border text-text-muted shrink-0 hover:bg-bg forced-hidden-mobile"
        >
          {t.editor.viewMap}
        </button>

        {/* Desktop: Undo button */}
        <button
          onClick={editor.undo}
          disabled={!editor.canUndo}
          title={t.editor.undoShortcut}
          className="text-xs px-2.5 py-1 rounded-lg border border-border text-text-muted shrink-0 disabled:opacity-30 disabled:cursor-not-allowed hover:enabled:bg-bg forced-hidden-mobile"
        >
          {`↩ ${t.editor.toolbar.undo}`}
        </button>

        {/* Desktop: Tour replay button */}
        <button
          onClick={tour.start}
          title={t.editor.tourAction}
          className="text-xs px-2.5 py-1 rounded-lg border border-border text-text-muted shrink-0 hover:bg-bg forced-hidden-mobile"
        >
          ?
        </button>

        {/* Preview/Edit toggle — visible on both */}
        <button
          onClick={() => setPreviewMode((p) => !p)}
          className={`text-xs px-2.5 py-1 rounded-lg border shrink-0 ${
            previewMode
              ? 'bg-primary text-white border-primary'
              : 'text-text-muted border-border'
          }`}
        >
          {previewMode ? t.editor.toolbar.edit : t.editor.toolbar.preview}
        </button>

        {/* Desktop: Sun perimeter preview toggle — outdoor maps only */}
        {editor.mapType === 'outdoor' && (
          <button
            onClick={() => setShowSunPreview((p) => !p)}
            className={`text-xs px-2.5 py-1 rounded-lg border shrink-0 transition-colors forced-hidden-mobile ${
              showSunPreview
                ? 'bg-amber-500 text-amber-950 border-amber-500'
                : 'text-text-muted border-border'
            }`}
            title={t.editor.sunPerimeterShow}
          >
            <Glyph name="sun" size={13} className="inline-block align-[-1px] mr-1" />{showSunPreview ? t.common.on : t.common.off}
          </button>
        )}

        {/* Mobile: more actions dropdown */}
        <div className="relative forced-hidden-desktop shrink-0">
          <button
            onClick={() => setShowMoreActions(v => !v)}
            className="flex items-center gap-1 px-2.5 py-1.5 bg-surface text-text-muted rounded-full text-xs font-medium hover:bg-surface/80 transition-colors border border-border"
          >
            <span className="text-sm leading-none">{'⋮'}</span>
            <span className="map-more-label">{t.editor.more}</span>
          </button>
          {showMoreActions && (
            <>
              <div onClick={() => setShowMoreActions(false)} className="fixed inset-0 z-30" />
              <div className="absolute right-0 top-full mt-1 z-40 bg-surface border border-border rounded-xl shadow-lg py-1 min-w-[140px] overflow-hidden">
                {/* Bekijken → */}
                <button
                  onClick={() => { setShowMoreActions(false); handleExit(`/map/${map.slug}`) }}
                  className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-text hover:bg-bg/60 w-full text-left transition-colors"
                >
                  {t.editor.viewMap}
                </button>
                {/* Undo */}
                <button
                  onClick={() => { setShowMoreActions(false); editor.undo() }}
                  disabled={!editor.canUndo}
                  className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-text hover:bg-bg/60 w-full text-left transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                >
                  {`↩ ${t.editor.toolbar.undo}`}
                </button>
                {/* Tour */}
                <button
                  onClick={() => { setShowMoreActions(false); tour.start() }}
                  className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-text hover:bg-bg/60 w-full text-left transition-colors"
                >
                  {`? ${t.editor.tourAction}`}
                </button>
                {/* Sun preview — outdoor only */}
                {editor.mapType === 'outdoor' && (
                  <>
                    <div className="mx-2 my-1 h-px bg-border" />
                    <button
                      onClick={() => { setShowMoreActions(false); setShowSunPreview((p) => !p) }}
                      className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-amber-600 hover:bg-bg/60 w-full text-left transition-colors"
                    >
                      <Glyph name="sun" size={13} className="inline-block align-[-1px] mr-1" />{showSunPreview ? t.editor.sunPerimeterHide : t.editor.sunPerimeterShow}
                    </button>
                  </>
                )}
              </div>
            </>
          )}
        </div>

        <span className={`text-xs shrink-0 ${
          saveStatus === 'saved' ? 'text-primary' :
          saveStatus === 'saving' ? 'text-text-muted' :
          'text-pumpkin-swirl'
        }`}>
          {saveStatus === 'saved' ? t.editor.save.saved : saveStatus === 'saving' ? t.editor.save.saving : t.editor.save.unsaved}
        </span>
      </div>

      {/* Desktop toolbar — in-flow, hidden in preview mode. Mobile gets a floating dock below. */}
      {!previewMode && !isTouch && (
        <EditorToolbar
          activeTool={editor.activeTool}
          selectedZoneId={editor.selectedZoneId}
          selectedWallElementId={editor.selectedWallElementId}
          selectedShadowCasterId={editor.selectedShadowCasterId}
          selectedObjectId={selectedObjectId}
          onSetTool={editor.setTool}
          onDelete={handleDelete}
        />
      )}

      {/* ── Mobile floating chrome over the full-screen canvas ───────────── */}
      {isTouch && (
        <>
          {/* Back — top-left */}
          <button
            onClick={() => handleExit('/maps')}
            aria-label={t.editor.toolbar.back}
            className={`absolute z-40 w-11 h-11 rounded-full bg-surface/85 backdrop-blur-md border border-border shadow-lg flex items-center justify-center text-text-muted ${CHROME_TOP_CLASS} ${CHROME_LEFT_CLASS}`}
          >
            <Glyph name="arrow-left" size={20} />
          </button>

          {/* Cluster — top-right: save status + preview toggle + more menu */}
          <div className={`absolute z-40 flex items-center gap-1.5 ${CHROME_TOP_CLASS} ${CHROME_RIGHT_CLASS}`}>
            <span className={`px-2 py-1 rounded-full text-[10px] font-medium bg-surface/85 backdrop-blur-md border border-border shadow ${
              saveStatus === 'saved' ? 'text-primary' : saveStatus === 'saving' ? 'text-text-muted' : 'text-pumpkin-swirl'
            }`}>
              {saveStatus === 'saved' ? t.editor.save.saved : saveStatus === 'saving' ? t.editor.save.saving : t.editor.save.unsaved}
            </span>
            <button
              onClick={() => setPreviewMode((p) => !p)}
              aria-label={previewMode ? t.editor.toolbar.edit : t.editor.toolbar.preview}
              className={`w-11 h-11 rounded-full backdrop-blur-md border shadow-lg flex items-center justify-center text-base ${
                previewMode ? 'bg-primary text-white border-primary' : 'bg-surface/85 text-text-muted border-border'
              }`}
            >
              <Glyph name={previewMode ? 'edit' : 'eye'} size={18} />
            </button>
            <div className="relative">
              <button
                onClick={() => setShowMoreActions(v => !v)}
                aria-label={t.editor.more}
                className="w-11 h-11 rounded-full bg-surface/85 backdrop-blur-md border border-border shadow-lg flex items-center justify-center text-text-muted text-lg leading-none"
              >
                {'⋮'}
              </button>
              {showMoreActions && (
                <>
                  <div onClick={() => setShowMoreActions(false)} className="fixed inset-0 z-30" />
                  <div className="absolute right-0 top-full mt-1 z-40 bg-surface border border-border rounded-xl shadow-lg py-1 min-w-[180px] overflow-hidden">
                    <button onClick={() => { setShowMoreActions(false); handleExit(`/map/${map.slug}`) }}
                      className="flex items-center gap-2 px-3 py-2.5 text-xs font-medium text-text hover:bg-bg/60 w-full text-left">{t.editor.viewMap}</button>
                    <button onClick={() => { setShowMoreActions(false); editor.undo() }} disabled={!editor.canUndo}
                      className="flex items-center gap-2 px-3 py-2.5 text-xs font-medium text-text hover:bg-bg/60 w-full text-left disabled:opacity-30">{`↩ ${t.editor.toolbar.undo}`}</button>
                    <button onClick={() => { setShowMoreActions(false); tour.start() }}
                      className="flex items-center gap-2 px-3 py-2.5 text-xs font-medium text-text hover:bg-bg/60 w-full text-left">{`? ${t.editor.tourAction}`}</button>
                    {editor.mapType === 'outdoor' && (
                      <>
                        <div className="mx-2 my-1 h-px bg-border" />
                        <button onClick={() => { setShowMoreActions(false); setShowSunPreview((p) => !p) }}
                          className="flex items-center gap-2 px-3 py-2.5 text-xs font-medium text-amber-600 hover:bg-bg/60 w-full text-left"><Glyph name="sun" size={13} className="shrink-0" /> {showSunPreview ? t.editor.sunPerimeterHide : t.editor.sunPerimeterShow}</button>
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Tool dock — bottom-centre (thumb zone): tools + the mode/zone picker.
              Hidden while the palette drawer is open: the drawer is 224px of a
              390px screen and covered 168px of the 278px dock, including the
              very button that opens it — a highlighted control that did
              nothing when tapped. */}
          {!previewMode && !sidebarOpen && (
            <div className={`absolute left-1/2 -translate-x-1/2 z-40 flex items-center gap-2 ${CHROME_BOTTOM_CLASS}`}>
              {/* Undo — a stray drag resizes a zone, so recovery has to be one
                  tap. It was only in the ⋮ overflow menu, while the ⟲ in the
                  zoom pill (fit-to-content) looked like undo and was not. */}
              <button
                onClick={editor.undo}
                disabled={!editor.canUndo}
                aria-label={t.editor.toolbar.undo}
                className="w-11 h-11 shrink-0 rounded-2xl bg-surface/90 backdrop-blur-md border border-border shadow-lg flex items-center justify-center text-text-muted disabled:opacity-35"
              >
                <Glyph name="refresh" size={19} className="-scale-x-100" />
              </button>
              <EditorToolbar
                floating
                activeTool={editor.activeTool}
                selectedZoneId={editor.selectedZoneId}
                selectedWallElementId={editor.selectedWallElementId}
                selectedShadowCasterId={editor.selectedShadowCasterId}
                selectedObjectId={selectedObjectId}
                onSetTool={editor.setTool}
                onDelete={handleDelete}
              />
              {/* Mode + zone-type picker (opens the legend panel) */}
              <button
                onClick={() => setSidebarOpen((o) => !o)}
                aria-label={t.editor.legend}
                className={`w-11 h-11 rounded-2xl backdrop-blur-md border shadow-lg flex items-center justify-center ${
                  sidebarOpen ? 'bg-primary text-white border-primary' : 'bg-surface/90 text-text-muted border-border'
                }`}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polygon points="12 2 2 7 12 12 22 7 12 2" />
                  <polyline points="2 17 12 22 22 17" />
                  <polyline points="2 12 12 17 22 12" />
                </svg>
              </button>
            </div>
          )}

          {/* Selected element's own controls, above the dock, shape still visible */}
          {isTouch && propertiesPanel && (
            <SelectionSheet title={selectionTitle} onClose={clearSelection}>
              {propertiesPanel}
            </SelectionSheet>
          )}
        </>
      )}

      {/* Canvas + sidebar */}
      <div className="flex-1 flex overflow-hidden">
        <EditorCanvas
          zones={editor.zones}
          wallElements={editor.wallElements}
          objects={mapObjects}
          selectedZoneId={editor.selectedZoneId}
          selectedWallElementId={editor.selectedWallElementId}
          activeTool={editor.activeTool}
          activeZoneType={editor.activeZoneType}
          objectPreset={editor.objectPreset}
          shadowCasterPreset={editor.shadowCasterPreset}
          scalePxPerM={editor.scalePxPerM}
          previewMode={previewMode}
          mapType={editor.mapType}
          mapId={mapId}
          onAddZone={editor.addZone}
          onUpdateZone={editor.updateZone}
          onUpdateWallElement={editor.updateWallElement}
          onSelectZone={editor.selectZone}
          onSelectWallElement={editor.selectWallElement}
          onPlaceWallElement={editor.addWallElement}
          selectedObjectId={selectedObjectId}
          onMoveObject={(objectId, x, y) => changeObject(objectId, { map_x: x, map_y: y })}
          onGestureStart={editor.beginGesture}
          onGestureEnd={editor.endGesture}
          onSelectObject={(id) => {
            setSelectedObjectId(id)
            // Match the reducer's behaviour for zones: selecting is
            // manipulation intent, so surface the handles and the panel.
            if (id !== null) editor.setTool('select')
          }}
          onPlaceObject={handlePlaceObject}
          shadowCasters={editor.shadowCasters}
          selectedShadowCasterId={editor.selectedShadowCasterId}
          onAddShadowCaster={editor.addShadowCaster}
          onUpdateShadowCaster={editor.updateShadowCaster}
          onSelectShadowCaster={editor.selectShadowCaster}
          showSunPreview={showSunPreview}
          perimeterPolygon={showSunPreview ? gardenPerimeter : null}
          shadowMode={shadowMode}
          underlay={editor.underlay}
          onUpdateUnderlay={editor.updateUnderlay}
        />

        {!previewMode && (
          <>
            {/* Toggle button — narrow desktop only; touch uses the picker in the bottom dock */}
            <button
              onClick={() => setSidebarOpen((o) => !o)}
              className={`lg:hidden fixed ${CHROME_TOP_ROW3_CLASS} ${CHROME_RIGHT_CLASS} z-40 w-10 h-10 rounded-xl bg-surface border border-border shadow-lg flex items-center justify-center text-text-muted ${isTouch ? 'hidden' : ''}`}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                {sidebarOpen ? (
                  <>
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </>
                ) : (
                  <>
                    <line x1="3" y1="6" x2="21" y2="6" />
                    <line x1="3" y1="12" x2="21" y2="12" />
                    <line x1="3" y1="18" x2="21" y2="18" />
                  </>
                )}
              </svg>
            </button>

            {/* Overlay backdrop — mobile only */}
            {sidebarOpen && (
              <div
                className="lg:hidden fixed inset-0 z-40 bg-black/30"
                onClick={() => setSidebarOpen(false)}
              />
            )}

            {/* Sidebar panel */}
            <div
              className={`w-56 lg:w-56 flex flex-col bg-surface border-l border-border overflow-y-auto shrink-0 ${
                sidebarOpen
                  ? 'fixed right-0 top-0 bottom-0 z-50 shadow-2xl pt-[var(--safe-top)] pb-[var(--safe-bottom)]'
                  : 'hidden lg:flex'
              }`}
            >
            {/* Explicit way out. The drawer covers its own toggle, and the only
                remaining exit was the strip of backdrop to its left — which
                nothing signposts. */}
            {sidebarOpen && (
              <div className="lg:hidden sticky top-0 z-10 flex items-center justify-between pl-3 bg-surface border-b border-border">
                <span className="text-xs font-semibold text-text-muted uppercase tracking-wide">
                  {t.editor.legend}
                </span>
                <button
                  onClick={() => setSidebarOpen(false)}
                  aria-label={t.editor.closeLegend}
                  className="w-11 h-11 flex items-center justify-center text-text-muted"
                >
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M12 4L4 12M4 4l8 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                  </svg>
                </button>
              </div>
            )}
            <EditorLegendPanel
              activeZoneType={editor.activeZoneType}
              activeTool={editor.activeTool}
              mapType={editor.mapType}
              objectPreset={editor.objectPreset}
              shadowCasterPreset={editor.shadowCasterPreset}
              onSetZoneType={editor.setZoneType}
              onSetTool={(tool) => { editor.setTool(tool); closeDrawerOnTouch() }}
              onSetMapType={(t) => editor.setMapType(t as MapType)}
              onSetObjectPreset={(preset) => { editor.setObjectPreset(preset); if (preset) closeDrawerOnTouch() }}
              onSetShadowCasterPreset={editor.setShadowCasterPreset}
              shadowMode={shadowMode}
              onSetShadowMode={setShadowMode}
              canFenceGarden={!!gardenBounds}
              onFenceGarden={fenceTheGarden}
              underlay={editor.underlay}
              scalePxPerM={editor.scalePxPerM}
              underlayBusy={underlayBusy}
              onAddUnderlayFile={handleAddUnderlayFile}
              onUpdateUnderlay={editor.updateUnderlay}
              onRemoveUnderlay={() => editor.setUnderlay(null)}
              onCalibrateWidthM={handleCalibrateWidthM}
              zoneCount={editor.zones.length}
            />
            {!isTouch && propertiesPanel}

            {/* Shadow caster list — shows all casters including off-canvas ones */}
            {editor.shadowCasters.length > 0 && (
              <div className="p-3 border-b border-border">
                <p className="text-xs font-bold text-text-muted uppercase tracking-wide mb-2">
                  {t.editor.shadowCasterList(editor.shadowCasters.length)}
                </p>
                <div className="flex flex-col gap-0.5">
                  {editor.shadowCasters.map((sc) => {
                    const isSelected = sc.id === editor.selectedShadowCasterId
                    const isRect = sc.type === 'rect'
                    const scx = sc.type === 'rect' ? sc.x : sc.type === 'circle' ? sc.cx : sc.points[0]?.[0] ?? 0
                    const scy = sc.type === 'rect' ? sc.y : sc.type === 'circle' ? sc.cy : sc.points[0]?.[1] ?? 0
                    const onCanvas = scx >= -50 && scx <= 730 && scy >= -50 && scy <= 730
                    return (
                      <button
                        key={sc.id}
                        onClick={() => {
                          editor.selectShadowCaster(sc.id)
                          editor.setTool('select')
                        }}
                        className={`flex items-center gap-2 px-2 py-1 rounded text-left text-xs transition-colors ${
                          isSelected
                            ? 'bg-primary/10 ring-1 ring-primary/30'
                            : 'hover:bg-bg'
                        }`}
                      >
                        {/* Type icon */}
                        <span className="shrink-0 text-text-muted">
                          <Glyph name={isRect ? 'home' : 'tree'} size={13} />
                        </span>
                        {/* Name */}
                        <span className={`flex-1 truncate ${isSelected ? 'font-semibold text-text' : 'text-text-muted'}`}>
                          {sc.label || (isRect ? t.editor.shadowCasterBuilding : t.editor.shadowCasterTree)}
                        </span>
                        {/* Off-canvas indicator */}
                        {!onCanvas && (
                          <span className="shrink-0 text-[9px] text-pumpkin-swirl" title={t.editor.offCanvas}>
                            {'◈'}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
          </>
        )}
      </div>

      {showWizard && <StarterWizard mapType={editor.mapType} onComplete={handleWizardComplete} />}

      <EditorTour
        tour={tour}
        onNavigateToSettings={() => navigate(`/maps/${mapId}/settings`)}
      />
    </div>
  )
}
