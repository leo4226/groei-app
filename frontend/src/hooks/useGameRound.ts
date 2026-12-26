import { useCallback, useEffect, useRef, useState } from 'react'
import { useT } from '../context/LanguageContext'
import { gameApi, type AnswerResult, type GameState } from '../api/game'

export type GameStep = 'waiting' | 'round' | 'camera' | 'analyzing' | 'result' | 'done'
/** Why the last thing the player did had no effect. */
export type GameNotice = 'late' | 'failed' | null

/** How long a verdict stays up after its round has ended. */
const VERDICT_MS = 4000

const statusOf = (e: unknown) => (e as { status?: number }).status

/**
 * One running game as seen by one phone: polling, and the way from clue to
 * camera to verdict. Shared by the host and the player screen, because the
 * host hunts along and must see a round end the same way everyone else does.
 */
export function useGameRound(code: string | undefined) {
  const t = useT()
  const lang = t.locale?.startsWith('en') ? 'en' : 'nl'
  const [state, setState] = useState<GameState | null>(null)
  const [step, setStep] = useState<GameStep>('waiting')
  const [result, setResult] = useState<{ round: number; answer: AnswerResult } | null>(null)
  const [notice, setNotice] = useState<GameNotice>(null)
  const [submitting, setSubmitting] = useState(false)
  const [lost, setLost] = useState(false)
  const roundRef = useRef(-1)
  /** The round that was on screen when the camera opened. */
  const shotRoundRef = useRef(-1)
  const timerRef = useRef<number | undefined>(undefined)
  const finishedRef = useRef(false)

  /** Where a player ends up after a verdict: the clue, or the leaderboard. */
  const base = useCallback((): GameStep => (finishedRef.current ? 'done' : 'round'), [])

  const leaveVerdictSoon = useCallback(() => {
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(
      () => setStep((prev) => (prev === 'result' ? base() : prev)), VERDICT_MS)
  }, [base])

  const apply = useCallback((s: GameState) => {
    setState(s)
    setLost(false)
    if (s.session.status === 'finished') {
      if (finishedRef.current) return
      finishedRef.current = true
      // The answer that ends the last round is read before the leaderboard.
      setStep((prev) => (prev === 'result' || prev === 'analyzing' ? prev : 'done'))
      leaveVerdictSoon()
      return
    }
    if (s.session.status !== 'active' || s.session.current_round === roundRef.current) return
    roundRef.current = s.session.current_round
    // "Too late" is about the round that just ended, so it has to outlive it.
    setNotice((prev) => (prev === 'late' ? prev : null))
    // Don't take the camera out of someone's hands, and let the last finder
    // read their points: their answer is what ends the round.
    setStep((prev) => (prev === 'waiting' || prev === 'round' ? 'round' : prev))
    leaveVerdictSoon()
  }, [leaveVerdictSoon])
  useEffect(() => () => window.clearTimeout(timerRef.current), [])

  const poll = useCallback(async () => {
    if (!code) return
    try {
      apply(await gameApi.getState(code))
    } catch (e) {
      // An expired token, a stale link or a cancelled game needs saying;
      // anything else is a hiccup the next poll repairs.
      if ([401, 403, 404].includes(statusOf(e) ?? 0)) setLost(true)
    }
  }, [code, apply])

  // Poll only while someone is looking. A phone in a pocket kept asking every
  // two seconds; across a party that is most of the backend's load coming from
  // screens nobody can see. Coming back polls once immediately. Race rounds
  // turn over on a deadline, so they poll a little faster.
  const pacing = state?.session.pacing
  useEffect(() => {
    let id: number | undefined
    const stop = () => window.clearInterval(id)
    const start = () => {
      stop()
      void poll()
      id = window.setInterval(poll, pacing === 'race' ? 2000 : 3000)
    }
    const onVisibility = () => (document.hidden ? stop() : start())
    start()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [poll, pacing])

  async function submit(round: number, send: () => Promise<AnswerResult>) {
    if (submitting) return
    setSubmitting(true)
    setNotice(null)
    try {
      setResult({ round, answer: await send() })
      setStep((prev) => (prev === 'done' ? prev : 'result'))
      if (round !== roundRef.current || finishedRef.current) leaveVerdictSoon()
    } catch (e) {
      const status = statusOf(e)
      setStep(base())
      // 400: already found, or the game just ended. The poll shows which.
      if (status !== 400) setNotice(status === 409 ? 'late' : 'failed')
    } finally {
      setSubmitting(false)
      void poll()
    }
  }

  return {
    state, step, notice, submitting, lost, poll, apply,
    result: result?.answer ?? null,
    resultRound: result?.round ?? -1,
    setNotice,
    toRound: () => setStep(base()),
    openCamera: () => {
      shotRoundRef.current = roundRef.current
      setNotice(null)
      setStep('camera')
    },
    capture: (blob: Blob) => {
      const round = shotRoundRef.current
      if (!code) return
      if (round !== roundRef.current) { setStep('round'); setNotice('late'); return }
      setStep('analyzing')
      void submit(round, () => gameApi.scan(code, blob, lang, round))
    },
    pick: async (plantName: string) => {
      const round = roundRef.current
      if (code) await submit(round, () => gameApi.answer(code, plantName, round))
    },
  }
}
