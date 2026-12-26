"""Private, read-only personal-calendar subscription lifecycle."""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
import json
import os
import secrets
from typing import Literal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field, field_validator

from auth import get_current_account, require_editor
from services.local_time import local_today
from care_types import CARE_TYPES
from database import db_dep
from routers.calendar import list_calendar_events
from services.calendar_ics import content_fingerprint, serialize_calendar
from services.calendar_feed_cache import (
    cache_generation,
    forget_account_feeds,
    get_cached_feed,
    store_feed,
)

router = APIRouter(prefix="/calendar", tags=["calendar-subscription"])

# How far ahead the feed reaches. Recurrences further out are speculative (they
# shift as soon as an earlier one is done) and a year of them made the feed
# ~1 MB for a 35-plant household: at Google's size cap, and large enough that
# Outlook is known to show only part of a feed. Subscribers keep refreshing, so
# later work appears as it comes into range.
FEED_HORIZON_DAYS = 56


class CalendarSubscriptionConfig(BaseModel):
    environment: Literal["all", "outdoor", "indoor"] = "all"
    map_ids: list[int] = Field(default_factory=list, max_length=100)
    care_types: list[str] = Field(default_factory=list, max_length=32)
    include_context: bool = False
    privacy: bool = True

    @field_validator("map_ids")
    @classmethod
    def unique_map_ids(cls, values: list[int]) -> list[int]:
        return sorted(set(values))

    @field_validator("care_types")
    @classmethod
    def known_care_types(cls, values: list[str]) -> list[str]:
        canonical = sorted(set(values))
        if any(value not in CARE_TYPES for value in canonical):
            raise ValueError("unknown care type")
        return canonical


class CalendarSubscriptionStatus(BaseModel):
    active: bool
    config: CalendarSubscriptionConfig | None = None
    created_at: datetime | None = None


class CalendarSubscriptionCreated(BaseModel):
    feed_url: str
    webcal_url: str
    config: CalendarSubscriptionConfig


def _hash_token(raw: str) -> str:
    return sha256(raw.encode("utf-8")).hexdigest()


def _feed_url(raw: str) -> str:
    base = os.environ.get("PUBLIC_API_BASE_URL", "https://api.floreren.app/api").rstrip("/")
    return f"{base}/calendar/feed/{raw}.ics"


def _event_value(event, key: str, default=None):
    if isinstance(event, dict):
        return event.get(key, default)
    return getattr(event, key, default)


def _amsterdam_today() -> date:
    """Kept as a name because tests and callers reference it; the clock itself
    now lives in services.local_time so every module shares one definition."""
    return local_today()


def _filter_events(events: list, config: CalendarSubscriptionConfig) -> list:
    filtered = []
    for event in events:
        weather_triggered = bool(_event_value(event, "weather_triggered", False))
        care_type = str(_event_value(event, "type", _event_value(event, "care_type", "")))
        is_water = care_type == "water"
        # Water moments (regular and heat-triggered extras) are real care work
        # and always sync. Other weather context (frost/heat/moisture) needs
        # the explicit include_context opt-in.
        if weather_triggered and not is_water and not config.include_context:
            continue
        # "Seen" in the app means seen: do not keep announcing it elsewhere.
        if weather_triggered and not is_water and _event_value(event, "acknowledged_at"):
            continue
        map_id = _event_value(event, "map_id")
        if config.map_ids and map_id not in config.map_ids:
            continue
        if config.care_types and care_type not in config.care_types:
            # Context events ignore the care-type selection so a warning can
            # never be hidden by a narrow filter; water respects the filter.
            if not (weather_triggered and not is_water):
                continue
        filtered.append(event)
    return filtered


