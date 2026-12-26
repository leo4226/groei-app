"""The direct Outlook link, against a small stand-in for Microsoft.

What matters to the member: their Outlook shows exactly the care plan, a
finished task is gone, nothing appears twice whatever goes wrong on the way,
and nobody else can use or finish their sign-in.
"""
import asyncio
from contextlib import asynccontextmanager
from datetime import timedelta
import json
from urllib.parse import parse_qs, urlparse

import httpx
import pytest
import pytest_asyncio

from auth import create_token
from services import outlook_graph, outlook_sync
from services.local_time import local_today

TODAY = local_today()
CONFIG = {"environment": "all", "map_ids": [], "care_types": [], "include_context": False, "privacy": False}
URL = "/api/calendar/outlook"


class FakeOutlook:
    def __init__(self):
        self.calendars: dict[str, dict] = {}
        self.events: dict[str, dict] = {}
        self.calls: list[tuple[str, str]] = []
        self.token_requests: list[dict] = []
        self.token_error: str | None = None
        self.lose_answers = 0      # do the create, then drop the connection
        self.throttle = 0
        self.down = False
        self.down_for = 0
        self.reports_duplicates = True  # 409, or quietly answer with the old event
        self._next = 0

    def _id(self, kind):
        self._next += 1
        return f"{kind}{self._next}="

    def handle(self, request: httpx.Request) -> httpx.Response:
        url = request.url
        if url.host == "login.microsoftonline.com":
            fields = {k: v[0] for k, v in parse_qs(request.content.decode()).items()}
            self.token_requests.append(fields)
            if self.token_error:
                return httpx.Response(400, json={"error": self.token_error})
            return httpx.Response(200, json={
                "access_token": "access", "expires_in": 3600,
                "refresh_token": f"refresh-{len(self.token_requests)}",
            })
        assert request.headers["authorization"] == "Bearer access"
        self.calls.append((request.method, url.path))
        if self.down:
            return httpx.Response(503, json={"error": {"code": "down"}})
        if self.down_for:
            self.down_for -= 1
            return httpx.Response(503, json={"error": {"code": "down"}})
        if self.throttle:
            self.throttle -= 1
            return httpx.Response(429, headers={"Retry-After": "0"}, json={"error": {"code": "slow"}})
        parts = url.path.removeprefix("/v1.0/me/").split("/")
        body = json.loads(request.content) if request.content else None
        missing = httpx.Response(404, json={"error": {"code": "ErrorItemNotFound"}})

        if parts == ["calendars"]:
            if any(c["name"] == body["name"] for c in self.calendars.values()):
                return httpx.Response(409, json={"error": {"code": "ErrorFolderExists"}})
            made = {"id": self._id("cal"), "name": body["name"], "owner": {"address": "me@example.com"}}
            self.calendars[made["id"]] = made
            return httpx.Response(201, json=made)
        if parts[0] == "calendars" and parts[1] not in self.calendars:
            return missing
        if parts[0] == "calendars" and len(parts) == 2:
            if request.method == "GET":
                return httpx.Response(200, json=self.calendars[parts[1]])
            del self.calendars[parts[1]]
            self.events = {k: v for k, v in self.events.items() if v["calendar"] != parts[1]}
            return httpx.Response(204)
        if parts[0] == "calendars":
            if request.method == "GET":
                return httpx.Response(200, json={"value": list(self.events.values())})
            twin = next((e for e in self.events.values() if e["transactionId"] == body["transactionId"]), None)
            if twin and not self.reports_duplicates:
                return httpx.Response(201, json=twin)
            if twin:
                return httpx.Response(409, json={"error": {"code": "ErrorDuplicateTransactionId"}})
            made = {**body, "id": self._id("ev"), "calendar": parts[1]}
            self.events[made["id"]] = made
            if self.lose_answers:
                self.lose_answers -= 1
                raise httpx.ReadTimeout("lost", request=request)
            return httpx.Response(201, json=made)
        if parts[1] not in self.events:
            return missing
        if request.method == "PATCH":
            self.events[parts[1]].update(body)
            return httpx.Response(200, json=self.events[parts[1]])
        del self.events[parts[1]]
        return httpx.Response(204)

    def shown(self):
        return sorted((e["start"]["dateTime"][:10], e["subject"]) for e in self.events.values())


@pytest.fixture
def outlook(monkeypatch):
    fake = FakeOutlook()
    real = httpx.AsyncClient
    monkeypatch.setattr(
        outlook_graph.httpx, "AsyncClient",
        lambda **kwargs: real(transport=httpx.MockTransport(fake.handle), **kwargs),
    )
    monkeypatch.setenv("OUTLOOK_CLIENT_ID", "app")
    monkeypatch.setenv("OUTLOOK_CLIENT_SECRET", "secret")
    monkeypatch.setattr(outlook_graph, "MAX_WAIT_S", 0)
    outlook_sync._access.clear()
    yield fake
    outlook_sync._access.clear()


