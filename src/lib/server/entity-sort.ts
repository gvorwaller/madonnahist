/**
 * Sorting a crowded name with Claude (td-2b4172,
 * docs/2026-12-04-entity-sorting-plan.md Part 3): runs, batches, the
 * Claude call, accepting a group, and what /admin/entities/[id]/sort shows.
 *
 * A run is one sorting of one name. "Sort" freezes the name's days into
 * batches of 25; the page then asks for one batch at a time (stepRun), so
 * no request outlives nginx's timeout and a closed tab loses at most one
 * batch. Each step claims its batch with a token before the paid call and
 * stores the answer only while it still holds that claim. When every batch
 * is answered the run becomes the name's 'ready' run, replacing any earlier
 * one, in one transaction.
 *
 * Accepting a group moves or removes exactly the posted days through
 * entity-graph.ts (moveDays/removeDays). A day whose text, note or links
 * changed since Claude read it, whose proposed person was renamed or
 * merged, or that the proposed person blocks, is left out with a reason and
 * stays for "Re-ask Claude about the skipped days". A changed "Who is this?"
 * note only warns (Gaylon, 2026-12-04).
 *
 * Lock order: the graph lock (when taken) before the sort lock, before day
 * locks and rows, as everywhere in entity-graph.ts.
 */
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { query, withTransaction } from '$lib/db';
import { fold } from '$lib/name-fold';
import { ENTITY_CHECK_MODEL } from '$lib/entity-check';
import { ENTITY_SORT_LOCK_CLASS } from '$lib/entity-locks';
import { MAX_BULK_DAYS } from '$lib/entity-sorting';
import {
	MAX_SORT_CANDIDATES,
	MAX_SORT_DAYS,
	SORT_BATCH_SIZE,
	SORT_MAX_ATTEMPTS,
	SORT_PROMPT_VERSION,
	buildSortPrompt,
	excerpt,
	parseSortAnswer,
	stubSortAnswer,
	yearsOf,
	type SortCandidate,
	type SortDay,
	type SortKind
} from '$lib/entity-sort';
import { completeBounded, isStubMode } from '$lib/server/llm';
import { loadFamily, sampleDays, snippetFor, type Snippet } from '$lib/server/entity-evidence';
import { EntityGraphError, lockForDayChange, lockGraph, moveDays, removeDays } from '$lib/server/entity-graph';

type Queryable = Pick<pg.PoolClient, 'query'>;
const pool: Queryable = { query } as unknown as Queryable;

const CLAIM_STALE = "interval '2 minutes'";
const DEADLINE_MS = 40_000;

async function sortLock(client: Queryable, entityId: number): Promise<void> {
	await client.query(`SELECT pg_advisory_xact_lock($1, ($2::bigint % 2147483647)::int)`, [ENTITY_SORT_LOCK_CLASS, entityId]);
}

/** The first word of a name, folded: "David Vorwaller" → "david". */
export function firstWord(name: string): string {
	return fold(name).split(/[^\p{L}\p{N}]+/u).filter(Boolean)[0] ?? '';
}

// ── Evidence ──

export interface DayEvidence {
	dayId: number;
	date: string;
	text: string | null;
	note: string | null;
	linkIds: number[];
	/** Still linked to the sorted name's family. */
	onName: boolean;
	/** evidenceFp of the above, from this same read. */
	fp: string;
}

/**
 * What Claude reads about a day, and its digest: the corrected text, the
 * day's note, every entity link on it, and which of those links belong to
 * the sorted name's family. Length-prefixed so no two different days encode
 * alike (CODEX 6, AGY2 addendum 4). The one helper for prompting, for the
 * page, and for acceptance.
 *
 * Family membership is part of it because accepting removes every link into
 * the family: a name made a spelling of the sorted one after Claude read the
 * day (its links unchanged) would otherwise have its own link removed by an
 * old proposal (CODEX9 round 10).
 */
export function evidenceFp(
	text: string | null,
	note: string | null,
	linkIds: number[],
	/**
	 * The day's links into the sorted family, each with its source and the
	 * exact time the link row was made (`created_at::text`). Removing a day
	 * and putting it back makes a new row, so an old proposal no longer
	 * matches a decision the admin has made since (CODEX9 round 11).
	 */
	familyLinks: { id: number; source: string; createdAt: string }[]
): string {
	const enc = (s: string | null) => (s === null ? 'n' : `s${s.length}:${s}`);
	const fam = new Set(familyLinks.map((l) => l.id));
	const links = [...linkIds]
		.sort((a, b) => a - b)
		.map((id) => `${id}${fam.has(id) ? 'f' : ''}`)
		.join(',');
	const rev = [...familyLinks]
		.sort((a, b) => a.id - b.id)
		.map((l) => `${l.id}:${l.source}:${l.createdAt}`)
		.join(',');
	return createHash('md5').update(`${enc(text)}|${enc(note)}|${links}|${rev}`).digest('hex');
}

/**
 * What a Sort button stood for: the people Claude would choose from (id and
 * name) and the days it would read. Start is refused if either changed since
 * the page showed them, so no paid run covers more than the button said
 * (CODEX9 final pass #1).
 */
export function candidatesFp(c: { id: number; name: string }[]): string {
	return createHash('md5')
		.update([...c].map((x) => `${Number(x.id)}:${x.name}`).sort().join('\n'))
		.digest('hex');
}
export function daysFp(dayIds: number[]): string {
	return createHash('md5')
		.update([...dayIds].map(Number).sort((a, b) => a - b).join(','))
		.digest('hex');
}

async function familyDayIds(db: Queryable, id: number): Promise<number[]> {
	const d = await db.query<{ id: number }>(
		`SELECT cd.id FROM calendar_days cd
		  WHERE cd.id IN (SELECT de.day_id FROM day_entities de JOIN entities m ON m.id = de.entity_id
		                   WHERE m.id = $1 OR m.alias_of_entity_id = $1)
		  ORDER BY cd.entry_date, cd.id`,
		[id]
	);
	return d.rows.map((r) => Number(r.id));
}

export function noteFp(note: string | null): string {
	return createHash('md5').update(note === null ? 'n' : `s${note}`).digest('hex');
}