def _aggregate_external_events(events: list) -> list[dict]:
    """Group external work by date, care type and map, regardless of app preferences.

    Weather-triggered work stays apart from routine work of the same type: a
    heat-driven extra watering must not be absorbed into (or relabel) the
    regular watering round on the same day.
    """
    GroupKey = tuple[str, str, int | None, bool]
    grouped: dict[GroupKey, dict] = {}
    member_ids: dict[GroupKey, set[str]] = {}
    plant_names: dict[GroupKey, list[str]] = {}
    reasons: dict[GroupKey, set] = {}
    today = _amsterdam_today().isoformat()

    for event in events:
        event_date = str(_event_value(event, "date"))
        care_type = str(_event_value(event, "type", _event_value(event, "care_type", "")))
        map_id = _event_value(event, "map_id")
        weather_triggered = bool(_event_value(event, "weather_triggered", False))
        key = (event_date, care_type, map_id, weather_triggered)
        if key not in grouped:
            grouped[key] = dict(event) if isinstance(event, dict) else event.model_dump()
            member_ids[key] = set()
            plant_names[key] = []
            reasons[key] = set()
        reasons[key].add(_event_value(event, "reason_nl"))

        ids = (
            _event_value(event, "group_member_event_ids", None)
            or _event_value(event, "child_ids", None)
            or [_event_value(event, "id")]
        )
        member_ids[key].update(str(value) for value in ids if value is not None)

        names = [
            _event_value(member, "plant_name")
            for member in (_event_value(event, "group_members", None) or [])
            if _event_value(member, "plant_name")
        ]
        if not names and _event_value(event, "plant_name"):
            names = [str(_event_value(event, "plant_name"))]
        for name in names:
            if name not in plant_names[key]:
                plant_names[key].append(name)

    result = []
    for key, event in grouped.items():
        event_date, care_type, map_id, weather_triggered = key
        ids = sorted(member_ids[key])
        names = plant_names[key]
        map_part = "map:" + str(map_id) if map_id is not None else "unmapped"
        # Routine keys keep their original shape so existing subscribers'
        # event UIDs survive this change.
        uid_key = f"{event_date}|{care_type}|{map_part}"
        if weather_triggered:
            uid_key += "|weather"
        # A reason is about one plant, today ("3 days overdue"). It does not
        # describe the others in the round, nor the same round next month.
        if not weather_triggered and (event_date > today or len(reasons[key]) > 1):
            event.update(reason_nl=None, reason_en=None, action_nl=None, action_en=None)
        event.update({
            "id": f"external:{event_date}:{care_type}:{map_id if map_id is not None else 'none'}"
                  + (":weather" if weather_triggered else ""),
            "plant_id": _event_value(event, "plant_id") if len(ids) == 1 else None,
            "plant_name": names[0] if len(names) == 1 else None,
            "plant_names": names,
            "grouped": len(ids) > 1,
            "group_count": len(ids),
            "group_member_event_ids": ids,
            "group_members": None,
            "weather_triggered": weather_triggered,
            "external_uid_key": uid_key,
        })
        result.append(event)
    return result


async def _project_events(db, account: dict, config: CalendarSubscriptionConfig):
    environment = {"all": None, "outdoor": "tuin", "indoor": "huis"}[config.environment]
    today = _amsterdam_today()
    events = await list_calendar_events(
        from_=today.isoformat(),
        to=(today + timedelta(days=FEED_HORIZON_DAYS)).isoformat(),
        env=environment,
        group_outdoor=True,
        pin_overdue=True,
        include_history=False,
        account=account,
        db=db,
    )
    return _aggregate_external_events(_filter_events(events, config))


def _calendar_response(
    payload: bytes,
    *,
    disposition: str,
    cache_control: str,
    request: Request | None = None,
) -> Response:
    etag = f'"{content_fingerprint(payload)}"'
    headers = {
        "Cache-Control": cache_control,
        "Content-Disposition": disposition,
        "ETag": etag,
        "X-Content-Type-Options": "nosniff",
    }
    if request is not None and request.headers.get("if-none-match") == etag:
        return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers=headers)
    return Response(
        content=payload,
        media_type="text/calendar; charset=utf-8",
        headers=headers,
    )


async def _validate_maps(db, household_id: int, map_ids: list[int]) -> None:
    if not map_ids:
        return
    placeholders = ",".join("?" for _ in map_ids)
    rows = await db.execute_fetchall(
        f"SELECT id FROM maps WHERE household_id = ? AND id IN ({placeholders})",
        (household_id, *map_ids),
    )
    if {int(row["id"]) for row in rows} != set(map_ids):
        raise HTTPException(
            status_code=422,
            detail={"code": "invalid_calendar_subscription_map"},
        )


@router.get("/subscription", response_model=CalendarSubscriptionStatus)
async def get_subscription_status(
    db=Depends(db_dep),
    account=Depends(get_current_account),
):
    rows = await db.execute_fetchall(
        """SELECT config_json, created_at
           FROM calendar_subscriptions
           WHERE account_id = ? AND household_id = ? AND revoked_at IS NULL""",
        (account["account_id"], account["household_id"]),
    )
    if not rows:
        return CalendarSubscriptionStatus(active=False)
    row = rows[0]
    raw_config = row["config_json"]
    config = json.loads(raw_config) if isinstance(raw_config, str) else raw_config
    return CalendarSubscriptionStatus(
        active=True,
        config=CalendarSubscriptionConfig.model_validate(config),
        created_at=row["created_at"],
    )


@router.patch("/subscription", response_model=CalendarSubscriptionStatus)
async def update_subscription_config(
    config: CalendarSubscriptionConfig,
    db=Depends(db_dep),
    account=Depends(require_editor),
):
    await _validate_maps(db, account["household_id"], config.map_ids)
    rows = await db.execute_fetchall(
        """SELECT id FROM calendar_subscriptions
           WHERE account_id = ? AND household_id = ? AND revoked_at IS NULL""",
        (account["account_id"], account["household_id"]),
    )
    if not rows:
        raise HTTPException(
            status_code=404,
            detail={"code": "calendar_subscription_not_found"},
        )
    await db.execute(
        """UPDATE calendar_subscriptions
           SET config_json = ?, updated_at = CURRENT_TIMESTAMP
           WHERE account_id = ? AND household_id = ? AND revoked_at IS NULL""",
        (
            config.model_dump_json(),
            account["account_id"],
            account["household_id"],
        ),
    )
    await db.commit()
    forget_account_feeds(account["account_id"])
    return await get_subscription_status(db=db, account=account)


