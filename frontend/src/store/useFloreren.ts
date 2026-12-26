import { create } from 'zustand'
import type { User, Location, Plant, RecentLogEntry, PlantCreateInput, MapInfo, PlantFactOut, WarningSummaryOut, WeatherWarningGroupOut } from '../types'
import { auth as authApi, users as usersApi, plants as plantsApi, care as careApi, maps as mapsApi, icons as iconsApi, weatherWarnings as weatherWarningsApi } from '../api/client'
import type { CareUndoState } from '../api/client'
import type { AccountMe } from '../api/client'
import type { PageContext } from '../api/chat'
import { clearDeviceCache, readCache, writeCache } from './deviceCache'

interface FlorerStore {
  /** The signed-in account (role + server-derived capabilities). Seed of every
   * capability-gated surface; fetched with load()/refreshAll(), never per page. */
  me: AccountMe | null
  users: User[]
  locations: Location[]
  maps: MapInfo[]
  plants: Plant[]
  recentLog: RecentLogEntry[]
  warningSummary: WarningSummaryOut | null
  plantFact: PlantFactOut | null
  assistantPageContext: Partial<PageContext> | null
  activeUserId: number | null
  isLoading: boolean
  hasLoaded: boolean
  /** The shared data came from this device's cache (see deviceCache.ts) and
   * has not been refreshed from the server yet this session. */
  isStale: boolean
  error: string | null
  showPlantPicker: boolean
  careVersions: Record<number, number>
  /** Bumped by refreshAll() — pages that own their data (field journal,
   * calendar, logbook) include this in their fetch-effect deps so a
   * pull-to-refresh / foreground refresh reaches them too. */
  refreshTick: number
  lastRefreshAt: number

  /** `quiet` refreshes without the loading state, for data already on screen. */
  load: (options?: { quiet?: boolean }) => Promise<void>
  refreshAll: () => Promise<void>
  loadMe: () => Promise<void>
  loadMaps: () => Promise<void>
  resetForNewSession: () => void
  loadRecentLog: () => Promise<void>
  loadWarningSummary: (env?: string) => Promise<void>
  acknowledgeWeatherWarning: (warning: WeatherWarningGroupOut) => Promise<void>
  restoreWeatherWarning: (warningId: string) => Promise<void>
  loadPlants: () => Promise<void>
  loadPlantFact: () => Promise<void>
  addPlant: (data: PlantCreateInput) => Promise<Plant>
  updatePlant: (id: number, data: Partial<Plant>) => Promise<void>
  archivePlant: (id: number) => Promise<void>
  bulkArchivePlants: (ids: number[]) => Promise<void>
  uploadPhoto: (plantId: number, file: File) => Promise<void>
  markCareDone: (plantId: number, careType: string, notes?: string, water_amount?: number, scheduleId?: number) => Promise<{ care_log_id: number; previous_next_due: string | null; previous_last_done: string | null; previous_last_done_by: number | null } | undefined>
  undoCare: (plantId: number, careLogId: number, previousNextDue: string | null, previousLastDone: string | null, previousLastDoneBy: number | null) => Promise<void>
  /** Resolves with what undoing needs, or null when a skip can't be undone. */
  skipCare: (plantId: number, careType: string, scheduleId?: number) => Promise<CareUndoState | null>
  /** Care for several plants at once was logged or undone outside this store. */
  careChanged: (plantIds: number[]) => void
  createMap: (data: { name: string; map_type?: string; lat?: number; lon?: number; bearing?: number }) => Promise<MapInfo>
  deleteMap: (id: number) => Promise<void>
  setActiveUser: (id: number) => void
  setShowPlantPicker: (show: boolean) => void
  setAssistantPageContext: (context: Partial<PageContext> | null) => void
  updateUserLanguage: (userId: number, language: 'nl' | 'en') => Promise<void>
  clearError: () => void
}

const STORAGE_KEY = 'floreren-active-user'

