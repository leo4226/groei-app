"""Jaarquiz: admin and hosted quizzes, first-come names, private answers, aggregate results."""
import pytest
import pytest_asyncio

from routers.jaarquiz import QuizConfig, compute_results

SCHEMA = """
    CREATE TABLE jaarquiz (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        join_code TEXT NOT NULL UNIQUE,
        config TEXT NOT NULL,
        live_state TEXT NOT NULL DEFAULT '{}',
        live_photo TEXT,
        revealed BOOLEAN NOT NULL DEFAULT 0,
        closed BOOLEAN NOT NULL DEFAULT 0,
        host_token_hash TEXT UNIQUE,
        expires_at TIMESTAMP,
        created_at TIMESTAMP,
        updated_at TIMESTAMP
    );
    -- as migration 0086's sequence: hosted quizzes start after id 1
    INSERT INTO sqlite_sequence (name, seq) VALUES ('jaarquiz', 1);
    CREATE TABLE jaarquiz_responses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        quiz_id INTEGER NOT NULL,
        voter TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        answers TEXT NOT NULL DEFAULT '{}',
        done BOOLEAN NOT NULL DEFAULT 0,
        created_at TIMESTAMP,
        updated_at TIMESTAMP,
        UNIQUE (quiz_id, voter)
    );
"""

PEOPLE = ["Ann", "Bob", "Cas"]
CONFIG = {
    "title": "Test",
    "people": [{"name": n} for n in PEOPLE],
    "questions": [
        {"id": "weird", "text": "Wie is het raarst?", "top": "raarst", "bottom": "normaalst"},
        {"id": "others", "text": "Rank deze", "options": ["X", "Y"]},
    ],
    "liar": {"name": "Ann", "message": "Nee"},
}


@pytest_asyncio.fixture
async def db(seeded_db):
    await seeded_db.executescript(SCHEMA)
    await seeded_db.commit()
    return seeded_db


@pytest_asyncio.fixture
async def admin_header(db, auth_header):
    await db.execute("UPDATE accounts SET is_admin = 1 WHERE id = 1")
    await db.commit()
    return auth_header


async def _setup(client, admin_header, revealed=False):
    r = await client.put("/api/jaarquiz/admin", headers=admin_header,
                         json={"config": CONFIG, "revealed": revealed})
    assert r.status_code == 200, r.text
    return r.json()["join_code"]


async def _join(client, code, voter):
    r = await client.post(f"/api/jaarquiz/{code}/join", json={"voter": voter})
    assert r.status_code == 201, r.text
    return {"X-Quiz-Token": r.json()["token"]}


@pytest.mark.asyncio
async def test_admin_routes_need_admin(client, db, auth_header):
    assert (await client.get("/api/jaarquiz/admin")).status_code in (401, 403)
    r = await client.put("/api/jaarquiz/admin", headers=auth_header, json={"config": CONFIG})
    assert r.status_code == 403


@pytest.mark.asyncio
async def test_wrong_code_is_not_found(client, admin_header):
    await _setup(client, admin_header)
    assert (await client.get("/api/jaarquiz/nope")).status_code == 404


@pytest.mark.asyncio
async def test_join_is_first_come_and_stores_only_hash(client, db, admin_header):
    code = await _setup(client, admin_header)
    quiz = (await client.get(f"/api/jaarquiz/{code}")).json()
    assert [p["name"] for p in quiz["people"]] == PEOPLE and quiz["taken"] == []

    headers = await _join(client, code, "Ann")
    again = await client.post(f"/api/jaarquiz/{code}/join", json={"voter": "Ann"})
    assert again.status_code == 409 and again.json()["detail"] == "voter_taken"
    unknown = await client.post(f"/api/jaarquiz/{code}/join", json={"voter": "Zed"})
    assert unknown.status_code == 422

    rows = await db.execute_fetchall("SELECT token_hash FROM jaarquiz_responses")
    assert rows[0]["token_hash"] != headers["X-Quiz-Token"]
    assert (await client.get(f"/api/jaarquiz/{code}")).json()["taken"] == ["Ann"]