@router.post(
    "/subscription",
    response_model=CalendarSubscriptionCreated,
    status_code=status.HTTP_201_CREATED,
)
async def create_or_regenerate_subscription(
    config: CalendarSubscriptionConfig,
    db=Depends(db_dep),
    account=Depends(require_editor),
):
    await _validate_maps(db, account["household_id"], config.map_ids)
    raw = secrets.token_urlsafe(32)
    await db.execute(
        """INSERT INTO calendar_subscriptions
           (account_id, household_id, token_hash, config_json, created_at, updated_at, revoked_at)
           VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, NULL)
           ON CONFLICT (account_id) DO UPDATE SET
             household_id = excluded.household_id,
             token_hash = excluded.token_hash,
             config_json = excluded.config_json,
             created_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP,
             revoked_at = NULL""",
        (
            account["account_id"],
            account["household_id"],
            _hash_token(raw),
            config.model_dump_json(),
        ),
    )
    await db.commit()
    forget_account_feeds(account["account_id"])
    url = _feed_url(raw)
    return CalendarSubscriptionCreated(
        feed_url=url,
        webcal_url=url.replace("https://", "webcal://", 1),
        config=config,
    )


@router.delete("/subscription", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_subscription(
    db=Depends(db_dep),
    account=Depends(require_editor),
):
    await db.execute(
        """UPDATE calendar_subscriptions
           SET revoked_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
           WHERE account_id = ? AND revoked_at IS NULL""",
        (account["account_id"],),
    )
    await db.commit()
    forget_account_feeds(account["account_id"])
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# HEAD is answered too: some calendar services probe a URL with HEAD before
# subscribing, and FastAPI does not derive HEAD from GET on its own.
@router.api_route("/feed/{token}.ics", methods=["GET", "HEAD"])
async def public_calendar_feed(
    token: str,
    request: Request,
    db=Depends(db_dep),
):
    token_hash = _hash_token(token)
    today = _amsterdam_today()
    # A hit is served without a single query, so a calendar app's poll does
    # not wake Neon (see services/calendar_feed_cache.py for the trade-off).
    cached = get_cached_feed(token_hash, today=today)
    if cached is not None:
        return _feed_response(cached, request)
    generation = cache_generation()
    rows = await db.execute_fetchall(
        """SELECT s.household_id, s.account_id, s.config_json, a.language
           FROM calendar_subscriptions s
           JOIN accounts a ON a.id = s.account_id AND a.household_id = s.household_id
           WHERE s.token_hash = ? AND s.revoked_at IS NULL""",
        (token_hash,),
    )
    if not rows:
        raise HTTPException(status_code=404, detail={"code": "calendar_feed_not_found"})
    row = rows[0]
    raw_config = row["config_json"]
    config = CalendarSubscriptionConfig.model_validate(
        json.loads(raw_config) if isinstance(raw_config, str) else raw_config
    )
    language = row.get("language") if isinstance(row, dict) else row["language"]
    language = language if language in ("nl", "en") else "nl"
    account = {
        "account_id": row["account_id"],
        "household_id": row["household_id"],
    }
    events = await _project_events(db, account, config)
    payload = serialize_calendar(
        events,
        language=language,
        privacy=config.privacy,
        generated_at=datetime.now(timezone.utc),
    )
    store_feed(
        token_hash,
        payload,
        account_id=int(row["account_id"]),
        household_id=int(row["household_id"]),
        today=today,
        generation=generation,
    )
    return _feed_response(payload, request)


def _feed_response(payload: bytes, request: Request) -> Response:
    return _calendar_response(
        payload,
        disposition="inline",
        cache_control="private, max-age=300",
        request=request,
    )


@router.post("/export.ics")
async def download_calendar_snapshot(
    config: CalendarSubscriptionConfig,
    db=Depends(db_dep),
    account=Depends(get_current_account),
):
    await _validate_maps(db, account["household_id"], config.map_ids)
    language_rows = await db.execute_fetchall(
        "SELECT language FROM accounts WHERE id = ?",
        (account["account_id"],),
    )
    language = language_rows[0].get("language") if language_rows else "nl"
    language = language if language in ("nl", "en") else "nl"
    account = {
        "account_id": account["account_id"],
        "household_id": account["household_id"],
    }
    events = await _project_events(db, account, config)
    payload = serialize_calendar(
        events,
        language=language,
        privacy=config.privacy,
        generated_at=datetime.now(timezone.utc),
    )
    return _calendar_response(
        payload,
        disposition='attachment; filename="floreren-care.ics"',
        cache_control="private, no-store",
    )
