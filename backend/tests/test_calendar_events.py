"""Tests for GET /api/calendar/events.

Each test seeds a different plant + schedule combination to verify in-range
(with recurring-occurrence expansion), overdue, inactive, and out-of-range
behaviour. Dates are computed relative to today — the endpoint expands
recurring schedules into virtual occurrences within the requested range.

Fixtures (`seeded_db`, `auth_header`, `client`) live in `conftest.py`.
"""
from datetime import date, timedelta

import pytest


@pytest.mark.asyncio
async def test_calendar_events_returns_schedules_in_range(client, seeded_db, auth_header):
    """A recurring schedule expands into one event per occurrence in range."""
    db = seeded_db
    cur = await db.execute(
        "INSERT INTO plants (name, household_id) VALUES ('Test', 1)"
    )
    plant_id = cur.lastrowid
    today = date.today()
    next_due = today + timedelta(days=1)
    await db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) "
        "VALUES (?, 'water', 7, ?, 1)",
        (plant_id, next_due.isoformat()),
    )
    await db.commit()

    r = await client.get(
        "/api/calendar/events",
        params={"from": today.isoformat(), "to": (today + timedelta(days=13)).isoformat()},
        headers=auth_header,
    )
    assert r.status_code == 200
    events = r.json()
    waters = [e for e in events if e["type"] == "water" and e["plant_id"] == plant_id]
    # 14-day window, 7-day interval starting tomorrow → occurrences at +1 and +8
    assert [e["date"] for e in waters] == [
        next_due.isoformat(),
        (next_due + timedelta(days=7)).isoformat(),
    ]
    assert waters[0]["plant_name"] == "Test"
    assert waters[0]["overdue"] is False


@pytest.mark.asyncio
async def test_calendar_events_marks_overdue(client, seeded_db, auth_header):
    """A schedule occurrence before today is marked overdue=True."""
    db = seeded_db
    cur = await db.execute(
        "INSERT INTO plants (name, household_id) VALUES ('Late', 1)"
    )
    plant_id = cur.lastrowid
    today = date.today()
    next_due = today - timedelta(days=5)
    await db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) "
        "VALUES (?, 'water', 7, ?, 1)",
        (plant_id, next_due.isoformat()),
    )
    await db.commit()

    # Range ends yesterday so only the missed occurrence falls inside it
    r = await client.get(
        "/api/calendar/events",
        params={
            "from": (today - timedelta(days=10)).isoformat(),
            "to": (today - timedelta(days=1)).isoformat(),
        },
        headers=auth_header,
    )
    assert r.status_code == 200
    waters = [e for e in r.json() if e["plant_id"] == plant_id]
    assert len(waters) == 1
    assert waters[0]["date"] == next_due.isoformat()
    assert waters[0]["overdue"] is True


@pytest.mark.asyncio
async def test_calendar_events_excludes_inactive(client, seeded_db, auth_header):
    """Inactive schedules don't appear."""
    db = seeded_db
    cur = await db.execute(
        "INSERT INTO plants (name, household_id) VALUES ('Off', 1)"
    )
    plant_id = cur.lastrowid
    await db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) "
        "VALUES (?, 'water', 7, '2026-05-10', 0)",
        (plant_id,),
    )
    await db.commit()

    r = await client.get(
        "/api/calendar/events",
        params={"from": "2026-05-01", "to": "2026-05-31"},
        headers=auth_header,
    )
    assert r.status_code == 200
    assert all(e["plant_id"] != plant_id for e in r.json())


@pytest.mark.asyncio
async def test_calendar_events_excludes_schedules_for_archived_plants(client, seeded_db, auth_header):
    """Archiving a plant hides its care work without deleting schedule history."""
    db = seeded_db
    cur = await db.execute(
        "INSERT INTO plants (name, household_id, is_active) VALUES ('Archived', 1, 0)"
    )
    plant_id = cur.lastrowid
    today = date.today()
    await db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) "
        "VALUES (?, 'water', 7, ?, 1)",
        (plant_id, today.isoformat()),
    )
    await db.commit()

    response = await client.get(
        "/api/calendar/events",
        params={"from": today.isoformat(), "to": today.isoformat()},
        headers=auth_header,
    )

    assert response.status_code == 200
    assert all(event["plant_id"] != plant_id for event in response.json())


