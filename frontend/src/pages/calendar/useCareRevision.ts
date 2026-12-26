import { useFloreren } from '../../store/useFloreren'

/** Changes whenever care was logged, skipped or undone on this device, or the
 *  app was refreshed: whatever depends on care has to be read again. */
export function useCareRevision(): string {
  return useFloreren(s => (
    `${Object.values(s.careVersions).reduce((sum, version) => sum + version, 0)}|${s.refreshTick}`
  ))
}
