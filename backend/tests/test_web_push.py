"""Web push v2 (#139): subscriptions, prefs, daily dispatch, dead-endpoint pruning.

The actual webpush send is mocked at the services.push boundary — these tests
never talk to a push service.
"""
from datetime import date, datetime, time
from zoneinfo import ZoneInfo

import pytest
import pytest_asyncio
from services.local_time import local_today

AMS = ZoneInfo("Europe/Amsterdam")

SUB = {
    "endpoint": "https://fcm.googleapis.com/fcm/send/abc123",
    "keys": {"p256dh": "key-p256dh", "auth": "key-auth"},
}


async def _seed_overdue_plant(db, household_id=1):
    await db.execute(
        "INSERT INTO plants (id, name, is_active, household_id) VALUES (10, 'Monstera', 1, ?)",
        (household_id,),
    )
    await db.execute(
        "INSERT INTO care_schedules (plant_id, care_type, interval_days, next_due, is_active) "
        "VALUES (10, 'water', 7, '2026-06-09', 1)"
    )
    await db.commit()


async def _enable_push(db, account_id=1, digest_time="08:00"):
    await db.execute(
        "INSERT INTO notification_preferences (account_id, push_enabled, digest_time) "
        "VALUES (?, 1, ?) "
        "ON CONFLICT (account_id) DO UPDATE SET push_enabled = 1, digest_time = excluded.digest_time",
        (account_id, digest_time),
    )
    await db.commit()


@pytest.fixture
def sent_pushes(monkeypatch):
    """Capture outgoing pushes instead of hitting a push service."""
    sent = []

    def fake_send(subscription, payload):
        sent.append({"endpoint": subscription["endpoint"], "payload": payload})
        return "ok"

    import services.digest as digest
    monkeypatch.setattr(digest, "send_push", fake_send)
    return sent


@pytest.fixture
def at_digest_hour(monkeypatch):
    import services.digest as digest
    monkeypatch.setattr(digest, "_now", lambda: datetime(2026, 6, 11, 8, 30, tzinfo=AMS))


@pytest.fixture
def cron_secret(monkeypatch):
    monkeypatch.setenv("DIGEST_CRON_SECRET", "test-cron-secret")
    return {"X-Digest-Secret": "test-cron-secret"}


# ── prefs ────────────────────────────────────────────────────────────────

async def test_prefs_include_push_enabled(client, seeded_db, auth_header):
    res = await client.get("/api/settings/notifications", headers=auth_header)
    assert res.status_code == 200
    assert res.json()["push_enabled"] is False

    res = await client.put(
        "/api/settings/notifications",
        json={"digest_enabled": False, "digest_time": "08:00", "push_enabled": True},
        headers=auth_header,
    )
    assert res.status_code == 200
    assert res.json()["push_enabled"] is True

    res = await client.get("/api/settings/notifications", headers=auth_header)
    assert res.json()["push_enabled"] is True


async def test_prefs_persist_quiet_hours_and_validate_muted(client, seeded_db, auth_header):
    res = await client.put(
        "/api/settings/notifications",
        json={
            "digest_enabled": False, "digest_time": "08:00", "push_enabled": True,
            "quiet_start": "22:00", "quiet_end": "06:00",
            "muted_care_types": ["fertilize", "bogus", "water", "repot_check", "protect_cold", "protect_heat", "water"],
        },
        headers=auth_header,
    )
    assert res.status_code == 200
    body = res.json()
    assert body["quiet_start"] == "22:00" and body["quiet_end"] == "06:00"
    # 'bogus' is not a real care type → dropped; old frontend alias is
    # normalized; duplicates are removed while preserving first-seen order.
    assert body["muted_care_types"] == ["fertilize", "water", "repot", "frost_protect", "heat_protect"]

    res = await client.get("/api/settings/notifications", headers=auth_header)
    assert res.json()["muted_care_types"] == ["fertilize", "water", "repot", "frost_protect", "heat_protect"]


# ── subscription endpoints ───────────────────────────────────────────────

async def test_subscription_requires_auth(client, seeded_db):
    assert (await client.post("/api/push/subscription", json=SUB)).status_code in (401, 403)
    assert (
        await client.request("DELETE", "/api/push/subscription", json={"endpoint": SUB["endpoint"]})
    ).status_code in (401, 403)