export async function dayEvidence(db: Queryable, dayIds: number[], familyId: number): Promise<Map<number, DayEvidence>> {
	const res = await db.query<{
		id: number;
		date: string;
		corrected_text: string | null;
		day_narrative: string | null;
		link_ids: string[];
		family_links: { id: string | number; source: string; created_at: string }[];
		on_name: boolean;
	}>(
		`SELECT cd.id, cd.entry_date::text AS date, cd.corrected_text, cd.day_narrative,
		        COALESCE((SELECT array_agg(de.entity_id ORDER BY de.entity_id) FROM day_entities de WHERE de.day_id = cd.id), '{}') AS link_ids,
		        COALESCE((SELECT json_agg(json_build_object('id', de.entity_id, 'source', de.source, 'created_at', de.created_at::text) ORDER BY de.entity_id)
		                    FROM day_entities de JOIN entities m ON m.id = de.entity_id
		                   WHERE de.day_id = cd.id AND (m.id = $2 OR m.alias_of_entity_id = $2)), '[]'::json) AS family_links,
		        EXISTS (SELECT 1 FROM day_entities de JOIN entities m ON m.id = de.entity_id
		                 WHERE de.day_id = cd.id AND (m.id = $2 OR m.alias_of_entity_id = $2)) AS on_name
		   FROM calendar_days cd WHERE cd.id = ANY($1::int[])`,
		[dayIds, familyId]
	);
	return new Map(
		res.rows.map((r) => {
			const linkIds = r.link_ids.map(Number);
			return [
				Number(r.id),
				{
					dayId: Number(r.id),
					date: r.date,
					text: r.corrected_text,
					note: r.day_narrative,
					linkIds,
					onName: r.on_name,
					fp: evidenceFp(
						r.corrected_text,
						r.day_narrative,
						linkIds,
						r.family_links.map((l) => ({ id: Number(l.id), source: l.source, createdAt: l.created_at }))
					)
				}
			];
		})
	);
}

// ── Candidates ──

export interface CandidateInfo {
	id: number;
	name: string;
	note: string | null;
	aliases: string[];
	count: number;
	years: string;
	/** Found by first name, rather than added on the page. */
	auto: boolean;
}

async function candidateInfo(db: Queryable, ids: number[]): Promise<Map<number, Omit<CandidateInfo, 'auto'>>> {
	if (ids.length === 0) return new Map();
	const res = await db.query<{ id: string; display_name: string; note: string | null; aliases: string[]; n: number; first: string | null; last: string | null }>(
		`SELECT c.id, c.display_name, c.metadata->>'note' AS note,
		        COALESCE((SELECT array_agg(a.display_name ORDER BY a.id) FROM entities a WHERE a.alias_of_entity_id = c.id), '{}') AS aliases,
		        s.n, s.first, s.last
		   FROM entities c
		   LEFT JOIN LATERAL (
		     SELECT count(DISTINCT de.day_id)::int AS n, min(cd.entry_date)::text AS first, max(cd.entry_date)::text AS last
		       FROM day_entities de JOIN entities m ON m.id = de.entity_id JOIN calendar_days cd ON cd.id = de.day_id
		      WHERE m.id = c.id OR m.alias_of_entity_id = c.id
		   ) s ON true
		  WHERE c.id = ANY($1::bigint[]) AND c.alias_of_entity_id IS NULL AND c.entity_type = 'person'`,
		[ids]
	);
	return new Map(
		res.rows.map((r) => [
			Number(r.id),
			{ id: Number(r.id), name: r.display_name, note: r.note, aliases: r.aliases, count: r.n ?? 0, years: yearsOf(r.first, r.last) }
		])
	);
}

/**
 * The people Claude chooses from (CODEX 9): every canonical person whose
 * first word matches the first word of any of the sorted name's spellings
 * (so a new, zero-day "David Vorwaller" or one marked "not the same" still
 * counts), plus the ones added on the page, minus the name itself.
 */
export async function findCandidates(
	db: Queryable,
	source: { id: number; names: string[] },
	extraIds: number[],
	/** Taken off the list on the page (`?without=`): automatic matches too (CODEX9 code review #4). */
	excludedIds: number[] = []
): Promise<CandidateInfo[]> {
	const words = new Set(source.names.map(firstWord).filter(Boolean));
	const all = await db.query<{ id: string; display_name: string }>(
		`SELECT id, display_name FROM entities WHERE entity_type = 'person' AND alias_of_entity_id IS NULL AND id <> $1`,
		[source.id]
	);
	const out = new Set(excludedIds);
	const auto = new Set(all.rows.filter((r) => words.has(firstWord(r.display_name))).map((r) => Number(r.id)));
	const ids = [...new Set([...auto, ...extraIds.filter((id) => id !== source.id)])].filter((id) => !out.has(id));
	const info = await candidateInfo(db, ids);
	return ids
		.filter((id) => info.has(id))
		.map((id) => ({ ...info.get(id)!, auto: auto.has(id) }))
		.sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
}

// ── Proposals: which can be accepted now ──

interface ProposalRow {
	day_id: number;
	/** NULL: carried from an earlier run by a re-ask, not asked in this one. */
	batch_no: number | null;
	kind: SortKind;
	proposed_entity_id: number | null;
	proposed_name: string | null;
	note_fp: string | null;
	reason: string;
	evidence_fp: string;
	skipped_reason: string | null;
	consumed_at: string | null;
}

const PROPOSAL_COLS = `day_id, batch_no, kind, proposed_entity_id, proposed_name, note_fp, reason, evidence_fp, skipped_reason, consumed_at::text`;

function normProposal(r: ProposalRow): ProposalRow {
	return { ...r, day_id: Number(r.day_id), proposed_entity_id: r.proposed_entity_id === null ? null : Number(r.proposed_entity_id) };
}

type Verdict =
	| { state: 'gone' }
	| { state: 'skipped'; why: string; persisted: boolean }
	| { state: 'ok'; noteChanged: boolean };

interface TargetRow {
	id: number;
	display_name: string;
	alias_of: string | null;
	entity_type: string;
	note: string | null;
}

/**
 * For each unconsumed proposal: gone (the day is no longer on the name:
 * moved or removed since, by hand or by another group), skipped (and why),
 * or ok. The same rules for the page and, under the locks, for acceptance.
 */
async function judge(db: Queryable, familyId: number, rows: ProposalRow[]): Promise<{ verdicts: Map<number, Verdict>; ev: Map<number, DayEvidence>; targets: Map<number, TargetRow> }> {
	const ev = await dayEvidence(db, rows.map((r) => r.day_id), familyId);
	const targetIds = [...new Set(rows.map((r) => r.proposed_entity_id).filter((x): x is number => x !== null))];
	const t = targetIds.length
		? await db.query<TargetRow>(
				`SELECT e.id, e.display_name, c.display_name AS alias_of, e.entity_type, e.metadata->>'note' AS note
				   FROM entities e LEFT JOIN entities c ON c.id = e.alias_of_entity_id
				  WHERE e.id = ANY($1::bigint[])`,
				[targetIds]
			)
		: { rows: [] as TargetRow[] };
	const targets = new Map(t.rows.map((r) => [Number(r.id), { ...r, id: Number(r.id) }]));
	const persons = rows.filter((r) => r.kind === 'person');
	const b = persons.length
		? await db.query<{ day_id: number; entity_id: string }>(
				`SELECT b.day_id, b.entity_id FROM day_entity_blocks b
				   JOIN unnest($1::int[], $2::bigint[]) AS p(day_id, entity_id) ON p.day_id = b.day_id AND p.entity_id = b.entity_id`,
				[persons.map((r) => r.day_id), persons.map((r) => r.proposed_entity_id)]
			)
		: { rows: [] as { day_id: number; entity_id: string }[] };
	const blocked = new Set(b.rows.map((r) => `${Number(r.day_id)}:${Number(r.entity_id)}`));

	const verdicts = new Map<number, Verdict>();
	for (const r of rows) {
		const e = ev.get(r.day_id);
		if (!e || !e.onName) {
			verdicts.set(r.day_id, { state: 'gone' });
			continue;
		}
		if (r.skipped_reason !== null) {
			verdicts.set(r.day_id, { state: 'skipped', why: r.skipped_reason, persisted: true });
			continue;
		}
		if (e.fp !== r.evidence_fp) {
			verdicts.set(r.day_id, { state: 'skipped', why: 'The day, or the names linked to it, changed since Claude read it.', persisted: false });
			continue;
		}
		if (r.kind === 'person') {
			const tg = targets.get(r.proposed_entity_id!);
			let why: string | null = null;
			if (!tg || tg.entity_type !== 'person') why = `"${r.proposed_name}" no longer exists.`;
			else if (tg.alias_of !== null) why = `"${r.proposed_name}" is now a spelling of "${tg.alias_of}".`;
			else if (tg.display_name !== r.proposed_name) why = `"${r.proposed_name}" was renamed "${tg.display_name}".`;
			else if (blocked.has(`${r.day_id}:${tg.id}`)) why = `You earlier said it isn't about "${tg.display_name}".`;
			if (why) {
				verdicts.set(r.day_id, { state: 'skipped', why, persisted: false });
				continue;
			}
			verdicts.set(r.day_id, { state: 'ok', noteChanged: noteFp(tg!.note) !== r.note_fp });
			continue;
		}
		verdicts.set(r.day_id, { state: 'ok', noteChanged: false });
	}
	return { verdicts, ev, targets };
}