@pytest_asyncio.fixture(autouse=True)
async def garden(seeded_db, monkeypatch):
    @asynccontextmanager
    async def fake_get_db():
        yield seeded_db

    monkeypatch.setattr(outlook_sync, "get_db", fake_get_db)
    await seeded_db.execute(
        "CREATE TABLE IF NOT EXISTS care_log (id INTEGER PRIMARY KEY AUTOINCREMENT, plant_id INTEGER, "
        "care_type TEXT, done_by INTEGER, done_at TEXT, notes TEXT, skipped INTEGER DEFAULT 0)"
    )
    await seeded_db.execute("INSERT INTO users (name, household_id, account_id) VALUES ('Sam', 1, 1)")
    await seeded_db.execute("INSERT INTO maps (id, name, map_type, household_id) VALUES (1, 'Room', 'indoor', 1)")
    await seeded_db.execute("INSERT INTO plants (id, name, map_id, household_id, is_active) VALUES (1, 'Fern', 1, 1, 1)")
    await seeded_db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active, is_ephemeral) "
        "VALUES (1, 'water', 14, ?, 1, 0)", (TODAY.isoformat(),),
    )
    await seeded_db.commit()


async def _start(client, headers, config=CONFIG):
    resp = await client.post(f"{URL}/start", headers=headers, json=config)
    assert resp.status_code == 200, resp.text
    return {k: v[0] for k, v in parse_qs(urlparse(resp.json()["authorize_url"]).query).items()}


async def _connect(client, headers, config=CONFIG):
    asked = await _start(client, headers, config)
    resp = await client.post(f"{URL}/connect", headers=headers, json={"code": "c", "state": asked["state"]})
    assert resp.status_code == 200, resp.text
    assert await outlook_sync.sync_account(1)
    return resp.json()


def _days(*offsets):
    return [(TODAY + timedelta(days=n)).isoformat() for n in offsets]


@pytest.mark.asyncio
async def test_connecting_fills_a_calendar_of_its_own(client, seeded_db, auth_header, outlook):
    outlook.calendars["theirs"] = {"id": "theirs", "name": "Floreren"}

    status = await _connect(client, auth_header)

    assert status["connected"] and status["address"] == "me@example.com"
    assert [c["name"] for c in outlook.calendars.values()] == ["Floreren", "Floreren 2"]
    assert [day for day, _ in outlook.shown()] == _days(0, 14, 28, 42, 56)
    event = next(iter(outlook.events.values()))
    assert "Fern" in event["subject"]
    assert event["calendar"] != "theirs"
    assert (event["isAllDay"], event["showAs"], event["isReminderOn"]) == (True, "free", False)
    assert event["end"]["dateTime"] == f"{_days(1)[0]}T00:00:00"

    row = (await seeded_db.execute_fetchall("SELECT * FROM outlook_connections"))[0]
    assert "refresh" not in row["refresh_token_enc"]
    assert outlook_graph.decrypt_token(row["refresh_token_enc"]).startswith("refresh-")
    after = (await client.get(URL, headers=auth_header)).json()
    assert after["last_synced_at"] and after["error"] is None


@pytest.mark.asyncio
async def test_finished_care_leaves_and_nothing_else_is_sent(client, auth_header, outlook):
    await _connect(client, auth_header)
    outlook.calls.clear()
    assert await outlook_sync.sync_account(1)
    assert outlook.calls == []  # nothing changed, so Microsoft is not asked anything

    done = await client.post("/api/care/done", headers=auth_header,
                             json={"plant_id": 1, "care_type": "water", "user_id": 1})
    assert done.status_code == 200
    assert await outlook_sync.sync_account(1)

    assert [day for day, _ in outlook.shown()] == _days(14, 28, 42, 56)
    assert [method for method, _ in outlook.calls] == ["DELETE"]


@pytest.mark.asyncio
async def test_a_new_name_changes_the_same_events(client, seeded_db, auth_header, outlook):
    await _connect(client, auth_header)
    before = set(outlook.events)
    await seeded_db.execute("UPDATE plants SET name = 'Big fern' WHERE id = 1")

    assert await outlook_sync.sync_account(1)

    assert set(outlook.events) == before
    assert all("Big fern" in subject for _, subject in outlook.shown())


@pytest.mark.asyncio
async def test_lost_answers_and_throttling_never_double_an_event(client, auth_header, outlook):
    outlook.throttle, outlook.lose_answers = 0, 3
    await _connect(client, auth_header)
    assert [day for day, _ in outlook.shown()] == _days(0, 14, 28, 42, 56)