@pytest.mark.asyncio
async def test_calendar_events_filters_by_range(client, seeded_db, auth_header):
    """A schedule with next_due outside the requested range is excluded."""
    db = seeded_db
    cur = await db.execute(
        "INSERT INTO plants (name, household_id) VALUES ('Far', 1)"
    )
    plant_id = cur.lastrowid
    await db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) "
        "VALUES (?, 'water', 7, '2026-08-15', 1)",
        (plant_id,),
    )
    await db.commit()

    r = await client.get(
        "/api/calendar/events",
        params={"from": "2026-05-01", "to": "2026-05-31"},
        headers=auth_header,
    )
    assert r.status_code == 200
    assert all(e["plant_id"] != plant_id for e in r.json())


@pytest.mark.asyncio
async def test_calendar_events_excludes_photo_reminders_from_care_calendar(client, seeded_db, auth_header):
    db = seeded_db
    cur = await db.execute(
        "INSERT INTO plants (name, household_id) VALUES ('Photo Plant', 1)"
    )
    plant_id = cur.lastrowid
    today = date.today()
    await db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) "
        "VALUES (?, 'photo', 30, ?, 1)",
        (plant_id, today.isoformat()),
    )
    await db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) "
        "VALUES (?, 'water', 7, ?, 1)",
        (plant_id, today.isoformat()),
    )
    await db.commit()

    r = await client.get(
        "/api/calendar/events",
        params={"from": today.isoformat(), "to": today.isoformat()},
        headers=auth_header,
    )

    assert r.status_code == 200
    assert {event["type"] for event in r.json() if event["plant_id"] == plant_id} == {"water"}


@pytest.mark.asyncio
async def test_calendar_events_enriches_schedule_warning_from_due_schedule(client, seeded_db, auth_header):
    db = seeded_db
    today = date.today()
    next_due = today - timedelta(days=3)
    cur = await db.execute(
        "INSERT INTO plants (name, household_id, care_profile) VALUES (?, 1, ?)",
        ('Warning Plant', '{"water":{"active":true}}'),
    )
    plant_id = cur.lastrowid
    await db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) "
        "VALUES (?, 'water', 7, ?, 1)",
        (plant_id, next_due.isoformat()),
    )
    await db.commit()

    r = await client.get(
        "/api/calendar/events",
        params={"from": next_due.isoformat(), "to": next_due.isoformat()},
        headers=auth_header,
    )

    assert r.status_code == 200
    event = next(e for e in r.json() if e["plant_id"] == plant_id and e["type"] == "water")
    assert event["overdue"] is True
    assert event["severity"] == "urgent"
    assert event["icon"] == "💧"


@pytest.mark.asyncio
async def test_calendar_events_clamps_overdue_into_forward_window(client, seeded_db, auth_header):
    """Overdue schedule with zero natural occurrences in a forward-looking
    [today, …] window gets a clamped occurrence at from_dt with overdue=True.
    (Audit F7, #439 — Option A)."""
    db = seeded_db
    cur = await db.execute(
        "INSERT INTO plants (name, household_id) VALUES ('ClampTest', 1)"
    )
    plant_id = cur.lastrowid
    today = date.today()
    # 5 days overdue, 7-day interval — next projected occurrence at today+2
    next_due = today - timedelta(days=5)
    await db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) "
        "VALUES (?, 'water', 7, ?, 1)",
        (plant_id, next_due.isoformat()),
    )
    await db.commit()

    # Window [today, today+1]: next natural occurrence (today+2) is outside
    r = await client.get(
        "/api/calendar/events",
        params={
            "from": today.isoformat(),
            "to": (today + timedelta(days=1)).isoformat(),
        },
        headers=auth_header,
    )
    assert r.status_code == 200
    waters = [e for e in r.json() if e["plant_id"] == plant_id]
    assert len(waters) == 1, "overdue schedule should be clamped into forward window"
    assert waters[0]["date"] == today.isoformat()
    assert waters[0]["overdue"] is True


