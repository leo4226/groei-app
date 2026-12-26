import { useEffect, useRef, useState } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { useT } from '../context/LanguageContext'
import { plants as plantsApi, apiRequest } from '../api/client'
import { IdentifyCamera, type RetakeReason } from '../components/identify/IdentifyCamera'
import { IdentifyResults } from '../components/identify/IdentifyResults'
import { WeedSightingSheet } from '../components/identify/WeedSightingSheet'
import Glyph from '../components/ui/Glyph'
import AppLoadingView from '../components/ui/AppLoadingView'
import ReadOnlyWritePage from '../components/ui/ReadOnlyWritePage'
import { userFacingError } from '../utils/userFacingError'
import { useCapabilities } from '../hooks/useCapabilities'
import { identifyEnrichmentLoadingCopy } from '../components/identify/identifyLoadingCopy'
import type { PlantIdCandidate, IdentifyConfidence, IdentifyResponse } from '../types'

type ResultsState = {
  candidates: PlantIdCandidate[]
  confidence: IdentifyConfidence
  thumbnail: string
  capturedBlob: Blob
  source: string
  /** Links the eventual commit back to this identify attempt (#866 phase 3). */
  identifyId?: number | null
  /** A second opinion that failed: these results are still good. */
  notice?: string
}

type CapturedPhoto = { blob: Blob; dataUrl: string }

type Step =
  | { kind: 'camera'; photos: CapturedPhoto[]; retakeReason?: RetakeReason }
  | { kind: 'review'; photos: CapturedPhoto[] }
  | { kind: 'identifying'; thumbnail: string }
  | ({ kind: 'results' } & ResultsState)
  | ({ kind: 'destination'; candidate: PlantIdCandidate; from: ResultsState; notice?: string })
  | { kind: 'enriching' }
  | ({ kind: 'sighting'; weedId: number; weedName: string; from: ResultsState })
  | { kind: 'error'; message: string; photos: CapturedPhoto[] }

type ScanDestination = 'journal' | 'garden'

const MAX_PHOTOS = 3

function toResults(resp: IdentifyResponse, photo: CapturedPhoto, source: string): Step {
  return {
    kind: 'results',
    candidates: resp.candidates,
    confidence: resp.confidence ?? (resp.low_confidence ? 'low' : 'high'),
    thumbnail: photo.dataUrl,
    capturedBlob: photo.blob,
    source: resp.source ?? source,
    identifyId: resp.identify_id ?? null,
  }
}

