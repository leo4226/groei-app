"""Notification preferences + daily digest endpoints (#137).

- GET/PUT /settings/notifications — per-account digest prefs (auth required)
- POST /internal/send-digests — cron trigger, X-Digest-Secret shared secret
- GET /notifications/unsubscribe — confirm page for the signed-token opt-out
- POST /notifications/unsubscribe — the opt-out itself (button or RFC 8058 one-click)
- POST /notifications/snooze — signed-token care-push snooze, no login required
"""
import asyncio
import html
import os
import secrets
from urllib.parse import quote

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, Field, field_validator

import services.digest as digest
import logging
logger = logging.getLogger(__name__)
from auth import get_current_account
from care_types import parse_muted_care_types
from database import db_dep
from services.db_transactions import database_transaction
from services import email_template as tpl
from services import outlook_sync
from services.digest import (
    APP_URL,
    SNOOZE_DURATIONS,
    send_due_care_pushes,
    send_due_digests,
    snooze_until,
    verify_snooze_token,
    verify_unsubscribe_token,
)
from services.push import send_push
from services.weather_task_service import sync_ephemeral_schedules

router = APIRouter(tags=["notifications"])


_HHMM = r"^([01]\d|2[0-3]):[0-5]\d$"
# Quiet hours are whole-hour only (the UI offers hour selects), so the stored
# value always matches what the picker can show — no silent minute truncation.
_HH00 = r"^([01]\d|2[0-3]):00$"


class NotificationPrefs(BaseModel):
    digest_enabled: bool
    digest_time: str  # "HH:MM" — the email digest hour
    push_enabled: bool = False
    # Care pushes are only sent inside [quiet_start, quiet_end). NULL → default
    # 08:00–21:00. muted_care_types lists care_type keys the user has silenced.
    quiet_start: str | None = None
    quiet_end: str | None = None
    muted_care_types: list[str] = []


class NotificationPrefsUpdate(BaseModel):
    digest_enabled: bool
    digest_time: str = Field(default="08:00", pattern=_HHMM)
    push_enabled: bool = False
    quiet_start: str | None = Field(default=None, pattern=_HH00)
    quiet_end: str | None = Field(default=None, pattern=_HH00)
    muted_care_types: list[str] = []


def _to_prefs(row) -> NotificationPrefs:
    return NotificationPrefs(
        digest_enabled=bool(row["digest_enabled"]),
        digest_time=str(row["digest_time"])[:5],
        push_enabled=bool(row["push_enabled"]),
        quiet_start=str(row["quiet_start"])[:5] if row["quiet_start"] else None,
        quiet_end=str(row["quiet_end"])[:5] if row["quiet_end"] else None,
        muted_care_types=parse_muted_care_types(row["muted_care_types"]),
    )


async def _get_or_create_prefs(db, account_id: int) -> dict:
    # Explicit RETURNING: the db adapter auto-appends "RETURNING id" to
    # bare INSERTs, but this table's PK is account_id (no id column).
    cur = await db.execute(
        "INSERT INTO notification_preferences (account_id) VALUES (?) "
        "ON CONFLICT (account_id) DO NOTHING RETURNING account_id",
        (account_id,),
    )
    await cur.fetchall()  # drain so sqlite can commit
    await db.commit()
    rows = await db.execute_fetchall(
        "SELECT digest_enabled, digest_time, push_enabled, quiet_start, quiet_end, "
        "muted_care_types FROM notification_preferences WHERE account_id = ?",
        (account_id,),
    )
    return rows[0]


@router.get("/settings/notifications", response_model=NotificationPrefs)
async def get_notification_prefs(db=Depends(db_dep), account=Depends(get_current_account)):
    row = await _get_or_create_prefs(db, account["account_id"])
    return _to_prefs(row)


@router.put("/settings/notifications", response_model=NotificationPrefs)
async def update_notification_prefs(
    body: NotificationPrefsUpdate,
    db=Depends(db_dep),
    account=Depends(get_current_account),
):
    # Personal, so viewers may change it too: these rows belong to the caller's
    # account and decide only what reaches them, never household data.
    # Same parser as the read path: trims + keeps only known care types so a
    # bad client can't pollute the stored set.
    muted = parse_muted_care_types(",".join(body.muted_care_types))
    muted_csv = ",".join(muted)
    cur = await db.execute(
        """
        INSERT INTO notification_preferences
            (account_id, digest_enabled, digest_time, push_enabled,
             quiet_start, quiet_end, muted_care_types)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (account_id) DO UPDATE SET
            digest_enabled = excluded.digest_enabled,
            digest_time = excluded.digest_time,
            push_enabled = excluded.push_enabled,
            quiet_start = excluded.quiet_start,
            quiet_end = excluded.quiet_end,
            muted_care_types = excluded.muted_care_types
        RETURNING account_id
        """,
        (account["account_id"], body.digest_enabled, body.digest_time, body.push_enabled,
         body.quiet_start, body.quiet_end, muted_csv),
    )
    await cur.fetchall()
    await db.commit()
    return NotificationPrefs(
        digest_enabled=body.digest_enabled,
        digest_time=body.digest_time,
        push_enabled=body.push_enabled,
        quiet_start=body.quiet_start,
        quiet_end=body.quiet_end,
        muted_care_types=muted,
    )


