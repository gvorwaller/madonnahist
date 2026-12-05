import { query } from '$lib/db';
import { error, fail, isActionFailure } from '@sveltejs/kit';
import { MAX_BULK_DAYS } from '$lib/entity-sorting';
import { normalizeClue } from '$lib/clue';
import {
	deleteUnused,
	graphWrite,
	mergeEntities,
	moveDays,
	putBack,
	removeDays,
	renameEntity,
	setAlias,
	setNote,
	toId,
	UNUSED_SQL,
	type DayChangeResult
} from '$lib/server/entity-graph';
import type { Actions, PageServerLoad } from './$types';

const ENTITY_TYPES = ['person', 'place', 'event'] as const;
type EntityType = (typeof ENTITY_TYPES)[number];

/** The posted day ids: each a valid id, at most MAX_BULK_DAYS distinct ones. Null if not. */
function dayIdsOf(data: FormData): number[] | null {
	const raw = data.getAll('dayId');
	if (raw.length === 0 || raw.length > MAX_BULK_DAYS) return null;
	const ids = raw.map(toId);
	if (ids.some((x) => x === null)) return null;
	return [...new Set(ids as number[])];
}

/** An optional clue: absent or blank means none; anything else must be a valid clue. */
function clueOf(data: FormData): string | null | undefined {
	const raw = data.get('clue');
	if (raw === null || (typeof raw === 'string' && raw.trim() === '')) return null;
	return normalizeClue(raw) ?? undefined;
}

/** What the page shows after a move or removal: the count, then every day left alone and why. */
function report(r: DayChangeResult, verb: 'Moved' | 'Removed') {
	const n = r.changed.length;
	const days = `${n} ${n === 1 ? 'day' : 'days'}`;
	let done = verb === 'Moved' ? `Moved ${days} from "${r.fromName}" to "${r.toName}".` : `Removed ${days} from "${r.fromName}".`;
	if (r.alreadyLinked.length > 0) {
		const k = r.alreadyLinked.length;
		done += ` ${k} of them already linked to "${r.toName}", so ${k === 1 ? 'it' : 'they'} only lost "${r.fromName}".`;
	}
	if (r.leftOut.length > 0) done += ` ${r.leftOut.length} left on "${r.fromName}".`;
	return { done, leftOut: r.leftOut };
}

function requireAdmin(locals: App.Locals) {
	if (!locals.user || locals.user.role !== 'admin') {
		error(403, 'Admin access required');
	}
}

interface EntityRow {
	id: number;
	slug: string;
	display_name: string;
	entity_type: EntityType;
	alias_of_entity_id: number | null;
	alias_of_display_name: string | null;
	alias_of_slug: string | null;
	mention_count: number;
	/** Days removed from it with "Not a person" (canonical names only). */
	removed_count: number;
	/** Delete would succeed (UNUSED_SQL), so the button is shown (AGY2 8). */
	is_unused: boolean;
	/** "Who is this?" (td-2b4172): shown in the merge and alias boxes, which join notes. */
	note: string | null;
}

export const load: PageServerLoad = async ({ locals }) => {
	requireAdmin(locals);

	// mention_count matches what the row's Entries list shows (the mentions
	// endpoint, src/lib/server/entity-evidence.ts): a main name's whole
	// family's distinct days, an alias's own direct links (CODEX9 td-c6e871
	// #12). A main name whose mentions all sit on its aliases isn't "0".
	const entitiesRes = await query<EntityRow>(
		`WITH direct AS (
		   SELECT entity_id, COUNT(*)::int AS n FROM day_entities GROUP BY entity_id
		 ), fam AS (
		   SELECT COALESCE(m.alias_of_entity_id, m.id) AS cid, COUNT(DISTINCT de.day_id)::int AS n
		     FROM day_entities de JOIN entities m ON m.id = de.entity_id
		    GROUP BY 1
		 )
		 SELECT e.id, e.slug, e.display_name, e.entity_type, e.alias_of_entity_id,
		        alias.display_name AS alias_of_display_name, alias.slug AS alias_of_slug,
		        CASE WHEN e.alias_of_entity_id IS NULL THEN COALESCE(fam.n, 0) ELSE COALESCE(direct.n, 0) END AS mention_count,
		        COALESCE(rem.n, 0) AS removed_count,
		        (${UNUSED_SQL('e')}) AS is_unused,
		        e.metadata->>'note' AS note
		   FROM entities e
		   LEFT JOIN entities alias ON alias.id = e.alias_of_entity_id
		   LEFT JOIN direct ON direct.entity_id = e.id
		   LEFT JOIN fam ON fam.cid = e.id
		   LEFT JOIN (SELECT entity_id, COUNT(*)::int AS n FROM day_entity_blocks WHERE reason = 'removed' GROUP BY entity_id) rem
		          ON rem.entity_id = e.id
		  ORDER BY e.entity_type, e.display_name`
	);

	// Canonical entities per type — the only valid alias/merge targets
	// (must themselves have alias_of_entity_id IS NULL, per the one-hop
	// COALESCE(alias_of_entity_id, id) invariant enforced by the actions
	// below).
	const canonicalRes = await query<{ id: number; slug: string; display_name: string; entity_type: EntityType }>(
		`SELECT id, slug, display_name, entity_type FROM entities WHERE alias_of_entity_id IS NULL ORDER BY entity_type, display_name`
	);

	return {
		entities: entitiesRes.rows,
		canonicalByType: {
			person: canonicalRes.rows.filter((r) => r.entity_type === 'person'),
			place: canonicalRes.rows.filter((r) => r.entity_type === 'place'),
			event: canonicalRes.rows.filter((r) => r.entity_type === 'event')
		}
	};
};

