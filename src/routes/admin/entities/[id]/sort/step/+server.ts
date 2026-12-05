import { error, json } from '@sveltejs/kit';
import { stepRun } from '$lib/server/entity-sort';
import { EntityGraphError, toId } from '$lib/server/entity-graph';
import type { RequestHandler } from './$types';

/**
 * POST {runId}: ask Claude about the next batch of this name's building
 * sort run (td-2b4172). The sort page calls it in a loop, one batch per
 * request, so no request outlives nginx's timeout. Returns progress and
 * what to do next (see StepResult).
 */
export const POST: RequestHandler = async ({ params, request, locals }) => {
	if (!locals.user || locals.user.role !== 'admin') error(403, 'Admin access required');
	const entityId = toId(params.id);
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		error(400, 'Invalid request');
	}
	const runId = toId((body as { runId?: unknown } | null)?.runId);
	if (entityId === null || runId === null) error(400, 'Invalid request');
	try {
		return json(await stepRun(entityId, runId));
	} catch (e) {
		if (e instanceof EntityGraphError) return json({ error: e.message }, { status: e.status });
		console.error('[entity-sort step]', e instanceof Error ? e.message : e);
		return json({ error: "Couldn't reach the server's sorting step. Try again." }, { status: 500 });
	}
};
