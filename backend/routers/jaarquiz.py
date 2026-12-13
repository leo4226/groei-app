"""Jaarquiz: a ranking quiz for a group of friends, served at floreren.app/jaarquiz.

Not part of the plant app. It lives here because floreren.app already has a
host, a database and an admin login, and the quiz needs exactly those three.

Each participant drags a fixed list of people into an order (1 = most) for every
question. Answers stay private: a participant reads and edits only their own,
and sees nothing of anyone else's until an admin reveals the results, which are
then served as aggregates (average place per person), never per participant.

    GET    /api/jaarquiz/admin                         admin: config, progress, live results
    PUT    /api/jaarquiz/admin                         admin: save config / join code / reveal
    DELETE /api/jaarquiz/admin/responses/{voter}       admin: free a claimed name
    GET    /api/jaarquiz/{code}                        quiz for participants (names, questions)
    POST   /api/jaarquiz/{code}/join                   claim a name -> participant token
    GET    /api/jaarquiz/{code}/me                     own answers        (X-Quiz-Token)
    PUT    /api/jaarquiz/{code}/me                     save own answers   (X-Quiz-Token)
    GET    /api/jaarquiz/{code}/results                aggregates, once revealed

    POST   /api/jaarquiz/new                           anyone: host a quiz -> host token
    GET    /api/jaarquiz/host                          host: config + progress, never results (X-Host-Token)
    PUT    /api/jaarquiz/host                          host: edit config / rotate code / reveal
    POST   /api/jaarquiz/host/close                    host: close voting -> results, to present
    POST   /api/jaarquiz/host/reopen                   host: open voting again
    PUT    /api/jaarquiz/host/presentation             host: publish the visible slide (closed only)
    DELETE /api/jaarquiz/host/responses/{voter}        host: free a claimed name
    DELETE /api/jaarquiz/host                          host: delete the quiz

Hosted quizzes. Anyone can host one from /jaarquiz#nieuw, without an account.
The host gets a secret host link (only its SHA-256 is stored), and plays along
through the ordinary invite link like everyone else. The host link shows who
has finished but never the results: those are served once, when the host
closes voting to start presenting, so the host sees them with the room.
Creation is rate-limited per IP, a hosted quiz is smaller than the admin's
(MAX_HOSTED_CONFIG_BYTES), and it expires HOSTED_TTL after its last host
action; expired rows are deleted lazily on the next creation.

Who is who. The join code in the invite link admits someone to the quiz; the
name they pick is claimed once (first come) and bound to a random token kept in
their browser. Only its SHA-256 is stored. Nobody can prove they are who they
pick, but nobody can overwrite someone else's answers either, and the admin can
free a name that was claimed by mistake.

The repo is public, so the names, photos and questions are not in it: the admin
loads them as config, which is stored in the database (the admin's quiz is row
id 1; hosted quizzes take the ids after it).

Errors carry machine-readable codes in `detail`; the page translates them.
"""
from __future__ import annotations

import json
import secrets
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from typing import Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Response, status
from pydantic import BaseModel, Field, field_validator, model_validator

from auth import require_admin
from database import db_dep
from services.rate_limit import rate_limit

router = APIRouter(prefix="/jaarquiz", tags=["jaarquiz"])

QUIZ_ID = 1  # the admin's quiz
MAX_CONFIG_BYTES = 600_000  # ten small inline photos fit comfortably
MAX_HOSTED_CONFIG_BYTES = 300_000  # twenty ~10 KB avatars, as the page makes them
MAX_HOSTED_QUIZZES = 2_000  # live hosted quizzes, all hosts together
HOSTED_TTL = timedelta(days=90)
MAX_PEOPLE = 20
MAX_QUESTIONS = 40


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _hash(raw: str) -> str:
    return sha256(raw.encode("utf-8")).hexdigest()


# ── config shape ──────────────────────────────────────────────────────────────