@pytest.mark.asyncio
async def test_calendar_events_no_clamp_when_natural_occurrence_in_window(client, seeded_db, auth_header):
    """When an overdue schedule's natural occurrence already falls in the window,
    the clamp does NOT fire — no duplicate/phantom occurrence."""
    db = seeded_db
    cur = await db.execute(
        "INSERT INTO plants (name, household_id) VALUES ('NoClamp', 1)"
    )
    plant_id = cur.lastrowid
    today = date.today()
    # 5 days overdue, 7-day interval — next projected at today+2
    next_due = today - timedelta(days=5)
    await db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) "
        "VALUES (?, 'water', 7, ?, 1)",
        (plant_id, next_due.isoformat()),
    )
    await db.commit()

    # Window [today, today+5]: includes natural occurrence at today+2
    r = await client.get(
        "/api/calendar/events",
        params={
            "from": today.isoformat(),
            "to": (today + timedelta(days=5)).isoformat(),
        },
        headers=auth_header,
    )
    assert r.status_code == 200
    waters = [e for e in r.json() if e["plant_id"] == plant_id]
    assert len(waters) == 1, "should have exactly one natural occurrence, no clamp"
    assert waters[0]["date"] == (today + timedelta(days=2)).isoformat()


@pytest.mark.asyncio
async def test_calendar_events_can_pin_overdue_before_natural_occurrence(client, seeded_db, auth_header):
    """Work Agenda can request the real outstanding job without changing Month."""
    db = seeded_db
    cur = await db.execute(
        "INSERT INTO plants (name, household_id) VALUES ('PinnedOverdue', 1)"
    )
    plant_id = cur.lastrowid
    today = date.today()
    next_due = today - timedelta(days=5)
    await db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) "
        "VALUES (?, 'water', 7, ?, 1)",
        (plant_id, next_due.isoformat()),
    )
    await db.commit()

    response = await client.get(
        "/api/calendar/events",
        params={
            "from": today.isoformat(),
            "to": (today + timedelta(days=8)).isoformat(),
            "pin_overdue": "true",
        },
        headers=auth_header,
    )

    assert response.status_code == 200
    waters = [event for event in response.json() if event["plant_id"] == plant_id]
    # The next round counts from today, not from the date that was missed.
    assert [event["date"] for event in waters] == [
        today.isoformat(),
        (today + timedelta(days=7)).isoformat(),
    ]
    assert [event["overdue"] for event in waters] == [True, False]


@pytest.mark.asyncio
async def test_calendar_groups_outdoor_care_without_hiding_indoor_events(client, seeded_db, auth_header):
    db = seeded_db
    due = date.today()
    await db.executescript("""
        INSERT INTO maps (id, name, map_type, household_id) VALUES
          (1, 'Garden', 'outdoor', 1), (2, 'House', 'indoor', 1);
        INSERT INTO plants (id, name, household_id, map_id, is_active) VALUES
          (101, 'Rose', 1, 1, 1), (102, 'Basil', 1, 1, 1), (103, 'Monstera', 1, 2, 1);
    """)
    for plant_id in (101, 102, 103):
        await db.execute(
            "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) VALUES (?, 'water', 7, ?, 1)",
            (plant_id, due),
        )
    await db.commit()

    response = await client.get(
        "/api/calendar/events",
        params={"from": due.isoformat(), "to": due.isoformat(), "group_outdoor": "true"},
        headers=auth_header,
    )
    assert response.status_code == 200
    events = response.json()
    grouped = next(event for event in events if event["grouped"] and event["type"] == "water")
    assert grouped["group_count"] == 2
    assert len(grouped["group_member_schedule_ids"]) == 2
    assert {
        (member["plant_id"], member["plant_name"])
        for member in grouped["group_members"]
    } == {(101, "Rose"), (102, "Basil")}
    assert {
        member["schedule_id"] for member in grouped["group_members"]
    } == set(grouped["group_member_schedule_ids"])
    assert any(event["plant_id"] == 103 and event["type"] == "water" for event in events)


