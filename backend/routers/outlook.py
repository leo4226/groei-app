"""Direct Outlook link: sign in with Microsoft once, then care events appear in
Outlook within seconds. The syncing itself is in services/outlook_sync.py.

    GET    /api/calendar/outlook          is it available, connected, up to date?
    POST   /api/calendar/outlook/start    the Microsoft page to go to
    POST   /api/calendar/outlook/connect  finish, with what Microsoft sent back
    PATCH  /api/calendar/outlook          change what is shown
    DELETE /api/calendar/outlook          disconnect and remove the calendar

Microsoft returns the member to the app (/outlook-connected), not to this API.
The app then calls `connect` while signed in, so a sign-in can only ever be
finished by the account that started it.
"""
from __future__ import annotations

from datetime import datetime
import logging

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from auth import get_current_account, require_editor
from database import db_dep
from routers.calendar_subscription import CalendarSubscriptionConfig, _validate_maps
from services import outlook_graph as graph
from services import outlook_sync
from services.outlook_graph import OutlookError

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/calendar/outlook", tags=["calendar-outlook"])


class OutlookStatus(BaseModel):
    available: bool
    connected: bool = False
    needs_reconnect: bool = False
    # sign_in_expired | calendar_removed | temporary
    error: str | None = None
    address: str | None = None
    last_synced_at: datetime | None = None
    config: CalendarSubscriptionConfig | None = None


class OutlookStart(BaseModel):
    authorize_url: str


class OutlookConnect(BaseModel):
    code: str = Field(min_length=1, max_length=4096)
    state: str = Field(min_length=1, max_length=8192)


class OutlookDisconnected(BaseModel):
    calendar_removed: bool


def _require_configured() -> None:
    if not graph.is_configured():
        raise HTTPException(status_code=404, detail={"code": "outlook_not_available"})


@router.get("", response_model=OutlookStatus)
async def outlook_status(db=Depends(db_dep), account=Depends(get_current_account)):
    rows = await db.execute_fetchall(
        """SELECT status, last_error, outlook_address, last_synced_at, config_json
           FROM outlook_connections WHERE account_id = ?""",
        (account["account_id"],),
    )
    if not rows:
        return OutlookStatus(available=graph.is_configured())
    row = rows[0]
    return OutlookStatus(
        available=graph.is_configured(),
        connected=True,
        needs_reconnect=row["status"] == "reconnect",
        error=row["last_error"],
        address=row["outlook_address"],
        last_synced_at=row["last_synced_at"],
        config=CalendarSubscriptionConfig.model_validate_json(row["config_json"]),
    )


@router.post("/start", response_model=OutlookStart)
async def start_outlook(
    config: CalendarSubscriptionConfig,
    db=Depends(db_dep),
    # Same rule as the feed link: sending household data elsewhere is for editors.
    account=Depends(require_editor),
):
    _require_configured()
    await _validate_maps(db, account["household_id"], config.map_ids)
    return OutlookStart(
        authorize_url=graph.start_sign_in(account["account_id"], config.model_dump()),
    )


@router.post("/connect", response_model=OutlookStatus)
async def connect_outlook(
    body: OutlookConnect, db=Depends(db_dep), account=Depends(require_editor),
):
    _require_configured()
    config = graph.read_state(body.state, account["account_id"])
    if config is None:
        raise HTTPException(status_code=400, detail={"code": "outlook_sign_in_invalid"})
    try:
        tokens = await graph.exchange_code(body.code, body.state)
        if not tokens.get("refresh_token"):
            raise OutlookError("no refresh token granted")
        await outlook_sync.connect(
            account["account_id"], account["household_id"], tokens,
            CalendarSubscriptionConfig.model_validate(config).model_dump_json(),
        )
    except OutlookError as exc:
        logger.warning("Outlook connect failed for account %s: %s", account["account_id"], exc)
        raise HTTPException(status_code=502, detail={"code": "outlook_connect_failed"})
    outlook_sync.household_changed(account["household_id"], delay=0)
    return await outlook_status(db=db, account=account)


@router.patch("", response_model=OutlookStatus)
async def update_outlook(
    config: CalendarSubscriptionConfig, db=Depends(db_dep), account=Depends(require_editor),
):
    await _validate_maps(db, account["household_id"], config.map_ids)
    await db.execute(
        "UPDATE outlook_connections SET config_json = ? WHERE account_id = ?",
        (config.model_dump_json(), account["account_id"]),
    )
    await db.commit()
    status = await outlook_status(db=db, account=account)
    if not status.connected:
        raise HTTPException(status_code=404, detail={"code": "outlook_not_connected"})
    outlook_sync.household_changed(account["household_id"], delay=0)
    return status


@router.delete("", response_model=OutlookDisconnected)
async def disconnect_outlook(account=Depends(get_current_account)):
    # Not editor-only: whoever became a viewer must still be able to unlink
    # their own Outlook.
    return OutlookDisconnected(calendar_removed=await outlook_sync.disconnect(
        account["account_id"], account["household_id"],
    ))