class Person(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    photo: Optional[str] = Field(default=None, max_length=120_000)

    @field_validator("name")
    @classmethod
    def _strip(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("empty name")
        return v

    @field_validator("photo")
    @classmethod
    def _photo_is_inline_image(cls, v: Optional[str]) -> Optional[str]:
        # Inline only: the page runs on floreren.app, and a remote URL here
        # would let the config point participants' browsers anywhere.
        if v and not v.startswith("data:image/"):
            raise ValueError("photo must be a data:image URI")
        return v or None


class Question(BaseModel):
    id: str = Field(min_length=1, max_length=40, pattern=r"^[A-Za-z0-9_-]+$")
    text: str = Field(min_length=1, max_length=200)
    sub: Optional[str] = Field(default=None, max_length=200)
    # Labels for the two ends of the list ("raarst" / "normaalst"); the page
    # falls back to "meest" / "minst".
    top: Optional[str] = Field(default=None, max_length=60)
    bottom: Optional[str] = Field(default=None, max_length=60)
    # A question can rank its own list (e.g. "rank these men") instead of the people.
    options: Optional[list[str]] = None

    @field_validator("options")
    @classmethod
    def _options(cls, v: Optional[list[str]]) -> Optional[list[str]]:
        if v is None:
            return None
        v = [str(o).strip() for o in v]
        if not (2 <= len(v) <= MAX_PEOPLE) or any(not o or len(o) > 40 for o in v):
            raise ValueError("options must be 2-20 non-empty names")
        if len(set(v)) != len(v):
            raise ValueError("options must be unique")
        return v


class Liar(BaseModel):
    """Optional joke: the first time a participant drags `name` to last place,
    the page refuses once and shows `message`."""
    name: str = Field(min_length=1, max_length=40)
    message: str = Field(min_length=1, max_length=120)


class QuizConfig(BaseModel):
    title: str = Field(default="Jaarquiz", min_length=1, max_length=80)
    people: list[Person]
    questions: list[Question]
    liar: Optional[Liar] = None

    @model_validator(mode="after")
    def _consistent(self) -> "QuizConfig":
        names = [p.name for p in self.people]
        if not (2 <= len(names) <= MAX_PEOPLE):
            raise ValueError("2-20 people")
        if len(set(names)) != len(names):
            raise ValueError("people must be unique")
        if not (1 <= len(self.questions) <= MAX_QUESTIONS):
            raise ValueError("1-40 questions")
        ids = [q.id for q in self.questions]
        if len(set(ids)) != len(ids):
            raise ValueError("question ids must be unique")
        return self

    def names(self) -> list[str]:
        return [p.name for p in self.people]

    def options_for(self, q: Question) -> list[str]:
        return q.options or self.names()


class AdminUpdate(BaseModel):
    config: QuizConfig
    revealed: bool = False
    # Omit to keep the current code (or get a fresh one for a new quiz);
    # send "new" to rotate it, which invalidates the old invite link.
    join_code: Optional[str] = None


class PresentationUpdate(BaseModel):
    join_code: str
    # This is only the currently visible slide, never the full presentation.
    slide: Optional[dict] = None
    photo: Optional[str] = Field(default=None, max_length=400_000, pattern=r"^data:image/jpeg;base64,[A-Za-z0-9+/=]+$")


class WaitingVisitor(BaseModel):
    visitor: str = Field(pattern=r"^[0-9a-f]{32}$")
    x: float = Field(default=0.5, ge=0, le=1)
    y: float = Field(default=0.5, ge=0, le=1)
    vx: float = Field(default=0, ge=-4, le=4)
    vy: float = Field(default=0, ge=-4, le=4)
    hit: Optional[str] = Field(default=None, pattern=r"^[0-9a-f]{32}$")


def _active_visitors(stored: dict) -> dict:
    cutoff = int(datetime.now(timezone.utc).timestamp()) - 25
    active = {}
    for visitor, entry in stored.get("_waiting_visitors", {}).items():
        if isinstance(entry, int):
            entry = {"seen": entry, "x": 0.5, "y": 0.5, "vx": 0, "vy": 0}
        if entry["seen"] > cutoff:
            active[visitor] = entry
    return active


class JoinBody(BaseModel):
    voter: str = Field(min_length=1, max_length=40)


class AnswersBody(BaseModel):
    answers: dict[str, list[str]]
    done: bool = False


# ── storage ───────────────────────────────────────────────────────────────────

_QUIZ_COLUMNS = "id, join_code, config, revealed, closed, expires_at"


def _quiz_from_row(row) -> dict:
    return {
        "id": row["id"],
        "join_code": row["join_code"],
        "config": QuizConfig.model_validate(json.loads(row["config"])),
        "revealed": bool(row["revealed"]),
        "closed": bool(row["closed"]),
        "hosted": row["expires_at"] is not None,
    }


async def _load_quiz(db, quiz_id: int = QUIZ_ID) -> Optional[dict]:
    rows = await db.execute_fetchall(
        f"SELECT {_QUIZ_COLUMNS} FROM jaarquiz WHERE id = ?", (quiz_id,)
    )
    return _quiz_from_row(rows[0]) if rows else None


async def _quiz_by_code(db, code: str) -> dict:
    rows = await db.execute_fetchall(
        f"SELECT {_QUIZ_COLUMNS} FROM jaarquiz "
        "WHERE join_code = ? AND (expires_at IS NULL OR expires_at > ?)",
        (code, _now()),
    )
    # A wrong code looks exactly like no quiz at all.
    if not rows or not secrets.compare_digest(rows[0]["join_code"], code):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "quiz_not_found")
    return _quiz_from_row(rows[0])


async def _quiz_id(db, code: str) -> int:
    rows = await db.execute_fetchall(
        "SELECT id FROM jaarquiz WHERE join_code = ? AND (expires_at IS NULL OR expires_at > ?)",
        (code, _now()),
    )
    if not rows:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "quiz_not_found")
    return rows[0]["id"]