async def test_subscribe_upserts_by_endpoint(client, seeded_db, auth_header):
    res = await client.post("/api/push/subscription", json=SUB, headers=auth_header)
    assert res.status_code == 200
    # Same endpoint again (e.g. re-subscribe after permission re-grant) — no dupe
    res = await client.post("/api/push/subscription", json=SUB, headers=auth_header)
    assert res.status_code == 200

    rows = await seeded_db.execute_fetchall("SELECT account_id, endpoint FROM push_subscriptions")
    assert len(rows) == 1
    assert rows[0]["account_id"] == 1


async def test_unsubscribe_deletes_own_row(client, seeded_db, auth_header):
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)
    res = await client.request(
        "DELETE", "/api/push/subscription",
        json={"endpoint": SUB["endpoint"]}, headers=auth_header,
    )
    assert res.status_code == 200
    rows = await seeded_db.execute_fetchall("SELECT id FROM push_subscriptions")
    assert rows == []


async def test_unsubscribe_cannot_delete_foreign_subscription(client, seeded_db, auth_header):
    # Subscription belongs to account 2; account 1 (auth_header) must not remove it.
    await seeded_db.executescript("""
        INSERT INTO households (id, name) VALUES (2, 'Other');
        INSERT INTO accounts (id, household_id, email, name, password_hash)
        VALUES (2, 2, 'other@example.com', 'Other', 'x');
        INSERT INTO push_subscriptions (account_id, endpoint, p256dh, auth)
        VALUES (2, 'https://fcm.googleapis.com/fcm/send/foreign', 'k', 'a');
    """)
    await seeded_db.commit()

    res = await client.request(
        "DELETE", "/api/push/subscription",
        json={"endpoint": "https://fcm.googleapis.com/fcm/send/foreign"}, headers=auth_header,
    )
    assert res.status_code == 200  # idempotent response shape
    rows = await seeded_db.execute_fetchall("SELECT account_id FROM push_subscriptions")
    assert len(rows) == 1 and rows[0]["account_id"] == 2  # row survived


async def test_vapid_public_key_endpoint(client, seeded_db, monkeypatch):
    monkeypatch.setenv("VAPID_PUBLIC_KEY", "test-public-key")
    res = await client.get("/api/push/vapid-public-key")
    assert res.status_code == 200
    assert res.json()["key"] == "test-public-key"


# ── dispatch via the cron endpoint ───────────────────────────────────────

async def test_push_sent_to_opted_in_account(
    client, seeded_db, cron_secret, sent_pushes, at_digest_hour, auth_header
):
    await _seed_overdue_plant(seeded_db)
    await _enable_push(seeded_db)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    res = await client.post("/api/internal/send-digests", headers=cron_secret)
    assert res.status_code == 200
    assert res.json()["push_sent"] == 1
    assert len(sent_pushes) == 1
    assert "/maps" in sent_pushes[0]["payload"]["url"]
    # A single-plant push leads with the plant name as the title (#889).
    assert "Monstera" in sent_pushes[0]["payload"]["title"]

    # The delivery is recorded for this account with the due date it was
    # about, so it won't re-ping them until completion advances next_due.
    row = (await seeded_db.execute_fetchall(
        "SELECT account_id, notified_for_due FROM care_push_deliveries"
    ))[0]
    assert row["account_id"] == 1
    assert str(row["notified_for_due"])[:10] == "2026-06-09"


async def test_push_idempotent_within_day(
    client, seeded_db, cron_secret, sent_pushes, at_digest_hour, auth_header
):
    await _seed_overdue_plant(seeded_db)
    await _enable_push(seeded_db)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    await client.post("/api/internal/send-digests", headers=cron_secret)
    res2 = await client.post("/api/internal/send-digests", headers=cron_secret)
    assert res2.json()["push_sent"] == 0
    assert len(sent_pushes) == 1


async def test_no_push_without_tasks_or_subscription(
    client, seeded_db, cron_secret, sent_pushes, at_digest_hour, auth_header
):
    # enabled + subscribed but no tasks → nothing
    await _enable_push(seeded_db)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)
    res = await client.post("/api/internal/send-digests", headers=cron_secret)
    assert res.json()["push_sent"] == 0
    assert sent_pushes == []


async def test_gone_subscription_is_pruned(
    client, seeded_db, cron_secret, at_digest_hour, auth_header, monkeypatch
):
    await _seed_overdue_plant(seeded_db)
    await _enable_push(seeded_db)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    import services.digest as digest
    monkeypatch.setattr(digest, "send_push", lambda sub, payload: "gone")

    res = await client.post("/api/internal/send-digests", headers=cron_secret)
    assert res.status_code == 200
    rows = await seeded_db.execute_fetchall("SELECT id FROM push_subscriptions")
    assert rows == []  # 410 Gone → row pruned at send time


