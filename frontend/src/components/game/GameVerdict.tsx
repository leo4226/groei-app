import { useT } from '../../context/LanguageContext'
import type { AnswerResult, GameState } from '../../api/game'
import Glyph from '../ui/Glyph'

interface Props {
  state: GameState
  result: AnswerResult
  /** The round this verdict is about; the game may have moved on since. */
  round: number
  onAgain: () => void
  onContinue: () => void
}

/** What the last scan or quiz answer was worth. Host and player see the same. */
export default function GameVerdict({ state, result, round, onAgain, onContinue }: Props) {
  const t = useT()
  const isEN = t.locale?.startsWith('en') ?? false
  const quiz = state.session.clue_mode === 'logbook'
  const over = round !== state.session.current_round
  const clue = state.rounds.find((r) => r.round_index === round)
  const answer = (isEN && clue?.plant_name_en) || clue?.plant_name_nl || ''
  const canRetry = !result.is_correct && !result.locked && !quiz && !over

  return (
    <div className="min-h-dvh bg-bg flex flex-col items-center justify-center p-6 text-center space-y-4">
      {result.is_correct ? (
        <>
          <div className="text-amber-500"><Glyph name="sparkle" size={52} /></div>
          <p className="text-2xl font-bold text-text">{t.game.correct}</p>
          {result.finish_rank === 1 && (
            <p className="text-sm font-semibold text-amber-600">{t.game.firstToFind}</p>
          )}
          <p className="text-primary font-semibold text-lg">
            {t.game.pointsEarned.replace('{points}', String(result.points_awarded))}
          </p>
          {/* Naming the bonus is the whole point of having one: a single
              number tells nobody that being quick was worth anything. */}
          {!!result.speed_bonus && result.speed_bonus > 0 && (
            <p className="text-sm font-semibold text-amber-600">
              {t.game.speedBonus.replace('{points}', String(result.speed_bonus))}
            </p>
          )}
        </>
      ) : quiz ? (
        <>
          <div className="text-text-muted/60"><Glyph name="leaf" size={44} /></div>
          <p className="text-lg font-semibold text-text">{t.game.quizWrong.replace('{name}', answer)}</p>
        </>
      ) : result.locked ? (
        <GameLockedOut state={state} />
      ) : (
        <>
          <div className="text-text-muted/60"><Glyph name="leaf" size={44} /></div>
          <p className="text-lg font-semibold text-text">{t.game.wrongScan}</p>
          {/* Naming what the identifier saw turns a dead end into a hint. */}
          {result.candidates && result.candidates.length > 0 && (
            <p className="text-sm text-text-muted italic">
              {t.game.weSaw.replace('{name}', result.candidates[0])}
            </p>
          )}
          {/* Say how many scans are left BEFORE they are gone — being cut
              off without warning reads as a bug, not a rule. */}
          {canRetry && typeof result.attempts_left === 'number' && (
            <p className="text-sm font-semibold text-amber-600">
              {result.attempts_left === 1
                ? t.game.oneAttemptLeft
                : t.game.attemptsLeft.replace('{count}', String(result.attempts_left))}
            </p>
          )}
        </>
      )}
      <div className="flex flex-col gap-2 w-full max-w-xs mt-4">
        {canRetry && (
          <button onClick={onAgain} className="px-6 py-2.5 rounded-full bg-primary text-white text-sm font-semibold">
            {t.game.tryAgain}
          </button>
        )}
        <button
          onClick={onContinue}
          className={canRetry
            ? 'px-6 py-2 text-sm text-text-muted hover:text-text transition-colors'
            : 'px-6 py-2.5 rounded-full bg-primary text-white text-sm font-semibold'}
        >
          {over && state.session.status !== 'finished' ? t.game.nextRound : canRetry ? t.game.backToRound : t.game.continue}
        </button>
      </div>
    </div>
  )
}

/** Out of scans for this plant. Loud on purpose: "try again" would be a lie. */
export function GameLockedOut({ state }: { state: GameState }) {
  const t = useT()
  return (
    <>
      <div className="text-red-500"><Glyph name="x" size={48} /></div>
      <p className="text-2xl font-black tracking-wide text-red-500 uppercase">{t.game.lockedOutTitle}</p>
      <p className="text-sm text-text-muted max-w-xs">{t.game.lockedOutBody}</p>
      {state.session.forfeit && (
        <p className="text-sm font-semibold text-amber-600 max-w-xs">
          {t.game.forfeitLine.replace('{forfeit}', state.session.forfeit)}
        </p>
      )}
    </>
  )
}

/** Why the last tap or photo did nothing. */
export function GameNoticeLine({ notice }: { notice: 'late' | 'failed' | null }) {
  const t = useT()
  if (!notice) return null
  return (
    <p role="alert" className="mx-auto max-w-xs rounded-xl bg-amber-500/10 px-4 py-2 text-center text-sm text-amber-700">
      {notice === 'late' ? t.game.tooLate : t.game.notSent}
    </p>
  )
}