function getSavedUserId(): number | null {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    return saved ? parseInt(saved, 10) : null
  } catch {
    return null
  }
}

/**
 * The signed-in account's own profile. The "active user" predates login: it
 * was a device-local pick that defaulted to the household's *first* member, so
 * a second member on a fresh device (or after logging in where someone else had
 * been) saw and changed that person's language. The account decides now; the
 * saved id only covers a legacy profile with no account link.
 */
export function resolveActiveUserId(
  users: User[],
  me: { id: number } | null,
  savedId: number | null,
): number | null {
  const own = me ? users.find((user) => user.account_id === me.id) : undefined
  if (own) return own.id
  if (savedId !== null && users.some((user) => user.id === savedId)) return savedId
  return users[0]?.id ?? null
}


/** What the app needs to draw its first screen; cached per account. */
interface BootSnapshot {
  me: AccountMe | null
  users: User[]
  locations: Location[]
  maps: MapInfo[]
  plants: Plant[]
}

const BOOT_CACHE = 'boot'

function readBootSnapshot(): BootSnapshot | null {
  const cached = readCache<BootSnapshot>(BOOT_CACHE)
  if (!cached || !Array.isArray(cached.plants) || !Array.isArray(cached.maps)) return null
  return cached
}

const bootSnapshot = readBootSnapshot()

// One load at a time: the App, a page and a foreground refresh can all ask at
// once on a cold start, and each used to send its own five requests.
let inflightLoad: Promise<void> | null = null