def test_in_quiet_hours_logic():
    from services.digest import _in_quiet_hours

    def at(h, m=0):
        return datetime(2026, 6, 11, h, m, tzinfo=AMS)

    # Overnight wrap 22:00–06:00: start inclusive, end exclusive.
    assert _in_quiet_hours(at(22), "22:00", "06:00") is True
    assert _in_quiet_hours(at(23), "22:00", "06:00") is True
    assert _in_quiet_hours(at(5, 59), "22:00", "06:00") is True
    assert _in_quiet_hours(at(6), "22:00", "06:00") is False
    assert _in_quiet_hours(at(12), "22:00", "06:00") is False
    # Same-day window 07:00–09:00 (no wrap).
    assert _in_quiet_hours(at(8), "07:00", "09:00") is True
    assert _in_quiet_hours(at(9), "07:00", "09:00") is False
    assert _in_quiet_hours(at(6, 59), "07:00", "09:00") is False
    # Default (None) → 21:00–08:00 overnight wrap.
    assert _in_quiet_hours(at(3), None, None) is True
    assert _in_quiet_hours(at(10), None, None) is False
    # Zero-length window → never quiet.
    assert _in_quiet_hours(at(5), "09:00", "09:00") is False


@pytest.fixture
def at_night(monkeypatch):
    import services.digest as digest
    monkeypatch.setattr(digest, "_now", lambda: datetime(2026, 6, 11, 3, 30, tzinfo=AMS))


async def test_no_care_push_overnight(
    client, seeded_db, cron_secret, sent_pushes, at_night, auth_header
):
    # A due task at 3:30am must not ping — inside the default quiet window.
    await _seed_overdue_plant(seeded_db)
    await _enable_push(seeded_db)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    res = await client.post("/api/internal/send-digests", headers=cron_secret)
    assert res.json()["push_sent"] == 0
    assert sent_pushes == []


async def test_custom_quiet_hours_hold_push(
    client, seeded_db, cron_secret, sent_pushes, at_digest_hour, auth_header
):
    # 08:30 is normally a send hour, but a custom quiet window covering it holds.
    await _seed_overdue_plant(seeded_db)
    await _enable_push(seeded_db)
    await seeded_db.execute(
        "UPDATE notification_preferences SET quiet_start = '07:00', quiet_end = '09:00' WHERE account_id = 1"
    )
    await seeded_db.commit()
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    res = await client.post("/api/internal/send-digests", headers=cron_secret)
    assert res.json()["push_sent"] == 0
    assert sent_pushes == []


async def test_muted_care_type_is_skipped(
    client, seeded_db, cron_secret, sent_pushes, at_digest_hour, auth_header
):
    # The overdue plant's only due task is 'water'; muting water → no push.
    await _seed_overdue_plant(seeded_db)
    await _enable_push(seeded_db)
    await seeded_db.execute(
        "UPDATE notification_preferences SET muted_care_types = 'water,prune' WHERE account_id = 1"
    )
    await seeded_db.commit()
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    res = await client.post("/api/internal/send-digests", headers=cron_secret)
    assert res.json()["push_sent"] == 0
    assert sent_pushes == []


async def test_care_push_renotifies_after_completion(
    client, seeded_db, cron_secret, sent_pushes, at_digest_hour, auth_header
):
    # Notify once for the current due cycle…
    await _seed_overdue_plant(seeded_db)
    await _enable_push(seeded_db)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)
    await client.post("/api/internal/send-digests", headers=cron_secret)
    assert len(sent_pushes) == 1

    # …completing the task advances next_due to a new (still-due) date, which no
    # longer matches notified_for_due → the next cycle pings again.
    await seeded_db.execute(
        "UPDATE care_schedules SET next_due = '2026-06-10' WHERE plant_id = 10"
    )
    await seeded_db.commit()
    await client.post("/api/internal/send-digests", headers=cron_secret)
    assert len(sent_pushes) == 2


async def test_care_push_driven_by_subscription_not_account_flag(
    client, seeded_db, cron_secret, sent_pushes, at_digest_hour, auth_header
):
    # A subscribed device receives pushes even when the account-wide
    # push_enabled flag is false (or absent) — delivery is per-subscription, so
    # unsubscribing one device can't silence another.
    await _seed_overdue_plant(seeded_db)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)
    # Note: no _enable_push() — there is no push_enabled=1 prefs row at all.

    res = await client.post("/api/internal/send-digests", headers=cron_secret)
    assert res.json()["push_sent"] == 1
    assert len(sent_pushes) == 1
    assert sent_pushes[0]["endpoint"] == SUB["endpoint"]


