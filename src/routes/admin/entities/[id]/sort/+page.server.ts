import { error, fail, isActionFailure } from '@sveltejs/kit';
import { withTransaction } from '$lib/db';
import { MAX_BULK_DAYS } from '$lib/entity-sorting';
import { MAX_SORT_CANDIDATES, MAX_SORT_DAYS } from '$lib/entity-sort';
import { abandonRun, acceptGroup, loadSortView, retryBatch, startRun } from '$lib/server/entity-sort';
import { EntityGraphError, createEntity, graphWrite, setNote, toId } from '$lib/server/entity-graph';
import type { Actions, PageServerLoad } from './$types';

/**
 * "Sort these days with Claude" (td-2b4172, docs/2026-12-04-entity-sorting-plan.md
 * Part 3). `?with=1,2` lists people added to the candidates on this page,
 * `?without=3,4` people taken off it (automatic matches included), so a
 * reload or Back keeps them.
 */
function requireAdmin(locals: App.Locals): number {
	if (!locals.user || locals.user.role !== 'admin') error(403, 'Admin access required');
	return Number(locals.user.id);
}

const MAX_LIST = 1000;

/**
 * A list of ids from the URL or a form, or null when it isn't one: a bad id
 * or an absurdly long list is refused, never silently cut short (CODEX9 code
 * review #4, round 2 #4). The candidate limit itself is enforced, and shown,
 * where the list is used.
 */
function idList(raw: string | null): number[] | null {
	const parts = (raw ?? '').split(',').filter(Boolean);
	if (parts.length > MAX_LIST) return null;
	const ids = parts.map(toId);
	if (ids.some((x) => x === null)) return null;
	return [...new Set(ids as number[])];
}

/** A fingerprint the page posted back (md5 hex), or null. */
function fpOf(v: FormDataEntryValue | null): string | null {
	return typeof v === 'string' && /^[0-9a-f]{32}$/.test(v) ? v : null;
}

async function guard<T>(fn: () => Promise<T>) {
	try {
		return await fn();
	} catch (e) {
		if (e instanceof EntityGraphError) return fail(e.status, { error: e.message });
		throw e;
	}
}

export const load: PageServerLoad = async ({ params, url, locals }) => {
	requireAdmin(locals);
	const id = toId(params.id);
	if (id === null) error(400, 'Invalid entity id');
	const withIds = idList(url.searchParams.get('with'));
	const withoutIds = idList(url.searchParams.get('without'));
	if (withIds === null || withoutIds === null) error(400, 'Invalid list of people in the address');
	const view = await loadSortView(id, withIds, withoutIds);
	if (!view) error(404, 'That name no longer exists');
	return { view, withIds, withoutIds, maxCandidates: MAX_SORT_CANDIDATES };
};