@pytest.mark.asyncio
async def test_an_outage_is_picked_up_where_it_stopped(client, seeded_db, auth_header, outlook):
    await _connect(client, auth_header)
    await seeded_db.execute("UPDATE plants SET name = 'Big fern' WHERE id = 1")
    outlook.down = True
    assert await outlook_sync.sync_account(1) is False
    status = (await client.get(URL, headers=auth_header)).json()
    assert status["error"] == "temporary" and not status["needs_reconnect"]

    outlook.down, outlook.throttle = False, 2
    assert await outlook_sync.sync_account(1)
    assert len(outlook.events) == 5
    assert all("Big fern" in subject for _, subject in outlook.shown())


@pytest.mark.asyncio
async def test_a_create_cut_off_halfway_is_found_again(client, seeded_db, auth_header, outlook):
    await _connect(client, auth_header)
    # The server stopped after sending: the event exists, our note says unsure.
    await seeded_db.execute("UPDATE outlook_events SET event_id = NULL, content_hash = ''")
    assert await outlook_sync.sync_account(1)
    assert len(outlook.events) == 5

    # Same, but by now the work is gone: the event must not stay behind.
    await seeded_db.execute("UPDATE outlook_events SET event_id = NULL")
    await seeded_db.execute("UPDATE plants SET is_active = 0")
    assert await outlook_sync.sync_account(1)
    assert outlook.events == {}
    assert await seeded_db.execute_fetchall("SELECT * FROM outlook_events") == []


@pytest.mark.asyncio
@pytest.mark.parametrize("says_so", [True, False])
async def test_a_recovered_event_gets_the_current_text(client, seeded_db, auth_header, outlook, says_so):
    """Names were hidden between the lost answer and the retry."""
    outlook.reports_duplicates = says_so
    await _connect(client, auth_header)
    await seeded_db.execute("UPDATE outlook_events SET event_id = NULL, content_hash = ''")
    await client.patch(URL, headers=auth_header, json={**CONFIG, "privacy": True})
    assert await outlook_sync.sync_account(1)
    assert len(outlook.events) == 5
    assert not any("Fern" in json.dumps(event) for event in outlook.events.values())


@pytest.mark.asyncio
async def test_reconnecting_during_a_hiccup_keeps_the_calendar(client, auth_header, outlook):
    await _connect(client, auth_header)
    asked = await _start(client, auth_header)
    outlook.down_for = outlook_graph.MAX_ATTEMPTS  # only the calendar lookup fails
    resp = await client.post(f"{URL}/connect", headers=auth_header, json={"code": "c", "state": asked["state"]})
    assert resp.status_code == 502
    assert len(outlook.calendars) == 1 and len(outlook.events) == 5

    await _connect(client, auth_header)
    assert len(outlook.calendars) == 1 and len(outlook.events) == 5


@pytest.mark.asyncio
async def test_removed_by_hand_in_outlook(client, seeded_db, auth_header, outlook):
    await _connect(client, auth_header)
    first = min(outlook.events, key=lambda key: outlook.events[key]["start"]["dateTime"])
    del outlook.events[first]
    assert await outlook_sync.sync_account(1)
    assert len(outlook.events) == 4  # their choice stands while the work is the same

    await seeded_db.execute("UPDATE plants SET name = 'Big fern' WHERE id = 1")
    assert await outlook_sync.sync_account(1)
    assert len(outlook.events) == 5

    # The whole calendar removed: stop and say so, do not put it back unasked.
    outlook.calendars.clear()
    outlook.events.clear()
    await seeded_db.execute("UPDATE plants SET name = 'Fern' WHERE id = 1")
    await outlook_sync.sync_account(1)
    status = (await client.get(URL, headers=auth_header)).json()
    assert (status["needs_reconnect"], status["error"]) == (True, "calendar_removed")
    assert outlook.calendars == {}

    await _connect(client, auth_header)
    assert len(outlook.events) == 5


@pytest.mark.asyncio
async def test_expired_sign_in_asks_for_a_new_one_and_keeps_the_calendar(client, seeded_db, auth_header, outlook):
    await _connect(client, auth_header)
    outlook_sync._access.clear()
    outlook.token_error = "invalid_grant"
    await seeded_db.execute("UPDATE plants SET name = 'Big fern' WHERE id = 1")
    await outlook_sync.sync_account(1)
    status = (await client.get(URL, headers=auth_header)).json()
    assert (status["needs_reconnect"], status["error"]) == (True, "sign_in_expired")

    outlook.token_error = None
    status = await _connect(client, auth_header)
    assert not status["needs_reconnect"]
    assert len(outlook.calendars) == 1 and len(outlook.events) == 5


