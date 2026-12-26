"""What ends up in the reader's own agenda, and that it stays true.

The weather sync behind the calendar has to stay inside one household, use
each garden's own forecast, and leave finished work finished. The feed has to
drop finished work at the next poll, not an hour later.
"""
from datetime import datetime, timedelta, timezone
from urllib.parse import urlparse
import json

import pytest
import pytest_asyncio
from icalendar import Calendar

from routers import calendar_subscription
from services import calendar_feed_cache
from services.calendar_ics import content_fingerprint, serialize_calendar
from services.local_time import local_today
from services.weather_task_service import sync_ephemeral_schedules

TODAY = local_today()
PROFILE = json.dumps({
    "frost_protect": {
        "active": True, "thresholds": {"bring_inside_below_c": 5, "min_temp_c": 0},
    },
})


@pytest.fixture(autouse=True)
def _empty_feed_cache():
    calendar_feed_cache.clear_feed_cache()
    yield
    calendar_feed_cache.clear_feed_cache()


@pytest_asyncio.fixture(autouse=True)
async def _profile(seeded_db):
    """Care is attributed to the account's own profile."""
    await seeded_db.execute(
        "CREATE TABLE IF NOT EXISTS care_log (id INTEGER PRIMARY KEY AUTOINCREMENT, plant_id INTEGER, "
        "care_type TEXT, done_by INTEGER, done_at TEXT, notes TEXT, skipped INTEGER DEFAULT 0)"
    )
    await seeded_db.execute("INSERT INTO users (name, household_id, account_id) VALUES ('Sam', 1, 1)")
    await seeded_db.commit()


def _days(low, high):
    return {"days": [
        {"date": (TODAY + timedelta(days=i)).isoformat(), "min": float(low), "max": float(high)}
        for i in range(7)
    ]}


def _weather(monkeypatch, answer):
    """`answer(location)` returns the forecast; the asked locations are kept."""
    asked = []

    async def fake(db=None, location=None):
        asked.append(location)
        return answer(location)

    monkeypatch.setattr("services.environment.get_temp_data", fake)
    return asked


async def _garden(db, plant_id, *, household_id=1, lat=None, lon=None, water_due=5):
    await db.execute(
        "INSERT INTO maps (id, name, map_type, household_id, lat, lon) VALUES (?, 'Garden', 'outdoor', ?, ?, ?)",
        (plant_id, household_id, lat, lon),
    )
    await db.execute(
        "INSERT INTO plants (id, name, map_id, household_id, is_active, care_profile) VALUES (?, 'Rose', ?, ?, 1, ?)",
        (plant_id, plant_id, household_id, PROFILE),
    )
    await db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active, is_ephemeral) "
        "VALUES (?, 'water', 7, ?, 1, 0)",
        (plant_id, (TODAY + timedelta(days=water_due)).isoformat()),
    )
    await db.commit()


async def _extras(db, care_type):
    return await db.execute_fetchall(
        "SELECT id, plant_id, next_due FROM care_schedules "
        "WHERE care_type = ? AND is_ephemeral = 1 AND is_active = 1 ORDER BY plant_id",
        (care_type,),
    )


@pytest.mark.asyncio
async def test_opening_a_calendar_only_syncs_that_household(client, seeded_db, auth_header, monkeypatch):
    await _garden(seeded_db, 1)
    await _garden(seeded_db, 2, household_id=2)
    _weather(monkeypatch, lambda _: _days(-3, 4))

    response = await client.get(
        "/api/calendar/events", headers=auth_header,
        params={"from": TODAY.isoformat(), "to": TODAY.isoformat()},
    )

    assert response.status_code == 200
    assert [row["plant_id"] for row in await _extras(seeded_db, "frost_protect")] == [1]
    await sync_ephemeral_schedules(seeded_db)  # the cron pass still covers everyone
    assert [row["plant_id"] for row in await _extras(seeded_db, "frost_protect")] == [1, 2]


@pytest.mark.asyncio
async def test_each_garden_follows_its_own_forecast(seeded_db, monkeypatch):
    await _garden(seeded_db, 1, lat=52.0, lon=5.0)
    await _garden(seeded_db, 2, lat=43.0, lon=3.0)
    asked = _weather(
        monkeypatch, lambda location: _days(-3, 4) if location == (52.0, 5.0) else _days(9, 33),
    )

    await sync_ephemeral_schedules(seeded_db, 1)

    assert set(asked) == {(52.0, 5.0), (43.0, 3.0)}
    assert [row["plant_id"] for row in await _extras(seeded_db, "frost_protect")] == [1]
    assert [row["plant_id"] for row in await _extras(seeded_db, "water")] == [2]