export const actions: Actions = {
	start: async ({ params, request, locals }) => {
		const userId = requireAdmin(locals);
		const id = toId(params.id);
		const data = await request.formData();
		if (id === null) return fail(400, { error: 'Invalid request' });
		const extra = idList(data.getAll('with').join(','));
		const excluded = idList(data.getAll('without').join(','));
		const candFp = fpOf(data.get('candFp'));
		const dayFp = fpOf(data.get('daysFp'));
		if (extra === null || excluded === null || candFp === null || dayFp === null) return fail(400, { error: 'Invalid request' });
		return guard(async () => ({
			started: await startRun({ entityId: id, extraIds: extra, excludedIds: excluded, userId, reask: null, shown: { candidates: candFp, days: dayFp } })
		}));
	},
	/** Re-ask about exactly the skipped days the page showed, of the run it showed (CODEX9 code review #6). */
	reask: async ({ params, request, locals }) => {
		const userId = requireAdmin(locals);
		const id = toId(params.id);
		const data = await request.formData();
		const runId = toId(data.get('runId'));
		const raw = data.getAll('dayId');
		const dayIds = raw.map(toId);
		if (id === null || runId === null || raw.length === 0 || raw.length > MAX_SORT_DAYS || dayIds.some((x) => x === null)) {
			return fail(400, { error: 'Invalid request' });
		}
		const extra = idList(data.getAll('with').join(','));
		const excluded = idList(data.getAll('without').join(','));
		const candFp = fpOf(data.get('candFp'));
		if (extra === null || excluded === null || candFp === null) return fail(400, { error: 'Invalid request' });
		return guard(async () => ({
			started: await startRun({
				entityId: id,
				extraIds: extra,
				excludedIds: excluded,
				userId,
				reask: { runId, dayIds: dayIds as number[] },
				shown: { candidates: candFp, days: null }
			})
		}));
	},
	abandon: async ({ params, request, locals }) => {
		const userId = requireAdmin(locals);
		const id = toId(params.id);
		const runId = toId((await request.formData()).get('runId'));
		if (id === null || runId === null) return fail(400, { error: 'Invalid request' });
		return guard(async () => {
			await abandonRun(id, runId, userId);
			return { done: 'Stopped. Nothing Claude proposed in that run will be used.' };
		});
	},
	retry: async ({ params, request, locals }) => {
		requireAdmin(locals);
		const id = toId(params.id);
		const data = await request.formData();
		const runId = toId(data.get('runId'));
		const batchNo = toId(data.get('batchNo'));
		if (id === null || runId === null || batchNo === null) return fail(400, { error: 'Invalid request' });
		return guard(async () => {
			await retryBatch(id, runId, batchNo);
			return { retried: runId };
		});
	},
	accept: async ({ params, request, locals }) => {
		const userId = requireAdmin(locals);
		const id = toId(params.id);
		const data = await request.formData();
		const runId = toId(data.get('runId'));
		const kind = data.get('kind');
		const raw = data.getAll('dayId');
		const dayIds = raw.map(toId);
		const targetRaw = data.get('targetId');
		const targetId = targetRaw === null || targetRaw === '' ? null : toId(targetRaw);
		if (
			id === null ||
			runId === null ||
			(kind !== 'person' && kind !== 'not_person') ||
			raw.length === 0 ||
			raw.length > MAX_BULK_DAYS ||
			dayIds.some((x) => x === null) ||
			(targetRaw !== null && targetRaw !== '' && targetId === null)
		) {
			return fail(400, { error: 'Invalid request' });
		}
		return guard(async () => {
			const r = await withTransaction((client) =>
				acceptGroup(client, { entityId: id, runId, kind, targetId, dayIds: dayIds as number[], userId })
			);
			const n = r.changed.length;
			const days = `${n} ${n === 1 ? 'day' : 'days'}`;
			let done = kind === 'person' ? `Moved ${days} from "${r.fromName}" to "${r.toName}".` : `Removed ${days} from "${r.fromName}".`;
			if (r.alreadyLinked.length > 0) done += ` ${r.alreadyLinked.length} of them already linked to "${r.toName}", so they only lost "${r.fromName}".`;
			if (r.skipped.length > 0) done += ` ${r.skipped.length} left on "${r.fromName}": see Skipped days below.`;
			if (r.gone.length > 0) done += ` ${r.gone.length} had already been moved or removed.`;
			if (r.noteChanged.length > 0) {
				const k = r.noteChanged.length;
				done += ` Note: ${k} of the moved days ${k === 1 ? 'was' : 'were'} sorted before the note on "${r.toName}" changed (${r.noteChanged.slice(0, 3).join(', ')}${k > 3 ? ` and ${k - 3} more` : ''}).`;
			}
			return { done, skipped: r.skipped };
		});
	},
	setNote: async ({ request, locals }) => {
		const userId = requireAdmin(locals);
		const data = await request.formData();
		const id = toId(data.get('id'));
		const note = data.get('note');
		const shown = data.get('shown');
		if (id === null || typeof note !== 'string' || typeof shown !== 'string') return fail(400, { error: 'Invalid request' });
		const r = await graphWrite((client) => setNote(client, id, note, shown === '' ? null : shown, userId));
		if (isActionFailure(r)) return r;
		return { noteSaved: id };
	},
	addPerson: async ({ request, locals }) => {
		const userId = requireAdmin(locals);
		const data = await request.formData();
		const name = data.get('name');
		if (typeof name !== 'string') return fail(400, { error: 'Invalid request' });
		const r = await graphWrite((client) => createEntity(client, name, 'person', userId));
		if (isActionFailure(r)) return r;
		return { added: (r as { id: number }).id };
	}
};