@pytest.mark.asyncio
async def test_answers_are_validated_and_private(client, admin_header):
    code = await _setup(client, admin_header)
    ann = await _join(client, code, "Ann")
    bob = await _join(client, code, "Bob")

    bad = await client.put(f"/api/jaarquiz/{code}/me", headers=ann,
                           json={"answers": {"weird": ["Ann", "Bob"]}})
    assert bad.status_code == 422
    assert (await client.put(f"/api/jaarquiz/{code}/me", json={"answers": {}})).status_code == 401

    ok = await client.put(f"/api/jaarquiz/{code}/me", headers=ann, json={
        "answers": {"weird": ["Bob", "Cas", "Ann"], "others": ["Y", "X"]}, "done": True})
    assert ok.status_code == 200 and ok.json()["done"] is True

    # Bob sees only his own (empty) answers, and no results before the reveal.
    me = (await client.get(f"/api/jaarquiz/{code}/me", headers=bob)).json()
    assert me == {"voter": "Bob", "answers": {}, "done": False}
    assert (await client.get(f"/api/jaarquiz/{code}/results")).status_code == 403


@pytest.mark.asyncio
async def test_done_needs_every_question(client, admin_header):
    code = await _setup(client, admin_header)
    ann = await _join(client, code, "Ann")
    r = await client.put(f"/api/jaarquiz/{code}/me", headers=ann,
                         json={"answers": {"weird": ["Bob", "Cas", "Ann"]}, "done": True})
    assert r.json()["done"] is False


@pytest.mark.asyncio
async def test_reveal_serves_aggregates_and_closes_editing(client, admin_header):
    code = await _setup(client, admin_header)
    ann = await _join(client, code, "Ann")
    bob = await _join(client, code, "Bob")
    await client.put(f"/api/jaarquiz/{code}/me", headers=ann,
                     json={"answers": {"weird": ["Bob", "Ann", "Cas"], "others": ["X", "Y"]}, "done": True})
    await client.put(f"/api/jaarquiz/{code}/me", headers=bob,
                     json={"answers": {"weird": ["Bob", "Cas", "Ann"], "others": ["X", "Y"]}, "done": True})

    await client.put("/api/jaarquiz/admin", headers=admin_header,
                     json={"config": CONFIG, "revealed": True})
    res = (await client.get(f"/api/jaarquiz/{code}/results")).json()
    weird = next(q for q in res["questions"] if q["id"] == "weird")
    assert [row["name"] for row in weird["rows"]] == ["Bob", "Ann", "Cas"]
    assert weird["rows"][0] == {"name": "Bob", "avg": 1.0, "min": 1, "max": 1, "rank": 1}
    assert [row["rank"] for row in weird["rows"]] == [1, 2, 2]
    assert "answers" not in str(res)

    closed = await client.put(f"/api/jaarquiz/{code}/me", headers=ann,
                              json={"answers": {"weird": ["Ann", "Bob", "Cas"]}})
    assert closed.status_code == 409


@pytest.mark.asyncio
async def test_admin_can_free_a_name_and_rotate_the_code(client, admin_header):
    code = await _setup(client, admin_header)
    await _join(client, code, "Cas")
    state = (await client.delete("/api/jaarquiz/admin/responses/Cas", headers=admin_header)).json()
    assert state["responses"] == []
    await _join(client, code, "Cas")

    rotated = (await client.put("/api/jaarquiz/admin", headers=admin_header,
                                json={"config": CONFIG, "join_code": "new"})).json()
    assert rotated["join_code"] != code
    assert (await client.get(f"/api/jaarquiz/{code}")).status_code == 404


def test_config_rejects_remote_photos_and_duplicates():
    with pytest.raises(ValueError):
        QuizConfig.model_validate({**CONFIG, "people": [{"name": "A", "photo": "https://x/y.jpg"}, {"name": "B"}]})
    with pytest.raises(ValueError):
        QuizConfig.model_validate({**CONFIG, "people": [{"name": "A"}, {"name": "A"}]})


