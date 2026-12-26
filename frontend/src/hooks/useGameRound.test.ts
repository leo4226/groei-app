// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { gameApi, type AnswerResult, type GameState } from '../api/game'
import { useGameRound } from './useGameRound'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../api/game', () => ({ gameApi: { getState: vi.fn(), scan: vi.fn(), answer: vi.fn() } }))
vi.mock('../context/LanguageContext', () => ({ useT: () => ({ locale: 'nl-NL' }) }))

let root: Root
let game: ReturnType<typeof useGameRound>
const at = (round: number, status = 'active') =>
  ({ session: { status, current_round: round, pacing: 'race' } }) as unknown as GameState
const found = { is_correct: true, points_awarded: 150 } as AnswerResult
const server = (s: GameState) => vi.mocked(gameApi.getState).mockResolvedValue(s)
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const photo = new Blob(['x'])

function Probe() { game = useGameRound('ABCDEF'); return null }

beforeEach(async () => {
  vi.useFakeTimers()
  server(at(0))
  root = createRoot(document.createElement('div'))
  await act(async () => { root.render(createElement(Probe)) })
})
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); vi.resetAllMocks() })

it('lets the last finder read their points before the next plant', async () => {
  vi.mocked(gameApi.scan).mockImplementation(async () => { server(at(1)); return found })
  await act(async () => game.openCamera())
  await act(async () => game.capture(photo))
  expect(game.state?.session.current_round).toBe(1)
  expect([game.step, game.resultRound]).toEqual(['result', 0])
  await tick(4500)
  expect(game.step).toBe('round')
})

it('lets them read it in the last round too, then shows the leaderboard', async () => {
  vi.mocked(gameApi.scan).mockImplementation(async () => { server(at(0, 'finished')); return found })
  await act(async () => game.openCamera())
  await act(async () => game.capture(photo))
  expect(game.state?.session.status).toBe('finished')
  await tick(3500)
  expect(game.step).toBe('result')
  await tick(1000)
  expect(game.step).toBe('done')
})

it('goes straight to the leaderboard for everyone else', async () => {
  server(at(0, 'finished'))
  await tick(2000)
  expect(game.step).toBe('done')
})

it('does not send a photo of a plant whose round is over', async () => {
  await act(async () => game.openCamera())
  server(at(1))
  await tick(2000)
  expect(game.step).toBe('camera')
  await act(async () => game.capture(photo))
  expect(gameApi.scan).not.toHaveBeenCalled()
  expect([game.step, game.notice]).toEqual(['round', 'late'])
})

it('says so when the server was just past the round, also after the new clue', async () => {
  vi.mocked(gameApi.scan).mockImplementation(async () => { server(at(1)); throw Object.assign(new Error(), { status: 409 }) })
  await act(async () => game.openCamera())
  await act(async () => game.capture(photo))
  expect(game.state?.session.current_round).toBe(1)
  expect([game.step, game.notice]).toEqual(['round', 'late'])
})

it('says so when a photo did not get through', async () => {
  vi.mocked(gameApi.scan).mockRejectedValue(new TypeError('offline'))
  await act(async () => game.openCamera())
  await act(async () => game.capture(photo))
  expect([game.step, game.notice]).toEqual(['round', 'failed'])
})

it('notices a cancelled game', async () => {
  vi.mocked(gameApi.getState).mockRejectedValue(Object.assign(new Error(), { status: 404 }))
  await tick(2000)
  expect(game.lost).toBe(true)
})