// ── Runs ──

interface SourceRow {
	id: number;
	display_name: string;
	entity_type: string;
	alias_of: number | null;
	alias_name: string | null;
}

async function loadSource(db: Queryable, entityId: number): Promise<SourceRow | null> {
	const r = await db.query<SourceRow>(
		`SELECT e.id, e.display_name, e.entity_type, e.alias_of_entity_id AS alias_of, c.display_name AS alias_name
		   FROM entities e LEFT JOIN entities c ON c.id = e.alias_of_entity_id WHERE e.id = $1`,
		[entityId]
	);
	const row = r.rows[0];
	return row ? { ...row, id: Number(row.id), alias_of: row.alias_of === null ? null : Number(row.alias_of) } : null;
}

function needSortable(s: SourceRow | null): SourceRow {
	if (!s) throw new EntityGraphError(404, 'That name no longer exists.');
	if (s.alias_of !== null) throw new EntityGraphError(409, `"${s.display_name}" is now a spelling of "${s.alias_name}". Sort "${s.alias_name}" instead.`);
	if (s.entity_type !== 'person') throw new EntityGraphError(400, 'Only people can be sorted with Claude.');
	return s;
}

async function familyNames(db: Queryable, id: number): Promise<string[]> {
	const r = await db.query<{ display_name: string }>(
		`SELECT display_name FROM entities WHERE id = $1 OR alias_of_entity_id = $1 ORDER BY (id = $1) DESC, id`,
		[id]
	);
	return r.rows.map((x) => x.display_name);
}

async function auditSort(db: Queryable, userId: number, action: string, entityId: number, after: unknown, description: string) {
	await db.query(
		`INSERT INTO audit_log (user_id, action, entity_type, entity_id, before_value, after_value, description)
		 VALUES ($1, $2, 'entities', $3, NULL, $4::jsonb, $5)`,
		[userId, action, entityId, JSON.stringify(after), description]
	);
}

/** Days of the ready run to ask about again: skipped (now or earlier), still on the name, not yet accepted. */
async function skippedDays(db: Queryable, runId: number, familyId: number): Promise<number[]> {
	const rows = (
		await db.query<ProposalRow>(`SELECT ${PROPOSAL_COLS} FROM entity_sort_proposals WHERE run_id = $1 AND consumed_at IS NULL`, [runId])
	).rows.map(normProposal);
	const { verdicts } = await judge(db, familyId, rows);
	return rows.filter((r) => verdicts.get(r.day_id)?.state === 'skipped').map((r) => r.day_id);
}

/**
 * "Sort" (or "Re-ask Claude about the skipped days"): make a 'building'
 * run and freeze its batches. Pressing Sort while a run is building
 * resumes that run instead, so two tabs never pay for two runs.
 */
