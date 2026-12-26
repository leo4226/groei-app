from typing import List

from pydantic import BaseModel
from fastapi import APIRouter, Depends, HTTPException

from database import db_dep
from auth import get_current_account, require_admin
from services.account_deletion import (
    delete_account as delete_account_rows,
    delete_household_if_empty as _delete_household_if_empty,
)
from services.admin_audit import log_admin_action
from services.calendar_feed_cache import forget_account_feeds
from services.db_transactions import database_transaction

# Every /admin/* route requires the admin account — never add an unprotected route here.
router = APIRouter(tags=["admin"], dependencies=[Depends(require_admin)])


class BulkDeleteRequest(BaseModel):
    account_ids: List[int]


@router.get("/admin/backfill-thresholds/preview")
async def backfill_thresholds_preview(db = Depends(db_dep)):
    """Preview: count plants that backfill-thresholds would process."""
    rows = await db.execute_fetchall(
        "SELECT id FROM plants WHERE care_thresholds IS NULL AND is_active = 1"
    )
    total_active = await db.execute_fetchall(
        "SELECT id FROM plants WHERE is_active = 1"
    )
    return {
        "active_total": len(total_active),
        "missing_thresholds": len(rows),
        "has_thresholds": len(total_active) - len(rows),
    }


@router.get("/admin/backfill-care-schedules/preview")
async def backfill_care_schedules_preview(db = Depends(db_dep)):
    """Preview: count plants that backfill-care-schedules would seed.

    Matches the runner: a plant with a *switched-off* water schedule is not a
    candidate. It used to filter on `is_active = 1`, so such a plant was counted
    as needing a schedule while the seeder refused to resurrect it — a pending
    count that could never reach zero.
    """
    rows = await db.execute_fetchall(
        """SELECT p.id FROM plants p
           WHERE p.care_thresholds IS NOT NULL AND p.is_active = 1
           AND p.id NOT IN (
               SELECT DISTINCT plant_id FROM care_schedules WHERE care_type = 'water'
           )"""
    )
    total_with_thresholds = await db.execute_fetchall(
        "SELECT id FROM plants WHERE care_thresholds IS NOT NULL AND is_active = 1"
    )
    return {
        "total_with_thresholds": len(total_with_thresholds),
        "missing_schedules": len(rows),
        "has_schedules": len(total_with_thresholds) - len(rows),
    }


@router.get("/admin/photo-embeddings/preview")
async def photo_embeddings_preview(db=Depends(db_dep), account=Depends(get_current_account)):
    """How many journal photos carry no BioCLIP embedding.

    A photo uploaded while the worker was unreachable is stored and displayed
    normally but has no embedding, so it feeds neither identification nor the
    garden game. Nothing surfaced that, which is how a whole photo round could
    look successful and be inert.
    """
    missing = await db.execute_fetchall(
        """SELECT pp.id FROM plant_photos pp
             JOIN plants p ON p.id = pp.plant_id
            WHERE pp.embedding IS NULL AND p.household_id = ?""",
        (account["household_id"],),
    )
    total = await db.execute_fetchall(
        """SELECT pp.id FROM plant_photos pp
             JOIN plants p ON p.id = pp.plant_id
            WHERE p.household_id = ?""",
        (account["household_id"],),
    )
    # Embedded, species-linked, agreed-with by BioCLIP — and still not a
    # reference, because the species link arrived after the photo did.
    unanchored = await db.execute_fetchall(
        """SELECT pp.id FROM plant_photos pp
             JOIN plants p ON p.id = pp.plant_id
            WHERE pp.embedding IS NOT NULL
              AND p.species_id IS NOT NULL
              AND NOT pp.species_mismatch
              AND p.household_id = ?
              AND NOT EXISTS (
                    SELECT 1 FROM user_confirmed_embeddings u
                     WHERE u.source_plant_id = pp.plant_id
                       AND u.source_photo_url = pp.url)""",
        (account["household_id"],),
    )
    return {
        "total_photos": len(total),
        "missing_embedding": len(missing),
        "embedded": len(total) - len(missing),
        "unanchored": len(unanchored),
    }


