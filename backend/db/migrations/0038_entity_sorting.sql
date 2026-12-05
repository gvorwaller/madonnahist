-- 0038_entity_sorting.sql
-- Sorting a crowded name with Claude (td-2b4172,
-- docs/2026-12-04-entity-sorting-plan.md Part 3).
--
-- "Sort these days with Claude" on a name like "David": Claude reads each
-- of its days and proposes which David it is about, "not a person", or
-- "can't tell". The admin accepts proposals in groups; nothing moves until
-- then, and every move goes through the Parts 1-2 code (entity-graph.ts).
--
--   entity_sort_runs       one sorting of one name. 'building' while its
--                          batches are asked, 'ready' when every batch is
--                          answered (the one the page shows), 'replaced'
--                          when a later run became ready, 'abandoned' by
--                          "Start over". At most one building and one ready
--                          run per name (partial unique indexes); promoting
--                          building -> ready and ready -> replaced happens in
--                          one transaction (app code).
--                          `candidates` is the snapshot of the people Claude
--                          chose from: [{id, name, noteFp}].
--                          `only_days` is set for "Re-ask Claude about the
--                          skipped days": the run covers just those, and on
--                          completion the old ready run's other unaccepted
--                          proposals are carried into it.
--   entity_sort_batches    the run's days, frozen at creation, 25 per batch.
--                          One request asks one batch: it claims it with a
--                          token ('claimed'), and stores the answer only if
--                          it still holds that claim, so a reclaimed batch's
--                          late answer is discarded. A claim older than two
--                          minutes can be taken over. Three failed attempts
--                          make it 'failed' until "Try again".
--   entity_sort_proposals  one per day per run. `evidence_fp` is the digest
--                          of the day's text, note and links Claude read;
--                          acceptance recomputes it and leaves a changed day
--                          out. `proposed_name` / `note_fp` are the person's
--                          name and "Who is this?" note as Claude saw them:
--                          a renamed person leaves the day out, a changed
--                          note only warns (Gaylon, 2026-12-04).
--                          `batch_no` is NULL for a proposal carried from an
--                          earlier run. `skipped_*` records why an accept
--                          left the day out; `consumed_*` that it was moved
--                          or removed.
--
-- Every foreign key to entities, calendar_days or a run is ON DELETE
-- CASCADE (AGY2 2): SET NULL would break the person/proposed_entity_id
-- CHECK, and RESTRICT would stop an unused proposed name from ever being
-- deleted. A deleted candidate's proposals simply disappear.
--
-- Grants: 0004's default privileges give the app SELECT/INSERT/UPDATE/
-- DELETE and the worker SELECT on new tables, and both USAGE/SELECT/UPDATE
-- on new sequences. The worker has no business here (CODEX 5, AGY2
-- addendum 5): revoke everything, then give the app exactly that.

CREATE TABLE entity_sort_runs (
  id            BIGSERIAL PRIMARY KEY,
  entity_id     BIGINT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  status        TEXT NOT NULL CHECK (status IN ('building', 'ready', 'replaced', 'abandoned')),
  candidates    JSONB NOT NULL CHECK (jsonb_typeof(candidates) = 'array'),
  only_days     INT[],
  prompt_version TEXT NOT NULL,
  model         TEXT NOT NULL,
  created_by    INT REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at  TIMESTAMPTZ,
  -- A ready or replaced run finished; a building one hasn't. An abandoned one may have either.
  CHECK (status = 'abandoned' OR ((status IN ('ready', 'replaced')) = (completed_at IS NOT NULL)))
);
CREATE UNIQUE INDEX idx_entity_sort_runs_one_building ON entity_sort_runs(entity_id) WHERE status = 'building';
CREATE UNIQUE INDEX idx_entity_sort_runs_one_ready ON entity_sort_runs(entity_id) WHERE status = 'ready';
CREATE INDEX idx_entity_sort_runs_entity ON entity_sort_runs(entity_id, id);

CREATE TABLE entity_sort_batches (
  run_id        BIGINT NOT NULL REFERENCES entity_sort_runs(id) ON DELETE CASCADE,
  batch_no      INT NOT NULL CHECK (batch_no >= 1),
  day_ids       INT[] NOT NULL CHECK (cardinality(day_ids) BETWEEN 1 AND 25),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'done', 'failed')),
  claim_token   TEXT,
  claimed_at    TIMESTAMPTZ,
  attempts      INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error    TEXT CHECK (length(last_error) <= 300),
  model         TEXT,
  input_tokens  INT,
  output_tokens INT,
  done_at       TIMESTAMPTZ,
  PRIMARY KEY (run_id, batch_no),
  CHECK ((status = 'claimed') = (claim_token IS NOT NULL AND claimed_at IS NOT NULL)),
  CHECK ((status = 'done') = (done_at IS NOT NULL))
);

CREATE TABLE entity_sort_proposals (
  run_id             BIGINT NOT NULL REFERENCES entity_sort_runs(id) ON DELETE CASCADE,
  day_id             INT NOT NULL REFERENCES calendar_days(id) ON DELETE CASCADE,
  batch_no           INT,
  kind               TEXT NOT NULL CHECK (kind IN ('person', 'not_person', 'unsure')),
  proposed_entity_id BIGINT REFERENCES entities(id) ON DELETE CASCADE,
  proposed_name      TEXT,
  note_fp            TEXT,
  reason             TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 200),
  evidence_fp        TEXT NOT NULL,
  skipped_at         TIMESTAMPTZ,
  skipped_reason     TEXT CHECK (length(skipped_reason) <= 300),
  consumed_at        TIMESTAMPTZ,
  consumed_by        INT REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (run_id, day_id),
  CHECK ((kind = 'person') = (proposed_entity_id IS NOT NULL)),
  CHECK ((kind = 'person') = (proposed_name IS NOT NULL)),
  CHECK ((skipped_at IS NULL) = (skipped_reason IS NULL)),
  CHECK (consumed_at IS NULL OR kind <> 'unsure')
);
CREATE INDEX idx_entity_sort_proposals_entity ON entity_sort_proposals(proposed_entity_id);
CREATE INDEX idx_entity_sort_proposals_day ON entity_sort_proposals(day_id);

REVOKE ALL ON entity_sort_runs, entity_sort_batches, entity_sort_proposals
  FROM madonnahist_app, madonnahist_worker;
REVOKE ALL ON SEQUENCE entity_sort_runs_id_seq FROM madonnahist_app, madonnahist_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON entity_sort_runs, entity_sort_batches, entity_sort_proposals TO madonnahist_app;
GRANT USAGE, SELECT ON SEQUENCE entity_sort_runs_id_seq TO madonnahist_app;