export async function startRun(o: {
	entityId: number;
	extraIds: number[];
	excludedIds: number[];
	userId: number;
	/**
	 * Re-ask: the ready run and the skipped days the page showed. Refused
	 * unless they are exactly what is skipped now, so a paid run never asks
	 * about a different set than the button named (CODEX9 code review #6).
	 */
	reask: { runId: number; dayIds: number[] } | null;
	/** What the page showed: candidatesFp, and (for a full sort) daysFp. */
	shown: { candidates: string; days: string | null };
}): Promise<{ runId: number; resumed: boolean }> {
	return withTransaction(async (client) => {
		// The graph lock first: a merge or alias of this name (absorb, which
		// retires its sorts) and a rename either commit before this reads the
		// name, or wait until this run exists and then retire it (CODEX9 code
		// review #5).
		await lockGraph(client);
		await sortLock(client, o.entityId);
		const src = needSortable(await loadSource(client, o.entityId));
		const building = await client.query<{ id: string; candidates: { id: number; name: string }[] }>(
			`SELECT id, candidates FROM entity_sort_runs WHERE entity_id = $1 AND status = 'building'`,
			[src.id]
		);
		if (building.rows[0]) {
			if (o.reask) throw new EntityGraphError(409, 'Claude is already sorting this name. Let it finish, or start over, first.');
			// Resume (a double click, a second tab) only the very sort this page
			// showed: same people, same days. Anything else would pay for a run
			// the button didn't describe (CODEX9 final pass, round 2).
			const b = building.rows[0];
			const bd = await client.query<{ d: number }>(`SELECT unnest(day_ids) AS d FROM entity_sort_batches WHERE run_id = $1`, [b.id]);
			if (candidatesFp(b.candidates) !== o.shown.candidates || daysFp(bd.rows.map((r) => Number(r.d))) !== o.shown.days) {
				throw new EntityGraphError(
					409,
					`Another sort of "${src.display_name}" is already under way, for different days or people. Nothing was started. Reload the page to see it, then Continue or Start over.`
				);
			}
			return { runId: Number(b.id), resumed: true };
		}
		let dayIds: number[];
		let onlyDays: number[] | null = null;
		if (o.reask) {
			const ready = await client.query<{ id: string }>(`SELECT id FROM entity_sort_runs WHERE entity_id = $1 AND status = 'ready'`, [src.id]);
			if (!ready.rows[0] || Number(ready.rows[0].id) !== o.reask.runId) {
				throw new EntityGraphError(409, 'A newer sort has replaced the one on this page. Nothing was started. Reload the page.');
			}
			dayIds = await skippedDays(client, o.reask.runId, src.id);
			if (dayIds.length === 0) throw new EntityGraphError(409, 'No skipped days are left to ask about. Reload the page.');
			const want = [...new Set(o.reask.dayIds)].sort((a, b) => a - b).join();
			if ([...dayIds].sort((a, b) => a - b).join() !== want) {
				throw new EntityGraphError(409, 'The skipped days changed since the page loaded. Nothing was started. Reload the page.');
			}
			const d = await client.query<{ id: number }>(`SELECT id FROM calendar_days WHERE id = ANY($1::int[]) ORDER BY entry_date, id`, [dayIds]);
			dayIds = d.rows.map((r) => Number(r.id));
			onlyDays = dayIds;
		} else {
			dayIds = await familyDayIds(client, src.id);
		}
		if (dayIds.length === 0) throw new EntityGraphError(409, `"${src.display_name}" has no days to sort.`);
		if (dayIds.length > MAX_SORT_DAYS) throw new EntityGraphError(400, `At most ${MAX_SORT_DAYS} days can be sorted at once.`);

		const names = await familyNames(client, src.id);
		const cands = await findCandidates(client, { id: src.id, names }, o.extraIds, o.excludedIds);
		if (cands.length === 0) throw new EntityGraphError(400, 'Add at least one person for Claude to choose from.');
		if (cands.length > MAX_SORT_CANDIDATES) {
			throw new EntityGraphError(400, `Claude can choose from at most ${MAX_SORT_CANDIDATES} people. Leave some out first.`);
		}
		if (candidatesFp(cands) !== o.shown.candidates) {
			throw new EntityGraphError(409, 'The people Claude would choose from changed since the page loaded. Nothing was started. Reload the page.');
		}
		if (!o.reask && daysFp(dayIds) !== o.shown.days) {
			throw new EntityGraphError(409, `The days of "${src.display_name}" changed since the page loaded. Nothing was started. Reload the page.`);
		}
		const run = await client.query<{ id: string }>(
			`INSERT INTO entity_sort_runs (entity_id, status, candidates, only_days, prompt_version, model, created_by)
			 VALUES ($1, 'building', $2::jsonb, $3::int[], $4, $5, $6) RETURNING id`,
			[src.id, JSON.stringify(cands.map((c) => ({ id: c.id, name: c.name }))), onlyDays, SORT_PROMPT_VERSION, ENTITY_CHECK_MODEL, o.userId]
		);
		const runId = Number(run.rows[0].id);
		const batches: { n: number; d: number[] }[] = [];
		for (let i = 0; i < dayIds.length; i += SORT_BATCH_SIZE) batches.push({ n: batches.length + 1, d: dayIds.slice(i, i + SORT_BATCH_SIZE) });
		await client.query(
			`INSERT INTO entity_sort_batches (run_id, batch_no, day_ids)
			 SELECT $1, (x->>'n')::int, ARRAY(SELECT jsonb_array_elements_text(x->'d')::int)
			   FROM jsonb_array_elements($2::jsonb) x`,
			[runId, JSON.stringify(batches)]
		);
		await auditSort(client, o.userId, 'entity_sort_start', src.id, { run_id: runId, days: dayIds.length, candidates: cands.map((c) => c.id), reask: o.reask !== null },
			`${o.reask ? 'Re-asked Claude about' : 'Started Claude sorting of'} ${dayIds.length} days of "${src.display_name}"`);
		return { runId, resumed: false };
	});
}

export interface FailedBatch {
	batchNo: number;
	attempts: number;
	error: string;
}

export interface StepResult {
	/**
	 * working: more to do, step again. waiting: the rest is being read by
	 * another tab or request; step again shortly. failed: only failed batches
	 * are left ("Try again"). ready: finished. gone: the run was abandoned or
	 * replaced, or its name merged away.
	 */
	state: 'working' | 'waiting' | 'failed' | 'ready' | 'gone';
	done: number;
	total: number;
	failed: FailedBatch[];
	message?: string;
}

async function progress(db: Queryable, runId: number): Promise<{ status: string | null; done: number; total: number; pending: number; live: number; failed: FailedBatch[] }> {
	const r = await db.query<{ status: string }>(`SELECT status FROM entity_sort_runs WHERE id = $1`, [runId]);
	const b = await db.query<{ batch_no: number; status: string; attempts: number; last_error: string | null; live: boolean }>(
		`SELECT batch_no, status, attempts, last_error, (status = 'claimed' AND claimed_at >= NOW() - ${CLAIM_STALE}) AS live
		   FROM entity_sort_batches WHERE run_id = $1 ORDER BY batch_no`,
		[runId]
	);
	const rows = b.rows;
	return {
		status: r.rows[0]?.status ?? null,
		total: rows.length,
		done: rows.filter((x) => x.status === 'done').length,
		pending: rows.filter((x) => x.status === 'pending' || (x.status === 'claimed' && !x.live)).length,
		live: rows.filter((x) => x.live).length,
		failed: rows
			.filter((x) => x.status === 'failed')
			.map((x) => ({ batchNo: x.batch_no, attempts: x.attempts, error: x.last_error ?? 'No answer.' }))
	};
}

/**
 * When every batch is answered: this run becomes the name's 'ready' run and
 * the old ready run 'replaced', in one transaction. A re-ask run also takes
 * the old run's other unaccepted proposals, so nothing proposed is lost.
 * Under the graph lock, so no group of the old run is being accepted
 * meanwhile.
 */
async function finish(entityId: number, runId: number): Promise<StepResult> {
	const p = await progress(pool, runId);
	// Not ready to promote: answer from this one read. Re-reading here could
	// see another request's last batch land between the reads and report
	// "failed" with nothing failed (CODEX9 round 4).
	if (!(p.status === 'building' && p.total > 0 && p.done === p.total)) return classify(p);
	await promote(entityId, runId);
	return classify(await progress(pool, runId));
}

function classify(q: Awaited<ReturnType<typeof progress>>): StepResult {
	const base = { done: q.done, total: q.total, failed: q.failed };
	if (q.status === 'ready') return { state: 'ready', ...base };
	if (q.status !== 'building') return { state: 'gone', ...base };
	if (q.pending > 0) return { state: 'working', ...base };
	if (q.live > 0) return { state: 'waiting', ...base };
	if (q.failed.length > 0) return { state: 'failed', ...base };
	// Building with every batch done is promoted before classifying (finish),
	// and a batch never leaves 'done', so this can't happen. Never report it
	// as some other state.
	throw new Error(`sort run ${q.status}: ${q.done}/${q.total} done, nothing pending or failed`);
}

