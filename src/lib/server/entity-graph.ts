/**
 * Every change to which entity a day is about goes through here (td-c6e871,
 * docs/2026-11-23-entity-cleanup-plan.md "Ground rules" and §3): merge, set
 * alias, move a day, "not the same", delete an unused entity. Used by
 * /admin/entities and /admin/entities/cleanup.
 *
 * Each function runs inside the caller's transaction (withTransaction) and:
 *   1. takes the entity-graph advisory lock, then the day locks for every day
 *      it touches, ascending (src/lib/entity-locks.ts; the enrichment worker
 *      takes the same day lock before rebuilding a day's AI links), and only
 *      then locks entity rows. That order matters: the worker holds a day
 *      lock while its link inserts take a foreign-key share lock on an
 *      entity row, so locking rows first and then waiting for a day lock is
 *      a deadlock (CODEX9 td-c6e871 #1). Rows are locked FOR NO KEY UPDATE,
 *      which those foreign-key locks don't conflict with;
 *   2. re-reads and validates everything on that transaction's client, so a
 *      second tab or the extractor can't slip in between check and write;
 *   3. writes, plus one audit_log row per human decision.
 * Problems throw EntityGraphError(status, message); the caller turns that
 * into fail(status, { error }). Any throw rolls back the whole transaction,
 * so a multi-merge with one stale name merges nothing.
 *
 * Identity is the canonical family: an entity plus everything aliased to it
 * (readers resolve COALESCE(alias_of_entity_id, id)). Ids are BIGINT, which
 * node-pg returns as strings: everything here is Number()-ed on the way in.
 *
 * Human beats AI: when a day link is copied onto an entity that already has
 * one for that day, the result is 'human' if either was, and an AI
 * confidence is dropped when a row becomes human. The extractor only ever
 * replaces source='ai' rows, so a human decision survives later merges and
 * re-extraction.
 */
import type pg from 'pg';
import { fail, type ActionFailure } from '@sveltejs/kit';
import { withTransaction } from '$lib/db';
import { ENTITY_DAY_LOCK_CLASS, ENTITY_GRAPH_LOCK } from '$lib/entity-locks';
import { pairKey } from '$lib/entity-matcher';
import { MAX_BULK_DAYS, MAX_DISPLAY_NAME_LENGTH } from '$lib/entity-sorting';
import { MAX_NOTE_LENGTH, joinNotes } from '$lib/entity-sort';
import { cluePgPattern } from '$lib/clue';
import { CLUE_SQL } from '$lib/server/entity-evidence';
import { slugifyTagLabel } from '$lib/server/tags';

export type EntityType = 'person' | 'place' | 'event';
type Client = pg.PoolClient;

export class EntityGraphError extends Error {
	constructor(
		public status: number,
		message: string
	) {
		super(message);
	}
}

interface EntityRow {
	id: number;
	display_name: string;
	entity_type: EntityType;
	alias_of_entity_id: number | null;
}

/**
 * An unused entity: canonical (an alias is a spelling the extractor resolves
 * through, so deleting it would let that spelling come back as a new,
 * unblocked entity: CODEX td-c6e871 code review #1), and nothing links to it,
 * aliases it, blocks it, decided its map, or marked it "not the same" as
 * another name (deleting would cascade that decision away, and the next
 * extraction of the spelling would bring the dismissed suggestion back:
 * CODEX9 #5). Each is a human decision that only its own undo should remove.
 * A "Who is this?" note (td-2b4172) is one too: a person made on the sort
 * page and described, but not yet given any days, is kept.
 */
export const UNUSED_SQL = (e: string) => `
	${e}.alias_of_entity_id IS NULL
	AND NOT EXISTS (SELECT 1 FROM day_entities de WHERE de.entity_id = ${e}.id)
	AND NOT EXISTS (SELECT 1 FROM entities al WHERE al.alias_of_entity_id = ${e}.id)
	AND NOT EXISTS (SELECT 1 FROM day_entity_blocks b WHERE b.entity_id = ${e}.id)
	AND NOT EXISTS (SELECT 1 FROM place_locations pl WHERE pl.entity_id = ${e}.id AND pl.decided_at IS NOT NULL)
	AND NOT EXISTS (SELECT 1 FROM entity_not_same ns WHERE ${e}.id IN (ns.entity_a, ns.entity_b))
	AND NOT (${e}.metadata ? 'note')`;