async def _responses(db, quiz_id: int) -> list[dict]:
    rows = await db.execute_fetchall(
        "SELECT voter, answers, done, updated_at FROM jaarquiz_responses "
        "WHERE quiz_id = ? ORDER BY voter",
        (quiz_id,),
    )
    out = []
    for r in rows:
        try:
            answers = json.loads(r["answers"] or "{}")
        except ValueError:
            answers = {}
        out.append({
            "voter": r["voter"],
            "answers": answers if isinstance(answers, dict) else {},
            "done": bool(r["done"]),
            "updated_at": str(r["updated_at"]) if r["updated_at"] is not None else None,
        })
    return out


async def _participant(db, code: str, token: Optional[str]) -> tuple[dict, dict]:
    quiz = await _quiz_by_code(db, code)
    if not token:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "token_required")
    rows = await db.execute_fetchall(
        "SELECT voter, answers, done FROM jaarquiz_responses WHERE quiz_id = ? AND token_hash = ?",
        (quiz["id"], _hash(token)),
    )
    if not rows:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "token_invalid")
    r = rows[0]
    return quiz, {
        "voter": r["voter"],
        "answers": json.loads(r["answers"] or "{}"),
        "done": bool(r["done"]),
    }


# ── results ───────────────────────────────────────────────────────────────────

def compute_results(config: QuizConfig, responses: list[dict]) -> dict:
    """Average place per person per question, plus 'self-knowledge': how far
    each participant's place for themselves was from where the others put them.

    Only aggregates leave here — no participant's own ranking is exposed."""
    responses = [r for r in responses if r["done"]]
    names = config.names()
    per_question = []
    for q in config.questions:
        options = config.options_for(q)
        places: dict[str, list[int]] = {o: [] for o in options}
        votes = 0
        for r in responses:
            order = r["answers"].get(q.id)
            if not isinstance(order, list):
                continue
            votes += 1
            for i, name in enumerate(order):
                if name in places:
                    places[name].append(i + 1)
        rows = []
        for name, p in places.items():
            if not p:
                continue
            rows.append({
                "name": name,
                "avg": round(sum(p) / len(p), 2),
                "min": min(p),
                "max": max(p),
            })
        rows.sort(key=lambda x: (sum(places[x["name"]]), x["name"]))
        previous = None
        for index, row in enumerate(rows, 1):
            total = sum(places[row["name"]])
            if total != previous:
                rank = index
            row["rank"] = rank
            previous = total
        per_question.append({"id": q.id, "votes": votes, "rows": rows})

    self_knowledge = []
    own_questions = [q for q in config.questions if not q.options]
    for r in responses:
        voter = r["voter"]
        if voter not in names:
            continue
        diffs = []
        for q in own_questions:
            mine = r["answers"].get(q.id)
            if not isinstance(mine, list) or voter not in mine:
                continue
            others = [
                o["answers"][q.id].index(voter) + 1
                for o in responses
                if o is not r and isinstance(o["answers"].get(q.id), list) and voter in o["answers"][q.id]
            ]
            if others:
                diffs.append(abs(mine.index(voter) + 1 - sum(others) / len(others)))
        if diffs:
            self_knowledge.append({"name": voter, "off_by": round(sum(diffs) / len(diffs), 2)})
    self_knowledge.sort(key=lambda x: (x["off_by"], x["name"]))

    return {
        "participants": len(responses),
        "done": sum(1 for r in responses if r["done"]),
        "questions": per_question,
        "self_knowledge": self_knowledge,
    }


