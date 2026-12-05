-- 0037_day_entity_block_reason.sql
-- Sorting a crowded name (td-7e04c0, docs/2026-12-04-entity-sorting-plan.md
-- Part 2): "Not a person" removes a day's link without moving it anywhere.
--
-- day_entity_blocks.reason says which decision left the block:
--   'moved'    the day was moved to another name (every block before this
--              migration came from a move, hence the default);
--   'removed'  the admin said the day isn't about this name at all. Only
--              these show under "Removed days" with "Put back".
--
-- A merge carries blocks to the survivor (entity-graph.ts absorb). When
-- both families block the same day, 'removed' wins and brings its
-- blocked_by/blocked_at, so the app needs UPDATE on those three columns
-- (0036 gave it SELECT, INSERT, DELETE only). The worker keeps SELECT.

ALTER TABLE day_entity_blocks
  ADD COLUMN reason TEXT NOT NULL DEFAULT 'moved' CHECK (reason IN ('moved', 'removed'));

GRANT UPDATE (reason, blocked_by, blocked_at) ON day_entity_blocks TO madonnahist_app;