export const useFloreren = create<FlorerStore>((set, get) => ({
  me: bootSnapshot?.me ?? null,
  users: bootSnapshot?.users ?? [],
  locations: bootSnapshot?.locations ?? [],
  maps: bootSnapshot?.maps ?? [],
  plants: bootSnapshot?.plants ?? [],
  recentLog: [],
  warningSummary: null,
  plantFact: null,
  assistantPageContext: null,
  activeUserId: bootSnapshot
    ? resolveActiveUserId(bootSnapshot.users, bootSnapshot.me, getSavedUserId())
    : getSavedUserId(),
  isLoading: false,
  // A cached copy counts as loaded, so pages draw it at once; isStale makes
  // the App refresh it in the background.
  hasLoaded: bootSnapshot !== null,
  isStale: bootSnapshot !== null,
  error: null,
  showPlantPicker: false,
  careVersions: {},
  refreshTick: 0,
  lastRefreshAt: 0,

  /** Called after login/register to force a fresh data load for the new account. */
  resetForNewSession: () => {
    // Forget the previous person's profile too: someone else may be signing in
    // on this device, and their own profile is resolved from the account.
    try { localStorage.removeItem(STORAGE_KEY) } catch { /* private mode */ }
    clearDeviceCache()
    set({
      hasLoaded: false, isLoading: false, isStale: false, error: null,
      plants: [], maps: [], users: [], locations: [],
      recentLog: [], warningSummary: null, plantFact: null,
      me: null, activeUserId: null,
    })
  },

  load: async (options = {}) => {
    if (inflightLoad) return inflightLoad
    const quiet = options.quiet ?? false
    inflightLoad = (async () => {
      if (quiet) set({ error: null })
      else set({ isLoading: true, error: null })
      try {
        const [users, locations, maps, plants, me] = await Promise.all([
          usersApi.list(),
          usersApi.locations(),
          mapsApi.list(),
          plantsApi.list(),
          authApi.me(),
        ])
        const activeUserId = resolveActiveUserId(users, me, get().activeUserId)
        const state: Partial<FlorerStore> = { users, locations, maps, plants, me, activeUserId, isLoading: false, hasLoaded: true, isStale: false, lastRefreshAt: Date.now() }
        if (activeUserId !== null) {
          try { localStorage.setItem(STORAGE_KEY, String(activeUserId)) } catch { /* private mode */ }
        }
        set(state)
      } catch (e) {
        // A quiet refresh keeps the cached data on screen; the banner says it
        // could not be refreshed.
        set({ error: (e as Error).message, isLoading: false, hasLoaded: true })
      }
    })()
    try {
      await inflightLoad
    } finally {
      inflightLoad = null
    }
  },

  /** Quiet re-fetch of the shared data (pull-to-refresh / app foregrounded).
   * Deliberately does NOT toggle isLoading, so pages keep showing their
   * current content while fresh data streams in. */
  refreshAll: async () => {
    set((s) => ({ refreshTick: s.refreshTick + 1, lastRefreshAt: Date.now() }))
    await Promise.allSettled([
      get().loadPlants(),
      get().loadMaps(),
      get().loadRecentLog(),
      get().loadWarningSummary(),
      get().loadMe(),
    ])
  },

  /** Quiet account fetch — never sets `error`; callers decide how to surface a
   * failure (load() lets it reject, refreshAll() swallows it via allSettled). */
  loadMe: async () => {
    try {
      const me = await authApi.me()
      set({ me })
    } catch {
      /* keep the previous account — a stale capability is safer than a blank one */
    }
  },

  loadMaps: async () => {
    set({ error: null })
    try {
      const maps = await mapsApi.list()
      set({ maps })
    } catch (e) {
      set({ error: (e as Error).message })
    }
  },

  loadRecentLog: async () => {
    try {
      const recentLog = await careApi.householdLog(5)
      set({ recentLog })
    } catch (e) {
      set({ error: (e as Error).message })
    }
  },

  loadWarningSummary: async (env = 'all') => {
    try {
      const warningSummary = await plantsApi.warningSummary(env)
      set({ warningSummary })
    } catch (e) {
      set({ error: (e as Error).message })
    }
  },

  acknowledgeWeatherWarning: async (warning) => {
    await weatherWarningsApi.acknowledge(warning)
    await get().loadWarningSummary()
  },

  restoreWeatherWarning: async (warningId) => {
    await weatherWarningsApi.restore(warningId)
    await get().loadWarningSummary()
  },

  loadPlants: async () => {
    try {
      const plants = await plantsApi.list()
      set({ plants })
    } catch (e) {
      set({ error: (e as Error).message })
    }
  },

  addPlant: async (data) => {
    const plant = await plantsApi.create(data)
    set((s) => ({ plants: [...s.plants, plant] }))
    // Auto-assign icon — fire-and-forget, don't block the UI
    iconsApi.sync().catch(() => {})
    return plant
  },

  updatePlant: async (id, data) => {
    const updated = await plantsApi.update(id, data)
    set((s) => ({ plants: s.plants.map((p) => (p.id === id ? updated : p)) }))
  },

  archivePlant: async (id) => {
    await plantsApi.archive(id)
    set((s) => ({ plants: s.plants.filter((p) => p.id !== id) }))
  },

  bulkArchivePlants: async (ids) => {
    if (ids.length === 0) return
    await plantsApi.bulkArchive(ids)
    const idSet = new Set(ids)
    set((s) => ({ plants: s.plants.filter((p) => !idSet.has(p.id)) }))
  },

  uploadPhoto: async (plantId, file) => {
    const updated = await plantsApi.uploadPhoto(plantId, file)
    set((s) => ({ plants: s.plants.map((p) => (p.id === plantId ? updated : p)) }))
  },

  markCareDone: async (plantId, careType, notes, water_amount, scheduleId) => {
    const userId = get().activeUserId
    if (!userId) throw new Error('No active user')
    const result = await careApi.done(plantId, careType, userId, notes, water_amount, scheduleId)
    // Surgical update: adjust the plant's care_status and remove task from dashboard
    set((s) => ({
      plants: s.plants.map((p) =>
        p.id === plantId ? { ...p, care_status: 'good' as const, most_urgent: undefined } : p,
      ),

      careVersions: { ...s.careVersions, [plantId]: (s.careVersions[plantId] ?? 0) + 1 },
    }))
    // Refetch to get correct status_counts and warning summary
    get().loadRecentLog()
    get().loadWarningSummary()
    return {
      care_log_id: result.care_log_id,
      previous_next_due: result.previous_next_due,
      previous_last_done: result.previous_last_done,
      previous_last_done_by: result.previous_last_done_by,
    }
  },

  undoCare: async (plantId, careLogId, previousNextDue, previousLastDone, previousLastDoneBy) => {
    await careApi.undo(careLogId, previousNextDue, previousLastDone, previousLastDoneBy)
    // Bump care versions and refetch so the UI reflects the reverted state —
    // mirrors markCareDone's refresh behavior.
    set((s) => ({
      careVersions: { ...s.careVersions, [plantId]: (s.careVersions[plantId] ?? 0) + 1 },
    }))
    get().loadRecentLog()
    get().loadWarningSummary()
  },

  skipCare: async (plantId, careType, scheduleId) => {
    const userId = get().activeUserId
    if (!userId) throw new Error('No active user')
    const { care_log_id, previous_next_due, previous_last_done, previous_last_done_by } =
      await careApi.skip(plantId, careType, userId, scheduleId)
    set((s) => ({

      careVersions: { ...s.careVersions, [plantId]: (s.careVersions[plantId] ?? 0) + 1 },
    }))
    get().loadRecentLog()
    get().loadWarningSummary()
    if (care_log_id == null) return null
    return {
      care_log_id,
      previous_next_due: previous_next_due ?? null,
      previous_last_done: previous_last_done ?? null,
      previous_last_done_by: previous_last_done_by ?? null,
    }
  },

  careChanged: (plantIds) => {
    set((s) => {
      const careVersions = { ...s.careVersions }
      for (const id of plantIds) careVersions[id] = (careVersions[id] ?? 0) + 1
      return { careVersions }
    })
    get().loadPlants()
    get().loadRecentLog()
    get().loadWarningSummary()
  },

  createMap: async (data) => {
    const map = await mapsApi.create(data)
    set((s) => ({ maps: [...s.maps, map] }))
    return map
  },

  deleteMap: async (id) => {
    await mapsApi.delete(id)
    set((s) => ({ maps: s.maps.filter((m) => m.id !== id) }))
  },

  loadPlantFact: async () => {
    try {
      const fact = await plantsApi.fact()
      set({ plantFact: fact })
    } catch {
      set({ plantFact: null })
    }
  },

  setActiveUser: (id) => {
    try { localStorage.setItem(STORAGE_KEY, String(id)) } catch { /* private mode */ }
    set({ activeUserId: id })
  },

  setShowPlantPicker: (show) => set({ showPlantPicker: show }),

  setAssistantPageContext: (context) => set({ assistantPageContext: context }),

  updateUserLanguage: async (userId, language) => {
    const updated = await usersApi.setLanguage(userId, language)
    set((s) => ({ users: s.users.map((u) => (u.id === userId ? updated : u)) }))
  },

  clearError: () => set({ error: null }),
}))

// Keep the device copy in step with what the app shows, including after care
// is logged or a plant changes. Debounced: a burst of updates is one write.
let persistTimer: ReturnType<typeof setTimeout> | null = null
useFloreren.subscribe((state, previous) => {
  if (!state.hasLoaded || state.isStale) return
  if (
    state.plants === previous.plants && state.maps === previous.maps
    && state.users === previous.users && state.locations === previous.locations
    && state.me === previous.me
  ) return
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    persistTimer = null
    const current = useFloreren.getState()
    // Signed out or a new session started since this was scheduled.
    if (!current.hasLoaded || current.isStale) return
    const { me, users, locations, maps, plants } = current
    const snapshot: BootSnapshot = { me, users, locations, maps, plants }
    writeCache(BOOT_CACHE, snapshot)
  }, 400)
})
