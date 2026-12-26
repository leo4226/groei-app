"""Keeps a member's "Floreren" calendar in Outlook equal to their care plan.

One way: Floreren writes, Outlook shows. Completing care stays in Floreren.

`household_changed` is called after every successful write by a member (see
FeedInvalidationMiddleware in main.py). A few seconds later the plan is built
once, the same projection the ICS feed uses, and compared with what was last
sent; only the differences go to Outlook. The digest cron and a start of the
app do the same for everyone, for what changes without a write: a new day, the
weather, or a change whose sync was cut off by a deploy.

No database connection is held while waiting for Microsoft.

Never twice: each new event is written down with a transaction id before it is
sent. If the answer is lost, the next sync sends the same id again and Outlook
returns the event it already has.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
import hashlib
import json
import logging
import os
import time
import uuid

from database import get_db
from services import outlook_graph as graph
from services.calendar_ics import EventText, event_text
from services.outlook_graph import (
    GraphClient,
    OutlookError,
    OutlookNotFound,
    OutlookRefused,
    OutlookSignInExpired,
)

logger = logging.getLogger(__name__)

CALENDAR_NAME = "Floreren"
# Long enough to take a round of ticked-off tasks as one change.
DELAY_S = 2.0
# Outlook handles four requests per mailbox at a time.
PARALLEL = 4
CHUNK = 40
RETRY_AFTER_S = (300, 900, 3600)

_locks: dict[int, asyncio.Lock] = {}          # household -> one sync at a time
_waiting: set[int] = set()                    # households with a sync coming up
_tasks: set[asyncio.Task] = set()             # keeps the tasks alive
_access: dict[int, tuple[str, float]] = {}    # account -> (token, usable until)
_disconnecting: set[int] = set()


def household_lock(household_id: int) -> asyncio.Lock:
    return _locks.setdefault(household_id, asyncio.Lock())


# ── when to sync ─────────────────────────────────────────────────────────────


def _start(coro) -> None:
    task = asyncio.get_running_loop().create_task(coro)
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)


def _enabled() -> bool:
    # Under pytest a background sync would outlive the test's database.
    return graph.is_configured() and not os.environ.get("PYTEST_CURRENT_TEST")


def household_changed(household_id: int, *, delay: float | None = None, attempt: int = 0) -> None:
    if not _enabled() or household_id in _waiting:
        return
    _waiting.add(household_id)
    _start(_sync_household_later(
        household_id, DELAY_S if delay is None else delay, attempt,
    ))


async def _retry_later(household_id: int, attempt: int) -> None:
    # Waits outside `_waiting`: a change meanwhile must not wait along.
    await asyncio.sleep(RETRY_AFTER_S[attempt])
    household_changed(household_id, attempt=attempt + 1)


async def _sync_household_later(household_id: int, delay: float, attempt: int) -> None:
    try:
        await asyncio.sleep(delay)
        async with household_lock(household_id):
            # From here on a new change needs a new sync: we are about to read.
            _waiting.discard(household_id)
            ok = await sync_household(household_id)
        if not ok and attempt < len(RETRY_AFTER_S):
            _start(_retry_later(household_id, attempt))
    except Exception:  # noqa: BLE001 - a background job has nobody to raise to
        logger.exception("Outlook sync failed for household %s", household_id)
    finally:
        _waiting.discard(household_id)


async def everyone_changed() -> None:
    """Sync every connected household (new day, new weather, app start)."""
    if not _enabled():
        return
    async with get_db() as db:
        rows = await db.execute_fetchall(
            """SELECT DISTINCT a.household_id FROM outlook_connections c
               JOIN accounts a ON a.id = c.account_id WHERE c.status = 'active'"""
        )
    for row in rows:
        household_changed(int(row["household_id"]))


async def sync_household(household_id: int) -> bool:
    """Sync each connected member. False when one should be tried again."""
    async with get_db() as db:
        rows = await db.execute_fetchall(
            """SELECT c.account_id FROM outlook_connections c
               JOIN accounts a ON a.id = c.account_id
               WHERE a.household_id = ? AND c.status = 'active'""",
            (household_id,),
        )
    ok = True
    for row in rows:
        ok = await sync_account(int(row["account_id"])) and ok
    return ok


# ── one member ───────────────────────────────────────────────────────────────


def _utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def forget_access(account_id: int) -> None:
    _access.pop(account_id, None)


async def access_token(account_id: int, refresh_token_enc: str) -> str:
    cached = _access.get(account_id)
    if cached and cached[1] > time.monotonic():
        return cached[0]
    tokens = await graph.refresh(graph.decrypt_token(refresh_token_enc))
    remember_access(account_id, tokens)
    if tokens.get("refresh_token"):
        # Microsoft hands out a new one each time; the newest lives longest.
        async with get_db() as db:
            await db.execute(
                "UPDATE outlook_connections SET refresh_token_enc = ? WHERE account_id = ?",
                (graph.encrypt_token(tokens["refresh_token"]), account_id),
            )
            await db.commit()
    return tokens["access_token"]


def remember_access(account_id: int, tokens: dict) -> None:
    usable = int(tokens.get("expires_in") or 0) - 300
    _access[account_id] = (tokens["access_token"], time.monotonic() + usable)


async def sync_account(account_id: int) -> bool:
    """Bring one member's Outlook up to date. False = try again later."""
    error, status = None, "active"
    try:
        await _sync(account_id)
    except OutlookSignInExpired as exc:
        logger.warning("Outlook sign-in expired for account %s: %s", account_id, exc)
        forget_access(account_id)
        error, status = "sign_in_expired", "reconnect"
    except _CalendarRemoved:
        # They threw our calendar away in Outlook. Do not put it back unasked.
        error, status = "calendar_removed", "reconnect"
    except OutlookError as exc:
        logger.warning("Outlook sync incomplete for account %s: %s", account_id, exc)
        error = "temporary"
    async with get_db() as db:
        if error is None:
            await db.execute(
                "UPDATE outlook_connections SET last_error = NULL, last_synced_at = ? WHERE account_id = ?",
                (_utcnow(), account_id),
            )
        else:
            await db.execute(
                "UPDATE outlook_connections SET last_error = ?, status = ? WHERE account_id = ?",
                (error, status, account_id),
            )
        await db.commit()
    return error != "temporary"


