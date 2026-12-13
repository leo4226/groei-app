"""Jaarquiz: let anyone host their own quiz (floreren.app/jaarquiz#nieuw).

Until now there was one quiz, row id 1, managed with the Floreren admin login.
Hosted quizzes are extra rows, each managed through a secret host link:

- `id` gets a sequence that starts after the existing rows, so id 1 stays the
  admin's quiz.
- `host_token_hash`: SHA-256 of the host link's secret (NULL for the admin quiz).
- `closed`: voting is closed. A host closes it when they start presenting,
  which is also the first moment the results leave the server for them.
- `expires_at`: hosted quizzes are removed lazily after this (NULL = never).

Existing data is untouched. See routers/jaarquiz.py.

Revision ID: 0086
Revises: 0085
Create Date: 2026-12-13

"""
from alembic import op

revision = "0086"
down_revision = "0085"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("CREATE SEQUENCE IF NOT EXISTS jaarquiz_id_seq OWNED BY jaarquiz.id")
    # nextval() returns max(id)+1, and at least 2: id 1 is the admin's quiz.
    op.execute("SELECT setval('jaarquiz_id_seq', GREATEST(1, (SELECT COALESCE(MAX(id), 1) FROM jaarquiz)))")
    op.execute("ALTER TABLE jaarquiz ALTER COLUMN id SET DEFAULT nextval('jaarquiz_id_seq')")
    op.execute("ALTER TABLE jaarquiz ADD COLUMN IF NOT EXISTS host_token_hash TEXT UNIQUE")
    op.execute("ALTER TABLE jaarquiz ADD COLUMN IF NOT EXISTS closed BOOLEAN NOT NULL DEFAULT FALSE")
    op.execute("ALTER TABLE jaarquiz ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP")
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_jaarquiz_expires_at ON jaarquiz (expires_at) "
        "WHERE expires_at IS NOT NULL"
    )


def downgrade() -> None:
    op.execute("DELETE FROM jaarquiz WHERE id <> 1")
    op.execute("DROP INDEX IF EXISTS ix_jaarquiz_expires_at")
    op.execute(
        "ALTER TABLE jaarquiz DROP COLUMN expires_at, DROP COLUMN closed, DROP COLUMN host_token_hash"
    )
    op.execute("ALTER TABLE jaarquiz ALTER COLUMN id DROP DEFAULT")
    op.execute("DROP SEQUENCE IF EXISTS jaarquiz_id_seq")