@pytest.mark.asyncio
async def test_calendar_grouping_preferences_scope_groups_to_selected_map_and_care_type(client, seeded_db, auth_header):
    """Shared preferences group only the selected care type on the selected outdoor map."""
    db = seeded_db
    due = date.today()
    await db.executescript("""
        INSERT INTO maps (id, name, map_type, household_id) VALUES
          (1, 'Front garden', 'outdoor', 1),
          (2, 'Back garden', 'outdoor', 1),
          (3, 'House', 'indoor', 1);
        INSERT INTO plants (id, name, household_id, map_id, is_active) VALUES
          (201, 'Front rose', 1, 1, 1), (202, 'Front mint', 1, 1, 1),
          (203, 'Back rose', 1, 2, 1), (204, 'Back mint', 1, 2, 1),
          (205, 'Indoor basil', 1, 3, 1);
    """)
    for plant_id in (201, 202, 203, 204, 205):
        await db.execute(
            "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) VALUES (?, 'water', 7, ?, 1)",
            (plant_id, due),
        )
    await db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) VALUES (203, 'fertilize', 14, ?, 1)",
        (due,),
    )
    await db.commit()

    defaults = await client.get("/api/household/calendar-grouping", headers=auth_header)
    assert defaults.status_code == 200
    assert defaults.json()["care_types"] == ["water", "fertilize", "prune"]
    assert set(defaults.json()["map_ids"]) == {1, 2}

    saved = await client.put(
        "/api/household/calendar-grouping",
        json={"care_types": ["water"], "map_ids": [2]},
        headers=auth_header,
    )
    assert saved.status_code == 200
    assert saved.json()["care_types"] == ["water"]
    assert saved.json()["map_ids"] == [2]

    response = await client.get(
        "/api/calendar/events",
        params={"from": due.isoformat(), "to": due.isoformat()},
        headers=auth_header,
    )
    assert response.status_code == 200
    events = response.json()
    grouped = next(event for event in events if event["grouped"] and event["type"] == "water")
    assert grouped["map_id"] == 2
    assert grouped["map_name"] == "Back garden"
    assert grouped["group_count"] == 2
    assert {event["plant_id"] for event in events if event["type"] == "water" and not event["grouped"]} == {201, 202, 205}
    assert any(event["plant_id"] == 203 and event["type"] == "fertilize" for event in events)


@pytest.mark.asyncio
async def test_month_shows_late_work_once_on_today(client, seeded_db, auth_header):
    """Late since three rounds ago is one job, not three; later rounds count from today."""
    db = seeded_db
    today = date.today()
    cur = await db.execute("INSERT INTO plants (name, household_id) VALUES ('Late', 1)")
    plant_id = cur.lastrowid
    await db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) "
        "VALUES (?, 'water', 7, ?, 1)",
        (plant_id, (today - timedelta(days=16)).isoformat()),
    )
    await db.commit()

    async def month(first, last):
        response = await client.get(
            "/api/calendar/events",
            params={"from": first.isoformat(), "to": last.isoformat(), "late_today": "true"},
            headers=auth_header,
        )
        assert response.status_code == 200
        return [(e["date"], e["overdue"]) for e in response.json() if e["plant_id"] == plant_id]

    def plus(days):
        return (today + timedelta(days=days)).isoformat()

    assert await month(today - timedelta(days=20), today + timedelta(days=8)) == [
        (plus(0), True), (plus(7), False),
    ]
    # A later month: planned work only, no phantom late job on its first day.
    assert await month(today + timedelta(days=10), today + timedelta(days=22)) == [
        (plus(14), False), (plus(21), False),
    ]
    # A past month holds what was done, not what was planned.
    assert await month(today - timedelta(days=40), today - timedelta(days=1)) == []


def test_daily_care_is_still_planned_a_year_ahead():
    from routers.calendar import _generate_occurrences

    start = date(2026, 1, 1)
    first, last = date(2027, 1, 1), date(2027, 1, 31)
    assert len(_generate_occurrences(start, 1, None, first, last)) == 31
