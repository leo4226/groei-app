"""Ephemeral care schedules derived from weather and canonical care profiles."""
import asyncio
from datetime import date, datetime
import json

from database import get_db
from services.care_profile import environment_for_plant, load_care_profile
from services.warnings import canonical_weather_warning_id_for_fields
from services.local_time import local_today, to_local_date


def _as_date(value) -> date:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    return date.fromisoformat(str(value)[:10])


def weather_task_metadata(notes: str | None) -> dict | None:
    if not notes:
        return None
    try:
        metadata = json.loads(notes)
    except (TypeError, json.JSONDecodeError):
        return None
    if not isinstance(metadata, dict) or not metadata.get("weather_warning_id"):
        return None
    return metadata


def _weather_task_notes(
    *,
    household_id: int,
    care_type: str,
    forecast_date: date,
    severity: str,
    metric: str,
    value: float,
    threshold: float,
) -> str:
    return json.dumps({
        "weather_warning_id": canonical_weather_warning_id_for_fields(
            household_id,
            care_type,
            forecast_date,
            severity,
        ),
        "care_type": care_type,
        "forecast_date": forecast_date.isoformat(),
        "severity": severity,
        "metric": metric,
        "value": value,
        "threshold": threshold,
    })


# Heat-triggered extra watering moments (#785). The bar is the Dutch heatwave
# level; indoor plants use the outdoor forecast as a proxy because there is no
# indoor sensor (same convention as the Water pressure model).
HEAT_WATER_MAX_TEMP_C = 30.0
HEAT_WATER_KIND = "heat_water"


def heat_water_notes(
    *,
    forecast_date: date,
    max_temp_c: float,
) -> str:
    return json.dumps({
        "kind": HEAT_WATER_KIND,
        "care_type": "water",
        "forecast_date": forecast_date.isoformat(),
        "max_temp_c": max_temp_c,
        "threshold_c": HEAT_WATER_MAX_TEMP_C,
    })


def heat_water_metadata(notes: str | None) -> dict | None:
    """Return parsed heat-water metadata, or None when notes are not ours."""
    if not notes:
        return None
    try:
        metadata = json.loads(notes)
    except (TypeError, json.JSONDecodeError):
        return None
    if not isinstance(metadata, dict) or metadata.get("kind") != HEAT_WATER_KIND:
        return None
    return metadata


def _local_day(moment) -> date | None:
    """The garden-local day of a stored timestamp (asyncpg datetime or string)."""
    if moment is None:
        return None
    if isinstance(moment, str):
        moment = datetime.fromisoformat(moment)
    if isinstance(moment, datetime):
        return to_local_date(moment)
    return moment


async def _get_cached_weather(location=None) -> dict:
    """Return today's cached min/max temperature values at `location`."""
    from services.environment import get_temp_data

    temp_data = await (
        get_temp_data(location=location) if location is not None else get_temp_data()
    )
    days = temp_data.get("days", [])
    if not days:
        return {
            "temp_days": [],
            "min_24h": None,
            "max_24h": None,
            "forecast_date": None,
        }

    # The cached forecast is ordered chronologically (index 0 = today, from
    # Open-Meteo with past_days=0). The heat/frost task for "today" must use
    # today's values; picking the last day used to anchor tasks to the far end
    # of the 7-day window (#785).
    forecast = days[0]
    raw_date = forecast.get("date")
    forecast_date = date.fromisoformat(raw_date) if raw_date else local_today()
    return {
        "temp_days": days,
        "min_24h": forecast["min"],
        "max_24h": forecast["max"],
        "forecast_date": forecast_date,
    }


# Distinct gardens looked up at the same time by the all-households cron pass.
_FORECAST_CONCURRENCY = 5