def _public_config(config: QuizConfig) -> dict:
    return config.model_dump()


def compute_group_knowledge(config: QuizConfig, responses: list[dict]) -> list[dict]:
    """Score each finished ballot against the other voters' average places."""
    completed = [r for r in responses if r["done"]]
    errors: dict[str, list[float]] = {r["voter"]: [] for r in completed}
    for question in config.questions:
        options = set(config.options_for(question))
        places: dict[str, list[tuple[str, int]]] = {name: [] for name in options}
        for response in completed:
            order = response["answers"].get(question.id)
            if not isinstance(order, list):
                continue
            seen = set()
            for position, name in enumerate(order, 1):
                if isinstance(name, str) and name in options and name not in seen:
                    places[name].append((response["voter"], position))
                    seen.add(name)
        for votes in places.values():
            if len(votes) < 2:
                continue
            total = sum(position for _, position in votes)
            for voter, position in votes:
                peer_average = (total - position) / (len(votes) - 1)
                errors[voter].append(abs(position - peer_average))

    scores = [
        {"name": voter, "off_by": round(sum(gaps) / len(gaps), 2)}
        for voter, gaps in errors.items() if gaps
    ]
    return sorted(scores, key=lambda score: (score["off_by"], score["name"]))


# ── admin ─────────────────────────────────────────────────────────────────────

async def _manage_state(db, quiz: Optional[dict], with_results: bool) -> dict:
    """What the admin page (with results) and a host page (without) show."""
    if not quiz:
        return {"exists": False}
    responses = await _responses(db, quiz["id"])
    state = {
        "exists": True,
        "join_code": quiz["join_code"],
        "revealed": quiz["revealed"],
        "closed": quiz["closed"],
        "config": _public_config(quiz["config"]),
        "responses": [
            {
                "voter": r["voter"],
                "answered": sum(1 for q in quiz["config"].questions if isinstance(r["answers"].get(q.id), list)),
                "done": r["done"],
                "updated_at": r["updated_at"],
            }
            for r in responses
        ],
    }
    if with_results:
        state["results"] = compute_results(quiz["config"], responses)
        state["group_knowledge"] = compute_group_knowledge(quiz["config"], responses)
    return state


async def _admin_state(db) -> dict:
    return await _manage_state(db, await _load_quiz(db), with_results=True)


@router.get("/admin")
async def admin_get(admin=Depends(require_admin), db=Depends(db_dep)):
    return await _admin_state(db)


@router.put("/admin")
async def admin_put(body: AdminUpdate, admin=Depends(require_admin), db=Depends(db_dep)):
    raw = json.dumps(body.config.model_dump(), ensure_ascii=False)
    if len(raw.encode("utf-8")) > MAX_CONFIG_BYTES:
        raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "config_too_large")

    current = await _load_quiz(db)
    if body.join_code == "new" or not current:
        code = secrets.token_urlsafe(9)
    else:
        code = current["join_code"]

    now = _now()
    if current:
        if body.join_code == "new":
            await db.execute("UPDATE jaarquiz SET live_state = '{}', live_photo = NULL WHERE id = ?", (QUIZ_ID,))
        changed = await db.execute_fetchall(
            "UPDATE jaarquiz SET join_code = ?, config = ?, revealed = ?, updated_at = ? WHERE id = ? AND join_code = ? RETURNING id",
            (code, raw, body.revealed, now, QUIZ_ID, current["join_code"]),
        )
        if not changed:
            await db.rollback()
            raise HTTPException(409, "presentation_changed")
    else:
        await db.execute(
            "INSERT INTO jaarquiz (id, join_code, config, revealed, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (QUIZ_ID, code, raw, body.revealed, now, now),
        )
    await db.commit()
    return await _admin_state(db)


