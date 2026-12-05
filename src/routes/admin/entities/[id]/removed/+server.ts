import { error, json } from '@sveltejs/kit';
import { loadFamily, removedDays } from '$lib/server/entity-evidence';
import { toId } from '$lib/server/entity-graph';
import type { RequestHandler } from './$types';

/**
 * A name's "Removed days" (td-7e04c0, plan Part 2): days the admin said
 * aren't about it, each with the exact `blockedAt` that Put back must send
 * back. Empty for an alias (removals belong to the canonical name).
 */
export const GET: RequestHandler = async ({ params, locals }) => {
	if (!locals.user || locals.user.role !== 'admin') error(403, 'Admin access required');
	const entityId = toId(params.id);
	if (entityId === null) error(400, 'Invalid entity id');
	const family = await loadFamily(entityId);
	if (!family) error(404, 'Entity not found');
	return json({ canonical: family.canonicalId === family.id, removed: await removedDays(family) });
};
