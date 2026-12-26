import pytest
import pytest_asyncio


@pytest_asyncio.fixture
async def admin_panel_fixture(seeded_db):
    db = seeded_db
    await db.executescript("""
        ALTER TABLE plants ADD COLUMN icon_requested BOOLEAN DEFAULT 0;

        CREATE TABLE care_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            plant_id INTEGER,
            care_type TEXT,
            done_at TEXT,
            done_by INTEGER,
            notes TEXT
        );

        CREATE TABLE plant_species (
            id INTEGER PRIMARY KEY,
            common_name_nl TEXT,
            common_name_en TEXT,
            latin_name TEXT,
            care_thresholds TEXT,
            embedded_at TIMESTAMP,
            id_enabled BOOLEAN DEFAULT 1,
            updated_at TIMESTAMP
        );

        INSERT INTO households (id, name) VALUES
            (2, 'Balcony'),
            (3, 'Garden');

        INSERT INTO accounts (id, household_id, email, name, password_hash, created_at) VALUES
            (2, 2, 'anna@example.com', 'Anna', 'x', '2026-06-01'),
            (3, 2, 'bob@example.com', 'Bob', 'x', '2026-06-02'),
            (4, 3, 'carla@example.com', 'Carla', 'x', '2026-06-03');

        UPDATE accounts SET is_admin = 1 WHERE id IN (1, 2);

        INSERT INTO maps (id, name, household_id) VALUES
            (21, 'Balcony map', 2),
            (31, 'Garden map', 3);

        INSERT INTO plant_species (id, common_name_nl, latin_name, care_thresholds) VALUES
            (1, 'Basilicum', 'Ocimum basilicum', '{"water": 3}'),
            (2, 'Munt', NULL, NULL),
            (3, 'Roos', 'Rosa canina', NULL);

        INSERT INTO plants (
            id, name, species, household_id, is_active, created_at,
            icon_key, care_thresholds, phase, species_id, icon_requested
        ) VALUES
            (101, 'Aloë', 'Aloe vera', 1, 1, '2026-06-04', NULL, NULL, 'established', NULL, 0),
            (102, 'Basil', 'Ocimum basilicum', 2, 1, '2026-06-05', 'basil', '{"water": 3}', 'seedling', 1, 0),
            (103, 'Munt', 'Mentha', 2, 1, '2026-06-06', NULL, NULL, 'established', 2, 1),
            (104, 'Archived rose', 'Rosa canina', 3, 0, '2026-06-07', NULL, NULL, 'established', 3, 0);

        INSERT INTO care_log (plant_id, care_type, done_at, done_by) VALUES
            (102, 'water', '2026-06-10', 2);
    """)
    await db.commit()
    return db


