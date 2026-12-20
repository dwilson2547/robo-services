"""Per-vehicle road scales

The factor that brings a vehicle's road-roughness readings to the baseline road.py was
calibrated on (docs/plans/2026-12-19-road-quality.md), from a date: a new mount or sensor
starts a new row, and drives before it keep the old factor. A drive uses the latest row from
on or before its start; a vehicle without one is on the baseline (1.0).

Revision ID: 0013
Revises: 0012
Create Date: 2026-12-20
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0013"
down_revision: Union[str, None] = "0012"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "vehicle_road_scales",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("vehicle_id", sa.Integer(), sa.ForeignKey("vehicles.id", ondelete="CASCADE"), nullable=False),
        sa.Column("valid_from", sa.DateTime(timezone=True), nullable=False),
        sa.Column("scale", sa.Float(), nullable=False),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint("vehicle_id", "valid_from", name="uq_vehicle_road_scales_from"),
        sa.CheckConstraint("scale > 0", name="ck_vehicle_road_scales_positive"),
    )
    op.create_index("ix_vehicle_road_scales_vehicle_id", "vehicle_road_scales", ["vehicle_id"])


def downgrade() -> None:
    op.drop_index("ix_vehicle_road_scales_vehicle_id", table_name="vehicle_road_scales")
    op.drop_table("vehicle_road_scales")
