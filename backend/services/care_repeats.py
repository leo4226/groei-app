"""Recognise the same care action arriving twice.

A double tap, or a phone resending a request whose answer got lost, used to log
the watering twice. The caller holds the schedule's row lock, so the second
request arrives here after the first has finished, and gets the first answer
back, including what "undo" needs.

Kept in memory: production runs one machine, and a restart inside the minute
costs at most one duplicate log line. The database still has the last word. An
answer only counts while its log entry exists and the schedule is where that
action left it, so care logged again after an undo is new care.
"""
from datetime import date
from time import monotonic

REPEAT_WINDOW_S = 60
MAX_REMEMBERED = 500

_recent: dict[tuple, tuple[float, int, str, dict]] = {}


def remember_care_action(key: tuple, care_log_id: int, next_due: date, response: dict) -> None:
    _recent.pop(key, None)
    while len(_recent) >= MAX_REMEMBERED:
        _recent.pop(next(iter(_recent)))
    _recent[key] = (monotonic(), care_log_id, str(next_due), response)


async def recall_care_action(db, key: tuple, schedule: dict) -> dict | None:
    entry = _recent.get(key)
    if entry is None:
        return None
    at, care_log_id, next_due, response = entry
    if monotonic() - at > REPEAT_WINDOW_S or str(schedule["next_due"]) != next_due:
        _recent.pop(key, None)
        return None
    rows = await db.execute_fetchall("SELECT id FROM care_log WHERE id = ?", (care_log_id,))
    return response if rows else None