async def _publish(db, quiz_id: int, body: "PresentationUpdate") -> dict:
    # A frame and its optional cropped photo become visible in the same commit.
    raw = json.dumps(body.slide, ensure_ascii=False)
    if len(raw.encode("utf-8")) > 24_000:
        raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "config_too_large")
    for _ in range(3):
        rows = await db.execute_fetchall(
            "SELECT live_state FROM jaarquiz WHERE id = ? AND join_code = ?",
            (quiz_id, body.join_code),
        )
        if not rows:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "quiz_not_found")
        previous = rows[0]["live_state"]
        stored = json.loads(previous)
        if not body.slide or body.slide.get("type") != "intro":
            stored.pop("_waiting_visitors", None)
        if body.slide is None:
            stored.pop("_presentation", None)
        else:
            stored["_presentation"] = body.slide
        # Compare against what we read so a concurrent config edit can't be lost.
        updated = await db.execute_fetchall(
            "UPDATE jaarquiz SET live_state = ? WHERE id = ? AND join_code = ? AND live_state = ? RETURNING id",
            (json.dumps(stored, ensure_ascii=False), quiz_id, body.join_code, previous),
        )
        if updated:
            await db.execute("UPDATE jaarquiz SET live_photo = ? WHERE id = ?", (body.photo, quiz_id))
            await db.commit()
            return {"ok": True}
        await db.rollback()
    raise HTTPException(status.HTTP_409_CONFLICT, "presentation_changed")


@router.put("/admin/presentation")
async def admin_presentation(body: PresentationUpdate, admin=Depends(require_admin), db=Depends(db_dep)):
    return await _publish(db, QUIZ_ID, body)


@router.delete("/admin/responses/{voter}")
async def admin_free_name(voter: str, admin=Depends(require_admin), db=Depends(db_dep)):
    await db.execute(
        "DELETE FROM jaarquiz_responses WHERE quiz_id = ? AND voter = ?", (QUIZ_ID, voter)
    )
    await db.commit()
    return await _admin_state(db)


# ── hosted quizzes ───────────────────────────────────────────────────────────

class NewQuiz(BaseModel):
    config: QuizConfig


class HostUpdate(BaseModel):
    config: Optional[QuizConfig] = None
    # "new" rotates the invite code, which invalidates the old invite link.
    join_code: Optional[str] = None
    revealed: Optional[bool] = None


def _hosted_size_check(config: QuizConfig) -> str:
    # A hosted quiz always ranks its own people, as Leon's does: no custom
    # option lists (those stay an admin-only JSON feature).
    if any(q.options for q in config.questions):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "people_only")
    raw = json.dumps(config.model_dump(), ensure_ascii=False)
    if len(raw.encode("utf-8")) > MAX_HOSTED_CONFIG_BYTES:
        raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "config_too_large")
    return raw


async def _host_quiz(db, token: Optional[str]) -> dict:
    if not token:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "host_token_required")
    rows = await db.execute_fetchall(
        f"SELECT {_QUIZ_COLUMNS} FROM jaarquiz WHERE host_token_hash = ? AND expires_at > ?",
        (_hash(token), _now()),
    )
    if not rows:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "quiz_not_found")
    return _quiz_from_row(rows[0])


async def _sync_ballots(db, quiz_id: int, old: QuizConfig, new: QuizConfig) -> None:
    """Fit stored ballots to an edited config.

    An answer survives only if its question kept the same id, text and list
    to rank; answers to changed or removed questions are dropped, so an id
    the page reuses later starts empty instead of inheriting old votes. A
    ballot stays done only while it answers every question of the new config."""
    def signature(config: QuizConfig, q: Question) -> tuple:
        return (q.text, tuple(sorted(config.options_for(q))))

    before = {q.id: signature(old, q) for q in old.questions}
    unchanged = {q.id for q in new.questions if before.get(q.id) == signature(new, q)}
    for r in await _responses(db, quiz_id):
        answers = {qid: order for qid, order in r["answers"].items() if qid in unchanged}
        done = r["done"] and all(q.id in answers for q in new.questions)
        if answers != r["answers"] or done != r["done"]:
            await db.execute(
                "UPDATE jaarquiz_responses SET answers = ?, done = ? WHERE quiz_id = ? AND voter = ?",
                (json.dumps(answers, ensure_ascii=False), done, quiz_id, r["voter"]),
            )


