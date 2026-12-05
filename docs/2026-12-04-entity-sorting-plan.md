# Sorting a crowded name: move days in bulk, "Not a person", and Claude sorting

Status: plan, reviewed by CODEX9 (findings tagged `[CODEX n]`) and AGY2 (`[AGY2 n]`). Awaiting Gaylon's go-ahead. No code yet.

## Context

On Find duplicates (`/admin/entities/cleanup`), a bare first name like "David" collects days that belong to several different people: David & Carol, Dana's son David, others, and even "FHE on David and Goliath". The only fix today is "Not this one → move to…" on each day, one at a time. For "David" that's too tedious.

Most days carry a clue next to the name ("& Carol", "Seth, Daniel"). This plan lets Gaylon use those clues to move many days at once (1), drop links that aren't people (2), and then have Claude propose who each leftover day is about, reviewed in groups (3). Goal: more accurate people links, less of Gaylon's time.

## What Gaylon will see (plain version)

On a name's list of days (Find duplicates and /admin/entities):

1. **A clue box: "Show only days that also mention: [ Carol ]".** The list shrinks to the days that have that word, with the clue highlighted. A button **"Move all 23 to…"** moves them together, after a confirm box naming the count and the person. Over 500 matches: "Move the first 500 of 612", then the rest.
2. **A new name on the spot.** In "move to…", if the right David doesn't exist yet, type "David Vorwaller" and choose **Create "David Vorwaller"**. He's created and used.
3. **"Not a person"** on each day ("Not a place" / "Not an event" for those), and "Remove all 23 shown" with the clue box. The link goes away and stays gone, even when the day is read again later. A **"Removed days (N)"** list can put any back, and stays reachable even after the last day is removed.
4. **"Sort these days with Claude"** on a name with many days. First you see which Davids Claude will choose from, and can add others. Press Sort; a progress line shows it working. Then the proposals appear in groups: "David Vorwaller: 31 days", "David (Dana's son): 12", "Not a person: 1", "Can't tell: 40". Person groups get **"Move these 31"**, the "Not a person" group gets **"Remove these 1"**; open a group to leave days out first. "Can't tell" days stay on plain "David".
5. **A one-line "Who is this?" note** on each person (e.g. "Gaylon's brother; wife Carol"). Claude reads it when sorting.

After each action the page says what happened, including any day it left alone and why (e.g. "2 left on David: you'd earlier said they aren't David Vorwaller"). The diary text itself never changes. Removals have "Put back". A move is reversed by moving the day back. That puts the day back on the original name, linked directly by hand, even if it used to be linked automatically or through a nickname [CODEX 3, AGY2 9].

## Build order

1+2 first (no AI, ships alone), then 3. Review: CODEX9, then AGY2, then Gaylon approves. td issue created at the start.

## Shared rules for every write (Parts 1–3)

- **Lock order** [CODEX 4, 6]: graph advisory lock → day advisory locks (sorted ids) → `SELECT … FROM calendar_days WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE` (row locks; NO KEY so foreign-key checks from OCR/draft inserts aren't blocked, matching entity-graph.ts:100–106 [AGY2 6]; so a correction or note save can't change the text between our check and our write: correction writes update these rows outside the advisory locks, `src/routes/correct/day/[date]/+page.server.ts:178–186,287`) → validate → create a new name if asked → write → audit. Then nothing is created before the checks pass, and a rollback leaves nothing behind.
- **Canonical names only** for bulk and remove actions [CODEX 7]. Alias cards keep today's per-day move only; reads of an alias show its direct days but writes act on the whole family, so bulk there would surprise.
- **Exact ids** [CODEX 8]: the client posts the day ids it showed (deduplicated, at most 500). The server never acts on "whatever matches now".
- **Results report** every day left out and why.
- **Destination blocks** [AGY2 1]: one shared `moveDaysLocked` with an `overrideDestinationBlock` option. A single-day "move to…" is an explicit choice by hand, so it clears a destination block as today (this is what makes "move it back" work). Bulk moves and Claude groups leave destination-blocked days out and report them; Gaylon can still move any of those by hand.
- **Timestamps used as versions** are read as `col::text` and compared as `= $n::timestamptz`, never round-tripped through a JS Date, which drops microseconds [AGY2 3].

## Fixes to existing code on the same pages [AGY2 8]