# ── weather-driven frost/heat push (#181) ───────────────────────────────

async def _seed_outdoor_plant_with_threshold(
    db,
    *,
    bring_inside=5,
    min_temp=None,
    household_id=1,
):
    thresholds = f'{{"bring_inside_below_c": {bring_inside}'
    if min_temp is not None:
        thresholds += f', "min_temp_c": {min_temp}'
    thresholds += "}"
    await db.execute(
        "INSERT INTO maps (id, name, map_type, household_id) VALUES (5, 'Tuin', 'outdoor', ?)",
        (household_id,),
    )
    await db.execute(
        "INSERT INTO plants (id, name, is_active, household_id, map_id, care_thresholds) "
        "VALUES (20, 'Avocado', 1, ?, 5, ?)",
        (household_id, thresholds),
    )
    await db.commit()


@pytest.fixture
def at_send_hour_today(monkeypatch):
    """Freeze the dispatch clock to a send hour *on the real current date*, so
    the ephemeral schedule's next_due (local_today()) counts as due."""
    import services.digest as digest
    monkeypatch.setattr(
        digest, "_now", lambda: datetime.combine(local_today(), time(8, 30), tzinfo=AMS)
    )


@pytest.fixture
def cold_forecast(monkeypatch):
    """Make the cached weather report a cold night (min below any threshold)."""
    async def fake_temp_data():
        return {"days": [{"min": -2.0, "max": 4.0}]}

    import services.environment as environment
    monkeypatch.setattr(environment, "get_temp_data", fake_temp_data)


async def test_frost_alert_creates_ephemeral_task_and_pushes(
    client, seeded_db, cron_secret, sent_pushes, at_send_hour_today, cold_forecast, auth_header
):
    # An outdoor plant with a bring-inside threshold + a cold forecast should
    # materialise an ephemeral frost_protect schedule and push it in real time.
    await _seed_outdoor_plant_with_threshold(seeded_db, bring_inside=5)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    res = await client.post("/api/internal/send-digests", headers=cron_secret)
    assert res.status_code == 200
    body = res.json()
    assert body["weather_created"] == 1
    assert body["push_sent"] == 1

    # The ephemeral schedule exists and is the thing we pushed about.
    rows = await seeded_db.execute_fetchall(
        "SELECT care_type, is_ephemeral FROM care_schedules WHERE plant_id = 20"
    )
    assert len(rows) == 1
    assert rows[0]["care_type"] == "frost_protect" and rows[0]["is_ephemeral"] == 1

    assert len(sent_pushes) == 1
    payload_body = sent_pushes[0]["payload"]["body"]
    payload_title = sent_pushes[0]["payload"]["title"]
    # A single-plant push leads with the plant name as the title (#889).
    assert "Avocado" in payload_title
    # Weather care types get a friendly NL label, not the raw key.
    assert "beschermen tegen kou" in payload_body
    assert "frost_protect" not in payload_body


async def test_acknowledged_weather_warning_suppresses_account_push(
    client,
    seeded_db,
    cron_secret,
    sent_pushes,
    at_send_hour_today,
    cold_forecast,
    auth_header,
):
    from services.warnings import canonical_weather_warning_id_for_fields

    await _seed_outdoor_plant_with_threshold(seeded_db, bring_inside=5)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)
    warning_id = canonical_weather_warning_id_for_fields(
        1,
        "frost_protect",
        local_today(),
        "warning",
    )
    acknowledged = await client.post(
        f"/api/weather-warnings/{warning_id}/acknowledgment",
        json={
            "care_type": "frost_protect",
            "forecast_date": local_today().isoformat(),
            "severity": "warning",
        },
        headers=auth_header,
    )
    assert acknowledged.status_code == 200

    response = await client.post("/api/internal/send-digests", headers=cron_secret)

    assert response.status_code == 200
    assert response.json()["weather_created"] == 1
    assert response.json()["push_sent"] == 0
    assert sent_pushes == []