class PushKeys(BaseModel):
    p256dh: str
    auth: str


def _validate_push_endpoint(value: str) -> str:
    """A push endpoint must be an https URL on a known browser push service.

    The server POSTs to whatever is stored here on every care push, so an
    arbitrary URL made the dispatcher a request proxy aimed wherever a client
    liked — Fly's private .internal network included. A denylist of internal
    names was not enough: a public host can resolve to a private address or
    redirect there, so only the push services browsers actually use pass.
    """
    from services.push import is_known_push_endpoint

    cleaned = (value or "").strip()
    if not is_known_push_endpoint(cleaned):
        raise ValueError("push endpoint must be a browser push service URL")
    return cleaned


class PushSubscriptionIn(BaseModel):
    endpoint: str = Field(max_length=2048)
    keys: PushKeys

    @field_validator("endpoint")
    @classmethod
    def _public_https_endpoint(cls, value: str) -> str:
        return _validate_push_endpoint(value)


class PushUnsubscribeIn(BaseModel):
    endpoint: str


@router.get("/push/vapid-public-key")
async def vapid_public_key():
    """Public by definition — the browser needs it to create a subscription."""
    key = os.environ.get("VAPID_PUBLIC_KEY", "")
    if not key:
        raise HTTPException(status_code=503, detail="Push not configured")
    return {"key": key}


@router.post("/push/subscription")
async def save_push_subscription(
    body: PushSubscriptionIn,
    db=Depends(db_dep),
    account=Depends(get_current_account),
):
    """Upsert by endpoint — a browser re-subscribing must not create dupes."""
    await db.execute(
        """
        INSERT INTO push_subscriptions (account_id, endpoint, p256dh, auth)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (endpoint) DO UPDATE SET
            account_id = excluded.account_id,
            p256dh = excluded.p256dh,
            auth = excluded.auth
        """,
        (account["account_id"], body.endpoint, body.keys.p256dh, body.keys.auth),
    )
    await db.commit()
    return {"ok": True}


@router.delete("/push/subscription")
async def delete_push_subscription(
    body: PushUnsubscribeIn,
    db=Depends(db_dep),
    account=Depends(get_current_account),
):
    await db.execute(
        "DELETE FROM push_subscriptions WHERE endpoint = ? AND account_id = ?",
        (body.endpoint, account["account_id"]),
    )
    await db.commit()
    return {"ok": True}


@router.post("/push/subscription/status")
async def push_subscription_status(
    body: PushUnsubscribeIn,
    db=Depends(db_dep),
    account=Depends(get_current_account),
):
    """Whether this browser's subscription is the caller's.

    The browser keeps its subscription after a session ends, and the same
    device may be used by someone else in the household: only the row here
    says who gets pushes on it."""
    rows = await db.execute_fetchall(
        "SELECT id FROM push_subscriptions WHERE endpoint = ? AND account_id = ?",
        (body.endpoint, account["account_id"]),
    )
    return {"registered": bool(rows)}


# Sent in the account's language, like every other push.
_TEST_PUSH_BODY = {
    "nl": "Test: pushmeldingen werken op dit apparaat.",
    "en": "Test: push notifications work on this device.",
}


class PushTestResult(BaseModel):
    # result is a diagnostic verdict the Settings UI maps to a message:
    #   ok                 — at least one subscription accepted the push
    #   no_subscription    — this account has no saved subscription (re-toggle)
    #   vapid_unconfigured — server is missing VAPID_PRIVATE_KEY (Fly secret)
    #   all_gone           — every subscription was dead (404/410) and pruned
    #   all_failed         — push service / VAPID error on every subscription
    result: str
    subscriptions: int
    delivered: int
    failed: int
    pruned: int


