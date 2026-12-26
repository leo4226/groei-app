"""One watering is one log entry, whatever the network or a double tap does."""
from datetime import timedelta

import pytest
import pytest_asyncio

from services import care_repeats
from services.local_time import local_today

DUE = local_today().isoformat()


@pytest_asyncio.fixture
async def care_db(seeded_db):
    care_repeats._recent.clear()
    await seeded_db.executescript(f"""
        CREATE TABLE care_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT, plant_id INTEGER, care_type TEXT,
            done_by INTEGER, done_at TEXT, notes TEXT, skipped BOOLEAN DEFAULT FALSE
        );
        INSERT INTO plants (id, name, household_id) VALUES (1, 'Monstera', 1);
        INSERT INTO users (id, name, household_id, account_id) VALUES (1, 'Test', 1, 1);
        INSERT INTO care_schedules (id, plant_id, care_type, interval_days, next_due, is_active, is_ephemeral)
        VALUES (1, 1, 'water', 1, '{DUE}', 1, 1), (2, 1, 'water', 7, '{DUE}', 1, 0);
    """)
    await seeded_db.commit()
    yield seeded_db
    care_repeats._recent.clear()


async def _send(client, auth_header, action="done", **extra):
    return await client.post(
        f"/api/care/{action}", headers=auth_header,
        json={"plant_id": 1, "care_type": "water", **extra},
    )


async def _logs(db):
    return (await db.execute_fetchall("SELECT COUNT(*) AS n FROM care_log"))[0]["n"]


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["done", "skip"])
async def test_a_resent_action_gets_the_first_answer(client, care_db, auth_header, action):
    first = await _send(client, auth_header, action)
    second = await _send(client, auth_header, action)

    assert first.status_code == second.status_code == 200
    # Including what undo needs: not the state the first request left behind.
    assert second.json() == first.json()
    assert await _logs(care_db) == 1


class _AdapterLikeDb:
    """Production's DbAdapter returns itself as the cursor, so every statement
    overwrites `lastrowid`. SQLite cursors each keep their own."""

    def __init__(self, db):
        self._db, self.lastrowid = db, None

    def __getattr__(self, name):
        return getattr(self._db, name)

    async def execute(self, sql, params=()):
        cursor = await self._db.execute(sql, params)
        self.lastrowid = cursor.lastrowid if sql.lstrip().startswith("INSERT") else None
        self.fetchone = cursor.fetchone
        return self


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["done", "skip"])
async def test_a_resent_action_is_recognised_with_productions_cursor(care_db, action):
    from models import CareAction
    from routers import care

    send = {"done": care.mark_care_done, "skip": care.skip_care}[action]
    account = {"account_id": 1, "household_id": 1}
    for _ in range(2):
        await send(CareAction(plant_id=1, care_type="water"), db=_AdapterLikeDb(care_db), account=account)

    assert await _logs(care_db) == 1


@pytest.mark.asyncio
async def test_care_after_an_undo_or_a_minute_later_is_new(client, care_db, auth_header, monkeypatch):
    first = (await _send(client, auth_header)).json()
    await client.post("/api/care/undo", headers=auth_header, json={
        "care_log_id": first["care_log_id"], "previous_next_due": first["previous_next_due"],
        "previous_last_done": None, "previous_last_done_by": None,
    })
    assert await _logs(care_db) == 0
    await _send(client, auth_header)
    assert await _logs(care_db) == 1

    monkeypatch.setattr(care_repeats, "REPEAT_WINDOW_S", -1)
    await _send(client, auth_header)
    assert await _logs(care_db) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["done", "skip"])
async def test_the_regular_schedule_is_meant_unless_the_extra_one_is_named(
    client, care_db, auth_header, action,
):
    regular = await _send(client, auth_header, action)
    extra = await _send(client, auth_header, action, schedule_id=1)

    assert regular.json()["next_due"] == (local_today() + timedelta(days=7)).isoformat()
    assert extra.json()["next_due"] == (local_today() + timedelta(days=1)).isoformat()


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["done", "skip"])
async def test_a_refused_action_leaves_no_log_entry(client, care_db, auth_header, monkeypatch, action):
    monkeypatch.setattr("routers.care.schedule_interval_days", lambda *_: None)

    assert (await _send(client, auth_header, action)).status_code == 422
    assert await _logs(care_db) == 0


@pytest.mark.asyncio
async def test_a_skip_can_be_taken_back(client, care_db, auth_header):
    skipped = (await _send(client, auth_header, "skip", schedule_id=2)).json()
    assert skipped["next_due"] != DUE

    response = await client.post("/api/care/undo", headers=auth_header, json={
        key: skipped[key] for key in (
            "care_log_id", "previous_next_due", "previous_last_done", "previous_last_done_by",
        )
    })

    assert response.status_code == 200, response.text
    rows = await care_db.execute_fetchall("SELECT id, next_due FROM care_schedules ORDER BY id")
    assert [row["next_due"] for row in rows] == [DUE, DUE]
    assert await _logs(care_db) == 0


@pytest.mark.asyncio
async def test_skipping_an_extra_weather_task_offers_no_undo(client, care_db, auth_header):
    """Undo would move the regular schedule instead."""
    skipped = (await _send(client, auth_header, "skip", schedule_id=1)).json()
    assert "care_log_id" not in skipped