@pytest.mark.asyncio
async def test_missing_forecast_leaves_that_gardens_tasks_alone(seeded_db, monkeypatch):
    await _garden(seeded_db, 1, lat=52.0, lon=5.0)
    await _garden(seeded_db, 2, lat=43.0, lon=3.0)
    _weather(monkeypatch, lambda _: _days(-3, 4))
    await sync_ephemeral_schedules(seeded_db, 1)

    _weather(monkeypatch, lambda location: {"days": []} if location == (52.0, 5.0) else _days(9, 15))
    await sync_ephemeral_schedules(seeded_db, 1)

    assert [row["plant_id"] for row in await _extras(seeded_db, "frost_protect")] == [1]


@pytest.mark.asyncio
async def test_repeat_sync_writes_nothing(seeded_db, monkeypatch):
    await _garden(seeded_db, 1)
    _weather(monkeypatch, lambda _: _days(-3, 33))
    await sync_ephemeral_schedules(seeded_db, 1)
    assert await _extras(seeded_db, "frost_protect") and await _extras(seeded_db, "water")
    writes = []

    class Watching:
        async def execute_fetchall(self, sql, params=()):
            if not sql.lstrip().startswith("SELECT"):
                writes.append(sql)
            return await seeded_db.execute_fetchall(sql, params)

        async def execute(self, sql, params=()):
            writes.append(sql)
            return await seeded_db.execute(sql, params)

        async def commit(self):
            await seeded_db.commit()

    await sync_ephemeral_schedules(Watching(), 1)

    assert writes == []


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["done", "skip"])
@pytest.mark.parametrize("high", [4, 6])  # 6: the forecast shifts after the task was handled
async def test_handled_frost_task_does_not_come_back_today(
    client, seeded_db, auth_header, monkeypatch, action, high,
):
    await _garden(seeded_db, 1)
    _weather(monkeypatch, lambda _: _days(-3, 4))
    await sync_ephemeral_schedules(seeded_db, 1)

    response = await client.post(
        f"/api/care/{action}", headers=auth_header,
        json={"plant_id": 1, "care_type": "frost_protect", "user_id": 1},
    )
    assert response.status_code == 200
    _weather(monkeypatch, lambda _: _days(high - 8, high))
    await sync_ephemeral_schedules(seeded_db, 1)

    row = (await _extras(seeded_db, "frost_protect"))[0]
    assert str(row["next_due"]) == (TODAY + timedelta(days=1)).isoformat()


@pytest.mark.asyncio
async def test_finished_extra_watering_stays_finished_and_undo_spares_the_regular_one(
    client, seeded_db, auth_header, monkeypatch,
):
    await _garden(seeded_db, 1)
    _weather(monkeypatch, lambda _: _days(9, 33))
    await sync_ephemeral_schedules(seeded_db, 1)
    extra = (await _extras(seeded_db, "water"))[0]
    regular_due = (TODAY + timedelta(days=5)).isoformat()

    done = (await client.post(
        "/api/care/done", headers=auth_header,
        json={"plant_id": 1, "care_type": "water", "user_id": 1, "schedule_id": extra["id"]},
    )).json()
    await sync_ephemeral_schedules(seeded_db, 1)
    assert await _extras(seeded_db, "water") == []

    undo = await client.post("/api/care/undo", headers=auth_header, json={
        "care_log_id": done["care_log_id"],
        "previous_next_due": done["previous_next_due"],
        "previous_last_done": done["previous_last_done"],
        "previous_last_done_by": done["previous_last_done_by"],
    })
    assert undo.status_code == 200
    regular = (await seeded_db.execute_fetchall(
        "SELECT next_due FROM care_schedules WHERE plant_id = 1 AND is_ephemeral = 0"
    ))[0]
    assert str(regular["next_due"]) == regular_due
    await sync_ephemeral_schedules(seeded_db, 1)
    assert len(await _extras(seeded_db, "water")) == 1


# ── the feed ────────────────────────────────────────────────────────────────