@router.post("/push/test", response_model=PushTestResult)
async def send_test_push(db=Depends(db_dep), account=Depends(get_current_account)):
    """Send a one-off test push to the caller's own subscriptions and report
    the outcome. Makes the otherwise-invisible delivery path debuggable: the
    daily digest only runs at the user's chosen hour, so without this there is
    no way to tell whether push is broken in VAPID config, a dead subscription,
    or OS-level delivery (iOS install)."""
    subs = await db.execute_fetchall(
        "SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE account_id = ?",
        (account["account_id"],),
    )
    if not subs:
        return PushTestResult(
            result="no_subscription", subscriptions=0, delivered=0, failed=0, pruned=0
        )
    if not os.environ.get("VAPID_PRIVATE_KEY"):
        return PushTestResult(
            result="vapid_unconfigured",
            subscriptions=len(subs),
            delivered=0,
            failed=0,
            pruned=0,
        )

    payload = {
        "title": "Floreren",
        "body": _TEST_PUSH_BODY[await _account_language(db, account["account_id"])],
        "url": f"{APP_URL}/maps",
    }
    delivered = failed = pruned = 0
    for sub in subs:
        outcome = await asyncio.to_thread(send_push, dict(sub), payload)
        if outcome == "ok":
            delivered += 1
        elif outcome == "gone":
            await db.execute("DELETE FROM push_subscriptions WHERE id = ?", (sub["id"],))
            await db.commit()
            pruned += 1
        else:
            failed += 1

    if delivered:
        result = "ok"
    elif pruned and not failed:
        result = "all_gone"
    else:
        result = "all_failed"
    return PushTestResult(
        result=result,
        subscriptions=len(subs),
        delivered=delivered,
        failed=failed,
        pruned=pruned,
    )


@router.post("/internal/send-digests")
async def send_digests(
    db=Depends(db_dep),
    x_digest_secret: str = Header(default=""),
):
    expected = os.environ.get("DIGEST_CRON_SECRET", "")
    # Fail closed when the secret is unconfigured; constant-time compare otherwise.
    if not expected or not secrets.compare_digest(
        x_digest_secret.encode(), expected.encode()
    ):
        raise HTTPException(status_code=401, detail="Unauthorized")
    # Refresh weather-driven ephemeral tasks (frost/heat) before dispatch so a
    # cold or hot forecast surfaces as a real-time push, not just on the next
    # dashboard open. Guarded: a weather-fetch hiccup must never block the
    # email/push channels below.
    weather_counts = {"weather_created": 0, "weather_deleted": 0}
    try:
        synced = await sync_ephemeral_schedules(db)
        weather_counts = {
            "weather_created": synced["created"],
            "weather_deleted": synced["deleted"],
        }
    except Exception:  # noqa: BLE001 — best-effort; never fail the digest run
        logger.warning("Weather ephemeral schedule sync failed (non-fatal)")
    # Two independent channels, same hourly trigger: the daily email digest
    # (fires at each account's chosen hour) and real-time care pushes (fire
    # the hour a task becomes due). Counts only — never account data.
    # Let rain move watering deadlines it has already covered, BEFORE the
    # channels read them. Run after the weather sync and before the dispatch, so
    # a credited plant is simply not due rather than being filtered out of every
    # surface separately.
    credit_counts = {"rain_credited": 0}
    try:
        credit_counts = {"rain_credited": await _apply_rain_credit_all(db)}
    except Exception:  # noqa: BLE001 — best-effort; a reminder held back by a
        # broken forecast is worse than one that arrives a day early.
        logger.warning("Rain credit pass failed (non-fatal)", exc_info=True)
    email_counts = await send_due_digests(db)
    push_counts = await send_due_care_pushes(db)
    # A new day, new weather and rain credit move care without anyone's write.
    try:
        await outlook_sync.everyone_changed()
    except Exception:  # noqa: BLE001 - never fail the digest run
        logger.warning("Outlook sync could not be started (non-fatal)", exc_info=True)
    return {**weather_counts, **credit_counts, **email_counts, **push_counts}


async def _apply_rain_credit_all(db) -> int:
    """Run the rain credit for every household that has plants."""
    from services.rain_credit import apply_rain_credit

    rows = await db.execute_fetchall(
        "SELECT DISTINCT household_id FROM plants WHERE is_active = 1"
    )
    credited = 0
    for row in rows:
        credited += (await apply_rain_credit(
            db, household_id=row["household_id"]
        ))["credited"]
    return credited