def test_self_knowledge_compares_own_place_with_the_others():
    config = QuizConfig.model_validate(CONFIG)
    responses = [
        {"voter": "Ann", "done": True, "answers": {"weird": ["Ann", "Bob", "Cas"]}},  # Ann puts herself 1st
        {"voter": "Bob", "done": True, "answers": {"weird": ["Cas", "Bob", "Ann"]}},  # others put Ann 3rd
        {"voter": "Cas", "done": True, "answers": {"weird": ["Cas", "Bob", "Ann"]}},
    ]
    sk = {row["name"]: row["off_by"] for row in compute_results(config, responses)["self_knowledge"]}
    assert sk["Ann"] == 2.0 and sk["Bob"] == 0.0


@pytest.mark.asyncio
async def test_end_labels_reach_participants(client, admin_header):
    code = await _setup(client, admin_header)
    q = (await client.get(f"/api/jaarquiz/{code}")).json()["questions"][0]
    assert (q["top"], q["bottom"]) == ("raarst", "normaalst")


@pytest.mark.asyncio
async def test_live_presentation_is_invite_readable_and_admin_controlled(client, admin_header):
    code = await _setup(client, admin_header)
    path = f"/api/jaarquiz/{code}/presentation"
    control = "/api/jaarquiz/admin/presentation"
    slide = {"type": "q", "rows": [None, None, {"name": "Cas", "avg": 3.0}]}
    frame = {"join_code": code, "slide": slide}

    assert (await client.get(path)).json() == {"slide": None}
    assert (await client.put(control, json=frame)).status_code in (401, 403)
    assert (await client.put(control, json=frame, headers=admin_header)).status_code == 200
    watching = await client.get(path)
    assert watching.json() == {"slide": slide}
    assert watching.headers["cache-control"] == "no-store"
    assert (await client.get("/api/jaarquiz/wrong/presentation")).status_code == 404
    assert (await client.get(f"/api/jaarquiz/{code}/results")).status_code == 403
    assert "_presentation" not in (await client.get(f"/api/jaarquiz/{code}")).json()

    frame["slide"] = None
    assert (await client.put(control, json=frame, headers=admin_header)).status_code == 200
    assert (await client.get(path)).json() == {"slide": None}


async def test_waiting_room_shares_positions_and_clears_them_when_quiz_starts(client, admin_header):
    code = await _setup(client, admin_header)
    path = f"/api/jaarquiz/{code}"
    control = "/api/jaarquiz/admin/presentation"
    first = {"visitor": "a" * 32, "x": 0.2, "y": 0.3, "vx": 1.2, "vy": -0.4}
    second = {"visitor": "b" * 32, "x": 0.6, "y": 0.5}
    assert (await client.post(f"{path}/waiting-room", json=first)).json() == {"visitors": []}
    assert (await client.put(control, json={"join_code": code, "slide": {"type": "intro"}},
                             headers=admin_header)).status_code == 200
    for visitor in (first, second):
        assert (await client.post(f"{path}/waiting-room", json=visitor)).status_code == 200
    assert (await client.post(f"{path}/waiting-room", json={**first, "x": 2})).status_code == 422
    room = (await client.get(f"{path}/presentation")).json()["circles"]
    assert set(room) == {first["visitor"], second["visitor"]}
    assert room[first["visitor"]]["vx"] == 1.2
    assert room[second["visitor"]]["x"] == 0.6

    for slide_type in ("q", "intro"):
        assert (await client.put(control, json={"join_code": code, "slide": {"type": slide_type}},
                                 headers=admin_header)).status_code == 200
    assert (await client.get(f"{path}/presentation")).json()["circles"] == {}


