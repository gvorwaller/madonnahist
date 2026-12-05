import { error, json } from '@sveltejs/kit';
import { familyDays, loadFamily, parseCursor } from '$lib/server/entity-evidence';
import { toId } from '$lib/server/entity-graph';
import { normalizeClue } from '$lib/clue';
import { query } from '$lib/db';
import { sortStateOf } from '$lib/server/entity-sort';
import type { RequestHandler } from './$types';

const DEFAULT_LIMIT = 15;
const MAX_LIMIT = 100;

/**
 * The days an entity is mentioned on, oldest first, a page at a time
 * (?after=<cursor>&limit=n). Admin curation aid for /admin/entities and
 * /admin/entities/cleanup: read the actual entries before merging, and move
 * a day that's about someone else (td-c6e871).
 *
 * A canonical entity's days are its whole family's; an alias's are its own.
 * `familyId` is the canonical id a "move this day" acts on. Snippets come
 * back as {before, match, after} segments so the client renders text nodes
 * with a <mark>, never {@html} (house rule from the Phase B search work).
 *
 * `?clue=` (td-7e04c0): only days whose text or note also mention it, with
 * `total` (how many) and, per day, a `clueSnippet` when the clue isn't in
 * the name's snippet. `familyName` is the canonical name a move or removal
 * acts on, which differs from `displayName` on an alias.
 */
export const GET: RequestHandler = async ({ params, locals, url }) => {
	// Route gating already restricts /admin to the admin role; belt-and-braces.
	if (!locals.user || locals.user.role !== 'admin') error(403, 'Admin access required');

	const entityId = toId(params.id);
	if (entityId === null) error(400, 'Invalid entity id');
	const family = await loadFamily(entityId);
	if (!family) error(404, 'Entity not found');

	const rawLimit = Number(url.searchParams.get('limit') ?? DEFAULT_LIMIT);
	const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), MAX_LIMIT) : DEFAULT_LIMIT;
	const rawClue = url.searchParams.get('clue');
	const clue = rawClue === null || rawClue.trim() === '' ? null : normalizeClue(rawClue);
	if (rawClue !== null && rawClue.trim() !== '' && clue === null) error(400, 'Clue too long');
	const { days, next, total } = await familyDays(family, { after: parseCursor(url.searchParams.get('after')), limit, clue });
	// A main name's "Who is this?" note and its whole family's day count, for
	// the note box and "Sort these days with Claude" (td-2b4172).
	const meta =
		family.canonicalId === family.id
			? (
					await query<{ note: string | null; n: number }>(
						`SELECT e.metadata->>'note' AS note,
						        (SELECT count(DISTINCT de.day_id)::int FROM day_entities de
						          WHERE de.entity_id = ANY($2::bigint[])) AS n
						   FROM entities e WHERE e.id = $1`,
						[family.id, family.memberIds]
					)
				).rows[0]
			: undefined;

	return json({
		displayName: family.displayName,
		familyId: family.canonicalId,
		familyName: family.familyName,
		entityType: family.entityType,
		mentions: days.map((d) => ({
			dayId: d.dayId,
			entryDate: d.entryDate,
			human: d.human,
			via: d.via,
			snippet: d.snippet,
			clueSnippet: d.clueSnippet
		})),
		next,
		total,
		note: meta?.note ?? null,
		dayCount: meta?.n ?? null,
		sortState: family.canonicalId === family.id ? await sortStateOf(family.id) : null,
		truncated: next !== null
	});
};