async def _load_forecasts(db, household_id: int | None) -> dict:
    """The forecast for every map in scope, read before any transaction opens.

    A map uses its own coordinates; one without them (rooms, mostly) follows
    the household's first outdoor map, and only a household with no location at
    all falls back to the generic point.
    """
    scope, params = ("", ())
    if household_id is not None:
        scope, params = " WHERE household_id = ?", (household_id,)
    maps = await db.execute_fetchall(
        f"SELECT id, household_id, map_type, lat, lon FROM maps{scope} ORDER BY id", params,
    )
    home: dict[int, tuple[float, float]] = {}
    own: dict[int, tuple[float, float]] = {}
    for row in maps:
        if row["lat"] is None or row["lon"] is None:
            continue
        own[row["id"]] = (float(row["lat"]), float(row["lon"]))
        if row["map_type"] == "outdoor":
            home.setdefault(row["household_id"], own[row["id"]])
    location_by_map = {
        row["id"]: own.get(row["id"]) or home.get(row["household_id"]) for row in maps
    }

    limit = asyncio.Semaphore(_FORECAST_CONCURRENCY)

    async def load(location):
        async with limit:
            return location, await _get_cached_weather(location)

    wanted = list(dict.fromkeys(location_by_map.values()))
    if household_id is not None and home.get(household_id) not in wanted:
        wanted.append(home.get(household_id))
    by_location = dict(await asyncio.gather(*(load(location) for location in wanted)))
    return {
        "by_map": {
            map_id: by_location[location] for map_id, location in location_by_map.items()
        },
        # What the calendar judges the household's plants by; the cron pass
        # spans households and has no single answer.
        "home_days": (
            by_location[home.get(household_id)]["temp_days"] if household_id is not None else []
        ),
    }


async def sync_ephemeral_schedules(db=None, household_id: int | None = None) -> dict:
    """Synchronize weather-driven one-shot schedules.

    Pass `household_id` on a request: one person opening their calendar must
    not pay for (or write to) everyone else's garden. Without it every
    household is synchronized, which is the notification cron's job.

    A supplied connection is reused by Calendar/digest callers. Without one, a
    short-lived connection is opened.
    """
    if db is None:
        async with get_db() as own_db:
            return await sync_ephemeral_schedules(own_db, household_id)
    forecasts = await _load_forecasts(db, household_id)
    return await _sync_transactionally(db, household_id, forecasts)


async def _sync_transactionally(db, household_id: int | None = None, forecasts: dict | None = None) -> dict:
    """Use one transaction in production; SQLite-style test doubles stay valid."""
    transaction = getattr(db, "transaction", None)
    if transaction is None:
        return await _sync_ephemeral_schedules(db, household_id, forecasts)
    async with transaction():
        return await _sync_ephemeral_schedules(db, household_id, forecasts)


async def _sync_weather_type(
    db,
    *,
    plant_id: int,
    canonical_type: str,
    legacy_type: str,
    triggered: bool,
    today: date,
    notes: str | None,
) -> tuple[int, int]:
    """Create/update one canonical row or deactivate all stale aliases."""
    rows = await db.execute_fetchall(
        """SELECT id, care_type FROM care_schedules
           WHERE plant_id = ? AND care_type IN (?, ?)
             AND is_ephemeral = 1 AND is_active = 1
           ORDER BY id DESC""",
        (plant_id, canonical_type, legacy_type),
    )

    if not triggered:
        if rows:
            await db.execute(
                """UPDATE care_schedules SET is_active = FALSE
                   WHERE plant_id = ? AND care_type IN (?, ?)
                     AND is_ephemeral = 1 AND is_active = 1""",
                (plant_id, canonical_type, legacy_type),
            )
        return 0, len(rows)

    # Always establish the canonical winner before touching a legacy alias.
    # A concurrent sync can insert the same winner after our read; the partial
    # unique index and ON CONFLICT turn that race into an idempotent no-op.
    inserted = await db.execute_fetchall(
        """INSERT INTO care_schedules
           (plant_id, care_type, interval_days, next_due, is_ephemeral, notes)
           VALUES (?, ?, 1, ?, 1, ?)
           ON CONFLICT DO NOTHING
           RETURNING id""",
        (plant_id, canonical_type, today, notes),
    )
    if not inserted:
        await db.execute(
            """UPDATE care_schedules
               SET next_due = CASE WHEN next_due > ? THEN next_due ELSE ? END,
                   notes = ?
               WHERE plant_id = ? AND care_type = ?
                 AND is_ephemeral = 1 AND is_active = 1""",
            # A date past today means it was done or skipped today: leave it,
            # or the task the person just finished comes straight back.
            (today, today, notes, plant_id, canonical_type),
        )

    canonical_rows = [row for row in rows if row["care_type"] == canonical_type]
    legacy_rows = [row for row in rows if row["care_type"] == legacy_type]
    if legacy_rows:
        if canonical_rows:
            await db.execute(
                """UPDATE care_schedules SET is_active = FALSE
                   WHERE plant_id = ? AND care_type = ?
                     AND is_ephemeral = 1 AND is_active = 1""",
                (plant_id, legacy_type),
            )
        else:
            # The canonical insert replaces a lone legacy task. Removing the
            # superseded ephemeral row preserves the one-row canonical shape.
            await db.execute(
                """DELETE FROM care_schedules
                   WHERE plant_id = ? AND care_type = ?
                     AND is_ephemeral = 1 AND is_active = 1""",
                (plant_id, legacy_type),
            )

    created = int(bool(inserted) and not rows)
    return created, len(legacy_rows)