async def test_weather_push_stays_quiet_within_tier_and_renotifies_on_escalation(
    client,
    seeded_db,
    cron_secret,
    sent_pushes,
    at_send_hour_today,
    auth_header,
    monkeypatch,
):
    forecast = {"min": 3.0}

    async def mutable_forecast():
        return {"days": [{"min": forecast["min"], "max": 12.0}]}

    import services.environment as environment
    monkeypatch.setattr(environment, "get_temp_data", mutable_forecast)
    await _seed_outdoor_plant_with_threshold(
        seeded_db,
        bring_inside=5,
        min_temp=0,
    )
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    first = await client.post("/api/internal/send-digests", headers=cron_secret)
    assert first.json()["push_sent"] == 1
    assert len(sent_pushes) == 1

    forecast["min"] = 2.0
    same_tier = await client.post("/api/internal/send-digests", headers=cron_secret)
    assert same_tier.json()["push_sent"] == 0
    assert len(sent_pushes) == 1

    forecast["min"] = -2.0
    escalated = await client.post("/api/internal/send-digests", headers=cron_secret)
    assert escalated.json()["push_sent"] == 1
    assert len(sent_pushes) == 2
    states = await seeded_db.execute_fetchall(
        """
        SELECT severity, push_sent_at
        FROM weather_warning_account_state
        WHERE account_id = ?
        ORDER BY severity
        """,
        (1,),
    )
    assert {row["severity"] for row in states} == {"warning", "urgent"}
    assert all(row["push_sent_at"] is not None for row in states)


async def test_no_frost_task_when_forecast_mild(
    client, seeded_db, cron_secret, sent_pushes, at_send_hour_today, monkeypatch, auth_header
):
    async def mild():
        return {"days": [{"min": 12.0, "max": 20.0}]}

    import services.environment as environment
    monkeypatch.setattr(environment, "get_temp_data", mild)

    await _seed_outdoor_plant_with_threshold(seeded_db, bring_inside=5)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    res = await client.post("/api/internal/send-digests", headers=cron_secret)
    assert res.json()["weather_created"] == 0
    assert res.json()["push_sent"] == 0
    assert sent_pushes == []


async def test_digest_survives_weather_fetch_failure(
    client, seeded_db, cron_secret, sent_pushes, at_send_hour_today, auth_header, monkeypatch
):
    # A weather-fetch error must not block the email/push channels.
    async def boom():
        raise RuntimeError("open-meteo down")

    import services.environment as environment
    monkeypatch.setattr(environment, "get_temp_data", boom)

    await _seed_overdue_plant(seeded_db)
    await _enable_push(seeded_db)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    res = await client.post("/api/internal/send-digests", headers=cron_secret)
    assert res.status_code == 200
    # Weather sync swallowed the error (counts default to 0) but the regular
    # overdue 'water' task still pushed.
    assert res.json()["weather_created"] == 0
    assert res.json()["push_sent"] == 1


# ── snooze (#181) ────────────────────────────────────────────────────────

def test_snooze_token_roundtrip():
    from services.digest import make_snooze_token, verify_snooze_token
    assert verify_snooze_token(make_snooze_token(7)) == 7
    assert verify_snooze_token("7.deadbeef") is None
    assert verify_snooze_token("garbage") is None
    assert verify_snooze_token("") is None


async def test_care_push_carries_snooze_url(
    client, seeded_db, cron_secret, sent_pushes, at_digest_hour, auth_header
):
    await _seed_overdue_plant(seeded_db)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)
    await client.post("/api/internal/send-digests", headers=cron_secret)
    assert len(sent_pushes) == 1
    snooze_url = sent_pushes[0]["payload"].get("snooze_url", "")
    assert "/notifications/snooze?token=" in snooze_url


async def test_snooze_rejects_bad_token(client, seeded_db):
    r = await client.post("/api/notifications/snooze?token=999.bad&for=2h")
    assert r.status_code == 400


async def test_snooze_suppresses_then_renotifies(
    client, seeded_db, cron_secret, sent_pushes, at_digest_hour, auth_header, monkeypatch
):
    import services.digest as digest

    await _seed_overdue_plant(seeded_db)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    # 1) initial real-time push at 08:30
    await client.post("/api/internal/send-digests", headers=cron_secret)
    assert len(sent_pushes) == 1
    token = sent_pushes[0]["payload"]["snooze_url"].split("token=", 1)[1]

    # 2) user taps "2 uur" → snooze_until = 10:30 Amsterdam
    r = await client.post(f"/api/notifications/snooze?token={token}&for=2h")
    assert r.status_code == 200 and r.json()["for"] == "2h"
    row = (await seeded_db.execute_fetchall(
        "SELECT snoozed_until FROM care_schedules WHERE plant_id = 10"
    ))[0]
    assert row["snoozed_until"] is not None

    # 3) a dispatch while still snoozed sends nothing
    await client.post("/api/internal/send-digests", headers=cron_secret)
    assert len(sent_pushes) == 1

    # 4) once the snooze window passes (11:00 Amsterdam), it re-notifies
    monkeypatch.setattr(digest, "_now", lambda: datetime(2026, 6, 11, 11, 0, tzinfo=AMS))
    await client.post("/api/internal/send-digests", headers=cron_secret)
    assert len(sent_pushes) == 2
    # …and the new delivery record stops it looping
    await client.post("/api/internal/send-digests", headers=cron_secret)
    assert len(sent_pushes) == 2