/** Under the graph lock, so no group of the old run is being accepted meanwhile. */
async function promote(entityId: number, runId: number): Promise<void> {
	await withTransaction(async (client) => {
		await lockGraph(client);
		await sortLock(client, entityId);
		const run = await client.query<{ status: string; only_days: number[] | null }>(
			`SELECT status, only_days FROM entity_sort_runs WHERE id = $1 AND entity_id = $2 FOR UPDATE`,
			[runId, entityId]
		);
		if (run.rows[0]?.status !== 'building') return;
		const left = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM entity_sort_batches WHERE run_id = $1 AND status <> 'done'`, [runId]);
		if (left.rows[0].n > 0) return;
		const old = await client.query<{ id: string }>(
			`UPDATE entity_sort_runs SET status = 'replaced' WHERE entity_id = $1 AND status = 'ready' RETURNING id`,
			[entityId]
		);
		if (old.rows[0] && run.rows[0].only_days) {
			await client.query(
				`INSERT INTO entity_sort_proposals (run_id, day_id, batch_no, kind, proposed_entity_id, proposed_name, note_fp, reason, evidence_fp, skipped_at, skipped_reason)
				 SELECT $1, day_id, NULL, kind, proposed_entity_id, proposed_name, note_fp, reason, evidence_fp, skipped_at, skipped_reason
				   FROM entity_sort_proposals
				  WHERE run_id = $2 AND consumed_at IS NULL AND NOT (day_id = ANY($3::int[]))
				 ON CONFLICT (run_id, day_id) DO NOTHING`,
				[runId, Number(old.rows[0].id), run.rows[0].only_days]
			);
		}
		await client.query(`UPDATE entity_sort_runs SET status = 'ready', completed_at = NOW() WHERE id = $1`, [runId]);
	});
}

/** A short, plain reason for a failed batch, without anything secret. */
function failureText(e: unknown): string {
	const m = e instanceof Error ? e.message : String(e);
	if (/abort|timeout|timed out/i.test(m)) return 'Claude took too long to answer.';
	if (/not JSON|answers|entry|reason|who/i.test(m)) return `Claude's answer couldn't be used (${m.slice(0, 120)}).`;
	if (/credential|api key|401|403/i.test(m)) return "Couldn't reach Claude: the API key is missing or refused.";
	if (/429|overloaded|529/i.test(m)) return 'Claude is busy right now.';
	return `Couldn't get an answer from Claude (${m.slice(0, 120)}).`;
}

/**
 * One step: claim the next batch (or one whose claim went stale), ask
 * Claude about it, store the answer if this request still holds the claim.
 * Then report progress, finishing the run when every batch is answered.
 */
export async function stepRun(entityId: number, runId: number): Promise<StepResult> {
	const token = randomUUID();
	const claim = await withTransaction(async (client) => {
		await sortLock(client, entityId);
		const run = await client.query<{ entity_id: string; status: string; candidates: { id: number; name: string }[] }>(
			`SELECT entity_id, status, candidates FROM entity_sort_runs WHERE id = $1 FOR UPDATE`,
			[runId]
		);
		const r = run.rows[0];
		// A run of another name (or none) is an error, never another name's progress (CODEX9 code review #10).
		if (!r || Number(r.entity_id) !== entityId) throw new EntityGraphError(404, 'This sort no longer exists. Reload the page.');
		if (r.status !== 'building') return null;
		const src = await loadSource(client, entityId);
		if (!src || src.alias_of !== null || src.entity_type !== 'person') {
			await client.query(`UPDATE entity_sort_runs SET status = 'abandoned' WHERE id = $1`, [runId]);
			return { gone: src?.alias_name ? `"${src.display_name}" is now a spelling of "${src.alias_name}". Sort "${src.alias_name}" instead.` : 'That name no longer exists.' };
		}
		// A claim that went stale after its last allowed attempt fails rather than looping.
		await client.query(
			`UPDATE entity_sort_batches SET status = 'failed', claim_token = NULL, claimed_at = NULL,
			        last_error = 'Claude took too long to answer.'
			  WHERE run_id = $1 AND status = 'claimed' AND claimed_at < NOW() - ${CLAIM_STALE} AND attempts >= $2`,
			[runId, SORT_MAX_ATTEMPTS]
		);
		const b = await client.query<{ batch_no: number; day_ids: number[] }>(
			`UPDATE entity_sort_batches SET status = 'claimed', claim_token = $2, claimed_at = NOW(), attempts = attempts + 1
			  WHERE (run_id, batch_no) = (
			    SELECT run_id, batch_no FROM entity_sort_batches
			     WHERE run_id = $1 AND (status = 'pending' OR (status = 'claimed' AND claimed_at < NOW() - ${CLAIM_STALE}))
			     ORDER BY batch_no LIMIT 1 FOR UPDATE SKIP LOCKED)
			  RETURNING batch_no, day_ids`,
			[runId, token]
		);
		if (!b.rows[0]) return { none: true as const };
		return { batchNo: b.rows[0].batch_no, dayIds: b.rows[0].day_ids.map(Number), candidates: r.candidates };
	});
	if (claim === null) return finish(entityId, runId);
	if ('gone' in claim) return { state: 'gone', done: 0, total: 0, failed: [], message: claim.gone };
	if ('none' in claim) return finish(entityId, runId);

	try {
		// The name's spellings, the days' evidence (and its digest), the
		// candidates and their blocks, all from one snapshot, closed before the
		// paid call: a spelling added between two separate reads would be in the
		// digest but not in what Claude was told (CODEX9 round 11).
		const snap = await withTransaction(async (client) => {
			await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
			const src = await loadSource(client, entityId);
			if (!src || src.alias_of !== null) throw new Error('name no longer stands on its own');
			const names = await familyNames(client, entityId);
			const ev = await dayEvidence(client, claim.dayIds, entityId);
			const live = claim.dayIds.filter((id) => ev.get(id)?.onName);
			const info = await candidateInfo(client, claim.candidates.map((c) => Number(c.id)));
			const bl = live.length
				? await client.query<{ day_id: number; entity_id: string }>(
						`SELECT day_id, entity_id FROM day_entity_blocks WHERE day_id = ANY($1::int[]) AND entity_id = ANY($2::bigint[])`,
						[live, claim.candidates.map((c) => Number(c.id))]
					)
				: { rows: [] as { day_id: number; entity_id: string }[] };
			// Each candidate's spellings and sample entries from the same snapshot as
			// its note, count and years (CODEX9 final pass #2).
			const samples = new Map<number, { date: string; text: string }[]>();
			if (live.length > 0) {
				for (const c of claim.candidates) {
					const i = info.get(Number(c.id));
					if (!i || i.name !== c.name) continue;
					const fam = await loadFamily(i.id, client);
					const days = fam ? await sampleDays(fam, 3, null, client) : [];
					samples.set(i.id, days.map((d) => ({ date: d.entryDate, text: `${d.snippet.before}${d.snippet.match}${d.snippet.after}`.slice(0, 300) })));
				}
			}
			return { family: { displayName: src.display_name, names }, ev, live, info, blocks: bl.rows, samples };
		});
		const { family, ev, live } = snap;
		const proposals: { day_id: number; kind: SortKind; proposed_entity_id: number | null; proposed_name: string | null; note_fp: string | null; reason: string; evidence_fp: string }[] = [];
		let usage: { model: string; inputTokens: number; outputTokens: number } | null = null;
		if (live.length > 0) {
			const info = snap.info;
			const cands: (SortCandidate & { id: number })[] = [];
			for (const c of claim.candidates) {
				const i = info.get(Number(c.id));
				// Merged, deleted or renamed since the run started: not the person
				// the run was started with, so Claude isn't offered them; the page
				// says so (CODEX9 round 2 #2).
				if (!i || i.name !== c.name) continue;
				cands.push({
					id: i.id,
					key: `P${cands.length + 1}`,
					name: i.name,
					aliases: i.aliases,
					note: i.note,
					count: i.count,
					years: i.years,
					samples: snap.samples.get(i.id) ?? []
				});
			}
			// People the admin already said a day isn't about: told to Claude, and enforced on its answer (CODEX9 code review #7).
			const bl = { rows: snap.blocks };
			const keyOf = new Map(cands.map((c) => [c.id, c.key]));
			const ruled = new Map<number, string[]>();
			for (const b of bl.rows) {
				const k = keyOf.get(Number(b.entity_id));
				if (!k) continue;
				const d = Number(b.day_id);
				ruled.set(d, [...(ruled.get(d) ?? []), k].sort());
			}
			const days: SortDay[] = live.map((id, i) => {
				const e = ev.get(id)!;
				return { n: i + 1, date: e.date, text: excerpt(e.text, family.names), note: excerpt(e.note, family.names), ruledOut: ruled.get(id) ?? [] };
			});
			const main = { name: family.displayName, aliases: family.names.filter((n) => n !== family.displayName) };
			const prompt = buildSortPrompt(main, cands, days);
			// Tests only: a marker that makes this one call slow, so a test can let its claim go stale.
			if (isStubMode() && days.some((d) => `${d.text.text} ${d.note.text}`.toLowerCase().includes('zqxslow'))) {
				await new Promise((r) => setTimeout(r, 4000));
			}
			const reply = await completeBounded({
				model: ENTITY_CHECK_MODEL,
				system: prompt.system,
				user: prompt.user,
				maxTokens: 4096,
				effort: 'low',
				deadlineMs: DEADLINE_MS,
				stub: () => stubSortAnswer(main, cands, days)
			});
			usage = reply;
			const answers = parseSortAnswer(
				reply.text,
				days.map((d) => d.n),
				cands.map((c) => c.key),
				new Map(days.map((d) => [d.n, d.ruledOut]))
			);
			for (const d of days) {
				const a = answers.get(d.n)!;
				const id = live[d.n - 1];
				const c = a.kind === 'person' ? cands.find((x) => x.key === a.key)! : null;
				proposals.push({
					day_id: id,
					kind: a.kind,
					proposed_entity_id: c ? c.id : null,
					proposed_name: c ? c.name : null,
					note_fp: c ? noteFp(c.note) : null,
					reason: a.reason,
					evidence_fp: ev.get(id)!.fp
				});
			}
		}
		await withTransaction(async (client) => {
			const ok = await client.query(
				`UPDATE entity_sort_batches b
				    SET status = 'done', claim_token = NULL, claimed_at = NULL, done_at = NOW(), last_error = NULL,
				        model = $4, input_tokens = $5, output_tokens = $6
				   FROM entity_sort_runs r
				  WHERE b.run_id = $1 AND b.batch_no = $2 AND b.status = 'claimed' AND b.claim_token = $3
				    AND r.id = b.run_id AND r.status = 'building'
				 RETURNING b.batch_no`,
				[runId, claim.batchNo, token, usage?.model ?? null, usage?.inputTokens ?? null, usage?.outputTokens ?? null]
			);
			// Lost the claim (it went stale and another request took it), or the
			// run was abandoned: this late answer is discarded.
			if (!ok.rowCount || proposals.length === 0) return;
			await client.query(
				`INSERT INTO entity_sort_proposals (run_id, day_id, batch_no, kind, proposed_entity_id, proposed_name, note_fp, reason, evidence_fp)
				 SELECT $1, p.day_id, $2, p.kind, p.proposed_entity_id, p.proposed_name, p.note_fp, p.reason, p.evidence_fp
				   FROM jsonb_to_recordset($3::jsonb) AS p(day_id int, kind text, proposed_entity_id bigint, proposed_name text, note_fp text, reason text, evidence_fp text)`,
				[runId, claim.batchNo, JSON.stringify(proposals)]
			);
		});
	} catch (e) {
		console.error('[entity-sort]', e instanceof Error ? e.message : e);
		await query(
			`UPDATE entity_sort_batches
			    SET status = CASE WHEN attempts >= $4 THEN 'failed' ELSE 'pending' END,
			        claim_token = NULL, claimed_at = NULL, last_error = $5
			  WHERE run_id = $1 AND batch_no = $2 AND status = 'claimed' AND claim_token = $3`,
			[runId, claim.batchNo, token, SORT_MAX_ATTEMPTS, failureText(e).slice(0, 300)]
		).catch(() => {});
	}
	return finish(entityId, runId);
}

/** "Start over": stop a building run. Refused while a batch is being read right now. */
export async function abandonRun(entityId: number, runId: number, userId: number): Promise<void> {
	await withTransaction(async (client) => {
		await sortLock(client, entityId);
		const run = await client.query<{ status: string }>(`SELECT status FROM entity_sort_runs WHERE id = $1 AND entity_id = $2 FOR UPDATE`, [runId, entityId]);
		if (run.rows[0]?.status !== 'building') throw new EntityGraphError(409, 'This sort has already finished or stopped. Reload the page.');
		const live = await client.query(
			`SELECT 1 FROM entity_sort_batches WHERE run_id = $1 AND status = 'claimed' AND claimed_at >= NOW() - ${CLAIM_STALE}`,
			[runId]
		);
		if (live.rowCount) throw new EntityGraphError(409, 'Claude is reading part of this right now. Stop sorting, wait a minute, then start over.');
		await client.query(`UPDATE entity_sort_runs SET status = 'abandoned' WHERE id = $1`, [runId]);
		await auditSort(client, userId, 'entity_sort_abandon', entityId, { run_id: runId }, `Stopped a Claude sorting run`);
	});
}

/** "Try again" on a batch that failed three times. */
export async function retryBatch(entityId: number, runId: number, batchNo: number): Promise<void> {
	await withTransaction(async (client) => {
		await sortLock(client, entityId);
		const run = await client.query<{ status: string }>(`SELECT status FROM entity_sort_runs WHERE id = $1 AND entity_id = $2`, [runId, entityId]);
		if (run.rows[0]?.status !== 'building') throw new EntityGraphError(409, 'This sort has already finished or stopped. Reload the page.');
		const u = await client.query(
			`UPDATE entity_sort_batches SET status = 'pending', attempts = 0 WHERE run_id = $1 AND batch_no = $2 AND status = 'failed'`,
			[runId, batchNo]
		);
		if (!u.rowCount) throw new EntityGraphError(409, 'That part is no longer failed. Reload the page.');
	});
}

// ── Accepting a group ──

export interface AcceptResult {
	kind: 'person' | 'not_person';
	fromName: string;
	toName: string | null;
	changed: string[];
	alreadyLinked: string[];
	/** Left on the name, with why: "Re-ask" can send these back to Claude. */
	skipped: { date: string; why: string }[];
	/** Already moved or removed since: nothing to do. */
	gone: string[];
	/** Moved, though the person's note changed after Claude read it (a warning only: CODEX9 code review #11). */
	noteChanged: string[];
}

/**
 * "Move these N" / "Remove these N" (CODEX 5, 6): exactly the posted days
 * of one group of the name's current ('ready') run. Refused with no change
 * if the run was replaced, the name merged away, or any posted day isn't an
 * unaccepted proposal of this group. Otherwise each day is checked under the
 * locks (judge): fresh days move or are removed, the rest are left out with
 * a reason, recorded on the proposal for "Re-ask".
 */
export async function acceptGroup(
	client: pg.PoolClient,
	o: { entityId: number; runId: number; kind: 'person' | 'not_person'; targetId: number | null; dayIds: number[]; userId: number }
): Promise<AcceptResult> {
	const ids = [...new Set(o.dayIds.map(Number))].sort((a, b) => a - b);
	if (ids.length === 0) throw new EntityGraphError(400, 'Choose at least one day.');
	if (ids.length > MAX_BULK_DAYS) throw new EntityGraphError(400, `At most ${MAX_BULK_DAYS} days at a time.`);
	if ((o.kind === 'person') !== (o.targetId !== null)) throw new EntityGraphError(400, 'Invalid request');

	const dates = await lockForDayChange(client, ids);
	// The name first: merged away since, the answer is "sort the survivor", not "a newer sort".
	const src = needSortable(await loadSource(client, o.entityId));
	const run = await client.query<{ entity_id: string; status: string }>(`SELECT entity_id, status FROM entity_sort_runs WHERE id = $1 FOR UPDATE`, [o.runId]);
	const r = run.rows[0];
	if (!r || Number(r.entity_id) !== o.entityId) throw new EntityGraphError(404, 'This sort no longer exists. Reload the page.');
	if (r.status !== 'ready') throw new EntityGraphError(409, 'A newer sort has replaced this one. Nothing was changed. Reload the page.');

	const rows = (
		await client.query<ProposalRow>(`SELECT ${PROPOSAL_COLS} FROM entity_sort_proposals WHERE run_id = $1 AND day_id = ANY($2::int[])`, [o.runId, ids])
	).rows.map(normProposal);
	const byDay = new Map(rows.map((x) => [x.day_id, x]));
	for (const id of ids) {
		const p = byDay.get(id);
		if (!p || p.consumed_at !== null || p.kind !== o.kind || (o.kind === 'person' && p.proposed_entity_id !== o.targetId)) {
			throw new EntityGraphError(409, 'This group changed since the page loaded. Nothing was changed. Reload the page.');
		}
	}
	const { verdicts, targets } = await judge(client, src.id, rows);
	const keep: number[] = [];
	const noteChangedIds = new Set<number>();
	const skipped: { dayId: number; why: string; persisted: boolean }[] = [];
	const gone: number[] = [];
	for (const id of ids) {
		const v = verdicts.get(id)!;
		if (v.state === 'ok') {
			keep.push(id);
			if (v.noteChanged) noteChangedIds.add(id);
		}
		else if (v.state === 'gone') gone.push(id);
		else skipped.push({ dayId: id, why: v.why, persisted: v.persisted });
	}

	let toName: string | null = o.targetId !== null ? (targets.get(o.targetId)?.display_name ?? null) : null;
	let changed: number[] = [];
	let alreadyLinked: string[] = [];
	if (keep.length > 0) {
		const res =
			o.kind === 'person'
				? await moveDays(client, { dayIds: keep, fromId: src.id, target: { toId: o.targetId! }, userId: o.userId, overrideDestinationBlock: false })
				: await removeDays(client, { dayIds: keep, fromId: src.id, userId: o.userId });
		const left = new Set(res.leftOut.map((x) => x.dayId));
		changed = keep.filter((id) => !left.has(id));
		for (const x of res.leftOut) skipped.push({ dayId: x.dayId, why: `You earlier said it isn't about "${res.toName}".`, persisted: false });
		alreadyLinked = res.alreadyLinked;
		toName = res.toName;
	}
	if (changed.length > 0) {
		await client.query(
			`UPDATE entity_sort_proposals SET consumed_at = NOW(), consumed_by = $3 WHERE run_id = $1 AND day_id = ANY($2::int[])`,
			[o.runId, changed, o.userId]
		);
	}
	const fresh = skipped.filter((s) => !s.persisted);
	if (fresh.length > 0) {
		await client.query(
			`UPDATE entity_sort_proposals p SET skipped_at = NOW(), skipped_reason = s.why
			   FROM jsonb_to_recordset($2::jsonb) AS s(day_id int, why text)
			  WHERE p.run_id = $1 AND p.day_id = s.day_id`,
			[o.runId, JSON.stringify(fresh.map((s) => ({ day_id: s.dayId, why: s.why.slice(0, 300) })))]
		);
	}
	const date = (id: number) => dates.get(id) ?? String(id);
	await auditSort(
		client,
		o.userId,
		'entity_sort_accept',
		src.id,
		{ run_id: o.runId, kind: o.kind, target_id: o.targetId, changed: changed.length, skipped: skipped.length, gone: gone.length },
		o.kind === 'person'
			? `Accepted Claude's sorting: moved ${changed.length} days from "${src.display_name}" to "${toName}"`
			: `Accepted Claude's sorting: removed ${changed.length} days from "${src.display_name}" (not a person)`
	);
	return {
		kind: o.kind,
		fromName: src.display_name,
		toName,
		changed: changed.map(date),
		alreadyLinked,
		skipped: skipped.map((s) => ({ date: date(s.dayId), why: s.why })),
		gone: gone.map(date),
		noteChanged: changed.filter((id) => noteChangedIds.has(id)).map(date)
	};
}

// ── The page ──

export interface ViewDay {
	dayId: number;
	date: string;
	snippet: Snippet;
	reason: string;
	/** On a skipped day: why it was left out. */
	why?: string;
	/** The person's note changed since Claude read it (a warning only). */
	noteChanged?: boolean;
	/** Proposed by an earlier sort and carried into this one by a re-ask (CODEX9 round 8). */
	carried?: boolean;
}

export interface ViewGroup {
	kind: SortKind;
	targetId: number | null;
	targetName: string | null;
	targetNote: string | null;
	days: ViewDay[];
	noteChanged: number;
}

/** A person a run was started with, and what has happened to them since (CODEX9 round 2 #2). */
export interface SnapshotCandidate {
	id: number;
	name: string;
	/** Set when Claude isn't offered them any more: renamed, merged or deleted since the run started. */
	changed: string | null;
}

async function snapshotStatus(list: { id: number; name: string }[]): Promise<SnapshotCandidate[]> {
	const ids = list.map((c) => Number(c.id));
	const r = ids.length
		? await query<{ id: string; display_name: string; alias_of: string | null; entity_type: string }>(
				`SELECT e.id, e.display_name, c.display_name AS alias_of, e.entity_type
				   FROM entities e LEFT JOIN entities c ON c.id = e.alias_of_entity_id WHERE e.id = ANY($1::bigint[])`,
				[ids]
			)
		: { rows: [] };
	const now = new Map(r.rows.map((x) => [Number(x.id), x]));
	return list.map((c) => {
		const x = now.get(Number(c.id));
		let changed: string | null = null;
		if (!x || x.entity_type !== 'person') changed = 'no longer exists';
		else if (x.alias_of !== null) changed = `now a spelling of “${x.alias_of}”`;
		else if (x.display_name !== c.name) changed = `renamed “${x.display_name}”`;
		return { id: Number(c.id), name: c.name, changed };
	});
}

export interface SortView {
	entity: { id: number; name: string; note: string | null; names: string[]; dayCount: number; aliasOf: { id: number; name: string } | null; type: string };
	candidates: CandidateInfo[];
	/** Taken off the list on the page, to be put back. */
	excluded: { id: number; name: string }[];
	/** Fingerprints of the people and days shown, posted back with Sort and Re-ask. */
	shown: { candidates: string; days: string };
	people: { id: number; display_name: string }[];
	building: { id: number; createdAt: string; done: number; total: number; live: number; failed: FailedBatch[]; candidates: SnapshotCandidate[]; reask: boolean } | null;
	ready: {
		id: number;
		completedAt: string;
		candidates: SnapshotCandidate[];
		/** Set when this run re-asked some skipped days: how many. Its other proposals came from earlier sorts. */
		reasked: number | null;
		groups: ViewGroup[];
		skipped: ViewDay[];
		gone: number;
		accepted: number;
	} | null;
}

export async function loadSortView(entityId: number, extraIds: number[], excludedIds: number[] = []): Promise<SortView | null> {
	const src = await loadSource(pool, entityId);
	if (!src) return null;
	const names = await familyNames(pool, src.id);
	const meta = await query<{ note: string | null }>(`SELECT metadata->>'note' AS note FROM entities WHERE id = $1`, [src.id]);
	// One read of the days: the count the page shows and the fingerprint it posts back come from the same list (CODEX9 final pass, round 2).
	const shownDays = await familyDayIds(pool, src.id);
	const entity = {
		id: src.id,
		name: src.display_name,
		note: meta.rows[0]?.note ?? null,
		names,
		dayCount: shownDays.length,
		aliasOf: src.alias_of !== null ? { id: src.alias_of, name: src.alias_name ?? '' } : null,
		type: src.entity_type
	};
	if (entity.aliasOf || src.entity_type !== 'person') {
		// Real fingerprints even here, so a stale Sort from an old tab gets "sort the main name" rather than a bare refusal.
		const shown = { candidates: candidatesFp([]), days: daysFp(shownDays) };
		return { entity, candidates: [], excluded: [], shown, people: [], building: null, ready: null };
	}
	const candidates = await findCandidates(pool, { id: src.id, names }, extraIds, excludedIds);
	const excluded = excludedIds.length
		? (
				await query<{ id: string; display_name: string }>(
					`SELECT id, display_name FROM entities WHERE id = ANY($1::bigint[]) AND entity_type = 'person' AND alias_of_entity_id IS NULL ORDER BY display_name, id`,
					[excludedIds]
				)
			).rows.map((r) => ({ id: Number(r.id), name: r.display_name }))
		: [];
	const people = (
		await query<{ id: string; display_name: string }>(
			`SELECT id, display_name FROM entities WHERE entity_type = 'person' AND alias_of_entity_id IS NULL AND id <> $1 ORDER BY display_name, id`,
			[src.id]
		)
	).rows.map((r) => ({ id: Number(r.id), display_name: r.display_name }));

	const runs = await query<{ id: string; status: string; created_at: string; completed_at: string | null; candidates: { id: number; name: string }[]; only_days: number[] | null }>(
		`SELECT id, status, candidates, only_days,
		        to_char(created_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS created_at,
		        to_char(completed_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS completed_at
		   FROM entity_sort_runs
		  WHERE entity_id = $1 AND status IN ('building', 'ready')`,
		[src.id]
	);
	let building: SortView['building'] = null;
	const b = runs.rows.find((r) => r.status === 'building');
	if (b) {
		const p = await progress(pool, Number(b.id));
		building = {
			id: Number(b.id),
			createdAt: b.created_at,
			done: p.done,
			total: p.total,
			live: p.live,
			failed: p.failed,
			candidates: await snapshotStatus(b.candidates),
			reask: b.only_days !== null
		};
	}
	let ready: SortView['ready'] = null;
	const rd = runs.rows.find((r) => r.status === 'ready');
	if (rd) {
		const runId = Number(rd.id);
		const all = (await query<ProposalRow>(`SELECT ${PROPOSAL_COLS} FROM entity_sort_proposals WHERE run_id = $1`, [runId])).rows.map(normProposal);
		const open = all.filter((r) => r.consumed_at === null);
		const { verdicts, ev, targets } = await judge(pool, src.id, open);
		const groups = new Map<string, ViewGroup>();
		const skipped: ViewDay[] = [];
		let gone = 0;
		for (const r of open) {
			const v = verdicts.get(r.day_id)!;
			if (v.state === 'gone') {
				gone++;
				continue;
			}
			const e = ev.get(r.day_id)!;
			const day: ViewDay = { dayId: r.day_id, date: e.date, snippet: snippetFor(e.text, e.note, names), reason: r.reason, carried: r.batch_no === null };
			if (v.state === 'skipped') {
				skipped.push({ ...day, why: v.why });
				continue;
			}
			const key = `${r.kind}:${r.proposed_entity_id ?? ''}`;
			if (!groups.has(key)) {
				const t = r.proposed_entity_id !== null ? targets.get(r.proposed_entity_id) : undefined;
				groups.set(key, { kind: r.kind, targetId: r.proposed_entity_id, targetName: t?.display_name ?? null, targetNote: t?.note ?? null, days: [], noteChanged: 0 });
			}
			const g = groups.get(key)!;
			if (v.noteChanged) g.noteChanged++;
			g.days.push({ ...day, noteChanged: v.noteChanged });
		}
		const rank = (g: ViewGroup) => (g.kind === 'person' ? 0 : g.kind === 'not_person' ? 1 : 2);
		const list = [...groups.values()].sort(
			(a, b) => rank(a) - rank(b) || b.days.length - a.days.length || (a.targetName ?? '').localeCompare(b.targetName ?? '')
		);
		for (const g of list) g.days.sort((a, b) => a.date.localeCompare(b.date));
		skipped.sort((a, b) => a.date.localeCompare(b.date));
		ready = {
			id: runId,
			completedAt: rd.completed_at ?? rd.created_at,
			candidates: await snapshotStatus(rd.candidates),
			reasked: rd.only_days ? rd.only_days.length : null,
			groups: list,
			skipped,
			gone,
			accepted: all.length - open.length
		};
	}
	const shown = { candidates: candidatesFp(candidates), days: daysFp(shownDays) };
	return { entity, candidates, excluded, shown, people, building, ready };
}

/**
 * For a name's list of days (the mentions endpoint): whether it has a sort
 * in progress or proposals to review, so the way back to them doesn't
 * depend on the day count that put it there (CODEX9 code review #13).
 */
export async function sortStateOf(entityId: number): Promise<'building' | 'ready' | null> {
	const r = await query<{ status: string }>(
		`SELECT status FROM entity_sort_runs WHERE entity_id = $1 AND status IN ('building', 'ready')
		  ORDER BY (status = 'building') DESC LIMIT 1`,
		[entityId]
	);
	return (r.rows[0]?.status as 'building' | 'ready' | undefined) ?? null;
}