export function IdentifyPlantPage() {
  const t = useT()
  const navigate = useNavigate()
  const location = useLocation()
  // MapPage launches /identify with state {mapId, mapSlug} so the sighting sheet
  // can preselect the user's current map. From Dashboard the state is absent.
  const routeState = location.state as { mapId?: number; mapSlug?: string; mode?: 'discover' | 'add' } | null

  const activeLang: 'nl' | 'en' = t.locale.startsWith('en') ? 'en' : 'nl'
  // BioCLIP is the primary identifier and runs on our own infrastructure — no
  // upfront third-party consent gate. PlantNet is opt-in via the fallback button
  // on the results screen; the confirm there names the third party explicitly.
  const [step, setStep] = useState<Step>({ kind: 'camera', photos: [] })
  const { canEdit } = useCapabilities()

  // An answer that comes in after leaving must not pull the person back here.
  const here = useRef(true)
  useEffect(() => {
    here.current = true
    return () => { here.current = false }
  }, [])

  // Prewarm: the Fly machine sleeps at idle (~9s cold start). Firing a
  // throwaway ping when the camera opens means the backend is awake by the
  // time the user has framed their photo.
  useEffect(() => { apiRequest('GET', '/ping').catch(() => {}) }, [])

  useEffect(() => {
    if (!navigator.onLine) {
      setStep({ kind: 'error', message: t.identify.errorOffline, photos: [] })
    }
  }, [t])

  /** The server words these three in the reader's language; the rest is for logs. */
  function errorText(e: unknown): string {
    if (!navigator.onLine) return t.identify.errorOffline
    const { status, outage, message } = e as { status?: number; outage?: string; message?: string }
    if (status === 503 && !outage) return t.identify.errorQuota
    if ((status === 400 || status === 429) && message) return message
    return userFacingError(e, t.identify.errorService)
  }

  function handleChoose(candidate: PlantIdCandidate) {
    if (step.kind !== 'results') return
    setStep({ kind: 'destination', candidate, from: step })
  }

  async function handleDestination(destination: ScanDestination) {
    if (step.kind !== 'destination') return
    // The photo shown with the results is the one that gets saved.
    const { candidate, from } = step
    const photo = from.thumbnail
    const commonName = activeLang === 'en'
      ? candidate.common_names_en?.[0] ?? candidate.common_names_nl?.[0] ?? candidate.scientific_name
      : candidate.common_names_nl?.[0] ?? candidate.common_names_en?.[0] ?? candidate.scientific_name

    if (destination === 'journal') {
      // Optimistic: land on the discovery card immediately with the candidate
      // data; the card runs the commit (and geolocation) itself and fills in
      // species details as they arrive. No 'enriching' wait screen.
      navigate('/plants/discovery', {
        state: {
          candidate: {
            scientific_name: candidate.scientific_name,
            common_name: commonName,
            common_name_nl: candidate.common_names_nl?.[0] ?? commonName,
          },
          thumbnail: photo,
          destination: 'journal',
          pendingCommit: true,
          identifyId: from.identifyId ?? null,
          chosenSource: candidate.source ?? from.source,
        },
      })
      return
    }

    setStep({ kind: 'enriching' })
    try {
      const commitResult = await plantsApi.commitIdentify(
        candidate.scientific_name, photo, activeLang,
        { identifyId: from.identifyId, chosenSource: candidate.source ?? from.source },
      )
      if (!here.current) return
      navigate('/plants/add', { state: { prefill: commitResult, from: 'identify' } })
    } catch (e) {
      if (!here.current) return
      // 404 = species not found; the api client attaches the HTTP status so we
      // don't have to string-match the (localized) error message.
      const isNotFound = e instanceof Error && (e as Error & { status?: number }).status === 404
      if (isNotFound) {
        navigate('/plants/add', {
          state: {
            prefill: { name: commonName, scientific_name: candidate.scientific_name },
            from: 'identify',
          },
        })
        return
      }
      setStep({ kind: 'destination', candidate, from, notice: errorText(e) })
    }
  }

  function handleLogSighting(weedId: number, weedName: string) {
    if (step.kind !== 'results') return
    setStep({ kind: 'sighting', weedId, weedName, from: step })
  }

  function handleSightingSaved(mapSlug: string) {
    navigate(`/map/${mapSlug}`)
  }

  function manualFallback() {
    navigate('/plants/add', { state: { from: 'manual' } })
  }

  function retry() {
    // Retakes after a failed ID get targeted coaching on the camera screen:
    // no candidates → "move closer", low confidence → lighting.
    const retakeReason: RetakeReason = step.kind === 'results'
      ? step.candidates.length === 0
        ? 'no-match'
        : step.confidence === 'low'
          ? 'low-confidence'
          : 'none'
      : 'none'
    setStep({ kind: 'camera', photos: [], retakeReason })
  }

  async function handleTryPlantnet() {
    if (step.kind !== 'results') return
    // Explicit opt-in: PlantNet is a third-party service. Confirm before sending.
    if (!window.confirm(t.identify.plantnetConfirm)) return
    setStep({ kind: 'identifying', thumbnail: step.thumbnail })
    try {
      const resp = await plantsApi.identifyPlantnet(step.capturedBlob, activeLang)
      setStep(toResults(resp, { blob: step.capturedBlob, dataUrl: step.thumbnail }, 'plantnet'))
    } catch (e) {
      setStep({ ...step, notice: errorText(e) })
    }
  }

  // Multi-angle: after each capture we either land on the review step (add
  // another angle or identify now) or, at MAX_PHOTOS, submit immediately.
  function handleCapture(blob: Blob, dataUrl: string) {
    const photos = step.kind === 'camera'
      ? [...step.photos, { blob, dataUrl }]
      : [{ blob, dataUrl }]
    if (photos.length >= MAX_PHOTOS) {
      void submitIdentify(photos)
    } else {
      setStep({ kind: 'review', photos })
    }
  }

  async function submitIdentify(photos: CapturedPhoto[]) {
    setStep({ kind: 'identifying', thumbnail: photos[0].dataUrl })
    try {
      const resp = await plantsApi.identify(photos.map((p) => p.blob), activeLang)
      setStep(toResults(resp, photos[0], 'bioclip'))
    } catch (e) {
      setStep({ kind: 'error', message: errorText(e), photos })
    }
  }

  // Identify is a pure write surface: camera, commit to journal/garden, weed
  // sightings. A viewer gets the calm block instead of a camera that would 403
  // on every commit.
  if (!canEdit) {
    return (
      <ReadOnlyWritePage
        title={t.identify.readOnlyTitle}
        body={t.identify.readOnlyBody}
        onBack={() => navigate(-1)}
      />
    )
  }

  if (step.kind === 'camera') {
    const isMultiAngle = step.photos.length > 0
    return (
      <IdentifyCamera
        onCapture={handleCapture}
        onCancel={() => (step.photos.length > 0 ? setStep({ kind: 'review', photos: step.photos }) : navigate(-1))}
        retakeReason={step.retakeReason ?? 'none'}
        title={isMultiAngle ? t.identify.multiAngle.addAngle : undefined}
      />
    )
  }
  if (step.kind === 'review') {
    const count = step.photos.length
    const identifyLabel = count === 1
      ? t.identify.multiAngle.identifyOne
      : t.identify.multiAngle.identify.replace('{count}', String(count))
    return (
      <div className="mx-auto flex h-full max-w-md flex-col p-4" style={{ paddingTop: 'max(env(safe-area-inset-top, 0px), 20px)' }}>
        <button
          onClick={() => navigate(-1)}
          className="mb-4 self-start text-[13px] font-medium text-text-muted"
        >
          ← {t.identify.camera.cancel}
        </button>
        <h1 className="mb-1 font-heading text-[22px] font-medium text-text">{t.identify.multiAngle.addAngle}</h1>
        <p className="mb-5 text-[13px] leading-snug text-text-soft">{t.identify.multiAngle.hint}</p>

        <div className="mb-6 flex gap-2.5">
          {step.photos.map((photo, idx) => (
            <img
              key={idx}
              src={photo.dataUrl}
              alt=""
              className="h-24 w-24 flex-none rounded-xl border border-border object-cover"
            />
          ))}
          {count < MAX_PHOTOS && (
            <button
              onClick={() => setStep({ kind: 'camera', photos: step.photos })}
              className="flex h-24 w-24 flex-none cursor-pointer items-center justify-center rounded-xl border border-dashed border-border bg-surface text-[11px] font-medium text-text-muted"
            >
              + {t.identify.multiAngle.addAngle}
            </button>
          )}
        </div>

        <div className="mt-auto flex flex-col gap-2.5 pb-4">
          <button
            onClick={() => void submitIdentify(step.photos)}
            className="w-full cursor-pointer rounded-full border border-border bg-surface py-3 text-[14px] font-medium text-text"
          >
            {identifyLabel}
          </button>
          {count < MAX_PHOTOS && (
            <button
              onClick={() => setStep({ kind: 'camera', photos: step.photos })}
              className="w-full cursor-pointer rounded-full border-none bg-primary py-3 text-[14px] font-medium text-white"
            >
              {t.identify.multiAngle.addAngle}
            </button>
          )}
        </div>
      </div>
    )
  }

  // --- render ---
  return (
    <>
      {step.kind === 'identifying' && (
        <div className="p-6 max-w-md mx-auto text-center">
          <img src={step.thumbnail} alt="" className="w-40 h-40 object-cover rounded mx-auto mb-6" />
          <p className="text-text-soft">{t.identify.identifying}</p>
        </div>
      )}

      {step.kind === 'enriching' && (() => {
        const copy = identifyEnrichmentLoadingCopy(t)
        return <AppLoadingView title={copy.title} lede={copy.lede} />
      })()}

      {step.kind === 'destination' && (() => {
        const commonName = activeLang === 'en'
          ? step.candidate.common_names_en?.[0] ?? step.candidate.common_names_nl?.[0] ?? step.candidate.scientific_name
          : step.candidate.common_names_nl?.[0] ?? step.candidate.common_names_en?.[0] ?? step.candidate.scientific_name
        return (
          <div
            className="min-h-screen bg-bg flex flex-col max-w-md mx-auto"
            style={{ padding: 'max(env(safe-area-inset-top, 0px), 24px) 20px max(env(safe-area-inset-bottom, 0px), 24px)' }}
          >
            <button
              onClick={() => setStep({ kind: 'results', ...step.from })}
              className="self-start text-text-muted text-sm mb-5 inline-flex items-center gap-1.5"
            >
              <Glyph name="arrow-left" size={15} />
              {t.identify.destination.backToMatches}
            </button>
            <div className="flex flex-col items-center text-center gap-3 mb-7">
              <img src={step.from.thumbnail} alt="" className="w-28 h-28 rounded-2xl object-cover shadow-sm" />
              <div>
                <p className="text-xl font-semibold text-text">{commonName}</p>
                <p className="text-xs italic text-text-soft mt-1">{step.candidate.scientific_name}</p>
              </div>
            </div>
            <div className="mb-5 text-center">
              <h2 className="text-2xl font-semibold text-text mb-2">{t.identify.destination.title}</h2>
              <p className="text-sm text-text-muted leading-relaxed">{t.identify.destination.subtitle}</p>
            </div>
            {step.notice && (
              <p role="alert" className="mb-4 rounded-lg border border-border bg-surface px-3 py-2 text-center text-sm text-text">
                {step.notice}
              </p>
            )}
            <div className="flex flex-col gap-3">
              <button
                onClick={() => handleDestination('journal')}
                className="w-full p-4 rounded-2xl border-2 border-primary bg-primary/10 text-left active:scale-[0.99] transition-transform"
              >
                <span className="flex items-center gap-2 text-base font-semibold text-primary">
                  <Glyph name="book" size={18} />
                  {t.identify.destination.journalTitle}
                </span>
                <span className="block text-sm text-text-muted mt-1">{t.identify.destination.journalSubtitle}</span>
              </button>
              <button
                onClick={() => handleDestination('garden')}
                className="w-full p-4 rounded-2xl border border-border bg-surface text-left active:scale-[0.99] transition-transform"
              >
                <span className="flex items-center gap-2 text-base font-semibold text-text">
                  <Glyph name="leaf" size={18} />
                  {t.identify.destination.gardenTitle}
                </span>
                <span className="block text-sm text-text-muted mt-1">{t.identify.destination.gardenSubtitle}</span>
              </button>
            </div>
          </div>
        )
      })()}

      {step.kind === 'sighting' && (
        <WeedSightingSheet
          weedId={step.weedId}
          weedName={step.weedName}
          capturedThumbnailUrl={step.from.thumbnail}
          preselectedMapId={routeState?.mapId}
          onSaved={handleSightingSaved}
          onCancel={() => setStep({ kind: 'results', ...step.from })}
        />
      )}

      {step.kind === 'results' && (
        <IdentifyResults
          candidates={step.candidates}
          confidence={step.confidence}
          capturedThumbnailUrl={step.thumbnail}
          notice={step.notice}
          source={step.source}
          lang={activeLang}
          onChoose={handleChoose}
          onRetry={retry}
          onManualFallback={manualFallback}
          onTryPlantnet={handleTryPlantnet}
          onLogSighting={handleLogSighting}
        />
      )}

      {step.kind === 'error' && (
        <div className="p-6 max-w-md mx-auto text-center">
          <div className="flex justify-center mb-3 text-amber-500">
            <Glyph name="alert" size={32} />
          </div>
          <p className="text-text-soft mb-6">{step.message}</p>
          {step.photos[0] && (
            <img src={step.photos[0].dataUrl} alt="" className="w-32 h-32 object-cover rounded mx-auto mb-6 opacity-50" />
          )}
          <div className="flex flex-col gap-3">
            <button
              onClick={() => (step.photos.length > 0 ? void submitIdentify(step.photos) : retry())}
              className="bg-green-700 text-white px-4 py-3 rounded"
            >
              {t.identify.noMatch.retry}
            </button>
            {step.photos.length > 0 && (
              <button onClick={retry} className="text-text-soft px-4 py-3 rounded border">
                {t.identify.newPhoto}
              </button>
            )}
            <button onClick={manualFallback} className="text-text-soft px-4 py-3 rounded border">
              {t.identify.noMatch.manualFallback}
            </button>
          </div>
        </div>
      )}
    </>
  )
}