# ── manual test-push endpoint (#295) ─────────────────────────────────────

async def test_test_push_requires_auth(client, seeded_db):
    assert (await client.post("/api/push/test")).status_code in (401, 403)


async def test_test_push_no_subscription(client, seeded_db, auth_header):
    res = await client.post("/api/push/test", headers=auth_header)
    assert res.status_code == 200
    assert res.json()["result"] == "no_subscription"


async def test_test_push_reports_unconfigured_vapid(
    client, seeded_db, auth_header, monkeypatch
):
    monkeypatch.delenv("VAPID_PRIVATE_KEY", raising=False)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)
    res = await client.post("/api/push/test", headers=auth_header)
    assert res.json()["result"] == "vapid_unconfigured"


async def test_test_push_delivers(client, seeded_db, auth_header, monkeypatch):
    monkeypatch.setenv("VAPID_PRIVATE_KEY", "test-private-key")
    import routers.notifications as notif
    monkeypatch.setattr(notif, "send_push", lambda sub, payload: "ok")
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    res = await client.post("/api/push/test", headers=auth_header)
    body = res.json()
    assert body["result"] == "ok"
    assert body["delivered"] == 1


async def test_test_push_reports_all_failed(client, seeded_db, auth_header, monkeypatch):
    # VAPID configured but the push service rejects every send → all_failed,
    # and the (live) subscription must NOT be pruned.
    monkeypatch.setenv("VAPID_PRIVATE_KEY", "test-private-key")
    import routers.notifications as notif
    monkeypatch.setattr(notif, "send_push", lambda sub, payload: "error")
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    res = await client.post("/api/push/test", headers=auth_header)
    body = res.json()
    assert body["result"] == "all_failed"
    assert body["failed"] == 1
    rows = await seeded_db.execute_fetchall("SELECT id FROM push_subscriptions")
    assert len(rows) == 1  # transient error → subscription left intact


async def test_test_push_prunes_gone_subscription(
    client, seeded_db, auth_header, monkeypatch
):
    monkeypatch.setenv("VAPID_PRIVATE_KEY", "test-private-key")
    import routers.notifications as notif
    monkeypatch.setattr(notif, "send_push", lambda sub, payload: "gone")
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    res = await client.post("/api/push/test", headers=auth_header)
    assert res.json()["result"] == "all_gone"
    rows = await seeded_db.execute_fetchall("SELECT id FROM push_subscriptions")
    assert rows == []


async def test_every_household_member_gets_the_care_push(
    client, seeded_db, cron_secret, sent_pushes, at_digest_hour, auth_header
):
    """The due-cycle stamp is per schedule, which the household shares. Stamping
    after the first member's push used to leave every other member with
    nothing: Lisbeth never heard about a watering because Leon had."""
    await _seed_overdue_plant(seeded_db)
    await seeded_db.execute(
        "INSERT INTO accounts (id, household_id, email, name, password_hash, role) "
        "VALUES (2, 1, 'lisbeth@example.com', 'Lisbeth', 'x', 'editor')"
    )
    await _enable_push(seeded_db, account_id=1)
    await _enable_push(seeded_db, account_id=2)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)
    await seeded_db.execute(
        "INSERT INTO push_subscriptions (account_id, endpoint, p256dh, auth) "
        "VALUES (2, 'https://fcm.googleapis.com/fcm/send/lisbeth', 'k', 'a')"
    )
    await seeded_db.commit()

    res = await client.post("/api/internal/send-digests", headers=cron_secret)

    assert res.json()["push_sent"] == 2
    assert sorted(push["endpoint"] for push in sent_pushes) == [
        "https://fcm.googleapis.com/fcm/send/abc123", "https://fcm.googleapis.com/fcm/send/lisbeth",
    ]
    # Then the cycle is spent for both: no second round of pings.
    again = await client.post("/api/internal/send-digests", headers=cron_secret)
    assert again.json()["push_sent"] == 0