async def _touch(db, quiz_id: int, **columns) -> None:
    """Write host changes and push the expiry out: a quiz in use stays."""
    columns["updated_at"] = _now()
    columns["expires_at"] = _now() + HOSTED_TTL
    assignments = ", ".join(f"{name} = ?" for name in columns)
    await db.execute(
        f"UPDATE jaarquiz SET {assignments} WHERE id = ?", (*columns.values(), quiz_id)
    )
    await db.commit()


@router.post(
    "/new",
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(rate_limit("jaarquiz-new", limit=5, window_s=3600))],
)
async def host_create(body: NewQuiz, db=Depends(db_dep)):
    raw = _hosted_size_check(body.config)
    now = _now()
    # Expired quizzes go here rather than on a timer, so nothing polls Neon.
    await db.execute("DELETE FROM jaarquiz WHERE expires_at IS NOT NULL AND expires_at <= ?", (now,))
    live = await db.execute_fetchall(
        "SELECT COUNT(*) AS n FROM jaarquiz WHERE expires_at IS NOT NULL", ()
    )
    if live and live[0]["n"] >= MAX_HOSTED_QUIZZES:
        await db.commit()
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "too_many_quizzes")
    token = secrets.token_urlsafe(24)
    rows = await db.execute_fetchall(
        "INSERT INTO jaarquiz (join_code, config, revealed, closed, host_token_hash, "
        "expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
        (secrets.token_urlsafe(9), raw, False, False, _hash(token), now + HOSTED_TTL, now, now),
    )
    await db.commit()
    state = await _manage_state(db, await _load_quiz(db, rows[0]["id"]), with_results=False)
    return {"host_token": token, **state}


@router.get("/host")
async def host_get(x_host_token: Optional[str] = Header(default=None), db=Depends(db_dep)):
    return await _manage_state(db, await _host_quiz(db, x_host_token), with_results=False)


@router.put("/host")
async def host_put(body: HostUpdate, x_host_token: Optional[str] = Header(default=None), db=Depends(db_dep)):
    quiz = await _host_quiz(db, x_host_token)
    changes: dict = {}
    if body.config is not None:
        if quiz["closed"]:
            raise HTTPException(status.HTTP_409_CONFLICT, "quiz_closed")
        changes["config"] = _hosted_size_check(body.config)
        await _sync_ballots(db, quiz["id"], quiz["config"], body.config)
    if body.join_code == "new":
        changes["join_code"] = secrets.token_urlsafe(9)
        changes["live_state"] = "{}"
        changes["live_photo"] = None
    if body.revealed is not None:
        # Making the results public only makes sense once voting is closed.
        if body.revealed and not quiz["closed"]:
            raise HTTPException(status.HTTP_409_CONFLICT, "quiz_open")
        changes["revealed"] = body.revealed
    await _touch(db, quiz["id"], **changes)
    return await _manage_state(db, await _load_quiz(db, quiz["id"]), with_results=False)


@router.post("/host/close")
async def host_close(x_host_token: Optional[str] = Header(default=None), db=Depends(db_dep)):
    """Close voting and hand the host the results, to present them.

    This is the only host route that serves results, and it closes voting
    first, so the host can't see the scores and still change their own."""
    quiz = await _host_quiz(db, x_host_token)
    if not quiz["closed"]:
        await _touch(db, quiz["id"], closed=True)
    responses = await _responses(db, quiz["id"])
    state = await _manage_state(db, await _load_quiz(db, quiz["id"]), with_results=False)
    state["results"] = compute_results(quiz["config"], responses)
    state["group_knowledge"] = compute_group_knowledge(quiz["config"], responses)
    return state


@router.post("/host/reopen")
async def host_reopen(x_host_token: Optional[str] = Header(default=None), db=Depends(db_dep)):
    quiz = await _host_quiz(db, x_host_token)
    await _touch(db, quiz["id"], closed=False, revealed=False, live_state="{}", live_photo=None)
    return await _manage_state(db, await _load_quiz(db, quiz["id"]), with_results=False)


@router.put("/host/presentation")
async def host_presentation(body: PresentationUpdate, x_host_token: Optional[str] = Header(default=None),
                            db=Depends(db_dep)):
    quiz = await _host_quiz(db, x_host_token)
    if body.slide is not None and not quiz["closed"]:
        raise HTTPException(status.HTTP_409_CONFLICT, "quiz_open")
    return await _publish(db, quiz["id"], body)