- `src/routes/admin/entities/+page.svelte:280,322,415,458`: the four forms use relative actions (`?/rename` etc.); make them absolute (Safari bfcache rule).
- Same page, line ~371: the red Delete shows whenever there are no days, even when the name can't be deleted (blocks, notes, aliases). Compute `is_unused` with `UNUSED_SQL` in `+page.server.ts` and show Delete only then. This matters right after "Not a person" removes a name's last day.
- `rename` (`+page.server.ts:72–101`): parse the id with `toId`, and move the write into `entity-graph.ts` under `lockGraph` with a row lock, since Part 3 checks candidate names when a group is accepted.
- `EntityMentions.svelte`: `more()`'s `finally` gets the same `mine === seq` guard as `refresh()`; the list depth resets when the clue changes, so clearing a 500-match clue doesn't fetch 500 unfiltered rows; on an alias card the move label names the family it really acts on.
- `entity-evidence.ts:101`: `text || note || ''`, so an empty corrected text with a note still gets a snippet.

## Part 1: clue filter, bulk move, new name

**Server**
- `src/lib/server/entity-evidence.ts` `familyDays()`: optional `clue`. Match on `corrected_text` and `day_narrative`, case-insensitive. Build the pattern from the regex-escaped clue with each whitespace run turned into `\s+`, since cell text has line breaks ("& Carol" must match "&\nCarol"). Add a `(^|[^[:alnum:]])` boundary before the clue only if it starts with a letter or digit, and `($|[^[:alnum:]])` after only if it ends with one, so "Dan" doesn't match "Dana" but "& Carol" still matches "David&Carol" [CODEX 8, AGY2 4]. Clue trimmed, 1–40 chars. Return `total` as `COUNT(DISTINCT day)`. Snippet: when the clue isn't inside the name's snippet, return a second snippet around the clue.
- `[id]/mentions/+server.ts`: `?clue=`, returns `total`.
- `src/lib/server/entity-graph.ts`:
  - `moveDaysLocked(client, dayIds, fromId, toId, userId, opts)`: the per-day steps of today's `moveDay` (lines 404–450) on an already-locked client. `moveDay` becomes a wrapper around it, so there's one path.
  - Per day, under the locks: still linked to the from family (else the whole manual move is refused: "N days changed since you looked. Reload."); clue (if one was used) still matches (same refusal); destination has a block on that day (Gaylon said earlier "not this person") → in bulk, left out and reported, not cleared [CODEX 6, AGY2 1]; day already linked to the destination → just loses the from link, reported as "already linked to X" [CODEX 3].
  - `createEntityLocked(client, name, type)`: after the locks. Name trimmed, at most 100 characters (`MAX_DISPLAY_NAME_LENGTH`) [AGY2 5]. Slug via `slugifyTagLabel` (`src/lib/server/tags.ts`); empty slug refused. `INSERT … ON CONFLICT (entity_type, slug) DO NOTHING RETURNING id`; on conflict, refuse naming the existing name, or its canonical name if it's an alias [CODEX 4].
- `src/routes/admin/entities/+page.server.ts`: `moveDays` action {dayIds, fromId, clue?, toId | newName}.

**UI** (`src/lib/components/EntityMentions.svelte`)
- Clue box, debounced. With a clue, load all matches (cursor, up to 500) and show "N days". Editing the clue closes any open confirm and clears the selection; "Move all" is disabled while loading, debouncing or after a failed page; the confirm box freezes the ids it shows [CODEX 8]. Late or out-of-order answers are dropped (extend the existing `seq` guard).
- "Move all N to…": `EntityPicker` plus "New name". Modal confirm. Absolute action `/admin/entities?/moveDays`. Focus goes to the list heading after the list shrinks.
- Per-day move also gets "New name".

## Part 2: "Not a person" and Put back

**Migration `0037_day_entity_block_reason.sql`**
- `day_entity_blocks.reason TEXT NOT NULL DEFAULT 'moved' CHECK (reason IN ('moved','removed'))`. Existing blocks all came from moves.
- `GRANT UPDATE (reason, blocked_by, blocked_at) ON day_entity_blocks TO madonnahist_app` (today it has SELECT/INSERT/DELETE only: 0036:82–87) [CODEX 1, AGY2 5].