async def test_a_member_who_muted_watering_does_not_cost_the_other_one_the_push(
    client, seeded_db, cron_secret, sent_pushes, at_digest_hour, auth_header
):
    await _seed_overdue_plant(seeded_db)
    await seeded_db.execute(
        "INSERT INTO accounts (id, household_id, email, name, password_hash, role) "
        "VALUES (2, 1, 'lisbeth@example.com', 'Lisbeth', 'x', 'editor')"
    )
    await _enable_push(seeded_db, account_id=1)
    await _enable_push(seeded_db, account_id=2)
    await seeded_db.execute(
        "UPDATE notification_preferences SET muted_care_types = 'water' WHERE account_id = 1"
    )
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)
    await seeded_db.execute(
        "INSERT INTO push_subscriptions (account_id, endpoint, p256dh, auth) "
        "VALUES (2, 'https://fcm.googleapis.com/fcm/send/lisbeth', 'k', 'a')"
    )
    await seeded_db.commit()

    await client.post("/api/internal/send-digests", headers=cron_secret)

    assert [push["endpoint"] for push in sent_pushes] == ["https://fcm.googleapis.com/fcm/send/lisbeth"]


@pytest.mark.parametrize("endpoint", [
    "http://fcm.googleapis.com/fcm/send/x",
    "https://169.254.169.254/latest",
    "https://[fdaa::3]/x",
    "https://floreren-api.internal:8000/admin",
    "https://localhost/x",
    "https://intranet/x",
    # Public, but not a push service: could resolve or redirect anywhere.
    "https://evil.example/hook",
])
async def test_push_endpoint_must_be_a_public_https_host(
    client, seeded_db, auth_header, endpoint,
):
    res = await client.post(
        "/api/push/subscription",
        json={"endpoint": endpoint, "keys": SUB["keys"]},
        headers=auth_header,
    )
    assert res.status_code == 422
    rows = await seeded_db.execute_fetchall("SELECT id FROM push_subscriptions")
    assert rows == []


async def test_real_push_services_are_accepted(client, seeded_db, auth_header):
    for endpoint in (
        "https://fcm.googleapis.com/fcm/send/abc",
        "https://web.push.apple.com/QGv",
        "https://updates.push.services.mozilla.com/wpush/v2/x",
        "https://wns2-par02p.notify.windows.com/w/?token=x",
    ):
        res = await client.post(
            "/api/push/subscription",
            json={"endpoint": endpoint, "keys": SUB["keys"]},
            headers=auth_header,
        )
        assert res.status_code == 200, endpoint


def test_send_push_lets_the_service_hold_the_message_and_never_hangs(monkeypatch):
    """ttl=0 (pywebpush's default) drops a push for any phone not reachable at
    that instant; no timeout let one stalled service hold up the run."""
    import pywebpush
    from services import push

    captured = {}

    def fake_webpush(**kwargs):
        captured.update(kwargs)

    monkeypatch.setenv("VAPID_PRIVATE_KEY", "test-key")
    monkeypatch.setattr(pywebpush, "webpush", fake_webpush)

    outcome = push.send_push(
        {"endpoint": "https://fcm.googleapis.com/x", "p256dh": "k", "auth": "a"},
        {"title": "Water"},
    )

    assert outcome == "ok"
    assert captured["ttl"] >= 3600
    assert captured["timeout"] is not None
    # A redirect could lead somewhere the endpoint check never saw.
    assert captured["requests_session"].max_redirects == 0


def test_send_push_refuses_a_stored_endpoint_that_is_not_a_push_service(monkeypatch):
    import pywebpush
    from services import push

    calls = []
    monkeypatch.setenv("VAPID_PRIVATE_KEY", "test-key")
    monkeypatch.setattr(pywebpush, "webpush", lambda **kwargs: calls.append(kwargs))

    outcome = push.send_push(
        {"endpoint": "https://floreren-api.internal:8000/x", "p256dh": "k", "auth": "a"},
        {"title": "Water"},
    )

    assert outcome == "error"
    assert calls == []