async def test_waiting_room_knockout_lasts_five_seconds(client, admin_header):
    from time import time

    code = await _setup(client, admin_header)
    path = f"/api/jaarquiz/{code}"
    control = "/api/jaarquiz/admin/presentation"
    assert (await client.put(control, json={"join_code": code, "slide": {"type": "intro"}},
                             headers=admin_header)).status_code == 200
    attacker, victim = "a" * 32, "b" * 32

    async def send(visitor, x, hit=None):
        result = await client.post(f"{path}/waiting-room", json={
            "visitor": visitor, "x": x, "y": 0.5, "hit": hit,
        })
        assert result.status_code == 200

    async def circles():
        return (await client.get(f"{path}/presentation")).json()["circles"]

    await send(victim, 0.5)
    await send(attacker, 0.1, victim)
    assert (await circles())[victim]["out_until"] == 0
    started = time()
    await send(attacker, 0.48, victim)
    deadline = (await circles())[victim]["out_until"]
    assert started + 4.8 <= deadline <= time() + 5.2
    await send(victim, 0.5, attacker)
    await send(attacker, 0.48, victim)
    room = await circles()
    assert room[attacker]["out_until"] == 0
    assert room[victim]["out_until"] == deadline


@pytest.mark.asyncio
async def test_settings_preserve_live_frame_and_rotation_expires_media(client, admin_header):
    code = await _setup(client, admin_header)
    photo = "data:image/jpeg;base64,YQ=="
    frame = {"type": "guestBonus", "photoId": "test"}
    await client.put("/api/jaarquiz/admin/presentation", headers=admin_header,
                     json={"join_code": code, "slide": frame, "photo": photo})
    await client.put("/api/jaarquiz/admin", headers=admin_header, json={"config": CONFIG, "revealed": True})
    assert (await client.get(f"/api/jaarquiz/{code}/presentation")).json() == {"slide": frame}
    assert (await client.get(f"/api/jaarquiz/{code}/photo/test")).json() == {"photo": photo}
    assert (await client.get(f"/api/jaarquiz/{code}/photo/other")).status_code == 404
    await client.put("/api/jaarquiz/admin", headers=admin_header, json={"config": CONFIG, "join_code": "new"})
    assert (await client.get(f"/api/jaarquiz/{code}/photo/test")).status_code == 404


def test_unsubmitted_ballots_do_not_break_a_bronze_tie():
    names = ["A", "B", "C", "D"]
    config = QuizConfig.model_validate({**CONFIG, "people": [{"name": n} for n in names], "liar": None})
    ballots = [{"voter": n, "done": i < 2, "answers": {"weird": order}}
               for i, (n, order) in enumerate(zip(names, [names, ["A","B","D","C"], names]))]
    result = compute_results(config, ballots)
    assert result["participants"] == 2
    assert [r["rank"] for r in result["questions"][0]["rows"]] == [1, 2, 3, 3]


# ── hosted quizzes ────────────────────────────────────────────────────────────

HOSTED = {
    "title": "Zus",
    "people": [{"name": n} for n in PEOPLE],
    "questions": [{"id": "q1", "text": "Wie is het grappigst?"}],
}


async def _host(client, config=HOSTED):
    r = await client.post("/api/jaarquiz/new", json={"config": config})
    assert r.status_code == 201, r.text
    body = r.json()
    return body["join_code"], {"X-Host-Token": body["host_token"]}