def _needs_weather_write(
    rows: list[dict], *, canonical_type: str, triggered: bool, today: date, notes: str | None,
) -> bool:
    """Whether the stored rows differ from what the forecast asks for.

    Most syncs change nothing; skipping those keeps opening the calendar from
    writing to every plant.
    """
    if not triggered:
        return bool(rows)
    if len(rows) != 1:
        return True
    row = rows[0]
    return (
        row["care_type"] != canonical_type
        or row["notes"] != notes
        or row["next_due"] is None
        or _as_date(row["next_due"]) < today
    )


async def _sync_ephemeral_schedules(db, household_id: int | None, forecasts: dict) -> dict:
    created = 0
    deleted = 0
    today = local_today()

    weather_by_map = {
        map_id: weather for map_id, weather in forecasts["by_map"].items()
        if weather["min_24h"] is not None or weather["max_24h"] is not None
    }
    home_days = forecasts["home_days"]
    if not weather_by_map:
        return {
            "created": 0, "deleted": 0,
            "warning_weather": {"temp": {"days": home_days}} if home_days else None,
        }

    scope, scope_params = ("", ())
    if household_id is not None:
        scope, scope_params = " AND p.household_id = ?", (household_id,)

    plant_rows = await db.execute_fetchall(
        f"""SELECT p.id, p.household_id, p.map_id, p.container_id, p.ground_zone_id,
                  p.care_profile, p.care_thresholds, m.map_type
           FROM plants p
           JOIN maps m ON p.map_id = m.id
           WHERE p.is_active = 1 AND m.map_type = 'outdoor'{scope}""",
        scope_params,
    )
    current_rows = await db.execute_fetchall(
        f"""SELECT cs.plant_id, cs.care_type, cs.next_due, cs.notes
           FROM care_schedules cs
           JOIN plants p ON p.id = cs.plant_id
           WHERE cs.is_ephemeral = 1 AND cs.is_active = 1
             AND cs.care_type IN (
                 'frost_protect', 'heat_protect', 'protect_cold', 'protect_heat'
             ){scope}""",
        scope_params,
    )
    current: dict[tuple[int, str], list[dict]] = {}
    for row in current_rows:
        kind = "frost" if row["care_type"] in ("frost_protect", "protect_cold") else "heat"
        current.setdefault((row["plant_id"], kind), []).append(dict(row))

    for raw_plant in plant_rows:
        plant = dict(raw_plant)
        weather = weather_by_map.get(plant["map_id"])
        if weather is None:
            # No forecast for this garden: keep its tasks as they are.
            continue
        min_24h = weather["min_24h"]
        max_24h = weather["max_24h"]
        profile = load_care_profile(
            plant.get("care_profile"),
            plant.get("care_thresholds"),
            environment_for_plant(plant),
        )
        plant_id = plant["id"]
        plant_household_id = plant["household_id"]
        forecast_date = weather["forecast_date"] or today

        frost = profile.get("frost_protect") or {}
        frost_thresholds = frost.get("thresholds") or {}
        bring_inside = frost_thresholds.get("bring_inside_below_c")
        min_temp = frost_thresholds.get("min_temp_c")
        frost_triggered = bool(
            frost.get("active")
            and bring_inside is not None
            and min_24h is not None
            and min_24h < bring_inside
        )
        frost_severity = (
            "urgent"
            if min_temp is not None and min_24h is not None and min_24h <= min_temp
            else "warning"
        )
        frost_notes = _weather_task_notes(
            household_id=plant_household_id,
            care_type="frost_protect",
            forecast_date=forecast_date,
            severity=frost_severity,
            metric="min_temp_c",
            value=min_24h,
            threshold=bring_inside,
        ) if frost_triggered else None
        if _needs_weather_write(
            current.get((plant_id, "frost"), []),
            canonical_type="frost_protect", triggered=frost_triggered, today=today, notes=frost_notes,
        ):
            new_count, removed_count = await _sync_weather_type(
                db,
                plant_id=plant_id,
                canonical_type="frost_protect",
                legacy_type="protect_cold",
                triggered=frost_triggered,
                today=today,
                notes=frost_notes,
            )
            created += new_count
            deleted += removed_count

        heat = profile.get("heat_protect") or {}
        heat_thresholds = heat.get("thresholds") or {}
        max_temp = heat_thresholds.get("max_temp_c")
        heat_triggered = bool(
            heat.get("active")
            and max_temp is not None
            and max_24h is not None
            and max_24h > max_temp
        )
        heat_notes = _weather_task_notes(
            household_id=plant_household_id,
            care_type="heat_protect",
            forecast_date=forecast_date,
            severity="urgent",
            metric="max_temp_c",
            value=max_24h,
            threshold=max_temp,
        ) if heat_triggered else None
        if _needs_weather_write(
            current.get((plant_id, "heat"), []),
            canonical_type="heat_protect", triggered=heat_triggered, today=today, notes=heat_notes,
        ):
            new_count, removed_count = await _sync_weather_type(
                db,
                plant_id=plant_id,
                canonical_type="heat_protect",
                legacy_type="protect_heat",
                triggered=heat_triggered,
                today=today,
                notes=heat_notes,
            )
            created += new_count
            deleted += removed_count

    # Weather tasks never belong to indoor or archived plants. Include legacy
    # keys so a migration/rolling deploy cannot strand an actionable row.
    stale_rows = await db.execute_fetchall(
        f"""SELECT cs.id FROM care_schedules cs
           JOIN plants p ON cs.plant_id = p.id
           LEFT JOIN maps m ON p.map_id = m.id
           WHERE cs.is_ephemeral = 1 AND cs.is_active = 1
             AND cs.care_type IN (
                 'frost_protect', 'heat_protect', 'protect_cold', 'protect_heat'
             )
             AND (p.is_active = 0 OR COALESCE(m.map_type, 'outdoor') = 'indoor'){scope}""",
        scope_params,
    )
    for row in stale_rows:
        await db.execute(
            "UPDATE care_schedules SET is_active = FALSE WHERE id = ?",
            (row["id"],),
        )
        deleted += 1

    # ── Heat-triggered extra watering moments (#785) ────────────────────
    # One active ephemeral `water` row per plant (partial unique index in
    # migration 0061). The row is an informational extra watering moment in
    # the Calendar and the synced agenda: it never alters the regular water
    # interval or deadline, and completing the plant's regular water advances
    # the canonical schedule from the actual date as usual.
    eligible_water = await db.execute_fetchall(
        f"""SELECT p.id AS plant_id, p.map_id,
                  reg.next_due AS water_next_due,
                  reg.last_done AS water_last_done
           FROM plants p
           JOIN maps m ON p.map_id = m.id
           JOIN care_schedules reg
             ON reg.plant_id = p.id AND reg.care_type = 'water'
            AND reg.is_active = 1 AND reg.is_ephemeral = 0
           WHERE p.is_active = 1
             AND m.map_type IN ('outdoor', 'indoor'){scope}
           ORDER BY p.id""",
        scope_params,
    )

    # The nearest hot day per map: two gardens need not share a heatwave.
    hot_day_by_map: dict[int, dict] = {}
    for map_id, weather in weather_by_map.items():
        qualifying = [
            day for day in weather.get("temp_days") or []
            if day.get("date") is not None
            and _as_date(day["date"]) >= today
            and day["max"] >= HEAT_WATER_MAX_TEMP_C
        ]
        if qualifying:
            hot_day_by_map[map_id] = min(qualifying, key=lambda day: day["date"])

    # Finished extras are read too (active or not), so a watering that was done
    # is not asked for again the next time someone opens the calendar.
    existing_water = await db.execute_fetchall(
        f"""SELECT cs.id, cs.plant_id, cs.is_active, cs.next_due, cs.last_done, cs.notes
           FROM care_schedules cs
           JOIN plants p ON p.id = cs.plant_id
           WHERE cs.is_ephemeral = 1 AND cs.care_type = 'water'
             AND (cs.is_active = 1 OR cs.last_done IS NOT NULL){scope}""",
        scope_params,
    )
    existing_by_plant = {row["plant_id"]: row for row in existing_water if row["is_active"]}
    extra_done_by_plant: dict[int, date] = {}
    for row in existing_water:
        done = _local_day(row["last_done"])
        if done is not None:
            extra_done_by_plant[row["plant_id"]] = max(
                done, extra_done_by_plant.get(row["plant_id"], done),
            )

    for row in eligible_water:
        plant_id = row["plant_id"]
        if row["map_id"] not in weather_by_map:
            continue
        nearest = hot_day_by_map.get(row["map_id"])
        target = _as_date(nearest["date"]) if nearest else None
        if target is not None:
            # No extra moment on the plant's own regular watering day, and none
            # once the plant has already been watered on/after the hot day.
            if row["water_next_due"] is not None and _as_date(row["water_next_due"]) == target:
                target = None
            elif row["water_last_done"] is not None and _local_day(row["water_last_done"]) >= target:
                target = None
            elif plant_id in extra_done_by_plant and extra_done_by_plant[plant_id] >= target:
                target = None
        active = existing_by_plant.get(plant_id)
        if target is None:
            if active is not None:
                await db.execute(
                    "UPDATE care_schedules SET is_active = FALSE WHERE id = ?",
                    (active["id"],),
                )
                deleted += 1
            continue
        notes = heat_water_notes(
            forecast_date=target,
            max_temp_c=float(nearest["max"]),
        )
        if active is not None:
            stored_due = _as_date(active["next_due"]) if active["next_due"] else None
            stored = heat_water_metadata(active["notes"]) or {}
            skipped = (
                stored.get("forecast_date") == target.isoformat()
                and stored_due is not None and stored_due > target
            )
            if skipped or (stored_due == target and active["notes"] == notes):
                continue
            await db.execute(
                """UPDATE care_schedules
                   SET next_due = ?, notes = ?
                   WHERE id = ?""",
                (target, notes, active["id"]),
            )
            continue
        inserted = await db.execute_fetchall(
            """INSERT INTO care_schedules
               (plant_id, care_type, interval_days, next_due, is_ephemeral,
                rhythm_opt_out, notes)
               VALUES (?, 'water', 1, ?, 1, 1, ?)
               ON CONFLICT DO NOTHING
               RETURNING id""",
            (plant_id, target, notes),
        )
        if inserted:
            created += 1

    # Clean up heat-water rows for plants that lost their regular water
    # schedule or moved to an unsupported map.
    stale_water = await db.execute_fetchall(
        f"""SELECT cs.id FROM care_schedules cs
           JOIN plants p ON cs.plant_id = p.id
           LEFT JOIN maps m ON p.map_id = m.id
           WHERE cs.is_ephemeral = 1 AND cs.is_active = 1
             AND cs.care_type = 'water'
             AND (
               p.is_active = 0
               OR COALESCE(m.map_type, 'outdoor') NOT IN ('outdoor', 'indoor')
               OR NOT EXISTS (
                   SELECT 1 FROM care_schedules reg
                   WHERE reg.plant_id = p.id AND reg.care_type = 'water'
                     AND reg.is_active = 1 AND reg.is_ephemeral = 0
               )
             ){scope}""",
        scope_params,
    )
    for row in stale_water:
        await db.execute(
            "UPDATE care_schedules SET is_active = FALSE WHERE id = ?",
            (row["id"],),
        )
        deleted += 1

    await db.commit()
    return {
        "created": created,
        "deleted": deleted,
        "warning_weather": {"temp": {"days": home_days}} if home_days else None,
    }