@router.get("/admin/backfill-plant-types/preview")
async def backfill_plant_types_preview(db = Depends(db_dep)):
    """Preview: count active plants that backfill-plant-types would process."""
    rows = await db.execute_fetchall(
        "SELECT id FROM plants "
        "WHERE is_active = 1 AND plant_type IS NULL AND icon_key IS NOT NULL"
    )
    total = await db.execute_fetchall(
        "SELECT COUNT(*) as n FROM plants WHERE is_active = 1"
    )
    return {
        "total_active_plants": total[0]["n"],
        "missing_plant_type": len(rows),
    }


@router.get("/admin/accounts")
async def list_accounts(db = Depends(db_dep)):
    accounts = await db.execute_fetchall("""
        SELECT a.id, a.email, a.name, a.is_admin, a.created_at, h.name as household_name
        FROM accounts a
        JOIN households h ON a.household_id = h.id
        ORDER BY a.created_at DESC
    """)
    rows = []
    for r in accounts:
        row = dict(r)
        row["is_admin"] = bool(row["is_admin"])
        rows.append(row)
    return rows


# NB: /admin/accounts/bulk MUST be defined before /admin/accounts/{account_id},
# or the param route matches "bulk" and 422s (same trap as plants/bulk-archive).
@router.delete("/admin/accounts/bulk")
async def bulk_delete_accounts(
    body: BulkDeleteRequest,
    account=Depends(get_current_account),
    db=Depends(db_dep),
):
    ids = body.account_ids
    if not ids:
        raise HTTPException(400, "No account_ids provided")
    if account["account_id"] in ids:
        raise HTTPException(400, "Cannot delete your own account")

    placeholders = ", ".join("?" for _ in ids)
    targets = await db.execute_fetchall(
        f"SELECT id, household_id, name FROM accounts WHERE id IN ({placeholders})",
        tuple(ids),
    )
    if len(targets) != len(ids):
        found = {t["id"] for t in targets}
        missing = [i for i in ids if i not in found]
        raise HTTPException(404, f"Accounts not found: {missing}")

    # One unit: a failure halfway used to leave accounts half-deleted
    # (asyncpg autocommits each statement).
    households_cleared = 0
    async with database_transaction(db):
        for t in targets:
            await _delete_account(db, dict(t))

        # Households only disappear once their last account is gone.
        for hid in {t["household_id"] for t in targets}:
            if await _delete_household_if_empty(db, hid):
                households_cleared += 1
    for t in targets:
        forget_account_feeds(t["id"])

    names = [t["name"] for t in targets]
    result = {"status": "deleted", "account_ids": ids, "names": names, "households_cleared": households_cleared}
    await log_admin_action(db, account, "bulk_delete_accounts", target=", ".join(names), detail={"account_ids": ids, "households_cleared": households_cleared})
    return result


@router.delete("/admin/accounts/{account_id}")
async def delete_account(account_id: int, account = Depends(get_current_account), db = Depends(db_dep)):
    target = await db.execute_fetchall(
        "SELECT id, household_id, name FROM accounts WHERE id = ?", (account_id,)
    )
    if not target:
        raise HTTPException(404, "Account not found")
    if target[0]["id"] == account["account_id"]:
        raise HTTPException(400, "Cannot delete your own account")

    target_row = dict(target[0])
    household_id = target_row["household_id"]
    async with database_transaction(db):
        await _delete_account(db, target_row)
        household_deleted = await _delete_household_if_empty(db, household_id)
    forget_account_feeds(account_id)

    result = {"status": "deleted", "account_id": account_id, "name": target_row["name"], "household_deleted": household_deleted}
    await log_admin_action(db, account, "delete_account", target=f"{target_row['name']} (id={account_id})", detail={"household_deleted": household_deleted})
    return result


async def _delete_account(db, target: dict):
    """Delete one account and everything owned by it personally — but NOT the
    household's shared data. target: {id, household_id, name}."""
    await delete_account_rows(db, target["id"])