export function toId(v: unknown): number | null {
	const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
	return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export async function lockGraph(client: Client): Promise<void> {
	await client.query('SELECT pg_advisory_xact_lock($1, $2)', [...ENTITY_GRAPH_LOCK]);
}

/**
 * Day locks in one round trip (a merge into Gaylon touches 1,000+ days).
 * Ascending, though no ordering deadlock is possible: app writers already
 * hold the graph lock, and the worker only ever holds one day lock. Taken
 * before any entity row lock (see the header).
 */
async function lockDays(client: Client, dayIds: Iterable<number>): Promise<void> {
	const sorted = [...new Set([...dayIds].map(Number))].sort((a, b) => a - b);
	if (sorted.length === 0) return;
	await client.query(
		`SELECT count(pg_advisory_xact_lock($1, d)) FROM (SELECT d FROM unnest($2::int[]) AS d ORDER BY d) s`,
		[ENTITY_DAY_LOCK_CLASS, sorted]
	);
}

/**
 * FOR NO KEY UPDATE, not FOR UPDATE: it still serializes against any other
 * update or delete of these rows, but not against the foreign-key share lock
 * the extractor takes when it links a day to one of them (CODEX9 #1).
 */
async function loadEntities(client: Client, ids: number[]): Promise<Map<number, EntityRow>> {
	const res = await client.query<EntityRow>(
		`SELECT id, display_name, entity_type, alias_of_entity_id FROM entities WHERE id = ANY($1::bigint[]) FOR NO KEY UPDATE`,
		[ids]
	);
	return new Map(
		res.rows.map((r) => [
			Number(r.id),
			{ ...r, id: Number(r.id), alias_of_entity_id: r.alias_of_entity_id === null ? null : Number(r.alias_of_entity_id) }
		])
	);
}

function need(rows: Map<number, EntityRow>, id: number, what: string): EntityRow {
	const r = rows.get(id);
	if (!r) throw new EntityGraphError(404, `${what} no longer exists. Reload the page.`);
	return r;
}

function needCanonical(r: EntityRow): void {
	if (r.alias_of_entity_id !== null) {
		throw new EntityGraphError(409, `"${r.display_name}" is already an alias of another name. Reload the page.`);
	}
}

async function audit(
	client: Client,
	userId: number,
	action: string,
	entityId: number,
	before: unknown,
	after: unknown,
	description: string
): Promise<void> {
	await client.query(
		`INSERT INTO audit_log (user_id, action, entity_type, entity_id, before_value, after_value, description)
		 VALUES ($1, $2, 'entities', $3, $4::jsonb, $5::jsonb, $6)`,
		[userId, action, entityId, before === null ? null : JSON.stringify(before), after === null ? null : JSON.stringify(after), description]
	);
}

/** Refuse if any two of `ids` were marked "not the same" (similarity isn't transitive). */
async function refuseDismissedPairs(client: Client, ids: number[], names: Map<number, EntityRow>): Promise<void> {
	const res = await client.query<{ entity_a: string; entity_b: string }>(
		`SELECT entity_a, entity_b FROM entity_not_same WHERE entity_a = ANY($1::bigint[]) AND entity_b = ANY($1::bigint[])`,
		[ids]
	);
	const hit = res.rows[0];
	if (hit) {
		const a = names.get(Number(hit.entity_a))?.display_name ?? hit.entity_a;
		const b = names.get(Number(hit.entity_b))?.display_name ?? hit.entity_b;
		throw new EntityGraphError(409, `"${a}" and "${b}" were marked not the same. Undo that first if they are.`);
	}
}

interface PlaceRow {
	entity_id: string;
	status: string;
	reason: string | null;
	google_place_id: string | null;
	lat: number | null;
	lon: number | null;
	query: string | null;
	decided_at: string | null;
}
/**
 * An admin decided it: confirmed, chose, pinned, "no map", "Wrong", or
 * searched with their own words. src/lib/server/places.ts sets decided_at on
 * every one of those and clears it on every automatic lookup, so decided_at
 * (kept even if the deciding account is removed) is the provenance, not the
 * status (CODEX td-c6e871 code review #3).
 */
const isHumanMap = (r: PlaceRow) => r.decided_at !== null;
const sameMap = (a: PlaceRow, b: PlaceRow) =>
	a.status === b.status &&
	(a.reason ?? '') === (b.reason ?? '') &&
	(a.query ?? '') === (b.query ?? '') &&
	((a.google_place_id !== null && a.google_place_id === b.google_place_id) || (a.lat === b.lat && a.lon === b.lon));

/**
 * The map decision follows the family (td-085e19 maps read the canonical
 * id). A lone row moves to the survivor intact; a human decision beats a
 * machine one; two different human decisions are refused.
 */
async function carryPlace(client: Client, keep: EntityRow, src: EntityRow): Promise<void> {
	if (keep.entity_type !== 'place') return;
	const res = await client.query<PlaceRow>(
		`SELECT entity_id, status, reason, google_place_id, lat, lon, query, decided_at::text FROM place_locations WHERE entity_id = ANY($1::bigint[]) FOR UPDATE`,
		[[keep.id, src.id]]
	);
	const k = res.rows.find((r) => Number(r.entity_id) === keep.id);
	const s = res.rows.find((r) => Number(r.entity_id) === src.id);
	if (!s) return;
	if (!k) {
		await client.query(`UPDATE place_locations SET entity_id = $2 WHERE entity_id = $1`, [src.id, keep.id]);
		return;
	}
	if (isHumanMap(s) && isHumanMap(k) && !sameMap(s, k)) {
		throw new EntityGraphError(
			409,
			`"${src.display_name}" and "${keep.display_name}" both have a map decision. Choose one on /admin/places first.`
		);
	}
	if (isHumanMap(s) && !isHumanMap(k)) {
		await client.query(`DELETE FROM place_locations WHERE entity_id = $1`, [keep.id]);
		await client.query(`UPDATE place_locations SET entity_id = $2 WHERE entity_id = $1`, [src.id, keep.id]);
		return;
	}
	await client.query(`DELETE FROM place_locations WHERE entity_id = $1`, [src.id]);
}

/**
 * Everything that follows `src`'s identity into `keep`'s family except its
 * day links: its aliases, its day blocks, its "not the same" pairs, its map
 * decision, its "Who is this?" note. Stored Claude checks about `src` are
 * dropped (stale), and so are its Claude sorts: a sort of `src` is about a
 * name that no longer stands on its own (td-2b4172).
 */
async function absorb(client: Client, keep: EntityRow, src: EntityRow): Promise<void> {
	await client.query(`UPDATE entities SET alias_of_entity_id = $2 WHERE alias_of_entity_id = $1`, [src.id, keep.id]);
	await client.query(`UPDATE entities SET alias_of_entity_id = $2 WHERE id = $1`, [src.id, keep.id]);

	// Blocks keep their reason. When both families block a day, 'removed'
	// ("not this name at all") wins over 'moved', with the removal's who and
	// when, so Put back still finds it (CODEX 1, AGY2 5).
	await client.query(
		`INSERT INTO day_entity_blocks (day_id, entity_id, blocked_by, blocked_at, reason)
		 SELECT day_id, $2, blocked_by, blocked_at, reason FROM day_entity_blocks WHERE entity_id = $1
		 ON CONFLICT (day_id, entity_id) DO UPDATE
		   SET reason = 'removed', blocked_by = EXCLUDED.blocked_by, blocked_at = EXCLUDED.blocked_at
		 WHERE EXCLUDED.reason = 'removed' AND day_entity_blocks.reason <> 'removed'`,
		[src.id, keep.id]
	);
	await client.query(`DELETE FROM day_entity_blocks WHERE entity_id = $1`, [src.id]);
	await settleBlocks(client, keep.id);

	await client.query(
		`INSERT INTO entity_not_same (entity_a, entity_b, decided_by, decided_at)
		 SELECT LEAST($2::bigint, other), GREATEST($2::bigint, other), decided_by, decided_at
		   FROM (SELECT CASE WHEN entity_a = $1 THEN entity_b ELSE entity_a END AS other, decided_by, decided_at
		           FROM entity_not_same WHERE $1 IN (entity_a, entity_b)) s
		  WHERE other <> $2
		 ON CONFLICT (entity_a, entity_b) DO NOTHING`,
		[src.id, keep.id]
	);
	await client.query(`DELETE FROM entity_not_same WHERE $1 IN (entity_a, entity_b)`, [src.id]);

	await client.query(`DELETE FROM entity_cleanup_checks WHERE $1 IN (main_id, candidate_id)`, [src.id]);
	await carryPlace(client, keep, src);
	await carryNote(client, keep, src);
	await retireSorts(client, src.id);
}

/**
 * A Claude sort is about one name as it stood: "not a person" for "David"
 * isn't a verdict about whatever the row is renamed to (CODEX9 td-2b4172
 * code review #1). When the name is renamed, merged or made an alias, its
 * building sort stops (no more paid calls) and its ready one is retired, so
 * no old proposal is ever accepted against the new identity. Callers hold
 * the graph lock; startRun takes it too, so a run can't be started on the
 * old identity and survive this.
 */
async function retireSorts(client: Client, entityId: number): Promise<void> {
	await client.query(
		`UPDATE entity_sort_runs SET status = CASE status WHEN 'building' THEN 'abandoned' ELSE 'replaced' END
		  WHERE entity_id = $1 AND status IN ('building', 'ready')`,
		[entityId]
	);
}

/**
 * The note follows the family (td-2b4172, CODEX 11): a lone note moves to
 * the survivor; two are joined as "survivor's note / Other Name: other
 * note", which the merge confirm shows beforehand (joinNotes). The joined
 * note may be longer than an edit allows; nothing is cut, and the editor
 * asks for it to be shortened before the next save.
 */
async function carryNote(client: Client, keep: EntityRow, src: EntityRow): Promise<void> {
	const res = await client.query<{ id: string; note: string | null }>(
		`SELECT id, metadata->>'note' AS note FROM entities WHERE id = ANY($1::bigint[])`,
		[[keep.id, src.id]]
	);
	const noteOf = (id: number) => res.rows.find((r) => Number(r.id) === id)?.note ?? null;
	if (noteOf(src.id) === null) return;
	const joined = joinNotes(noteOf(keep.id), src.display_name, noteOf(src.id));
	await client.query(`UPDATE entities SET metadata = jsonb_set(metadata, '{note}', to_jsonb($2::text)) WHERE id = $1`, [keep.id, joined]);
	await client.query(`UPDATE entities SET metadata = metadata - 'note' WHERE id = $1`, [src.id]);
}


/**
 * After two families join, a day can be both linked to the family and
 * blocked from it (a day moved from A to B, then A merged into B). Rule
 * (CODEX td-c6e871 code review #5): an explicit human link wins and the
 * block goes; otherwise the block stands and any AI link into the family on
 * that day goes now, rather than at the next re-extraction.
 */
async function settleBlocks(client: Client, keepId: number): Promise<void> {
	const family = `SELECT id FROM entities WHERE id = $1 OR alias_of_entity_id = $1`;
	await client.query(
		`DELETE FROM day_entity_blocks b
		  WHERE b.entity_id = $1
		    AND EXISTS (SELECT 1 FROM day_entities de WHERE de.day_id = b.day_id AND de.source = 'human' AND de.entity_id IN (${family}))`,
		[keepId]
	);
	await client.query(
		`DELETE FROM day_entities de
		  WHERE de.source = 'ai' AND de.entity_id IN (${family})
		    AND de.day_id IN (SELECT day_id FROM day_entity_blocks WHERE entity_id = $1)`,
		[keepId]
	);
}

/** Days whose links or blocks a change to these entities' families touches. */
async function daysOf(client: Client, ids: number[]): Promise<number[]> {
	const res = await client.query<{ day_id: number }>(
		`SELECT day_id FROM day_entities WHERE entity_id IN (SELECT id FROM entities WHERE id = ANY($1::bigint[]) OR alias_of_entity_id = ANY($1::bigint[]))
		 UNION
		 SELECT day_id FROM day_entity_blocks WHERE entity_id = ANY($1::bigint[])`,
		[ids]
	);
	return res.rows.map((r) => Number(r.day_id));
}

/**
 * Merge `sourceIds` into `keepId`: their day links move to keepId (human
 * beats AI), and each becomes an alias of keepId, kept, not deleted.
 * All canonical, same type, distinct; no pair among them marked not-same.
 */
export async function mergeEntities(
	client: Client,
	keepId: number,
	sourceIds: number[],
	userId: number,
	/**
	 * A precondition checked once this merge holds the graph lock and every
	 * involved day's lock, so it sees whatever an extraction that held one of
	 * those days committed while the merge waited (the cleanup page's "these
	 * are the entries I looked at" check, CODEX9 final review #1). Throw
	 * EntityGraphError to refuse.
	 */
	verify?: (client: Client) => Promise<void>
): Promise<{ merged: string[]; into: string }> {
	const sources = [...new Set(sourceIds.map(Number))];
	if (sources.length === 0) throw new EntityGraphError(400, 'Choose at least one name to merge.');
	if (sources.includes(keepId)) throw new EntityGraphError(400, 'A name cannot be merged into itself.');

	await lockGraph(client);
	const all = [keepId, ...sources];
	// Family membership can't change under the graph lock, so these are all
	// the days with a link or block for these families. A day the extractor
	// links meanwhile isn't locked, and needn't be: that new link is to a name
	// in one of these families, which resolves through the alias made below.
	await lockDays(client, await daysOf(client, all));
	const rows = await loadEntities(client, all);
	const keep = need(rows, keepId, 'The name to keep');
	needCanonical(keep);
	for (const id of sources) {
		const r = need(rows, id, 'A name to merge');
		needCanonical(r);
		if (r.entity_type !== keep.entity_type) throw new EntityGraphError(409, 'Only names of the same kind can be merged.');
	}
	await refuseDismissedPairs(client, all, rows);
	if (verify) await verify(client);

	const merged: string[] = [];
	for (const id of sources) {
		const src = rows.get(id)!;
		const before = await client.query<{ n: number }>(
			`SELECT COUNT(DISTINCT day_id)::int AS n FROM day_entities WHERE entity_id IN ($1, $2)`,
			[src.id, keep.id]
		);
		// One statement: exactly the rows this DELETE removes are the rows
		// copied. As two statements (copy, then delete), a link the extractor
		// committed in between, on a day outside the locked set, was deleted
		// without being copied (CODEX9 td-c6e871 re-review #1). A link committed
		// after this statement stays on the source, now an alias, and resolves
		// to the survivor.
		await client.query(
			`WITH moved AS (
			   DELETE FROM day_entities WHERE entity_id = $1 RETURNING day_id, source, confidence_score
			 )
			 INSERT INTO day_entities (day_id, entity_id, source, confidence_score)
			 SELECT day_id, $2, source, confidence_score FROM moved
			 ON CONFLICT (day_id, entity_id) DO UPDATE SET
			   source = CASE WHEN day_entities.source = 'human' OR EXCLUDED.source = 'human' THEN 'human' ELSE 'ai' END,
			   confidence_score = CASE WHEN day_entities.source = 'ai' AND EXCLUDED.source = 'human' THEN NULL
			                           ELSE day_entities.confidence_score END`,
			[src.id, keep.id]
		);
		await absorb(client, keep, src);
		await audit(
			client,
			userId,
			'entity_merge',
			src.id,
			{ display_name: src.display_name, distinct_days_before: before.rows[0]?.n ?? null },
			{ merged_into: keep.display_name, merged_into_id: keep.id },
			`Merged "${src.display_name}" (${src.entity_type}) into "${keep.display_name}"`
		);
		merged.push(src.display_name);
	}
	return { merged, into: keep.display_name };
}

/**
 * Make `id` an alias of `targetId` (its day links stay where they are; readers
 * resolve them to the target). Same carry-over as a merge for aliases,
 * blocks, not-same pairs and the map decision.
 */
export async function setAlias(client: Client, id: number, targetId: number, userId: number): Promise<void> {
	if (id === targetId) throw new EntityGraphError(400, 'An entity cannot be an alias of itself');
	await lockGraph(client);
	await lockDays(client, await daysOf(client, [id, targetId]));
	const rows = await loadEntities(client, [id, targetId]);
	const src = need(rows, id, 'That name');
	const target = need(rows, targetId, 'The alias target');
	// A stale form (another tab already made it an alias) must not silently
	// repoint it: its merged links would stay with the old target while new
	// mentions resolved to the new one (CODEX9 #2).
	needCanonical(src);
	if (target.alias_of_entity_id !== null) {
		throw new EntityGraphError(409, 'Alias target must itself be canonical (not already an alias), no chains');
	}
	if (target.entity_type !== src.entity_type) throw new EntityGraphError(409, 'Alias target must be the same entity type');
	await refuseDismissedPairs(client, [id, targetId], rows);
	const beforeAlias = src.alias_of_entity_id;
	await absorb(client, target, src);
	await audit(
		client,
		userId,
		'entity_set_alias',
		id,
		{ alias_of_entity_id: beforeAlias },
		{ alias_of_entity_id: targetId },
		`Set "${src.display_name}" (${src.entity_type}) as an alias of "${target.display_name}"`
	);
}

/** Every link on these days into `entityId`'s family (itself and its aliases). */
const FAMILY_SQL = (p: number) => `(SELECT id FROM entities WHERE id = $${p} OR alias_of_entity_id = $${p})`;

/**
 * Lock the calendar_days rows, after their day locks. Correction and note
 * saves update these rows without the advisory locks, so this is what stops
 * a day's text changing between the clue recheck and the write (CODEX 6).
 * FOR NO KEY UPDATE still lets foreign-key checks from OCR and draft inserts
 * through (AGY2 6), as with entity rows above.
 */
async function lockDayRows(client: Client, dayIds: number[]): Promise<Map<number, string>> {
	const res = await client.query<{ id: number; entry_date: string }>(
		`SELECT id, entry_date::text AS entry_date FROM calendar_days WHERE id = ANY($1::int[]) ORDER BY id FOR NO KEY UPDATE`,
		[dayIds]
	);
	return new Map(res.rows.map((r) => [Number(r.id), r.entry_date]));
}

/**
 * The locks every change to these days' links takes, in the shared order
 * (graph, day advisory locks, day rows): for a caller that checks something
 * of its own before calling moveDays/removeDays in the same transaction
 * (accepting a Claude sorting group, td-2b4172). Taking them again inside
 * changeDays is harmless: advisory and row locks are re-entrant within one
 * transaction. Returns each existing day's date.
 */
export async function lockForDayChange(client: Client, dayIds: number[]): Promise<Map<number, string>> {
	const ids = [...new Set(dayIds.map(Number))].sort((a, b) => a - b);
	await lockGraph(client);
	await lockDays(client, ids);
	return lockDayRows(client, ids);
}

const listDates = (dates: string[]) =>
	dates.length <= 3 ? dates.join(', ') : `${dates.slice(0, 3).join(', ')} and ${dates.length - 3} more`;

/**
 * A new canonical name, made on the spot from "move to…" (td-7e04c0). Only
 * called after the locks and every check have passed, so a refused move
 * leaves no new name behind, and the worker (which takes a day lock before
 * inserting a name) can't be waiting on a name this transaction holds
 * (CODEX 4).
 */
async function createEntityLocked(client: Client, rawName: string, type: EntityType, userId: number): Promise<EntityRow> {
	const name = rawName.replace(/\s+/g, ' ').trim();
	if (name === '') throw new EntityGraphError(400, 'Type a name for the new name.');
	if (name.length > MAX_DISPLAY_NAME_LENGTH) {
		throw new EntityGraphError(400, `A name must be ${MAX_DISPLAY_NAME_LENGTH} characters or fewer.`);
	}
	const slug = slugifyTagLabel(name);
	if (slug === '') throw new EntityGraphError(400, 'A name needs at least one letter or digit.');
	// The same name under another slug (a renamed name keeps its old slug):
	// refuse rather than make a second, identical name (CODEX9 code review #2).
	// Compared tidied and case-blind, under the graph lock.
	const same = await client.query<{ display_name: string; canon: string | null }>(
		`SELECT e.display_name, c.display_name AS canon
		   FROM entities e LEFT JOIN entities c ON c.id = e.alias_of_entity_id
		  WHERE e.entity_type = $1 AND lower(regexp_replace(btrim(e.display_name), '\\s+', ' ', 'g')) = lower($2)
		  ORDER BY (e.alias_of_entity_id IS NULL) DESC, e.id
		  LIMIT 1`,
		[type, name]
	);
	if (same.rows[0]) {
		const r = same.rows[0];
		const which = r.canon ? `"${r.display_name}" already exists as a spelling of "${r.canon}". Choose "${r.canon}"` : `"${r.display_name}" already exists. Choose it`;
		throw new EntityGraphError(409, `${which} from the list instead.`);
	}
	const ins = await client.query<{ id: string }>(
		`INSERT INTO entities (slug, display_name, entity_type) VALUES ($1, $2, $3)
		 ON CONFLICT (entity_type, slug) DO NOTHING RETURNING id`,
		[slug, name, type]
	);
	if (!ins.rows[0]) {
		const ex = await client.query<{ display_name: string; canon: string | null }>(
			`SELECT e.display_name, c.display_name AS canon
			   FROM entities e LEFT JOIN entities c ON c.id = e.alias_of_entity_id
			  WHERE e.entity_type = $1 AND e.slug = $2`,
			[type, slug]
		);
		const r = ex.rows[0];
		const which = r?.canon ? `"${r.display_name}" already exists as a spelling of "${r.canon}". Choose "${r.canon}"` : `"${r?.display_name ?? name}" already exists. Choose it`;
		throw new EntityGraphError(409, `${which} from the list instead.`);
	}
	const id = Number(ins.rows[0].id);
	await audit(client, userId, 'entity_create', id, null, { display_name: name, entity_type: type, slug }, `Created ${type} "${name}"`);
	return { id, display_name: name, entity_type: type, alias_of_entity_id: null };
}

export interface DayChangeResult {
	/** Days moved or removed. */
	changed: string[];
	/** Of those, days that already linked to the destination: they only lost the old name. */
	alreadyLinked: string[];
	/** Days left alone, and why. */
	leftOut: { dayId: number; date: string; why: string }[];
	/** The destination's name (a new name's, when one was created). */
	toName: string | null;
	fromName: string;
}

interface DayChange {
	dayIds: number[];
	fromId: number;
	/** Move to this name, or create `newName` and move to it; neither = remove ("Not a person"). */
	toId?: number;
	newName?: string;
	userId: number;
	/** The clue the list was filtered by: every day must still match it. */
	clue?: string | null;
	/**
	 * A day the destination blocks (Gaylon said earlier it isn't about that
	 * name): a single-day move by hand clears the block, as it always has,
	 * and that's what makes "move it back" work; a bulk move leaves the day
	 * out and reports it (CODEX 6, AGY2 1).
	 */
	overrideDestinationBlock: boolean;
}

/**
 * Move days from one name to another, or remove them from a name. One path
 * for a single "move to…", a bulk "Move all N", and "Not a person"
 * (td-7e04c0, docs/2026-12-04-entity-sorting-plan.md "Shared rules").
 *
 * Acts on exactly the posted days, never "whatever matches now". All or
 * nothing: if any day no longer links to the name, or no longer matches
 * the clue, nothing changes and the admin is told to reload. Days the
 * destination blocks (bulk only) are left out and reported.
 *
 * Per day changed: every link into the source family goes; the destination
 * gets a human link; the source gets a block ('moved' or 'removed') so
 * re-extraction can't bring it back; stored Claude checks on either name
 * are dropped; one audit row.
 */
async function changeDays(client: Client, o: DayChange): Promise<DayChangeResult> {
	const ids = [...new Set(o.dayIds.map(Number))].sort((a, b) => a - b);
	if (ids.length === 0) throw new EntityGraphError(400, 'Choose at least one day.');
	if (ids.length > MAX_BULK_DAYS) throw new EntityGraphError(400, `At most ${MAX_BULK_DAYS} days at a time.`);
	if (o.toId !== undefined && o.toId === o.fromId) throw new EntityGraphError(400, 'Choose a different name to move this day to.');
	const single = ids.length === 1;

	await lockGraph(client);
	await lockDays(client, ids);
	const dates = await lockDayRows(client, ids);
	const rows = await loadEntities(client, o.toId !== undefined ? [o.fromId, o.toId] : [o.fromId]);
	const from = need(rows, o.fromId, 'The name');
	needCanonical(from);
	let to: EntityRow | null = null;
	if (o.toId !== undefined) {
		to = need(rows, o.toId, 'The name to move to');
		needCanonical(to);
		if (to.entity_type !== from.entity_type) throw new EntityGraphError(409, 'A day can only move to a name of the same kind.');
	}

	const gone = ids.filter((id) => !dates.has(id));
	if (gone.length > 0) {
		throw new EntityGraphError(404, single ? 'That day no longer exists.' : `${gone.length} of these days no longer exist. Nothing was changed. Reload the page.`);
	}
	const date = (id: number) => dates.get(id)!;

	const linked = await client.query<{ day_id: number }>(
		`SELECT DISTINCT day_id FROM day_entities WHERE day_id = ANY($1::int[]) AND entity_id IN ${FAMILY_SQL(2)}`,
		[ids, from.id]
	);
	const linkedSet = new Set(linked.rows.map((r) => Number(r.day_id)));
	const stale = ids.filter((id) => !linkedSet.has(id)).map(date);
	if (stale.length > 0) {
		throw new EntityGraphError(
			409,
			single
				? `${stale[0]} no longer mentions "${from.display_name}". Reload the page.`
				: `${stale.length} of these days no longer mention "${from.display_name}" (${listDates(stale)}). Nothing was changed. Reload the page.`
		);
	}
	if (o.clue) {
		const m = await client.query<{ id: number }>(
			`SELECT cd.id FROM calendar_days cd WHERE cd.id = ANY($1::int[]) AND ${CLUE_SQL(2)}`,
			[ids, cluePgPattern(o.clue)]
		);
		const still = new Set(m.rows.map((r) => Number(r.id)));
		const lost = ids.filter((id) => !still.has(id)).map(date);
		if (lost.length > 0) {
			throw new EntityGraphError(
				409,
				`${lost.length} of these days no longer mention "${o.clue}" (${listDates(lost)}). Nothing was changed. Reload the page.`
			);
		}
	}

	// Every check passed: only now make the new name.
	if (o.newName !== undefined) to = await createEntityLocked(client, o.newName, from.entity_type, o.userId);

	const leftOut: { dayId: number; date: string; why: string }[] = [];
	let act = ids;
	const alreadyLinked = new Set<number>();
	if (to) {
		const blocked = await client.query<{ day_id: number }>(
			`SELECT day_id FROM day_entity_blocks WHERE day_id = ANY($1::int[]) AND entity_id = $2`,
			[ids, to.id]
		);
		const blockedSet = new Set(blocked.rows.map((r) => Number(r.day_id)));
		if (!o.overrideDestinationBlock && blockedSet.size > 0) {
			act = ids.filter((id) => !blockedSet.has(id));
			for (const id of ids) {
				if (blockedSet.has(id)) leftOut.push({ dayId: id, date: date(id), why: `you earlier said it isn't about "${to.display_name}"` });
			}
		}
		if (act.length > 0) {
			const al = await client.query<{ day_id: number }>(
				`SELECT DISTINCT day_id FROM day_entities WHERE day_id = ANY($1::int[]) AND entity_id IN ${FAMILY_SQL(2)}`,
				[act, to.id]
			);
			for (const r of al.rows) alreadyLinked.add(Number(r.day_id));
		}
	}

	if (act.length > 0) {
		const removed = await client.query<{ day_id: number; entity_id: string; source: string }>(
			`DELETE FROM day_entities WHERE day_id = ANY($1::int[]) AND entity_id IN ${FAMILY_SQL(2)}
			 RETURNING day_id, entity_id, source`,
			[act, from.id]
		);
		if (to) {
			await client.query(
				`INSERT INTO day_entities (day_id, entity_id, source, confidence_score)
				 SELECT d, $2, 'human', NULL FROM unnest($1::int[]) AS d
				 ON CONFLICT (day_id, entity_id) DO UPDATE SET source = 'human', confidence_score = NULL`,
				[act, to.id]
			);
			await client.query(
				`INSERT INTO day_entity_blocks (day_id, entity_id, blocked_by, reason)
				 SELECT d, $2, $3, 'moved' FROM unnest($1::int[]) AS d
				 ON CONFLICT (day_id, entity_id) DO NOTHING`,
				[act, from.id, o.userId]
			);
			if (o.overrideDestinationBlock) {
				await client.query(`DELETE FROM day_entity_blocks WHERE day_id = ANY($1::int[]) AND entity_id = $2`, [act, to.id]);
			}
		} else {
			// A day already blocked as 'moved' becomes 'removed', with this decision's who and when (AGY2 5).
			await client.query(
				`INSERT INTO day_entity_blocks (day_id, entity_id, blocked_by, reason)
				 SELECT d, $2, $3, 'removed' FROM unnest($1::int[]) AS d
				 ON CONFLICT (day_id, entity_id) DO UPDATE SET reason = 'removed', blocked_by = EXCLUDED.blocked_by, blocked_at = NOW()`,
				[act, from.id, o.userId]
			);
		}
		await client.query(`DELETE FROM entity_cleanup_checks WHERE main_id = ANY($1::bigint[]) OR candidate_id = ANY($1::bigint[])`, [
			to ? [from.id, to.id] : [from.id]
		]);
		const linksOf = new Map<number, { entity_id: number; source: string }[]>();
		for (const r of removed.rows) {
			const d = Number(r.day_id);
			if (!linksOf.has(d)) linksOf.set(d, []);
			linksOf.get(d)!.push({ entity_id: Number(r.entity_id), source: r.source });
		}
		for (const id of act) {
			const before = { day: date(id), entity_id: from.id, display_name: from.display_name, links: linksOf.get(id) ?? [] };
			if (to) {
				await audit(client, o.userId, 'entity_move_day', from.id, before, { day: date(id), entity_id: to.id, display_name: to.display_name },
					`Moved ${date(id)} from "${from.display_name}" to "${to.display_name}" (${from.entity_type})`);
			} else {
				await audit(client, o.userId, 'entity_remove_day', from.id, before, { day: date(id), reason: 'removed' },
					`Removed ${date(id)} from "${from.display_name}": not this ${from.entity_type}`);
			}
		}
	}

	return {
		changed: act.map(date),
		alreadyLinked: act.filter((id) => alreadyLinked.has(id)).map(date),
		leftOut,
		toName: to?.display_name ?? null,
		fromName: from.display_name
	};
}

/**
 * One day by hand: it isn't about `fromId`'s family, it's about `toId`
 * (td-c6e871). Clears any block of toId on the day, so moving a day back
 * works. 409 if the day no longer mentions fromId (another tab moved it).
 */
export async function moveDay(client: Client, dayId: number, fromId: number, toId: number, userId: number): Promise<void> {
	await changeDays(client, { dayIds: [dayId], fromId, toId, userId, overrideDestinationBlock: true });
}

/**
 * Move days to a name, or to a new name made on the spot (td-7e04c0). A
 * single day by hand overrides a destination block; a bulk move leaves
 * those days out.
 */
export async function moveDays(
	client: Client,
	o: {
		dayIds: number[];
		fromId: number;
		target: { toId: number } | { newName: string };
		userId: number;
		clue?: string | null;
		/**
		 * Only the single-day "move to…" passes true. Never inferred from how
		 * many days were posted: "Move all 1" is still a bulk move and must
		 * not undo an earlier decision (CODEX9 code review #1).
		 */
		overrideDestinationBlock: boolean;
	}
): Promise<DayChangeResult> {
	return changeDays(client, {
		dayIds: o.dayIds,
		fromId: o.fromId,
		...('toId' in o.target ? { toId: o.target.toId } : { newName: o.target.newName }),
		userId: o.userId,
		clue: o.clue,
		overrideDestinationBlock: o.overrideDestinationBlock
	});
}

/** "Not a person" (td-7e04c0 Part 2): these days aren't about the name, nor anyone listed. */
export async function removeDays(
	client: Client,
	o: { dayIds: number[]; fromId: number; userId: number; clue?: string | null }
): Promise<DayChangeResult> {
	return changeDays(client, { ...o, overrideDestinationBlock: false });
}

/**
 * Put back one removed day (td-7e04c0 Part 2). Acts only if the exact
 * removal the admin saw is still there (`blockedAt`, as `blocked_at::text`);
 * otherwise nothing changes (CODEX 2). Then the day links to the name by
 * hand, as if never removed.
 */
export async function putBack(client: Client, dayId: number, entityId: number, blockedAt: string, userId: number): Promise<{ date: string; name: string }> {
	await lockGraph(client);
	await lockDays(client, [dayId]);
	const dates = await lockDayRows(client, [dayId]);
	const rows = await loadEntities(client, [entityId]);
	const e = need(rows, entityId, 'That name');
	needCanonical(e);
	const date = dates.get(dayId);
	if (!date) throw new EntityGraphError(404, 'That day no longer exists.');
	const del = await client.query(
		`DELETE FROM day_entity_blocks WHERE day_id = $1 AND entity_id = $2 AND reason = 'removed' AND blocked_at = $3::timestamptz RETURNING day_id`,
		[dayId, entityId, blockedAt]
	);
	if (del.rowCount === 0) throw new EntityGraphError(409, `${date} has changed since you looked. Nothing was changed. Reload the page.`);
	await client.query(
		`INSERT INTO day_entities (day_id, entity_id, source, confidence_score) VALUES ($1, $2, 'human', NULL)
		 ON CONFLICT (day_id, entity_id) DO UPDATE SET source = 'human', confidence_score = NULL`,
		[dayId, entityId]
	);
	await client.query(`DELETE FROM entity_cleanup_checks WHERE $1 IN (main_id, candidate_id)`, [entityId]);
	await audit(client, userId, 'entity_restore_day', entityId, { day: date, reason: 'removed', blocked_at: blockedAt }, { day: date, entity_id: entityId },
		`Put ${date} back on "${e.display_name}" (${e.entity_type})`);
	return { date, name: e.display_name };
}

/**
 * Rename, under the graph lock and a row lock (AGY2 8): a Claude sorting
 * proposal names a person by id and checks the name is unchanged when the
 * group is accepted, so a rename must not slip in between.
 */
export async function renameEntity(client: Client, id: number, rawName: string, userId: number): Promise<void> {
	const name = rawName.replace(/\s+/g, ' ').trim();
	if (name === '') throw new EntityGraphError(400, 'Display name is required');
	if (name.length > MAX_DISPLAY_NAME_LENGTH) throw new EntityGraphError(400, `Display name must be ${MAX_DISPLAY_NAME_LENGTH} characters or fewer`);
	await lockGraph(client);
	const rows = await loadEntities(client, [id]);
	const e = need(rows, id, 'That name');
	if (e.display_name === name) return;
	await client.query(`UPDATE entities SET display_name = $2 WHERE id = $1`, [id, name]);
	// Sorts are keyed by the main name: renaming one of its spellings changes
	// what that family's proposals were about too (CODEX9 td-2b4172 round 2 #1).
	await retireSorts(client, e.alias_of_entity_id ?? id);
	await audit(client, userId, 'entity_rename', id, { display_name: e.display_name }, { display_name: name },
		`Renamed ${e.entity_type} "${e.display_name}" → "${name}"`);
}

/**
 * A new person (or place, event) with no days yet, made from the Claude
 * sorting page's "Add a person" (td-2b4172). Same rules as a new name made
 * from "move to…".
 */
export async function createEntity(client: Client, name: string, type: EntityType, userId: number): Promise<{ id: number; name: string }> {
	await lockGraph(client);
	const e = await createEntityLocked(client, name, type, userId);
	return { id: e.id, name: e.display_name };
}

/**
 * The one-line "Who is this?" note Claude reads when sorting (td-2b4172,
 * CODEX 11, AGY2 5). Canonical names only: an alias's note would never be
 * read. Edited with jsonb_set so other metadata keys survive; a blank note
 * removes the key rather than storing "". `shown` is the note the editor
 * started from: if it changed meanwhile (another tab, a merge that joined
 * two notes), nothing is saved.
 */
export async function setNote(client: Client, id: number, rawNote: string, shown: string | null, userId: number): Promise<string | null> {
	const note = rawNote.replace(/\s+/g, ' ').trim();
	if (note.length > MAX_NOTE_LENGTH) throw new EntityGraphError(400, `A note must be ${MAX_NOTE_LENGTH} characters or fewer.`);
	await lockGraph(client);
	const rows = await loadEntities(client, [id]);
	const e = need(rows, id, 'That name');
	needCanonical(e);
	const cur = await client.query<{ note: string | null }>(`SELECT metadata->>'note' AS note FROM entities WHERE id = $1`, [id]);
	const before = cur.rows[0]?.note ?? null;
	if ((before ?? '') !== (shown ?? '')) {
		throw new EntityGraphError(409, `The note for "${e.display_name}" changed since you looked. Reload the page.`);
	}
	const after = note === '' ? null : note;
	if (after === before) return after;
	if (after === null) await client.query(`UPDATE entities SET metadata = metadata - 'note' WHERE id = $1`, [id]);
	else await client.query(`UPDATE entities SET metadata = jsonb_set(metadata, '{note}', to_jsonb($2::text)) WHERE id = $1`, [id, after]);
	await audit(client, userId, 'entity_note', id, { note: before }, { note: after },
		after === null ? `Cleared the note on "${e.display_name}"` : `Set the note on "${e.display_name}"`);
	return after;
}

/** Mark two names as different people/places/events; never suggested together again. */
export async function markNotSame(client: Client, a: number, b: number, userId: number): Promise<void> {
	if (a === b) throw new EntityGraphError(400, 'Choose two different names.');
	await lockGraph(client);
	const rows = await loadEntities(client, [a, b]);
	const x = need(rows, a, 'That name');
	const y = need(rows, b, 'That name');
	needCanonical(x);
	needCanonical(y);
	if (x.entity_type !== y.entity_type) throw new EntityGraphError(409, 'Only names of the same kind can be compared.');
	const [lo, hi] = a < b ? [a, b] : [b, a];
	await client.query(
		`INSERT INTO entity_not_same (entity_a, entity_b, decided_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
		[lo, hi, userId]
	);
	await client.query(
		`DELETE FROM entity_cleanup_checks WHERE (main_id = $1 AND candidate_id = $2) OR (main_id = $2 AND candidate_id = $1)`,
		[lo, hi]
	);
	await audit(client, userId, 'entity_not_same', lo, null, { pair: pairKey(lo, hi) },
		`Marked "${x.display_name}" and "${y.display_name}" (${x.entity_type}) as not the same`);
}

export async function undoNotSame(client: Client, a: number, b: number, userId: number): Promise<void> {
	await lockGraph(client);
	const [lo, hi] = a < b ? [a, b] : [b, a];
	const del = await client.query(`DELETE FROM entity_not_same WHERE entity_a = $1 AND entity_b = $2`, [lo, hi]);
	if (del.rowCount === 0) throw new EntityGraphError(409, 'That pair is no longer marked. Reload the page.');
	const rows = await loadEntities(client, [lo, hi]);
	const name = (id: number) => rows.get(id)?.display_name ?? `#${id}`;
	await audit(client, userId, 'entity_not_same_undo', lo, { pair: pairKey(lo, hi) }, null,
		`Undid "not the same" for "${name(lo)}" and "${name(hi)}"`);
}

/**
 * Delete an unused entity (UNUSED_SQL, checked in the DELETE itself).
 * The row is locked FOR UPDATE in its own statement first: that waits out an
 * extractor transaction that is linking a day to it right now (its
 * foreign-key share lock), so the DELETE's fresh snapshot sees that link and
 * refuses, instead of cascading it away (CODEX9 #3).
 */
export async function deleteUnused(client: Client, id: number, userId: number): Promise<void> {
	await lockGraph(client);
	const before = await client.query<{ display_name: string; entity_type: string; slug: string }>(
		`SELECT display_name, entity_type, slug FROM entities WHERE id = $1 FOR UPDATE`,
		[id]
	);
	if (!before.rows[0]) throw new EntityGraphError(404, 'Entity not found');
	const deleted = await client.query(`DELETE FROM entities e WHERE e.id = $1 AND ${UNUSED_SQL('e')} RETURNING e.id`, [id]);
	if (deleted.rowCount === 0) {
		throw new EntityGraphError(
			409,
			'Cannot delete: it is an alias (a spelling to keep), or has mentions, aliases, moved-day records, a map decision, a "not the same" mark or a "Who is this?" note'
		);
	}
	const b = before.rows[0];
	await audit(client, userId, 'entity_delete', id, b, null,
		`Deleted ${b.entity_type} "${b.display_name}" (unused: no mentions, aliases, moved days, map decision or "not the same" mark)`);
}

/**
 * Run one graph change in its own transaction and turn an EntityGraphError
 * into the form failure the pages show (`form.error` / result.data.error).
 */
export async function graphWrite<T>(fn: (client: Client) => Promise<T>): Promise<T | ActionFailure<{ error: string }>> {
	try {
		return await withTransaction(fn);
	} catch (e) {
		if (e instanceof EntityGraphError) return fail(e.status, { error: e.message });
		throw e;
	}
}
