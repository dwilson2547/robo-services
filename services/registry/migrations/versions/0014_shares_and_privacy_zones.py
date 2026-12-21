"""Shares and privacy zones

A drive, or every drive of a car, shared view-only with one person who has signed in
(`shares`), and the circles an owner keeps to themselves (`privacy_zones`): every view of
their drives but their own leaves out what lies inside one (docs/plans/2026-12-20-canstream-web.md,
step 3). New tables only: nothing existing changes.

Revision ID: 0014
Revises: 0013
Create Date: 2026-12-20
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0014"
down_revision: Union[str, None] = "0013"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "shares",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("owner_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("grantee_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("session_pk", sa.Integer(), sa.ForeignKey("sessions.id", ondelete="CASCADE"), nullable=True),
        sa.Column("vehicle_id", sa.Integer(), sa.ForeignKey("vehicles.id", ondelete="CASCADE"), nullable=True),
        sa.Column("include_live", sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column("ends_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("hidden_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.CheckConstraint("(session_pk IS NULL) <> (vehicle_id IS NULL)", name="ck_shares_one_target"),
        sa.CheckConstraint("grantee_id <> owner_id", name="ck_shares_not_self"),
    )
    op.create_index("ix_shares_owner_id", "shares", ["owner_id"])
    op.create_index("ix_shares_grantee_id", "shares", ["grantee_id"])
    op.create_index("uq_shares_open_session", "shares", ["session_pk", "grantee_id"], unique=True,
                    postgresql_where=sa.text("revoked_at IS NULL"))
    op.create_index("uq_shares_open_vehicle", "shares", ["vehicle_id", "grantee_id"], unique=True,
                    postgresql_where=sa.text("revoked_at IS NULL"))

    op.create_table(
        "privacy_zones",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("owner_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("name", sa.String(100), nullable=False),
        sa.Column("lat", sa.Float(), nullable=False),
        sa.Column("lon", sa.Float(), nullable=False),
        sa.Column("radius_m", sa.Float(), nullable=False),
        sa.Column("shift_north_m", sa.Float(), nullable=False),
        sa.Column("shift_east_m", sa.Float(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.CheckConstraint("radius_m > 0", name="ck_privacy_zones_radius"),
    )
    op.create_index("ix_privacy_zones_owner_id", "privacy_zones", ["owner_id"])


def downgrade() -> None:
    op.drop_index("ix_privacy_zones_owner_id", table_name="privacy_zones")
    op.drop_table("privacy_zones")
    op.drop_index("uq_shares_open_vehicle", table_name="shares")
    op.drop_index("uq_shares_open_session", table_name="shares")
    op.drop_index("ix_shares_grantee_id", table_name="shares")
    op.drop_index("ix_shares_owner_id", table_name="shares")
    op.drop_table("shares")