export const actions: Actions = {
	rename: async ({ request, locals }) => {
		requireAdmin(locals);
		const data = await request.formData();
		const id = toId(data.get('id'));
		if (id === null) return fail(400, { error: 'Invalid entity ID' });
		const displayName = data.get('displayName');
		if (typeof displayName !== 'string') return fail(400, { error: 'Display name is required' });
		return graphWrite((client) => renameEntity(client, id, displayName, Number(locals.user!.id)));
	},

	setAlias: async ({ request, locals }) => {
		requireAdmin(locals);
		const data = await request.formData();
		const id = toId(data.get('id'));
		const targetId = toId(data.get('targetId'));
		if (id === null) return fail(400, { error: 'Invalid entity ID' });
		if (targetId === null) return fail(400, { error: 'Invalid alias target' });
		return graphWrite((client) => setAlias(client, id, targetId, Number(locals.user!.id)));
	},

	mergeInto: async ({ request, locals }) => {
		requireAdmin(locals);
		const data = await request.formData();
		const sourceId = toId(data.get('sourceId'));
		const targetId = toId(data.get('targetId'));
		if (sourceId === null) return fail(400, { error: 'Invalid source entity' });
		if (targetId === null) return fail(400, { error: 'Invalid merge target' });
		return graphWrite((client) => mergeEntities(client, targetId, [sourceId], Number(locals.user!.id)));
	},

	/**
	 * One day by hand: to an existing name (toId), or to a new one (newName).
	 * With the clue the list was filtered by, the day must still match it
	 * (CODEX9 code review #3).
	 */
	moveDay: async ({ request, locals }) => {
		requireAdmin(locals);
		const data = await request.formData();
		const dayId = toId(data.get('dayId'));
		const fromId = toId(data.get('fromId'));
		const toEntity = toId(data.get('toId'));
		const newName = data.get('newName');
		const clue = clueOf(data);
		const target = toEntity !== null ? { toId: toEntity } : typeof newName === 'string' && newName.trim() ? { newName } : null;
		if (dayId === null || fromId === null || target === null || clue === undefined) return fail(400, { error: 'Invalid move' });
		// A day moved by hand: it may override an earlier "not this name".
		const r = await graphWrite((client) =>
			moveDays(client, { dayIds: [dayId], fromId, target, clue, overrideDestinationBlock: true, userId: Number(locals.user!.id) })
		);
		return 'changed' in r ? report(r, 'Moved') : r;
	},

	/** "Move all N to…" (td-7e04c0): exactly the days the page listed. */
	moveDays: async ({ request, locals }) => {
		requireAdmin(locals);
		const data = await request.formData();
		const dayIds = dayIdsOf(data);
		const fromId = toId(data.get('fromId'));
		const toEntity = toId(data.get('toId'));
		const newName = data.get('newName');
		const clue = clueOf(data);
		const target = toEntity !== null ? { toId: toEntity } : typeof newName === 'string' && newName.trim() ? { newName } : null;
		if (dayIds === null || fromId === null || target === null || clue === undefined) return fail(400, { error: 'Invalid move' });
		const r = await graphWrite((client) =>
			moveDays(client, { dayIds, fromId, target, clue, overrideDestinationBlock: false, userId: Number(locals.user!.id) })
		);
		return 'changed' in r ? report(r, 'Moved') : r;
	},

	/** "Not a person" for one day or all listed (td-7e04c0 Part 2). */
	removeDays: async ({ request, locals }) => {
		requireAdmin(locals);
		const data = await request.formData();
		const dayIds = dayIdsOf(data);
		const fromId = toId(data.get('fromId'));
		const clue = clueOf(data);
		if (dayIds === null || fromId === null || clue === undefined) return fail(400, { error: 'Invalid removal' });
		const r = await graphWrite((client) => removeDays(client, { dayIds, fromId, clue, userId: Number(locals.user!.id) }));
		return 'changed' in r ? report(r, 'Removed') : r;
	},

	/** Undo one "Not a person", only if it's exactly the removal the page showed. */
	putBack: async ({ request, locals }) => {
		requireAdmin(locals);
		const data = await request.formData();
		const dayId = toId(data.get('dayId'));
		const entityId = toId(data.get('entityId'));
		const blockedAt = data.get('blockedAt');
		const valid = typeof blockedAt === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/.test(blockedAt);
		if (dayId === null || entityId === null || !valid) return fail(400, { error: 'Invalid request' });
		const r = await graphWrite((client) => putBack(client, dayId, entityId, blockedAt as string, Number(locals.user!.id)));
		return 'date' in r ? { done: `Put ${r.date} back on "${r.name}".` } : r;
	},

	/** The "Who is this?" note Claude reads when sorting (td-2b4172). `shown` is the note the box started from. */
	setNote: async ({ request, locals }) => {
		requireAdmin(locals);
		const data = await request.formData();
		const id = toId(data.get('id'));
		const note = data.get('note');
		const shown = data.get('shown');
		if (id === null || typeof note !== 'string' || typeof shown !== 'string') return fail(400, { error: 'Invalid request' });
		const r = await graphWrite((client) => setNote(client, id, note, shown === '' ? null : shown, Number(locals.user!.id)));
		return isActionFailure(r) ? r : { noteSaved: id };
	},

	delete: async ({ request, locals }) => {
		requireAdmin(locals);
		const data = await request.formData();
		const id = toId(data.get('id'));
		if (id === null) return fail(400, { error: 'Invalid entity ID' });
		return graphWrite((client) => deleteUnused(client, id, Number(locals.user!.id)));
	}
};