class _CalendarRemoved(Exception):
    pass


@dataclass
class _Change:
    kind: str  # create | update | delete
    uid: str
    day: date
    body: dict
    content_hash: str
    event_id: str | None = None
    transaction_id: str = ""
    # Sent before without an answer: Outlook may hold it with older text.
    resumed: bool = False


def event_body(text: EventText) -> dict:
    # All-day events need midnight to midnight in one zone; the app's own.
    zone = "W. Europe Standard Time"
    return {
        "subject": text.summary,
        "body": {"contentType": "text", "content": f"{text.description}\n{text.link}"},
        "isAllDay": True,
        "start": {"dateTime": f"{text.day.isoformat()}T00:00:00", "timeZone": zone},
        "end": {"dateTime": f"{(text.day + timedelta(days=1)).isoformat()}T00:00:00", "timeZone": zone},
        "showAs": "free",
        "isReminderOn": False,
    }


def _hash(body: dict) -> str:
    return hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()


def _as_date(value) -> date:
    return value if isinstance(value, date) else date.fromisoformat(str(value)[:10])


def plan_changes(wanted: list[EventText], sent: list[dict]) -> list[_Change]:
    """What has to happen for `sent` to become `wanted`, soonest day first."""
    known = {row["uid"]: row for row in sent}
    changes: list[_Change] = []
    for text in wanted:
        body = event_body(text)
        content_hash = _hash(body)
        row = known.pop(text.uid, None)
        if row is None or row["event_id"] is None:
            changes.append(_Change(
                "create", text.uid, text.day, body, content_hash,
                transaction_id=row["transaction_id"] if row else str(uuid.uuid4()),
                resumed=row is not None,
            ))
        elif row["content_hash"] != content_hash:
            changes.append(_Change(
                "update", text.uid, text.day, body, content_hash, event_id=row["event_id"],
            ))
    for uid, row in known.items():
        day = _as_date(row["event_date"])
        # Without an event id the create may or may not have arrived: the body
        # is only there to ask for it again (same transaction id) and remove it.
        body = event_body(EventText(uid, day, "Floreren", "", ""))
        changes.append(_Change(
            "delete", uid, day, body, "", event_id=row["event_id"],
            transaction_id=row["transaction_id"],
        ))
    return sorted(changes, key=lambda change: (change.day, change.kind != "delete"))


async def _sync(account_id: int) -> None:
    from routers.calendar_subscription import CalendarSubscriptionConfig, _project_events

    async with get_db() as db:
        rows = await db.execute_fetchall(
            """SELECT c.refresh_token_enc, c.calendar_id, c.config_json, a.household_id, a.language
               FROM outlook_connections c JOIN accounts a ON a.id = c.account_id
               WHERE c.account_id = ?""",
            (account_id,),
        )
        if not rows:
            return
        link = rows[0]
        config = CalendarSubscriptionConfig.model_validate_json(link["config_json"])
        events = await _project_events(
            db, {"account_id": account_id, "household_id": link["household_id"]}, config,
        )
        sent = await db.execute_fetchall(
            """SELECT uid, event_date, event_id, transaction_id, content_hash
               FROM outlook_events WHERE account_id = ?""",
            (account_id,),
        )
        language = link["language"] if link["language"] in ("nl", "en") else "nl"
        changes = plan_changes(
            [event_text(event, language=language, privacy=config.privacy) for event in events], sent,
        )
        for change in changes:
            if change.kind == "create":
                await db.execute(
                    """INSERT INTO outlook_events
                       (account_id, uid, event_date, event_id, transaction_id, content_hash)
                       VALUES (?, ?, ?, NULL, ?, '') ON CONFLICT (account_id, uid) DO NOTHING""",
                    (account_id, change.uid, change.day, change.transaction_id),
                )
        await db.commit()
    if not changes:
        return

    token = await access_token(account_id, link["refresh_token_enc"])
    async with GraphClient(token) as client:
        for start in range(0, len(changes), CHUNK):
            if account_id in _disconnecting:
                return
            await _send(client, account_id, link["calendar_id"], changes[start:start + CHUNK])