@pytest.mark.asyncio
async def test_anyone_can_host_and_the_host_link_never_shows_results(client, db):
    code, host = await _host(client)
    state = (await client.get("/api/jaarquiz/host", headers=host)).json()
    assert state["config"]["title"] == "Zus" and state["closed"] is False
    assert "results" not in state and "group_knowledge" not in state

    # Only the hash of the host token is stored.
    rows = await db.execute_fetchall("SELECT id, host_token_hash, expires_at FROM jaarquiz")
    assert rows[0]["host_token_hash"] != host["X-Host-Token"] and rows[0]["expires_at"]
    assert rows[0]["id"] != 1  # id 1 stays the admin's quiz

    assert (await client.get("/api/jaarquiz/host")).status_code == 401
    assert (await client.get("/api/jaarquiz/host", headers={"X-Host-Token": "nope"})).status_code == 404

    ann = await _join(client, code, "Ann")
    await client.put(f"/api/jaarquiz/{code}/me", headers=ann,
                     json={"answers": {"q1": ["Bob", "Ann", "Cas"]}, "done": True})
    state = (await client.get("/api/jaarquiz/host", headers=host)).json()
    assert state["responses"][0]["done"] is True and "results" not in state

    # Publishing slides needs voting to be closed first.
    early = await client.put("/api/jaarquiz/host/presentation", headers=host,
                             json={"join_code": code, "slide": {"type": "intro"}})
    assert early.status_code == 409

    closed = (await client.post("/api/jaarquiz/host/close", headers=host)).json()
    assert closed["closed"] is True
    assert closed["results"]["questions"][0]["rows"][0]["name"] == "Bob"

    # Closed: nobody can change answers or join any more.
    assert (await client.put(f"/api/jaarquiz/{code}/me", headers=ann,
                             json={"answers": {"q1": ["Ann", "Bob", "Cas"]}})).status_code == 409
    late = await client.post(f"/api/jaarquiz/{code}/join", json={"voter": "Bob"})
    assert late.status_code == 409 and late.json()["detail"] == "quiz_closed"
    assert (await client.put("/api/jaarquiz/host", headers=host,
                             json={"config": HOSTED})).status_code == 409

    ok = await client.put("/api/jaarquiz/host/presentation", headers=host,
                          json={"join_code": code, "slide": {"type": "intro"}})
    assert ok.status_code == 200
    live = (await client.get(f"/api/jaarquiz/{code}/presentation")).json()
    assert live["slide"]["type"] == "intro"


@pytest.mark.asyncio
async def test_hosted_quizzes_are_separate_from_each_other_and_the_admin(client, admin_header):
    admin_code = await _setup(client, admin_header)
    code_a, host_a = await _host(client)
    code_b, host_b = await _host(client)
    assert len({admin_code, code_a, code_b}) == 3

    await _join(client, code_a, "Ann")
    # Ann is taken in quiz A only.
    assert (await client.get(f"/api/jaarquiz/{code_b}")).json()["taken"] == []
    assert (await client.get(f"/api/jaarquiz/{admin_code}")).json()["taken"] == []
    assert (await client.get("/api/jaarquiz/admin", headers=admin_header)).json()["responses"] == []

    # Host B can't free names in, or see, quiz A.
    await client.delete("/api/jaarquiz/host/responses/Ann", headers=host_b)
    assert (await client.get(f"/api/jaarquiz/{code_a}")).json()["taken"] == ["Ann"]
    await client.delete("/api/jaarquiz/host/responses/Ann", headers=host_a)
    assert (await client.get(f"/api/jaarquiz/{code_a}")).json()["taken"] == []

    # The admin quiz is still served as before.
    assert (await client.get(f"/api/jaarquiz/{admin_code}")).json()["title"] == "Test"


@pytest.mark.asyncio
async def test_host_can_edit_reveal_reopen_and_delete(client, db):
    code, host = await _host(client)
    edited = {**HOSTED, "title": "Zus 2"}
    r = await client.put("/api/jaarquiz/host", headers=host, json={"config": edited})
    assert r.status_code == 200 and r.json()["config"]["title"] == "Zus 2"

    # Results can only go public once voting is closed.
    assert (await client.put("/api/jaarquiz/host", headers=host, json={"revealed": True})).status_code == 409
    await client.post("/api/jaarquiz/host/close", headers=host)
    assert (await client.put("/api/jaarquiz/host", headers=host, json={"revealed": True})).json()["revealed"]
    assert (await client.get(f"/api/jaarquiz/{code}/results")).status_code == 200

    reopened = (await client.post("/api/jaarquiz/host/reopen", headers=host)).json()
    assert reopened["closed"] is False and reopened["revealed"] is False

    rotated = (await client.put("/api/jaarquiz/host", headers=host, json={"join_code": "new"})).json()
    assert rotated["join_code"] != code
    assert (await client.get(f"/api/jaarquiz/{code}")).status_code == 404

    assert (await client.delete("/api/jaarquiz/host", headers=host)).status_code == 204
    assert (await client.get("/api/jaarquiz/host", headers=host)).status_code == 404
    assert await db.execute_fetchall("SELECT 1 FROM jaarquiz") == []


