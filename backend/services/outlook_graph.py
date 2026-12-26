"""Microsoft sign-in and the few Microsoft Graph calls the Outlook link needs.

No database and no knowledge of care here; see services/outlook_sync.py.

Configured with OUTLOOK_CLIENT_ID and OUTLOOK_CLIENT_SECRET (an app registration
in Microsoft Entra for "any Entra ID tenant + personal Microsoft accounts").
Without them the feature is off and the UI does not offer it.
"""
from __future__ import annotations

import asyncio
import base64
from datetime import datetime, timedelta
import hashlib
import json
import logging
import os
from urllib.parse import quote, urlencode

from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
import httpx

from auth import SECRET

logger = logging.getLogger(__name__)

AUTHORITY = "https://login.microsoftonline.com/common/oauth2/v2.0"
GRAPH = "https://graph.microsoft.com/v1.0"
# Only the calendar. No profile, mail or contacts.
SCOPE = "offline_access Calendars.ReadWrite"
STATE_TTL_S = 900
TIMEOUT_S = 20
MAX_ATTEMPTS = 4
MAX_WAIT_S = 30


class OutlookError(Exception):
    """A call failed in a way that may pass by itself; try again later."""


class OutlookSignInExpired(OutlookError):
    """Microsoft no longer accepts the stored sign-in; the member must redo it."""


class OutlookNotFound(OutlookError):
    """The calendar or event no longer exists in Outlook."""


class OutlookRefused(OutlookError):
    """Outlook will not do this, now or later (not an outage)."""


class OutlookConflict(OutlookError):
    """Outlook already has this (calendar name, or an earlier identical create)."""


def client_id() -> str:
    return os.environ.get("OUTLOOK_CLIENT_ID", "")


def is_configured() -> bool:
    return bool(client_id() and os.environ.get("OUTLOOK_CLIENT_SECRET"))


def redirect_uri() -> str:
    return os.environ.get("OUTLOOK_REDIRECT_URI", "https://floreren.app/outlook-connected")


# ── encryption ───────────────────────────────────────────────────────────────


def _fernet(purpose: str) -> Fernet:
    """A key of its own per purpose, so a sign-in state can never be mistaken
    for a stored token or a login token. A new JWT_SECRET means reconnecting."""
    key = HKDF(
        algorithm=SHA256(), length=32, salt=None, info=f"floreren-outlook-{purpose}".encode(),
    ).derive(SECRET.encode())
    return Fernet(base64.urlsafe_b64encode(key))


def encrypt_token(raw: str) -> str:
    return _fernet("token").encrypt(raw.encode()).decode()


def decrypt_token(stored: str) -> str:
    try:
        return _fernet("token").decrypt(stored.encode()).decode()
    except InvalidToken as exc:
        raise OutlookSignInExpired("stored token cannot be decrypted") from exc


# ── sign-in ──────────────────────────────────────────────────────────────────


def _code_verifier(state: str) -> str:
    """PKCE verifier for this sign-in, derived so nothing has to be stored."""
    digest = hashlib.sha256(f"outlook-pkce|{SECRET}|{state}".encode()).digest()
    return base64.urlsafe_b64encode(digest).decode().rstrip("=")


def start_sign_in(account_id: int, config: dict) -> str:
    """The Microsoft page to send the member to."""
    state = _fernet("state").encrypt(
        json.dumps({"account_id": account_id, "config": config}).encode()
    ).decode()
    challenge = base64.urlsafe_b64encode(
        hashlib.sha256(_code_verifier(state).encode()).digest()
    ).decode().rstrip("=")
    return f"{AUTHORITY}/authorize?" + urlencode({
        "client_id": client_id(),
        "response_type": "code",
        "redirect_uri": redirect_uri(),
        "response_mode": "query",
        "scope": SCOPE,
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "prompt": "select_account",
    })


def read_state(state: str, account_id: int) -> dict | None:
    """The settings chosen at the start, or None when the state is forged,
    expired, or was started by someone else (their link must not end up
    connecting this member's Outlook, or the other way round)."""
    try:
        payload = json.loads(_fernet("state").decrypt(state.encode(), ttl=STATE_TTL_S))
    except (InvalidToken, ValueError):
        return None
    return payload["config"] if payload["account_id"] == account_id else None


async def _token_request(fields: dict) -> dict:
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT_S) as client:
            resp = await client.post(f"{AUTHORITY}/token", data={
                "client_id": client_id(),
                "client_secret": os.environ.get("OUTLOOK_CLIENT_SECRET", ""),
                "scope": SCOPE,
                **fields,
            })
        body = resp.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise OutlookError(f"sign-in service unreachable: {type(exc).__name__}") from exc
    if resp.status_code == 200 and body.get("access_token"):
        return body
    code = str(body.get("error") or resp.status_code)
    if code in ("invalid_grant", "interaction_required", "consent_required", "login_required"):
        raise OutlookSignInExpired(code)
    if code in ("invalid_client", "unauthorized_client"):
        # Not the member's doing: the app's own secret is wrong or has expired.
        logger.error("Outlook app registration refused (%s): check OUTLOOK_CLIENT_SECRET", code)
    raise OutlookError(f"token request failed: {code}")