async def _send(client: GraphClient, account_id: int, calendar_id: str, changes: list[_Change]) -> None:
    slots = asyncio.Semaphore(PARALLEL)

    async def create(change: _Change) -> None:
        try:
            change.event_id = await client.create_event(
                calendar_id, change.body, change.transaction_id,
            )
        except OutlookNotFound as exc:
            raise _CalendarRemoved from exc
        if change.resumed:
            await client.update_event(change.event_id, change.body)

    async def send(change: _Change) -> None:
        async with slots:
            if change.kind == "create":
                await create(change)
            elif change.kind == "update":
                try:
                    await client.update_event(change.event_id, change.body)
                except OutlookNotFound:
                    # Removed by hand in Outlook, but the work has changed since.
                    # Same id on every try, so a lost answer cannot double it.
                    change.transaction_id = str(uuid.uuid5(uuid.NAMESPACE_URL, change.event_id))
                    change.resumed = True
                    await create(change)
            else:
                if change.event_id is None:
                    await create(change)
                await client.delete_event(change.event_id)

    results = await asyncio.gather(*(send(change) for change in changes), return_exceptions=True)
    async with get_db() as db:
        for change, result in zip(changes, results):
            if result is not None:
                continue
            if change.kind == "delete":
                await db.execute(
                    "DELETE FROM outlook_events WHERE account_id = ? AND uid = ?",
                    (account_id, change.uid),
                )
            else:
                await db.execute(
                    """UPDATE outlook_events SET event_id = ?, content_hash = ?, event_date = ?
                       WHERE account_id = ? AND uid = ?""",
                    (change.event_id, change.content_hash, change.day, account_id, change.uid),
                )
        await db.commit()
    failures = [result for result in results if result is not None]
    if failures:
        # One that needs the member outranks one that passes by itself.
        raise next(
            (f for f in failures if isinstance(f, (OutlookSignInExpired, _CalendarRemoved))),
            failures[0],
        )


# ── connect and disconnect ───────────────────────────────────────────────────


async def connect(account_id: int, household_id: int, tokens: dict, config_json: str) -> None:
    """Store a fresh sign-in. Signing in again with the same Outlook account
    keeps using the calendar that is already there."""
    async with household_lock(household_id):
        async with get_db() as db:
            rows = await db.execute_fetchall(
                "SELECT calendar_id FROM outlook_connections WHERE account_id = ?", (account_id,),
            )
        async with GraphClient(tokens["access_token"]) as client:
            calendar, kept = None, False
            if rows:
                try:
                    calendar = await client.get_calendar(rows[0]["calendar_id"])
                    kept = True
                except (OutlookNotFound, OutlookRefused, OutlookSignInExpired):
                    pass  # the calendar is gone, or this is another Outlook account
                # An outage says nothing about the calendar: let that fail, or
                # we would leave a full one behind and make a second.
            if calendar is None:
                calendar = await client.create_calendar(CALENDAR_NAME)
        address = (calendar.get("owner") or {}).get("address")
        async with get_db() as db:
            if not kept:
                await db.execute("DELETE FROM outlook_events WHERE account_id = ?", (account_id,))
            await db.execute(
                """INSERT INTO outlook_connections
                   (account_id, refresh_token_enc, calendar_id, outlook_address, config_json)
                   VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT (account_id) DO UPDATE SET
                     refresh_token_enc = excluded.refresh_token_enc,
                     calendar_id = excluded.calendar_id,
                     outlook_address = excluded.outlook_address,
                     config_json = excluded.config_json,
                     status = 'active', last_error = NULL, last_synced_at = NULL""",
                (account_id, graph.encrypt_token(tokens["refresh_token"]), calendar["id"],
                 address, config_json),
            )
            await db.commit()
        remember_access(account_id, tokens)


async def disconnect(account_id: int, household_id: int) -> bool:
    """Forget the sign-in and remove our calendar. False when the calendar
    could not be removed, so the member can be told to do it in Outlook."""
    _disconnecting.add(account_id)
    try:
        async with household_lock(household_id):
            async with get_db() as db:
                rows = await db.execute_fetchall(
                    "SELECT refresh_token_enc, calendar_id FROM outlook_connections WHERE account_id = ?",
                    (account_id,),
                )
            if not rows:
                return True
            removed = True
            try:
                token = await access_token(account_id, rows[0]["refresh_token_enc"])
                async with GraphClient(token) as client:
                    await client.delete_calendar(rows[0]["calendar_id"])
            except OutlookNotFound:
                pass
            except OutlookError as exc:
                logger.warning("Outlook calendar left behind for account %s: %s", account_id, exc)
                removed = False
            async with get_db() as db:
                await db.execute("DELETE FROM outlook_events WHERE account_id = ?", (account_id,))
                await db.execute("DELETE FROM outlook_connections WHERE account_id = ?", (account_id,))
                await db.commit()
            forget_access(account_id)
            return removed
    finally:
        _disconnecting.discard(account_id)