async def _subscribe(client, auth_header, **config):
    created = await client.post(
        "/api/calendar/subscription", headers=auth_header, json={"privacy": False, **config},
    )
    return urlparse(created.json()["feed_url"]).path


def _starts(response):
    return [
        event.decoded("dtstart") for event in Calendar.from_ical(response.content).walk("VEVENT")
    ]


@pytest.mark.asyncio
async def test_finished_care_leaves_the_agenda_at_the_next_poll(client, seeded_db, auth_header):
    await _garden(seeded_db, 1, water_due=-3)
    path = await _subscribe(client, auth_header)
    before = await client.get(path)
    # Late work sits on today, and the next round counts from today.
    assert _starts(before)[:2] == [TODAY, TODAY + timedelta(days=7)]

    done = await client.post(
        "/api/care/done", headers=auth_header,
        json={"plant_id": 1, "care_type": "water", "user_id": 1},
    )
    after = await client.get(path)

    assert _starts(after)[0].isoformat() == done.json()["next_due"]
    assert after.headers["etag"] != before.headers["etag"]


@pytest.mark.asyncio
async def test_only_successful_writes_in_the_same_household_drop_a_feed(
    client, seeded_db, auth_header, monkeypatch,
):
    dropped = []
    monkeypatch.setattr("main.forget_household_feeds", dropped.append)

    await client.get("/api/calendar/subscription", headers=auth_header)
    await client.post("/api/care/done", headers=auth_header,
                      json={"plant_id": 999, "care_type": "water", "user_id": 1})
    await client.post("/api/care/done", headers={"Authorization": "Bearer nonsense"}, json={})
    assert dropped == []

    await _subscribe(client, auth_header)
    assert dropped == [1]


def test_feeds_are_dropped_per_household():
    generation = calendar_feed_cache.cache_generation()
    for household_id in (1, 2):
        calendar_feed_cache.store_feed(
            f"h{household_id}", b"ics", account_id=household_id, household_id=household_id,
            today=TODAY, generation=generation,
        )

    calendar_feed_cache.forget_household_feeds(1)

    assert calendar_feed_cache.get_cached_feed("h1", today=TODAY) is None
    assert calendar_feed_cache.get_cached_feed("h2", today=TODAY) == b"ics"


def test_rebuild_moves_the_timestamp_but_not_the_fingerprint():
    event = {"id": "a", "date": "2026-07-16", "type": "water", "plant_name": "Rose"}
    build = lambda minute, name="Rose": serialize_calendar(  # noqa: E731
        [{**event, "plant_name": name}], language="en",
        generated_at=datetime(2026, 7, 16, 9, minute, tzinfo=timezone.utc),
    )

    assert b"LAST-MODIFIED:20260716T090500Z" in build(5)
    assert build(0) != build(5)
    assert content_fingerprint(build(0)) == content_fingerprint(build(5))
    assert content_fingerprint(build(0)) != content_fingerprint(build(5, "Basil"))


def _routine(day, plant, reason):
    return {
        "id": f"{plant}:{day}", "date": day, "type": "water", "map_id": 1, "plant_name": plant,
        "reason_nl": reason, "reason_en": reason, "action_nl": reason, "action_en": reason,
    }


def test_a_plants_reason_is_not_spread_over_other_plants_or_later_rounds():
    today, later = TODAY.isoformat(), (TODAY + timedelta(days=7)).isoformat()
    single, = calendar_subscription._aggregate_external_events([_routine(today, "Rose", "3 days late")])
    mixed, = calendar_subscription._aggregate_external_events(
        [_routine(today, "Rose", "3 days late"), _routine(today, "Basil", "due today")])
    future, = calendar_subscription._aggregate_external_events([_routine(later, "Rose", "3 days late")])

    assert single["reason_en"] == "3 days late"
    assert mixed["reason_en"] is None and mixed["action_en"] is None
    assert future["reason_en"] is None


def test_seen_advisories_leave_the_feed_but_extra_watering_stays():
    config = calendar_subscription.CalendarSubscriptionConfig(include_context=True)
    seen = {"date": TODAY.isoformat(), "weather_triggered": True, "acknowledged_at": datetime(2026, 1, 1)}

    kept = calendar_subscription._filter_events(
        [{**seen, "id": "f", "type": "frost_protect"}, {**seen, "id": "w", "type": "water"}], config)

    assert [event["id"] for event in kept] == ["w"]