async def exchange_code(code: str, state: str) -> dict:
    return await _token_request({
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": redirect_uri(),
        "code_verifier": _code_verifier(state),
    })


async def refresh(refresh_token: str) -> dict:
    return await _token_request({"grant_type": "refresh_token", "refresh_token": refresh_token})


# ── Graph ────────────────────────────────────────────────────────────────────


class GraphClient:
    """Calls for one member. Use as an async context manager."""

    def __init__(self, access_token: str):
        self._client = httpx.AsyncClient(
            timeout=TIMEOUT_S, headers={"Authorization": f"Bearer {access_token}"},
        )

    async def __aenter__(self) -> "GraphClient":
        return self

    async def __aexit__(self, *_exc) -> None:
        await self._client.aclose()

    async def _call(self, method: str, path: str, *, body=None, params=None, resend=True) -> dict:
        """`resend=False` for a call that could take effect twice."""
        for attempt in range(MAX_ATTEMPTS):
            last = attempt == MAX_ATTEMPTS - 1
            wait = 2.0 ** attempt
            try:
                resp = await self._client.request(method, GRAPH + path, json=body, params=params)
            except httpx.HTTPError as exc:
                if last or not resend:
                    raise OutlookError(f"{method} failed: {type(exc).__name__}") from exc
                await asyncio.sleep(min(wait, MAX_WAIT_S))
                continue
            status = resp.status_code
            # A 429 was not carried out, so sending it again is always safe.
            if (status == 429 or (status >= 500 and resend)) and not last:
                try:
                    wait = float(resp.headers.get("Retry-After", wait))
                except ValueError:
                    pass
                await asyncio.sleep(min(wait, MAX_WAIT_S))
                continue
            break
        if status < 300:
            return resp.json() if resp.content else {}
        try:
            code = resp.json()["error"]["code"]
        except (ValueError, KeyError, TypeError):
            code = "unknown"
        message = f"{method} {status} {code}"
        if status == 404:
            raise OutlookNotFound(message)
        if status == 409 or code == "ErrorFolderExists":
            raise OutlookConflict(message)
        if status in (401, 403):
            raise OutlookSignInExpired(message)
        if 400 <= status < 500 and status != 429:
            raise OutlookRefused(message)
        raise OutlookError(message)

    async def create_calendar(self, name: str) -> dict:
        """A calendar of our own, so no appointment of theirs is ever touched."""
        for suffix in ("", " 2", " 3", " 4", " 5"):
            try:
                return await self._call(
                    "POST", "/me/calendars", body={"name": name + suffix}, resend=False,
                )
            except OutlookConflict:
                continue
        raise OutlookError("no free calendar name")

    async def get_calendar(self, calendar_id: str) -> dict:
        return await self._call("GET", f"/me/calendars/{quote(calendar_id, safe='')}")

    async def delete_calendar(self, calendar_id: str) -> None:
        await self._call("DELETE", f"/me/calendars/{quote(calendar_id, safe='')}")

    async def create_event(self, calendar_id: str, body: dict, transaction_id: str) -> str:
        """Create, or find, the event for this transaction id. Outlook refuses
        a second create with the same id, which is what makes a create whose
        answer got lost safe to send again."""
        path = f"/me/calendars/{quote(calendar_id, safe='')}/events"
        try:
            created = await self._call(
                "POST", path, body={**body, "transactionId": transaction_id},
            )
            return created["id"]
        except OutlookConflict:
            start = body["start"]["dateTime"]
            found = await self._call("GET", path, params={
                # A day either side: the filter compares in UTC.
                "$filter": f"start/dateTime ge '{_shift(start, -1)}' and start/dateTime le '{_shift(start, 1)}'",
                "$select": "id,transactionId",
                "$top": "200",
            })
            for event in found.get("value", []):
                if event.get("transactionId") == transaction_id:
                    return event["id"]
            raise

    async def update_event(self, event_id: str, body: dict) -> None:
        await self._call("PATCH", f"/me/events/{quote(event_id, safe='')}", body=body)

    async def delete_event(self, event_id: str) -> None:
        try:
            await self._call("DELETE", f"/me/events/{quote(event_id, safe='')}")
        except OutlookNotFound:
            pass  # already gone, which is what we wanted


def _shift(moment: str, days: int) -> str:
    return (datetime.fromisoformat(moment) + timedelta(days=days)).isoformat()