async def test_a_member_in_quiet_hours_still_hears_about_the_task_later(
    client, seeded_db, cron_secret, sent_pushes, at_digest_hour, auth_header, monkeypatch,
):
    """Delivery used to be one stamp on the shared schedule, so the member who
    woke up first settled the task for the whole household."""
    import services.digest as digest

    await _seed_overdue_plant(seeded_db)
    await seeded_db.executescript("""
        INSERT INTO accounts (id, household_id, email, name, password_hash, role, language)
        VALUES (2, 1, 'lisbeth@example.com', 'Lisbeth', 'x', 'editor', 'nl');
        INSERT INTO push_subscriptions (account_id, endpoint, p256dh, auth)
        VALUES (2, 'https://fcm.googleapis.com/fcm/send/lisbeth', 'k', 'a');
        -- Lisbeth sleeps in until 10:00; it is 08:30.
        INSERT INTO notification_preferences (account_id, quiet_start, quiet_end)
        VALUES (2, '22:00', '10:00');
    """)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    await client.post("/api/internal/send-digests", headers=cron_secret)
    assert [p["endpoint"] for p in sent_pushes] == [SUB["endpoint"]]

    monkeypatch.setattr(digest, "_now", lambda: datetime(2026, 6, 11, 10, 30, tzinfo=AMS))
    await client.post("/api/internal/send-digests", headers=cron_secret)
    assert [p["endpoint"] for p in sent_pushes] == [
        SUB["endpoint"], "https://fcm.googleapis.com/fcm/send/lisbeth",
    ]

    # Both have had it now; nobody is pinged twice.
    await client.post("/api/internal/send-digests", headers=cron_secret)
    assert len(sent_pushes) == 2


async def test_a_failed_push_to_one_member_is_retried_for_that_member_only(
    client, seeded_db, cron_secret, at_digest_hour, auth_header, monkeypatch,
):
    import services.digest as digest

    await _seed_overdue_plant(seeded_db)
    await seeded_db.executescript("""
        INSERT INTO accounts (id, household_id, email, name, password_hash, role, language)
        VALUES (2, 1, 'lisbeth@example.com', 'Lisbeth', 'x', 'editor', 'nl');
        INSERT INTO push_subscriptions (account_id, endpoint, p256dh, auth)
        VALUES (2, 'https://fcm.googleapis.com/fcm/send/lisbeth', 'k', 'a');
    """)
    await client.post("/api/push/subscription", json=SUB, headers=auth_header)

    attempts: list[str] = []
    phone_offline = {"lisbeth": True}

    def flaky_send(subscription, payload):
        attempts.append(subscription["endpoint"])
        if subscription["endpoint"].endswith("lisbeth") and phone_offline["lisbeth"]:
            return "error"
        return "ok"

    monkeypatch.setattr(digest, "send_push", flaky_send)

    await client.post("/api/internal/send-digests", headers=cron_secret)
    assert sorted(attempts) == sorted([SUB["endpoint"], "https://fcm.googleapis.com/fcm/send/lisbeth"])

    attempts.clear()
    phone_offline["lisbeth"] = False
    await client.post("/api/internal/send-digests", headers=cron_secret)
    # Leon already has it; only Lisbeth's missed push is tried again.
    assert attempts == ["https://fcm.googleapis.com/fcm/send/lisbeth"]


@pytest.mark.asyncio
async def test_subscription_status_is_about_the_callers_account(client, seeded_db, auth_header):
    """Someone else was signed in on this device before: the browser still has
    a subscription, but it is not this account's."""
    theirs = "https://fcm.googleapis.com/fcm/send/theirs"
    mine = "https://fcm.googleapis.com/fcm/send/mine"
    for account_id, endpoint in ((99, theirs), (1, mine)):
        await seeded_db.execute(
            "INSERT INTO push_subscriptions (account_id, endpoint, p256dh, auth) VALUES (?, ?, 'k', 'a')",
            (account_id, endpoint),
        )
    await seeded_db.commit()

    async def status(endpoint):
        res = await client.post(
            "/api/push/subscription/status", headers=auth_header, json={"endpoint": endpoint},
        )
        assert res.status_code == 200, res.text
        return res.json()["registered"]

    assert await status(mine) is True
    assert await status(theirs) is False


@pytest.mark.asyncio
@pytest.mark.parametrize("language, text", [("en", "work on this device"), ("nl", "werken op dit apparaat")])
async def test_test_push_speaks_the_accounts_language(
    client, seeded_db, auth_header, monkeypatch, language, text,
):
    import routers.notifications as router_module

    sent = []
    monkeypatch.setattr(router_module, "send_push", lambda sub, payload: sent.append(payload) or "ok")
    monkeypatch.setenv("VAPID_PRIVATE_KEY", "test")
    await seeded_db.execute("UPDATE accounts SET language = ? WHERE id = 1", (language,))
    await seeded_db.execute(
        "INSERT INTO push_subscriptions (account_id, endpoint, p256dh, auth) "
        "VALUES (1, 'https://fcm.googleapis.com/fcm/send/x', 'k', 'a')",
    )
    await seeded_db.commit()

    res = await client.post("/api/push/test", headers=auth_header)

    assert res.json()["result"] == "ok"
    assert text in sent[0]["body"]