@router.delete("/host/responses/{voter}")
async def host_free_name(voter: str, x_host_token: Optional[str] = Header(default=None), db=Depends(db_dep)):
    quiz = await _host_quiz(db, x_host_token)
    await db.execute(
        "DELETE FROM jaarquiz_responses WHERE quiz_id = ? AND voter = ?", (quiz["id"], voter)
    )
    await _touch(db, quiz["id"])
    return await _manage_state(db, await _load_quiz(db, quiz["id"]), with_results=False)


@router.delete("/host", status_code=status.HTTP_204_NO_CONTENT)
async def host_delete(x_host_token: Optional[str] = Header(default=None), db=Depends(db_dep)):
    quiz = await _host_quiz(db, x_host_token)
    await db.execute("DELETE FROM jaarquiz_responses WHERE quiz_id = ?", (quiz["id"],))
    await db.execute("DELETE FROM jaarquiz WHERE id = ?", (quiz["id"],))
    await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ── participants ──────────────────────────────────────────────────────────────

@router.get("/{code}")
async def quiz_get(code: str, db=Depends(db_dep)):
    quiz = await _quiz_by_code(db, code)
    rows = await db.execute_fetchall(
        "SELECT voter FROM jaarquiz_responses WHERE quiz_id = ?", (quiz["id"],)
    )
    return {
        **_public_config(quiz["config"]),
        "revealed": quiz["revealed"],
        "closed": quiz["closed"],
        "taken": sorted(r["voter"] for r in rows),
    }


@router.post("/{code}/join", status_code=status.HTTP_201_CREATED)
async def quiz_join(code: str, body: JoinBody, db=Depends(db_dep)):
    quiz = await _quiz_by_code(db, code)
    voter = body.voter.strip()
    if voter not in quiz["config"].names():
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "unknown_voter")
    if quiz["closed"] or quiz["revealed"]:
        raise HTTPException(status.HTTP_409_CONFLICT, "quiz_closed")
    taken = await db.execute_fetchall(
        "SELECT 1 FROM jaarquiz_responses WHERE quiz_id = ? AND voter = ?", (quiz["id"], voter)
    )
    if taken:
        raise HTTPException(status.HTTP_409_CONFLICT, "voter_taken")
    token = secrets.token_urlsafe(32)
    now = _now()
    try:
        await db.execute(
            "INSERT INTO jaarquiz_responses (quiz_id, voter, token_hash, answers, done, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (quiz["id"], voter, _hash(token), "{}", False, now, now),
        )
        await db.commit()
    except Exception as exc:  # the UNIQUE (quiz_id, voter) lost a race
        if "unique" in str(exc).lower():
            raise HTTPException(status.HTTP_409_CONFLICT, "voter_taken")
        raise
    return {"token": token, "voter": voter}


@router.get("/{code}/me")
async def quiz_me(code: str, x_quiz_token: Optional[str] = Header(default=None), db=Depends(db_dep)):
    _quiz, me = await _participant(db, code, x_quiz_token)
    return me


@router.put("/{code}/me")
async def quiz_save(
    code: str,
    body: AnswersBody,
    x_quiz_token: Optional[str] = Header(default=None),
    db=Depends(db_dep),
):
    quiz, me = await _participant(db, code, x_quiz_token)
    if quiz["revealed"] or quiz["closed"]:
        raise HTTPException(status.HTTP_409_CONFLICT, "quiz_closed")
    config: QuizConfig = quiz["config"]
    by_id = {q.id: q for q in config.questions}
    answers = {}
    for qid, order in body.answers.items():
        q = by_id.get(qid)
        if q is None:
            continue  # a question removed since the page loaded; drop it
        expected = config.options_for(q)
        if sorted(order) != sorted(expected) or len(order) != len(expected):
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid_order")
        answers[qid] = order
    done = body.done and all(q.id in answers for q in config.questions)
    await db.execute(
        "UPDATE jaarquiz_responses SET answers = ?, done = ?, updated_at = ? "
        "WHERE quiz_id = ? AND token_hash = ?",
        (json.dumps(answers, ensure_ascii=False), done, _now(), quiz["id"], _hash(x_quiz_token)),
    )
    await db.commit()
    return {"voter": me["voter"], "answers": answers, "done": done}