@pytest.mark.asyncio
async def test_wrong_app_secret_is_not_blamed_on_the_member(client, seeded_db, auth_header, outlook):
    await _connect(client, auth_header)
    outlook_sync._access.clear()
    outlook.token_error = "invalid_client"
    await seeded_db.execute("UPDATE plants SET name = 'Big fern' WHERE id = 1")
    assert await outlook_sync.sync_account(1) is False
    assert not (await client.get(URL, headers=auth_header)).json()["needs_reconnect"]


@pytest.mark.asyncio
async def test_disconnect_removes_the_calendar_and_the_sign_in(client, seeded_db, auth_header, outlook):
    await _connect(client, auth_header)
    resp = await client.delete(URL, headers=auth_header)
    assert resp.json() == {"calendar_removed": True}
    assert outlook.calendars == {} and outlook.events == {}
    for table in ("outlook_connections", "outlook_events"):
        assert await seeded_db.execute_fetchall(f"SELECT * FROM {table}") == []

    await _connect(client, auth_header)
    outlook_sync._access.clear()
    outlook.token_error = "invalid_grant"
    resp = await client.delete(URL, headers=auth_header)
    assert resp.json() == {"calendar_removed": False}
    assert await seeded_db.execute_fetchall("SELECT * FROM outlook_connections") == []


@pytest.mark.asyncio
async def test_a_sign_in_can_only_be_finished_by_who_started_it(client, seeded_db, auth_header, outlook, monkeypatch):
    await seeded_db.execute(
        "INSERT INTO accounts (id, household_id, email, name, password_hash, role) "
        "VALUES (2, 1, 'b@example.com', 'B', 'x', 'editor')"
    )
    asked = await _start(client, auth_header)
    assert asked["scope"] == "offline_access Calendars.ReadWrite"
    assert asked["code_challenge_method"] == "S256"
    other = {"Authorization": f"Bearer {create_token(2, 1)}"}

    for headers, state in ((other, asked["state"]), (auth_header, "made-up")):
        resp = await client.post(f"{URL}/connect", headers=headers, json={"code": "c", "state": state})
        assert resp.status_code == 400
    monkeypatch.setattr(outlook_graph, "STATE_TTL_S", -1)
    resp = await client.post(f"{URL}/connect", headers=auth_header, json={"code": "c", "state": asked["state"]})
    assert resp.status_code == 400
    assert outlook.token_requests == []


@pytest.mark.asyncio
async def test_viewers_cannot_connect_but_can_disconnect(client, seeded_db, auth_header, outlook):
    await _connect(client, auth_header)
    await seeded_db.execute("UPDATE accounts SET role = 'viewer' WHERE id = 1")
    assert (await client.post(f"{URL}/start", headers=auth_header, json=CONFIG)).status_code == 403
    assert (await client.delete(URL, headers=auth_header)).status_code == 200


@pytest.mark.asyncio
async def test_new_choices_apply_and_unknown_maps_are_refused(client, auth_header, outlook):
    await _connect(client, auth_header)
    resp = await client.patch(URL, headers=auth_header, json={**CONFIG, "privacy": True})
    assert resp.status_code == 200
    assert await outlook_sync.sync_account(1)
    assert not any("Fern" in json.dumps(event) for event in outlook.events.values())
    assert (await client.patch(URL, headers=auth_header, json={**CONFIG, "map_ids": [9]})).status_code == 422


@pytest.mark.asyncio
async def test_not_offered_without_an_app_registration(client, auth_header):
    assert (await client.get(URL, headers=auth_header)).json()["available"] is False
    assert (await client.post(f"{URL}/start", headers=auth_header, json=CONFIG)).status_code == 404


@pytest.mark.asyncio
async def test_a_write_wakes_the_sync_once_and_a_failure_is_retried(client, auth_header, outlook, monkeypatch):
    """The scheduling, which pytest otherwise switches off."""
    ran, answers = [], [False, True]

    async def fake_sync(household_id):
        ran.append(household_id)
        return answers.pop(0)

    monkeypatch.setattr(outlook_sync, "_enabled", lambda: True)
    monkeypatch.setattr(outlook_sync, "sync_household", fake_sync)
    monkeypatch.setattr(outlook_sync, "RETRY_AFTER_S", (0,))
    monkeypatch.setattr(outlook_sync, "DELAY_S", 0.3)
    for _ in range(3):
        resp = await client.post("/api/care/done", headers=auth_header,
                                 json={"plant_id": 1, "care_type": "water", "user_id": 1})
        assert resp.status_code == 200
    while outlook_sync._tasks:
        await asyncio.gather(*list(outlook_sync._tasks))
    # Three quick writes share one sync; the failed one is tried again.
    assert ran == [1, 1]
