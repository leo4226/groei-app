"""Direct Outlook link: Floreren writes care events into the member's Outlook.

The ICS feed is only as fresh as Outlook's own polling (hours). A member can
now sign in with Microsoft once, and Floreren keeps a separate "Floreren"
calendar in their Outlook up to date. See services/outlook_sync.py.

- `outlook_connections`: one per account. The Microsoft refresh token is stored
  encrypted (key derived from JWT_SECRET), never in plain text.
- `outlook_events`: which Outlook event belongs to which care moment, and a
  hash of what was last sent, so a sync only sends differences.
  `event_id` is NULL while a create has been sent but not yet confirmed.

New tables only; existing data is untouched.

Revision ID: 0087
Revises: 0086
Create Date: 2026-12-26
"""
from alembic import op

revision = "0087"
down_revision = "0086"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        """
        CREATE TABLE IF NOT EXISTS outlook_connections (
            account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
            refresh_token_enc TEXT NOT NULL,
            calendar_id TEXT NOT NULL,
            outlook_address TEXT,
            config_json TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reconnect')),
            last_error TEXT,
            last_synced_at TIMESTAMP,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    op.execute(
        """
        CREATE TABLE IF NOT EXISTS outlook_events (
            account_id INTEGER NOT NULL
                REFERENCES outlook_connections(account_id) ON DELETE CASCADE,
            uid TEXT NOT NULL,
            event_date DATE NOT NULL,
            event_id TEXT,
            transaction_id TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            PRIMARY KEY (account_id, uid)
        )
        """
    )


def downgrade() -> None:
    op.execute("DROP TABLE IF EXISTS outlook_events")
    op.execute("DROP TABLE IF EXISTS outlook_connections")