@router.post("/{code}/waiting-room")
async def waiting_room(code: str, body: WaitingVisitor, response: Response,
                       x_quiz_token: Optional[str] = Header(default=None), db=Depends(db_dep)):
    """Anonymous, expiring tab presence shared by all API workers."""
    quiz_id = await _quiz_id(db, code)
    voter = None
    if x_quiz_token:
        rows = await db.execute_fetchall(
            "SELECT voter FROM jaarquiz_responses WHERE quiz_id = ? AND token_hash = ?",
            (quiz_id, _hash(x_quiz_token)),
        )
        if rows:
            voter = rows[0]["voter"]
    response.headers["Cache-Control"] = "no-store"
    for _ in range(3):
        rows = await db.execute_fetchall(
            "SELECT live_state FROM jaarquiz WHERE id = ? AND join_code = ?", (quiz_id, code)
        )
        if not rows:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "quiz_not_found")
        previous = rows[0]["live_state"]
        stored = json.loads(previous)
        if (stored.get("_presentation") or {}).get("type") != "intro":
            return {"visitors": []}
        visitors = _active_visitors(stored)
        now = datetime.now(timezone.utc).timestamp()
        previous_visitor = visitors.get(body.visitor)
        out_until = (previous_visitor or {}).get("out_until", 0)
        if previous_visitor is not None or len(visitors) < 40:
            visitors[body.visitor] = {
                "seen": int(now),
                "out_until": out_until,
                "voter": voter,
                "streak": (previous_visitor or {}).get("streak", 0),
                **body.model_dump(exclude={"visitor", "hit"}),
            }
            victim = visitors.get(body.hit) if body.hit != body.visitor else None
            if (
                victim and out_until <= now and victim.get("out_until", 0) <= now
                and abs(body.x - victim["x"]) <= 0.19
                and abs(body.y - victim["y"]) <= 0.16
            ):
                victim.update(out_until=now + 5, vx=0, vy=0, streak=0)
                visitors[body.visitor]["streak"] += 1
        stored["_waiting_visitors"] = visitors
        updated = await db.execute_fetchall(
            "UPDATE jaarquiz SET live_state = ? WHERE id = ? AND join_code = ? AND live_state = ? RETURNING id",
            (json.dumps(stored, ensure_ascii=False), quiz_id, code, previous),
        )
        if updated:
            await db.commit()
            return {"visitors": sorted(visitors)}
        await db.rollback()
    raise HTTPException(status.HTTP_409_CONFLICT, "presentation_changed")


@router.get("/{code}/presentation")
async def quiz_presentation(code: str, response: Response, db=Depends(db_dep)):
    rows = await db.execute_fetchall(
        "SELECT live_state FROM jaarquiz WHERE join_code = ? AND (expires_at IS NULL OR expires_at > ?)",
        (code, _now()),
    )
    if not rows:
        raise HTTPException(404, "quiz_not_found")
    state = json.loads(rows[0]["live_state"])
    response.headers["Cache-Control"] = "no-store"
    slide = state.get("_presentation")
    if slide and slide.get("type") == "intro":
        return {"slide": slide, "circles": _active_visitors(state)}
    return {"slide": slide}


@router.get("/{code}/photo/{frame_id}")
async def live_photo(code: str, frame_id: str, response: Response, db=Depends(db_dep)):
    rows = await db.execute_fetchall(
        "SELECT live_state, live_photo FROM jaarquiz WHERE join_code = ? AND (expires_at IS NULL OR expires_at > ?)",
        (code, _now()),
    )
    if not rows or not rows[0]["live_photo"]:
        raise HTTPException(404, "photo_not_found")
    frame = json.loads(rows[0]["live_state"]).get("_presentation") or {}
    if frame.get("photoId") != frame_id:
        raise HTTPException(404, "photo_not_found")
    response.headers["Cache-Control"] = "no-store"
    return {"photo": rows[0]["live_photo"]}


@router.get("/{code}/results")
async def quiz_results(code: str, db=Depends(db_dep)):
    quiz = await _quiz_by_code(db, code)
    if not quiz["revealed"]:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "not_revealed")
    return compute_results(quiz["config"], await _responses(db, quiz["id"]))