**Server**
- `removeDaysLocked`: the move steps minus the insert. Block written with `ON CONFLICT (day_id, entity_id) DO UPDATE SET reason = 'removed', blocked_by = EXCLUDED.blocked_by, blocked_at = NOW()`, so removing a day that already had a 'moved' block records the removal [AGY2 5]. Same checks and refusals as Part 1.
- **Merges and aliases keep removals** [CODEX 1]: `absorb()` (entity-graph.ts:220–231, used by both merge and setAlias) copies `reason`, `blocked_by` and `blocked_at` with each block. When both families block the same day, 'removed' wins (it's the stronger statement), taking the removal's `blocked_by`/`blocked_at` [AGY2 5]. `settleBlocks()` keeps its rule: an explicit human link beats any block.
- **Put back** [CODEX 2]: posts {dayId, entityId, blockedAt shown, read as `blocked_at::text`}. Under the locks: entity must be canonical; `DELETE FROM day_entity_blocks WHERE day_id=$1 AND entity_id=$2 AND reason='removed' AND blocked_at=$3::timestamptz RETURNING` [AGY2 3]. Zero rows → "This day changed since you looked. Reload." and nothing else happens. Otherwise insert the human link, clear cleanup checks, audit.
- `GET /admin/entities/[id]/removed`: the name's 'removed' blocks with date, snippet and `blocked_at`.
- **Reachable after the last removal** [CODEX 7]: `/admin/entities` shows "N removed" on the row whether or not any days remain, and the entries panel opens when either count is above zero (today it needs live days: `+page.svelte:305`). EntityMentions shows the Removed list even when no days are left. The cleanup page links to the name on /admin/entities when its group has gone.
- The extractor already skips blocked names on re-accept and holds the day lock (`backend/workers/enrichment-worker.ts:378–445`); no worker change.

**UI**: "Not a person" (wording by type), "Remove all N shown" with a confirm, collapsed "Removed days (N)" with "Put back". 44px targets, color + text, AAA contrast.

## Part 3: Claude sorting

**Migration `0038_entity_sorting.sql`**: app SELECT/INSERT/UPDATE/DELETE; explicit `REVOKE ALL … FROM madonnahist_worker` on all three tables and their sequences, since 0004 grants the worker SELECT by default [CODEX 5, AGY2 addendum 5]. Three tables (AGY2 first suggested two, then withdrew it; a batch table is kept because it gives each batch its own retry count and error, so a failing batch shows instead of looping [AGY2 addendum]):
- `entity_sort_runs`: id, `entity_id` FK, `status` ('building'|'ready'|'replaced'|'abandoned'), `candidates` JSONB snapshot (id, name, note hash), created_by, created_at, completed_at. Partial unique indexes: one `'ready'` run per entity, one `'building'` run per entity. Promoting building → ready and the old ready → replaced happen in one transaction.
- `entity_sort_batches`: (run_id FK, batch_no) PK, `day_ids INT[]` frozen at run creation (25 days each), `status` ('pending'|'claimed'|'done'|'failed'), `claim_token`, `claimed_at`, `attempts`, `last_error`.
- `entity_sort_proposals`: (run_id FK, day_id FK) PK, `batch_no`, `kind` ('person'|'not_person'|'unsure'), `proposed_entity_id` FK nullable, `CHECK ((kind='person') = (proposed_entity_id IS NOT NULL))`, `reason`, `evidence_fp`, `consumed_at`, `consumed_by`. Index on `proposed_entity_id`.
- Every foreign key above is `ON DELETE CASCADE`. SET NULL would break the CHECK, and RESTRICT would stop an unused proposed name from ever being deleted; a deleted candidate's proposals simply disappear [AGY2 2].
- Starting Sort when a 'building' run exists resumes it. "Start over" marks a building run 'abandoned', but only when its batches have no live claim.

**Candidates** [CODEX 9]: canonical people whose normalized first word matches the source's (so a zero-day new name or a "not the same" name still counts), plus names Gaylon adds on the page, minus the source. Not `loadGroups`, which is a duplicate finder that drops those.

**Evidence per day** [CODEX 9]: labelled, bounded excerpts of both the corrected text and the day's note around the name, each marked missing when the name isn't found. `evidence_fp` = md5 over a length-prefixed encoding of text, note and the day's sorted entity link ids, from the same read that built the prompt [CODEX 6]. One shared helper computes it for both prompting and acceptance [AGY2 addendum 4].

**Running** [CODEX 10, AGY2 7 + addendum 3]: "Sort" creates a 'building' run and its batches. The page loops one `POST …/sort/step` at a time (pattern of `cleanup/+page.svelte:187–207`). Each step claims one 'pending' batch, or a 'claimed' one whose claim is older than 2 minutes (`claimed_at < NOW() - interval '2 minutes'`, same token pattern as `entity-cleanup.ts:315–331`), and adds one to `attempts`. It makes one `completeBounded()` call (`src/lib/server/llm.ts`) with `ENTITY_CHECK_MODEL` and `maxTokens` 4096 (40 days could crowd the 40-second deadline and today's 3000-token cap [AGY2 7]). Answers are parsed strictly against the batch's `day_ids`: each exactly once; unknown candidate ids become 'unsure'. Proposals are written and the batch set 'done' in one transaction guarded by `WHERE run_id=$1 AND batch_no=$2 AND status='claimed' AND claim_token=$3`, so a late answer after a reclaim is discarded. A failed call records `last_error`; after 3 attempts the batch is 'failed', the page shows it with "Try again", and the run can't complete until it succeeds. When every batch is 'done', the run becomes 'ready' and the old ready run 'replaced', in one transaction. The page can resume after a disconnect, and two tabs can't pay for the same batch. Stub answers for `MADONNAHIST_LLM_STUB=1`. Prompt: answer "unsure" unless the text gives a real clue, and for a day naming two of the same first name.

**Accepting a group** [CODEX 5, 6]: posts {runId, kind, targetId, dayIds}. Under the shared locks the server loads exactly those proposal rows: run must be the entity's 'ready' run, the source name must still be canonical (not merged or aliased since), rows unconsumed and in that group, else refused with no changes [AGY2 addendum 4]. Per day it recomputes `evidence_fp`; for 'person' rows it also checks the candidate is still canonical with the same name (a new name can mean a different person). A changed note does **not** skip days: improving a note is natural while reviewing, so the group shows "note changed since Claude sorted" as a warning instead (Gaylon, 2026-12-04). Days that fail a check, or are destination-blocked, are left out, stay unconsumed, and come back with a reason for each day.

**Re-ask about skipped days** (Gaylon, 2026-12-04): the results show "Re-ask Claude about the N skipped days". It starts a new run over just those days that are still on the name, with the current candidates. Days already accepted from the current run aren't asked again. When that run completes it becomes the 'ready' run; unconsumed proposals from the old run that weren't re-asked are carried into it, so nothing already proposed is lost. Then it moves or removes through `moveDaysLocked`/`removeDaysLocked`, and marks rows consumed with an audit row in the same transaction. 'unsure' rows can't be accepted.

**Person note** [CODEX 11, AGY2 5]: `entities.metadata.note`, at most 200 characters, edited with `jsonb_set` so other keys survive; clearing it removes the key (`metadata - 'note'`) rather than saving an empty string; audited. `UNUSED_SQL` (entity-graph.ts:67–73) also excludes names with a note. Notes are carried in `absorb()`, so both merge and setAlias move them: a lone note moves to the survivor; two notes are joined as "survivor note / Other Name: other note" (shown in the merge confirm).

**UI**: `src/routes/admin/entities/[id]/sort/+page.svelte` (+ server), linked as "Sort these days with Claude" on canonical person names with 20+ days. Candidates with notes and "Add a person", "Sort" with a progress line per batch, groups with "Move these N" and per-day "Leave this one out", "Can't tell" last with no action.

## Verification

Test stack only (`.env.test`, port 15434, `--mode test`, `MADONNAHIST_LLM_STUB=1`). Extend `scripts/test-entity-cleanup.mjs` (self-provisioning "zqxdup" fixtures, cleanup in `finally`):

- Existing-code fixes: Delete hidden for a zero-day name that has a block or note; rename of a candidate between sort and accept skips that group's days; absolute actions survive Safari Back.
- Part 1: whole-word and punctuation clues (`Dan` vs `Dana`, `& Carol`, `David&Carol`, a clue across a line break, regex characters); single-day move back over a 'moved' block works, bulk leaves it out; bulk moves exactly the posted ids; a stale day refuses the whole move; text edited by a second connection while the move waits on the row lock is seen; destination-blocked days left out and reported; pre-existing human and AI destination links; create-and-move from two connections, no orphan name after rollback; duplicate or empty-slug name refused; 501 matches.
- Part 2: remove then re-extract stays removed; removing a day with an existing 'moved' block records 'removed'; Put back matches a microsecond `blocked_at`; Put back double submit, stale tab after remove→restore→move and remove→restore→remove makes zero changes; merge and setAlias with mixed reasons keep 'removed'; remove last day → reload → Put back.
- Part 3: a batch failing 3 times shows as failed and blocks completion, then "Try again" succeeds; a reclaimed batch's late answer is discarded; two tabs pressing Sort get one building run; source merged after sorting refuses acceptance; skipped days stay unconsumed with reasons; deleting an unused proposed name drops its proposals and doesn't fail; setAlias carries a note; clearing a note removes the key; old tab accepting after a rerun refused; overlapping accepts; replay after a day moves back; a day from another group or an 'unsure' row refused; batch timeout, late answer, retry, two tabs one payment; a new zero-day person and a "not the same" person offered as candidates; a clue only in the note reaches Claude; note-only person survives unused cleanup; merges with one and two notes.
- Viewer role refused on every new action and endpoint.
- `npm run test:db:enrichment`, `npm run test:db:invariants`, `npm run check` (0 warnings).
- Safari (safaridriver): clue box with slow and out-of-order answers, a failed second page, confirm box, Back, focus after the opener disappears, Put back, the sort page. Chrome spot check.
- Every review fix gets a test that fails without it.

## Not in scope

- Adding a second link by hand for a day that names two Davids (Claude marks those "Can't tell").
- Claude sorting for places and events (Parts 1–2 work for all types).
- Changing how the extractor names people on new days.
- An exact Undo for moves [CODEX 3].