@pytest.mark.asyncio
async def test_admin_users_page_search_and_sort(client, admin_panel_fixture, auth_header):
    res = await client.get(
        "/api/admin-panel/users?limit=2&offset=0&sort=name&dir=asc",
        headers=auth_header,
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["total"] == 4
    assert [row["name"] for row in body["rows"]] == ["Anna", "Bob"]
    assert body["rows"][0]["is_admin"] is True
    assert body["rows"][1]["is_admin"] is False

    res = await client.get(
        "/api/admin-panel/users?q=balcony&sort=email&dir=desc",
        headers=auth_header,
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["total"] == 2
    assert [row["email"] for row in body["rows"]] == ["bob@example.com", "anna@example.com"]


@pytest.mark.asyncio
async def test_admin_plants_search_filter_sort_and_page(client, admin_panel_fixture, auth_header):
    res = await client.get(
        "/api/admin-panel/plants?q=balcony&filter=no_icon&sort=name&dir=asc",
        headers=auth_header,
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["total"] == 1
    assert body["rows"][0]["name"] == "Munt"

    res = await client.get(
        "/api/admin-panel/plants?limit=1&offset=1&filter=no_thresholds&sort=name&dir=asc",
        headers=auth_header,
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["total"] == 2
    assert [row["name"] for row in body["rows"]] == ["Munt"]


@pytest.mark.asyncio
async def test_admin_species_search_filter_and_sort(client, admin_panel_fixture, auth_header):
    res = await client.get(
        "/api/admin-panel/species?q=rosa",
        headers=auth_header,
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["total"] == 1
    assert body["rows"][0]["common_name_nl"] == "Roos"

    res = await client.get(
        "/api/admin-panel/species?filter=no_thresholds&sort=plant_count&dir=desc",
        headers=auth_header,
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["total"] == 2
    assert [row["common_name_nl"] for row in body["rows"]] == ["Munt", "Roos"]


@pytest.mark.asyncio
async def test_a_corrected_latin_name_is_offered_to_recognition_again(client, admin_panel_fixture, auth_header):
    db = admin_panel_fixture
    await db.execute("UPDATE plant_species SET embedded_at = '2026-06-01', id_enabled = 0 WHERE id = 3")
    await db.commit()

    async def state():
        rows = await db.execute_fetchall("SELECT * FROM plant_species WHERE id = 3")
        return rows[0]["embedded_at"], bool(rows[0]["id_enabled"])

    url = "/api/admin-panel/species/3"
    same = await client.patch(url, headers=auth_header, json={"common_name_nl": "Hondsroos", "latin_name": "Rosa canina"})
    assert same.status_code == 200, same.text
    assert await state() == ("2026-06-01", False), "only the Dutch name changed"

    fixed = await client.patch(url, headers=auth_header, json={"latin_name": " Rosa rugosa ", "common_name_en": ""})
    assert (fixed.json()["latin_name"], fixed.json()["common_name_en"]) == ("Rosa rugosa", None)
    assert await state() == (None, True)

    assert (await client.patch(url, headers=auth_header, json={"common_name_nl": " "})).status_code == 400


@pytest.mark.asyncio
async def test_an_icon_is_made_for_the_linked_species(client, admin_panel_fixture, auth_header, monkeypatch):
    """The member typed "roosje"; the link says Rosa canina."""
    from routers import admin_panel

    db = admin_panel_fixture
    await db.execute("UPDATE plants SET is_active = 1, species = 'roosje' WHERE id = 104")
    await db.commit()
    asked = []

    async def assets(name, latin, base_id):
        asked.append((name, latin))
        raise RuntimeError("far enough")

    async def base_id(_db, latin):
        return "gen_x"

    monkeypatch.setattr(admin_panel, "build_storage_from_env", lambda: None)
    monkeypatch.setattr(admin_panel, "_icon_base_id", base_id)
    monkeypatch.setattr(admin_panel, "_generate_icon_assets", assets)
    with pytest.raises(RuntimeError, match="far enough"):
        await client.post("/api/admin-panel/plants/104/regenerate-icon", headers=auth_header)
    assert asked == [("Roos", "Rosa canina")]

    unlinked = await client.post("/api/admin-panel/plants/101/regenerate-icon", headers=auth_header)
    assert unlinked.status_code == 404


@pytest.mark.asyncio
async def test_thresholds_are_generated_once_per_species(admin_panel_fixture, monkeypatch):
    from routers.admin_panel import _run_backfill_thresholds

    db = admin_panel_fixture
    await db.executescript("""
        INSERT INTO plants (id, name, household_id, is_active, species_id) VALUES
            (201, 'Munt achter', 2, 1, 2), (202, 'Basilicum raam', 2, 1, 1);
    """)
    asked = []

    async def generate(name, _species):
        asked.append(name)
        return {"water_interval_days": 4}

    async def progress(_done, _total):
        pass

    monkeypatch.setattr("threshold_service.generate_thresholds", generate)
    result = await _run_backfill_thresholds(db, {}, progress)
    assert (result["succeeded"], result["failed"]) == (3 + 1, 0)
    assert asked == ["Aloë", "Munt"], "the second mint and the basil reuse what is known"
    rows = await db.execute_fetchall("SELECT care_thresholds AS t FROM plants WHERE id = 202")
    assert rows[0]["t"] == '{"water": 3}'
    rows = await db.execute_fetchall("SELECT care_thresholds AS t FROM plant_species WHERE id = 2")
    assert "water_interval_days" in rows[0]["t"]


@pytest.mark.asyncio
async def test_new_watering_schedules_reach_the_members_agenda(admin_panel_fixture, monkeypatch):
    from routers import admin_panel

    db = admin_panel_fixture
    told = []
    monkeypatch.setattr(admin_panel, "forget_household_feeds", told.append)
    monkeypatch.setattr(admin_panel.outlook_sync, "household_changed", told.append)

    async def seed(_db, _plant_id, _thresholds):
        return "created"

    async def progress(_done, _total):
        pass

    monkeypatch.setattr("routers.plants._seed_care_schedules", seed)
    result = await admin_panel._run_backfill_care_schedules(db, {}, progress)
    assert result["seeded"] == 1
    assert told == [2, 2]
