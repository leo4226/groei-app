import { useEffect, useState } from 'react'
import { gardenCare, moistureChecks, type CareUndoState } from '../../api/client'
import { useT } from '../../context/LanguageContext'
import { useFloreren } from '../../store/useFloreren'
import type { CalendarEvent } from './calendarTypes'
import { agendaPlantName } from './workAgendaModel'
import { localIsoDate } from '../../utils/dateFormat'

export type CalendarCompletion =
  | { kind: 'plant'; plantId: number; plantName: string | null; careLogId: number | null }
  | { kind: 'skipped'; plantId: number; plantName: string | null }
  | { kind: 'map'; mapId: number; mapName: string | null }

export function useCalendarActions(
  events: CalendarEvent[],
  onGroupChange?: () => void,
  navigationKey?: string,
) {
  const t = useT()
  const { markCareDone, skipCare, undoCare, careChanged, activeUserId } = useFloreren()
  const [doneIds, setDoneIds] = useState<Set<string>>(new Set())
  const [saving, setSaving] = useState<string | null>(null)
  const [gardenOperation, setGardenOperation] = useState<{ id: number; plantIds: number[] } | null>(null)
  /** Undoes the one care action the completion notice is about. */
  const [careUndo, setCareUndo] = useState<{ plantId: number; state: CareUndoState } | null>(null)
  const [undoMsg, setUndoMsg] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [completion, setCompletion] = useState<CalendarCompletion | null>(null)
  const [pendingWaterRound, setPendingWaterRound] = useState<CalendarEvent | null>(null)
  const [pendingMoistureCheck, setPendingMoistureCheck] = useState<CalendarEvent | null>(null)
  const [moistureNotice, setMoistureNotice] = useState<string | null>(null)

  /** Plants show their care status elsewhere too; without this those pages
   *  kept the old one after a round for a whole map. */
  function groupChanged(event: CalendarEvent, scheduleIds?: number[]): number[] {
    const members = event.group_members ?? []
    const plantIds = members
      .filter(member => !scheduleIds || scheduleIds.includes(member.schedule_id))
      .map(member => member.plant_id)
    careChanged(plantIds)
    onGroupChange?.()
    return plantIds
  }

  useEffect(() => {
    setDoneIds(new Set())
    // A refresh behind an open dialog must not close it, unless that job is gone.
    const stillThere = (open: CalendarEvent | null) => (
      open && events.some(event => event.id === open.id && event.status !== 'completed') ? open : null
    )
    setPendingWaterRound(stillThere)
    setPendingMoistureCheck(stillThere)
  }, [events])

  useEffect(() => {
    setCompletion(null)
    setPendingWaterRound(null)
    setPendingMoistureCheck(null)
    setMoistureNotice(null)
  }, [navigationKey])

  async function completeGroupedEvent(
    event: CalendarEvent,
    scheduleIds?: number[],
  ): Promise<boolean> {
    if (event.map_id === null || activeUserId === null) return false
    setSaving(event.id)
    setUndoMsg(null)
    try {
      const completedAt = localIsoDate()
      const result = await gardenCare.complete(
        event.type,
        activeUserId,
        event.map_id,
        completedAt,
        scheduleIds,
      )
      setDoneIds(previous => new Set([...previous, event.id]))
      setUndoMsg(t.calendar.completedGroup)
      setCompletion({ kind: 'map', mapId: event.map_id, mapName: event.map_name })
      setGardenOperation({ id: result.operation_id, plantIds: groupChanged(event, scheduleIds) })
      return true
    } catch (error) {
      console.error('gardenCare.complete failed:', error)
      setActionError(t.common.error)
      return false
    } finally {
      setSaving(null)
    }
  }

  async function handleDone(event: CalendarEvent) {
    setActionError(null)
    setCompletion(null)
    setMoistureNotice(null)
    if (
      event.grouped
      && event.map_id !== null
      && event.group_member_schedule_ids
      && event.group_member_schedule_ids.length > 0
      && activeUserId !== null
    ) {
      if (event.type === 'moisture_check' && event.group_members && event.group_members.length > 0) {
        setPendingMoistureCheck(event)
        return
      }
      if (event.type === 'water' && event.group_members && event.group_members.length > 0) {
        setPendingWaterRound(event)
        return
      }
      await completeGroupedEvent(event, event.group_member_schedule_ids)
      return
    }
    if (!event.plant_id) return
    setSaving(event.id)
    try {
      const result = await markCareDone(event.plant_id, event.type, undefined, undefined, event.schedule_id ?? undefined)
      setDoneIds(previous => new Set([...previous, event.id]))
      setCompletion({
        kind: 'plant',
        plantId: event.plant_id,
        plantName: agendaPlantName(event, t.locale),
        careLogId: result?.care_log_id ?? null,
      })
      setCareUndo(result ? { plantId: event.plant_id, state: result } : null)
    } catch (error) {
      console.error('markCareDone failed:', error)
      setActionError(t.common.error)
    } finally {
      setSaving(null)
    }
  }

  async function handleGardenUndo() {
    if (!gardenOperation) return
    setActionError(null)
    setSaving('undo-garden')
    try {
      await gardenCare.undo(gardenOperation.id)
      setGardenOperation(null)
      setUndoMsg(null)
      setCompletion(null)
      setDoneIds(new Set())
      careChanged(gardenOperation.plantIds)
      onGroupChange?.()
    } catch (error) {
      console.error('gardenCare.undo failed:', error)
      setActionError(t.common.error)
    } finally {
      setSaving(null)
    }
  }

  async function handleCareUndo() {
    if (!careUndo) return
    setActionError(null)
    setSaving('undo-care')
    try {
      const { plantId, state } = careUndo
      await undoCare(
        plantId, state.care_log_id, state.previous_next_due,
        state.previous_last_done, state.previous_last_done_by,
      )
      setCareUndo(null)
      setCompletion(null)
      setDoneIds(new Set())
    } catch (error) {
      console.error('undoCare failed:', error)
      setActionError(t.common.error)
    } finally {
      setSaving(null)
    }
  }

  async function confirmWaterRound(scheduleIds: number[]) {
    if (!pendingWaterRound || scheduleIds.length === 0) return
    const allowed = new Set(
      pendingWaterRound.group_members?.map((member) => member.schedule_id) ?? [],
    )
    if (scheduleIds.some((scheduleId) => !allowed.has(scheduleId))) return
    setActionError(null)
    setCompletion(null)
    if (await completeGroupedEvent(pendingWaterRound, scheduleIds)) {
      setPendingWaterRound(null)
    }
  }

  async function resolveMoistureCheck(
    scheduleIds: number[],
    outcome: 'still_moist' | 'watered',
  ) {
    if (
      !pendingMoistureCheck
      || pendingMoistureCheck.map_id === null
      || activeUserId === null
      || scheduleIds.length === 0
    ) return
    const allowed = new Set(
      pendingMoistureCheck.group_members?.map(member => member.schedule_id) ?? [],
    )
    if (scheduleIds.some(scheduleId => !allowed.has(scheduleId))) return

    setActionError(null)
    setCompletion(null)
    setSaving(pendingMoistureCheck.id)
    try {
      await moistureChecks.resolve(
        pendingMoistureCheck.map_id,
        scheduleIds,
        outcome,
        localIsoDate(),
        activeUserId,
      )
      setDoneIds(previous => new Set([...previous, pendingMoistureCheck.id]))
      setMoistureNotice(
        outcome === 'still_moist'
          ? t.calendar.moistureCheckResolvedStillMoist
          : t.calendar.moistureCheckResolvedWatered,
      )
      setPendingMoistureCheck(null)
      groupChanged(pendingMoistureCheck, scheduleIds)
    } catch (error) {
      console.error('moistureChecks.resolve failed:', error)
      setActionError(t.common.error)
    } finally {
      setSaving(null)
    }
  }

  async function handleSkip(event: CalendarEvent) {
    if (!event.plant_id) return
    setActionError(null)
    setCompletion(null)
    setSaving(event.id)
    try {
      const undo = await skipCare(event.plant_id, event.type, event.schedule_id ?? undefined)
      setDoneIds(previous => new Set([...previous, event.id]))
      setCompletion({ kind: 'skipped', plantId: event.plant_id, plantName: agendaPlantName(event, t.locale) })
      setCareUndo(undo ? { plantId: event.plant_id, state: undo } : null)
    } catch (error) {
      console.error('skipCare failed:', error)
      setActionError(t.common.error)
    } finally {
      setSaving(null)
    }
  }

  return {
    actionError,
    cancelMoistureCheck: () => { setActionError(null); setPendingMoistureCheck(null) },
    cancelWaterRound: () => { setActionError(null); setPendingWaterRound(null) },
    canUndoCare: careUndo !== null,
    clearCompletion: () => setCompletion(null),
    completion,
    confirmWaterRound,
    doneIds,
    handleCareUndo,
    handleDone,
    handleGardenUndo,
    handleSkip,
    moistureNotice,
    pendingMoistureCheck,
    pendingWaterRound,
    resolveMoistureCheck,
    saving,
    undoMsg,
  }
}