@pytest.mark.asyncio
async def test_expired_hosted_quizzes_disappear(client, db):
    code, host = await _host(client)
    await db.execute("UPDATE jaarquiz SET expires_at = '2000-01-01T00:00:00'")
    await db.commit()
    assert (await client.get(f"/api/jaarquiz/{code}")).status_code == 404
    assert (await client.get("/api/jaarquiz/host", headers=host)).status_code == 404
    assert (await client.get(f"/api/jaarquiz/{code}/presentation")).status_code == 404
    # The next creation sweeps it away.
    await _host(client)
    assert len(await db.execute_fetchall("SELECT 1 FROM jaarquiz")) == 1


@pytest.mark.asyncio
async def test_hosting_is_rate_limited_and_size_capped(client, db):
    big = {**HOSTED, "people": [{"name": f"P{i}", "photo": "data:image/jpeg;base64," + "A" * 100_000}
                                for i in range(4)]}
    r = await client.post("/api/jaarquiz/new", json={"config": big})
    assert r.status_code == 413 and r.json()["detail"] == "config_too_large"
    for _ in range(4):
        await _host(client)
    assert (await client.post("/api/jaarquiz/new", json={"config": HOSTED})).status_code == 429


@pytest.mark.asyncio
async def test_hosted_quizzes_always_rank_their_people(client, db):
    custom = {**HOSTED, "questions": [{"id": "q1", "text": "Beste film?", "options": ["A", "B"]}]}
    r = await client.post("/api/jaarquiz/new", json={"config": custom})
    assert r.status_code == 422 and r.json()["detail"] == "people_only"
    code, host = await _host(client)
    r = await client.put("/api/jaarquiz/host", headers=host, json={"config": custom})
    assert r.status_code == 422 and r.json()["detail"] == "people_only"


@pytest.mark.asyncio
async def test_editing_questions_keeps_only_answers_to_unchanged_questions(client, db):
    two = {**HOSTED, "questions": [{"id": "q1", "text": "Wie is het grappigst?"},
                                   {"id": "q2", "text": "Wie is het slimst?"}]}
    code, host = await _host(client, two)
    ann = await _join(client, code, "Ann")
    order = ["Bob", "Ann", "Cas"]
    await client.put(f"/api/jaarquiz/{code}/me", headers=ann,
                     json={"answers": {"q1": order, "q2": order}, "done": True})

    # q2's text changes and q3 is added: q2's answer goes, the ballot is open again.
    edited = {**HOSTED, "questions": [{"id": "q1", "text": "Wie is het grappigst?"},
                                      {"id": "q2", "text": "Wie kookt het best?"},
                                      {"id": "q3", "text": "Wie is het sportiefst?"}]}
    state = (await client.put("/api/jaarquiz/host", headers=host, json={"config": edited})).json()
    assert state["responses"][0]["done"] is False and state["responses"][0]["answered"] == 1
    me = (await client.get(f"/api/jaarquiz/{code}/me", headers=ann)).json()
    assert me["answers"] == {"q1": order} and me["done"] is False

    # Putting the old text back under q2 doesn't bring the dropped votes back.
    await client.put("/api/jaarquiz/host", headers=host, json={"config": two})
    me = (await client.get(f"/api/jaarquiz/{code}/me", headers=ann)).json()
    assert me["answers"] == {"q1": order}

    # Changing the names to rank also drops answers that ranked the old list.
    fewer = {**two, "people": [{"name": n} for n in ["Ann", "Bob"]]}
    await client.put("/api/jaarquiz/host", headers=host, json={"config": fewer})
    assert (await client.get(f"/api/jaarquiz/{code}/me", headers=ann)).json()["answers"] == {}