@router.post("/notifications/snooze")
async def snooze_care_pushes(
    token: str = "",
    for_: str = Query(default="2h", alias="for"),
    db=Depends(db_dep),
):
    """Defer the household's currently-due care pushes (#181). Called by the
    service worker's notification action buttons, authenticated by the signed
    snooze token in the push payload — no login (the SW has no JWT)."""
    household_id = verify_snooze_token(token)
    if household_id is None:
        raise HTTPException(status_code=400, detail="Invalid snooze link")
    kind = for_ if for_ in SNOOZE_DURATIONS else "2h"
    # Resolve _now via the module so a frozen clock in tests is honoured (and so
    # the endpoint shares the dispatch's notion of "now").
    now = digest._now()
    until = snooze_until(kind, now)
    async with database_transaction(db):
        await db.execute(
            """
            UPDATE care_schedules SET snoozed_until = ?
            WHERE is_active = 1 AND next_due <= ?
              AND plant_id IN (
                  SELECT id FROM plants WHERE household_id = ? AND is_active = 1
              )
            """,
            (until, now.date(), household_id),
        )
        # Forget who was told: when the snooze runs out, the whole household is
        # reminded again, not just whoever had not been reached yet.
        await db.execute(
            """
            DELETE FROM care_push_deliveries
            WHERE schedule_id IN (
                SELECT cs.id FROM care_schedules cs
                JOIN plants p ON p.id = cs.plant_id
                WHERE cs.is_active = 1 AND cs.next_due <= ?
                  AND p.household_id = ? AND p.is_active = 1
            )
            """,
            (now.date(), household_id),
        )
    await db.commit()
    return {"ok": True, "for": kind, "snoozed_until": until.isoformat() + "Z"}


_UNSUBSCRIBE_COPY = {
    # The page was hardcoded Dutch, so an English reader unsubscribing from an
    # English email landed on a Dutch confirmation (#889).
    "nl": {
        "title": "Afmelden — Floreren",
        "confirm": "Wil je de dagelijkse mail van Floreren uitzetten?",
        "button": "Ja, zet de mail uit",
        "done_title": "Afgemeld — Floreren",
        "done": "Je dagelijkse mail is uitgeschakeld.",
        "note": "Je kunt hem altijd weer aanzetten in de app, onder Instellingen.",
    },
    "en": {
        "title": "Unsubscribe — Floreren",
        "confirm": "Switch off the daily Floreren email?",
        "button": "Yes, switch it off",
        "done_title": "Unsubscribed — Floreren",
        "done": "Your daily email is switched off.",
        "note": "You can turn it back on any time in the app, under Settings.",
    },
}


async def _account_language(db, account_id: int) -> str:
    rows = await db.execute_fetchall(
        "SELECT language FROM accounts WHERE id = ?", (account_id,)
    )
    return "en" if rows and rows[0]["language"] == "en" else "nl"


def _page(lang: str, title: str, body: str) -> HTMLResponse:
    return HTMLResponse(
        tpl.render_email(lang=lang, preheader="", body_html=body)
        .replace("</head>", f"<title>{html.escape(title)}</title></head>", 1)
    )


@router.get("/notifications/unsubscribe")
async def unsubscribe_confirm(token: str = "", db=Depends(db_dep)):
    """Ask before switching anything off.

    This used to unsubscribe on GET. Link scanners (Outlook Safe Links,
    Defender, mail gateways) open every link in an email, so the digest
    switched itself off for anyone whose inbox is scanned. A GET must be safe;
    the change happens on the POST below.
    """
    account_id = verify_unsubscribe_token(token)
    if account_id is None:
        raise HTTPException(status_code=400, detail="Invalid unsubscribe link")
    lang = await _account_language(db, account_id)
    copy = _UNSUBSCRIBE_COPY[lang]
    action = f"?token={quote(token, safe='')}"
    form = (
        f'<form method="post" action="{html.escape(action, quote=True)}" '
        'style="margin:26px 0 0;text-align:center;">'
        f'<button type="submit" style="background:{tpl.PRIMARY};color:#FFFEF9;'
        'border:0;border-radius:12px;padding:14px 34px;font-size:16px;'
        f'font-weight:700;font-family:{tpl.BODY_FONT};cursor:pointer;">'
        f'{html.escape(copy["button"])}</button></form>'
    )
    return _page(lang, copy["title"], tpl.paragraph(copy["confirm"]) + form)


@router.post("/notifications/unsubscribe")
async def unsubscribe(token: str = "", db=Depends(db_dep)):
    """Switch the digest off: the confirm button above, or a mail client's
    one-click unsubscribe (RFC 8058 POSTs `List-Unsubscribe=One-Click` to the
    List-Unsubscribe URL, which our emails advertise)."""
    account_id = verify_unsubscribe_token(token)
    if account_id is None:
        raise HTTPException(status_code=400, detail="Invalid unsubscribe link")
    cur = await db.execute(
        """
        INSERT INTO notification_preferences (account_id, digest_enabled)
        VALUES (?, ?)
        ON CONFLICT (account_id) DO UPDATE SET digest_enabled = excluded.digest_enabled
        RETURNING account_id
        """,
        (account_id, False),
    )
    await cur.fetchall()
    await db.commit()

    lang = await _account_language(db, account_id)
    copy = _UNSUBSCRIBE_COPY[lang]
    body = (
        tpl.paragraph(f'{copy["done"]} ✅')
        + tpl.paragraph(copy["note"], muted=True, size=14)
        + tpl.button("Floreren", APP_URL)
    )
    return _page(lang, copy["done_title"], body)
