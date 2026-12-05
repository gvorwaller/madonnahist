<script lang="ts">
	import { enhance } from '$lib/forms';
	import { afterNavigate, goto, invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import { onDestroy, tick } from 'svelte';
	import Modal from '$lib/components/Modal.svelte';
	import EntityPicker from '$lib/components/EntityPicker.svelte';
	import { MAX_NOTE_LENGTH, SORT_BATCH_SIZE } from '$lib/entity-sort';
	import { MAX_BULK_DAYS } from '$lib/entity-sorting';
	import type { SnapshotCandidate, ViewDay, ViewGroup } from '$lib/server/entity-sort';

	/**
	 * "Sort these days with Claude" (td-2b4172, docs/2026-12-04-entity-sorting-plan.md
	 * Part 3). Claude proposes who each of a crowded name's days is about;
	 * nothing moves until a group is accepted here, after a confirm box.
	 * Every action posts to an absolute path (Safari bfcache rule).
	 */
	const { data } = $props();
	const v = $derived(data.view);
	const base = $derived(`/admin/entities/${v.entity.id}/sort`);

	let message = $state('');
	let errorText = $state('');
	let statusEl: HTMLElement | undefined = $state(undefined);

	async function announce(text: string, isError = false) {
		if (isError) {
			errorText = text;
		} else {
			errorText = '';
			message = text;
		}
		await tick();
		statusEl?.focus();
	}

	// ── Candidates ──

	const candidateIds = $derived(new Set(v.candidates.map((c) => c.id)));
	const excludedIds = $derived(new Set(v.excluded.map((c) => c.id)));
	const addOptions = $derived(v.people.filter((p) => !candidateIds.has(p.id) && !excludedIds.has(p.id)));
	const full = $derived(v.candidates.length >= data.maxCandidates);
	let addId = $state<number | null>(null);
	let addNew = $state<string | null>(null);
	let pickerKey = $state(0);
	let addBusy = $state(false);

	/** This page with the candidate lists changed: `with` added people, `without` people taken off. */
	function listHref(withIds: number[], withoutIds: number[]): string {
		const u = new URL(page.url);
		for (const [k, ids] of [
			['with', withIds],
			['without', withoutIds]
		] as const) {
			if (ids.length) u.searchParams.set(k, ids.join(','));
			else u.searchParams.delete(k);
		}
		return `${u.pathname}${u.search}`;
	}

	/**
	 * Change the candidate lists (the address), then say so, but only if this
	 * change is what the page now shows: a newer navigation (another name, or
	 * another list change) supersedes it silently, and SvelteKit's goto doesn't
	 * say when that happened (CODEX9 round 7).
	 */
	/**
	 * A list change on its way. Until it lands, every control that reads the
	 * list (Take off, Put back, Add, Sort, Re-ask) is disabled, so changes
	 * apply one at a time and nothing is submitted with the old list (CODEX9
	 * round 12).
	 */
	// raw: compared by identity with the token that set it (a $state proxy never equals it).
	let listPending = $state.raw<object | null>(null);
	/**
	 * The list is reserved from a Create and add's submission until its
	 * follow-up list change lands, as for any list change (CODEX9 round 13).
	 */
	const listBusy = $derived(Boolean(listPending) || addBusy);
	async function changeList(withIds: number[], withoutIds: number[], said: string) {
		if (listPending) return;
		const href = listHref(withIds, withoutIds);
		const mine = visit;
		const token = {};
		listPending = token;
		try {
			await goto(href, { keepFocus: true, noScroll: true, invalidateAll: true });
		} finally {
			if (listPending === token) listPending = null;
		}
		if (!alive || visit !== mine || `${page.url.pathname}${page.url.search}` !== href) return;
		await announce(said);
	}

	async function addCandidate(id: number, name: string) {
		addId = null;
		addNew = null;
		pickerKey++;
		await changeList([...data.withIds.filter((x) => x !== id), id], data.withoutIds.filter((x) => x !== id), `Added "${name}" to the people Claude chooses from.`);
	}

	/** Off the list: an added person is just dropped; an automatic match is remembered as taken off (CODEX9 code review #4). */
	async function takeOff(id: number, name: string, auto: boolean) {
		const withIds = data.withIds.filter((x) => x !== id);
		const withoutIds = auto ? [...data.withoutIds.filter((x) => x !== id), id] : data.withoutIds;
		await changeList(withIds, withoutIds, `"${name}" is no longer on the list.`);
	}

	async function putBackOn(id: number, name: string) {
		await changeList(data.withIds, data.withoutIds.filter((x) => x !== id), `"${name}" is back on the list.`);
	}

	// ── Notes ──

	let savingNote = $state<number | null>(null);
	const noteResult = (id: number, name: string) => () => {
		savingNote = id;
		const mine = visit;
		return async ({ result, update }: { result: { type: string; data?: Record<string, unknown> }; update: (o?: { reset?: boolean }) => Promise<void> }) => {
			// An answer for a visit that's gone is not this page's to show (CODEX9 round 5).
			if (!alive || visit !== mine) return;
			savingNote = null;
			// No answer (network): keep what was typed, and say it may not have saved (CODEX9 final pass #3).
			if (result.type === 'error') {
				await announce(`Couldn't reach the server, so the note for "${name}" may not have been saved. Reload the page to check.`, true);
				return;
			}
			if (result.type === 'failure') {
				await announce(String(result.data?.error ?? "Couldn't save the note."), true);
				return;
			}
			await update({ reset: false });
			// Again after the reload: the page may have moved to another name while it ran (CODEX9 round 6).
			if (!alive || visit !== mine) return;
			if (result.type === 'success') await announce(`Saved the note for "${name}".`);
		};
	};

	// ── Sorting ──

	interface Progress {
		state: 'working' | 'waiting' | 'failed' | 'ready' | 'gone';
		done: number;
		total: number;
		failed: { batchNo: number; attempts: number; error: string }[];
		message?: string;
	}
	const STATES = ['working', 'waiting', 'failed', 'ready', 'gone'];
	const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
	/**
	 * A step's answer, or null when it isn't a sound one (CODEX9 code review
	 * #10, round 2 #5): the loop stops rather than guessing, and nothing
	 * malformed reaches the page.
	 */
	function asProgress(b: unknown): Progress | null {
		const o = b as Partial<Progress> | null;
		if (!o || typeof o !== 'object' || !STATES.includes(o.state as string)) return null;
		if (!isCount(o.done) || !isCount(o.total) || o.done > o.total || !Array.isArray(o.failed) || o.failed.length > o.total) return null;
		const seen = new Set<number>();
		for (const f of o.failed) {
			if (!f || typeof f !== 'object' || !isCount(f.batchNo) || f.batchNo < 1 || f.batchNo > o.total || !isCount(f.attempts) || typeof f.error !== 'string') return null;
			if (seen.has(f.batchNo)) return null;
			seen.add(f.batchNo);
		}
		if (o.message !== undefined && typeof o.message !== 'string') return null;
		// Each state as the server can send it (entity-sort.ts finish): "carry on"
		// only while some part is neither done nor failed (CODEX9 round 3).
		const accounted = o.done + o.failed.length;
		if ((o.state === 'working' || o.state === 'waiting') && accounted >= o.total) return null;
		if (o.state === 'failed' && (o.failed.length === 0 || accounted > o.total)) return null;
		if (o.state === 'ready' && (o.done !== o.total || o.failed.length > 0)) return null;
		return o as Progress;
	}

	let running = $state(false);
	let live = $state<Progress | null>(null);
	/**
	 * Each loop gets a token; leaving the page, or this page moving to another
	 * name, clears it, so a loop never sends another paid step for a page
	 * that's gone, and a late answer is ignored (CODEX9 code review #2).
	 */
	let loopToken: object | null = null;
	let alive = true;
	/**
	 * Which showing of a name this is: bumped whenever the page moves to
	 * another name (A → B → A is a new visit). A form answer only starts or
	 * resumes steps for the visit that sent it (CODEX9 round 2 #3).
	 */
	let visit = 0;
	onDestroy(() => {
		alive = false;
		visit++;
		loopToken = null;
	});
	// The name this page first showed; afterNavigate compares, so the initial capture is the point.
	// svelte-ignore state_referenced_locally
	let shownEntity = data.view.entity.id;
	afterNavigate(() => {
		if (data.view.entity.id !== shownEntity) {
			shownEntity = data.view.entity.id;
			visit++;
			loopToken = null;
			running = false;
			live = null;
			// Boxes and busy flags belong to the name that was shown.
			addId = null;
			addNew = null;
			addBusy = false;
			listPending = null;
			pickerKey++;
			savingNote = null;
			confirmBusy = false;
			confirmError = '';
			message = '';
			errorText = '';
			confirm = null;
		}
	});
	const prog = $derived(
		live ?? (v.building ? { state: 'working' as const, done: v.building.done, total: v.building.total, failed: v.building.failed } : null)
	);
	const calls = $derived(Math.ceil(v.entity.dayCount / SORT_BATCH_SIZE));
	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

	/**
	 * Pause: no further step is sent, but the one in flight is still this
	 * page's, so its answer is shown. Leaving clears the token instead, and
	 * then even that answer is dropped.
	 */
	let pauseRequested = false;
	function pause() {
		pauseRequested = true;
	}

	async function loop(runId: number) {
		if (running || !alive) return;
		const token = {};
		loopToken = token;
		// Frozen for this loop: the page may move on, the loop doesn't follow it.
		const url = `${base}/step`;
		const mine = () => alive && loopToken === token;
		running = true;
		pauseRequested = false;
		errorText = '';
		try {
			while (mine() && !pauseRequested) {
				let res: Response;
				try {
					res = await fetch(url, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ runId })
					});
				} catch {
					if (mine()) await announce("Couldn't reach the server. Press Continue sorting to carry on.", true);
					break;
				}
				const body = await res.json().catch(() => null);
				if (!mine()) break;
				if (!res.ok) {
					await announce(String((body as { error?: string } | null)?.error ?? 'Sorting stopped. Press Continue sorting to carry on.'), true);
					break;
				}
				const p = asProgress(body);
				if (!p) {
					await announce("The server's answer didn't make sense, so sorting stopped. Reload the page.", true);
					break;
				}
				live = p;
				if (p.state === 'ready' || p.state === 'gone' || p.state === 'failed') {
					await invalidateAll();
					if (!mine()) break;
					live = null;
					if (p.state === 'ready') await announce('Claude has finished. Its proposals are below: accept a group to move its days.');
					else if (p.state === 'gone') await announce(p.message ?? 'This sort was stopped: the name was renamed, merged or the sort started over elsewhere.', true);
					else await announce('Some parts failed. Try them again below, or start over.', true);
					break;
				}
				if (p.state === 'waiting') await sleep(3000);
			}
		} finally {
			// Only the loop that still owns the page clears its state; a loop
			// for a visit that's gone leaves the new one's alone.
			if (loopToken === token) {
				loopToken = null;
				running = false;
			}
		}
	}

	const startResult = () => {
		const mine = visit;
		const same = () => alive && visit === mine;
		return async ({ result, update }: { result: { type: string; data?: Record<string, unknown> }; update: (o?: { reset?: boolean }) => Promise<void> }) => {
			// Left meanwhile (even if back on this name since): never start paid steps for a visit that's gone.
			if (!same()) return;
			if (result.type === 'error') {
				await announce("Couldn't reach the server, so sorting may or may not have started. Reload the page to check.", true);
				return;
			}
			if (result.type === 'failure') {
				await announce(String(result.data?.error ?? "Couldn't start."), true);
				return;
			}
			await update({ reset: false });
			const started = result.data?.started as { runId: number } | undefined;
			if (result.type === 'success' && started && same()) {
				message = '';
				void loop(started.runId);
			}
		};
	};

	/** "Try again": resumes the run the retry was for, using the server's answer, and only for this visit. */
	const retryResult = () => {
		const mine = visit;
		const same = () => alive && visit === mine;
		return async ({ result, update }: { result: { type: string; data?: Record<string, unknown> }; update: (o?: { reset?: boolean }) => Promise<void> }) => {
			if (!same()) return;
			if (result.type === 'error') {
				await announce("Couldn't reach the server, so that part may or may not be queued again. Reload the page to check.", true);
				return;
			}
			if (result.type === 'failure') {
				await announce(String(result.data?.error ?? 'That did not work.'), true);
				return;
			}
			live = null;
			await update({ reset: false });
			const runId = Number(result.data?.retried);
			if (result.type === 'success' && Number.isSafeInteger(runId) && runId > 0 && same()) void loop(runId);
		};
	};

	const plainResult = () => () => {
		const mine = visit;
		return async ({ result, update }: { result: { type: string; data?: Record<string, unknown> }; update: (o?: { reset?: boolean }) => Promise<void> }) => {
			if (!alive || visit !== mine) return;
			if (result.type === 'error') {
				await announce("Couldn't reach the server, so that may or may not have happened. Reload the page to check.", true);
				return;
			}
			if (result.type === 'failure') {
				await announce(String(result.data?.error ?? 'That did not work.'), true);
				return;
			}
			live = null;
			await update({ reset: false });
			if (!alive || visit !== mine) return;
			if (result.type === 'success' && result.data?.done) await announce(String(result.data.done));
		};
	};

	// ── Groups ──

	let out = $state<Record<string, boolean>>({});
	const outKey = (d: ViewDay) => `${v.ready?.id}:${d.dayId}`;
	const included = (g: ViewGroup) => g.days.filter((d) => !out[outKey(d)]);
	const groupKey = (g: ViewGroup) => `${g.kind}:${g.targetId ?? ''}`;
	function groupTitle(g: ViewGroup): string {
		if (g.kind === 'person') return g.targetName ?? 'A person';
		if (g.kind === 'not_person') return 'Not a person';
		return "Can't tell";
	}
	/** The action's label: a group over 500 days is taken 500 at a time (CODEX9 code review #3). */
	function actionLabel(g: ViewGroup): string {
		const n = included(g).length;
		const verb = g.kind === 'person' ? 'Move' : 'Remove';
		const what = n > MAX_BULK_DAYS ? `the first ${MAX_BULK_DAYS} of these ${n}` : `these ${n}`;
		return g.kind === 'person' ? `${verb} ${what} to “${g.targetName}”` : `${verb} ${what} from “${v.entity.name}”`;
	}

	interface Confirm {
		runId: number;
		kind: 'person' | 'not_person';
		targetId: number | null;
		targetName: string | null;
		ids: number[];
		dates: string[];
		/** Days in the group (after leaving some out) beyond these: done next time. */
		rest: number;
	}
	let confirm = $state<Confirm | null>(null);
	/** Kept apart from `confirm`, which Cancel clears before the dialog asks where focus goes (CODEX9 code review #14). */
	let confirmOpener: HTMLElement | null = null;
	let confirmBusy = $state(false);
	let confirmError = $state('');

	function openConfirm(g: ViewGroup, btn: HTMLElement) {
		if (!v.ready || g.kind === 'unsure') return;
		const all = included(g);
		const days = all.slice(0, MAX_BULK_DAYS);
		confirmError = '';
		confirmOpener = btn;
		confirm = {
			runId: v.ready.id,
			kind: g.kind,
			targetId: g.targetId,
			targetName: g.targetName,
			ids: days.map((d) => d.dayId),
			dates: days.map((d) => d.date),
			rest: all.length - days.length
		};
	}

	const acceptResult = () => {
		const mine = confirm;
		const myVisit = visit;
		confirmBusy = true;
		return async ({ result, update }: { result: { type: string; data?: Record<string, unknown> }; update: (o?: { reset?: boolean }) => Promise<void> }) => {
			if (!alive || visit !== myVisit) return;
			confirmBusy = false;
			if (result.type === 'error') {
				confirmError = "Couldn't reach the server, so these days may or may not have moved. Cancel and reload the page to check.";
				return;
			}
			if (result.type === 'failure') {
				confirmError = String(result.data?.error ?? 'That did not work.');
				return;
			}
			if (confirm === mine) confirm = null;
			await update({ reset: false });
			if (!alive || visit !== myVisit) return;
			if (result.type === 'success') await announce(String(result.data?.done ?? 'Done.'));
		};
	};

	function snip(d: ViewDay): string {
		return `${d.snippet.before}${d.snippet.match}${d.snippet.after}`;
	}
	const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
</script>

{#snippet changedCands(list: SnapshotCandidate[])}
	{#each list.filter((c) => c.changed) as c (c.id)}
		<p class="warn">
			{`“${c.name}” was ${c.changed === 'no longer exists' ? 'deleted' : c.changed} after this sort started, so Claude wasn't offered them for any part sorted since. Sort again to include them as they are now.`}
		</p>
	{/each}
{/snippet}

<svelte:head>
	<title>Sort “{v.entity.name}” with Claude — Admin</title>
</svelte:head>

<div class="page">
	<header>
		<nav class="crumbs" aria-label="Back to">
			<a href="/admin/entities?q={encodeURIComponent(v.entity.name)}" class="back">Entities &amp; Aliases</a>
			<a href="/admin/entities/cleanup" class="back">Find duplicates</a>
		</nav>
		<h1>Sort “{v.entity.name}” with Claude</h1>
		<p class="subtitle">
			{`${plural(v.entity.dayCount, 'day is', 'days are')} linked to “${v.entity.name}”`}{#if v.entity.names.length > 1}{` (also written ${v.entity.names.filter((n) => n !== v.entity.name).join(', ')})`}{/if}.
			Claude reads each one and proposes which person it is about. Nothing moves until you accept a group, and every move can be undone by
			moving the day back.
		</p>
	</header>

	<div class="status" role="status" tabindex="-1" bind:this={statusEl}>
		{#if message}<p class="ok">{message}</p>{/if}
		{#if errorText}<p class="error-banner" role="alert">{errorText}</p>{/if}
	</div>

	{#if v.entity.aliasOf}
		<p class="card">
			“{v.entity.name}” is a spelling of “{v.entity.aliasOf.name}”. Sort
			<a href="/admin/entities/{v.entity.aliasOf.id}/sort">“{v.entity.aliasOf.name}”</a> instead.
		</p>
	{:else if v.entity.type !== 'person'}
		<p class="card">Only people can be sorted with Claude. Use the clue box on Entities to move or remove days of a {v.entity.type}.</p>
	{:else}
		<section class="card" aria-labelledby="cands-h">
			<h2 id="cands-h">Who Claude chooses from</h2>
			<p class="hint">
				Every person whose first name matches, plus anyone you add. A one-line note on each (“Gaylon's brother; wife Carol”) is what lets
				Claude tell them apart. At most {data.maxCandidates}.
			</p>
			{#if v.candidates.length > data.maxCandidates}
				<p class="warn">{`${v.candidates.length} people are on the list; Claude can choose from at most ${data.maxCandidates}. Take some off before sorting.`}</p>
			{/if}
			{#if v.candidates.length === 0}
				<p class="hint"><strong>No one yet.</strong> Add a person below before sorting.</p>
			{/if}
			<ul class="cands">
				{#each v.candidates as c (c.id)}
					<li class="cand">
						<div class="cand-head">
							<a href="/admin/entities?q={encodeURIComponent(c.name)}" class="cand-name">{c.name}</a>
							<span class="meta">{`${plural(c.count, 'day', 'days')}${c.count ? `, ${c.years}` : ''}${c.auto ? '' : ', added by you'}`}</span>
							<button type="button" class="link" disabled={listBusy} onclick={() => takeOff(c.id, c.name, c.auto)}>Take off the list</button>
						</div>
						<form method="POST" action="{base}?/setNote" use:enhance={noteResult(c.id, c.name)} class="note-form">
							<input type="hidden" name="id" value={c.id} />
							<input type="hidden" name="shown" value={c.note ?? ''} />
							<label class="note-label">
								<span>Who is this?</span>
								<input type="text" name="note" value={c.note ?? ''} placeholder="e.g. Gaylon's brother; wife Carol" class="input" />
							</label>
							<button type="submit" class="btn small" disabled={savingNote === c.id}>Save note</button>
						</form>
						{#if (c.note ?? '').length > MAX_NOTE_LENGTH}
							<p class="warn">This note came from joining two names and is longer than {MAX_NOTE_LENGTH} characters. Shorten it before saving.</p>
						{/if}
					</li>
				{/each}
			</ul>
			{#if v.excluded.length > 0}
				<div class="excluded">
					<span class="add-label">Taken off the list:</span>
					{#each v.excluded as x (x.id)}
						<span class="ex-item">{x.name} <button type="button" class="link" disabled={listBusy} onclick={() => putBackOn(x.id, x.name)}>Put back on the list</button></span>
					{/each}
				</div>
			{/if}
			<div class="add">
				<span class="add-label" id="add-l">Add a person</span>
				{#if full}<span class="meta">{`The list is full (${data.maxCandidates}). Take someone off to add another.`}</span>{/if}
				{#key pickerKey}
					<EntityPicker
						options={addOptions}
						bind:selectedId={addId}
						bind:newName={addNew}
						allowCreate
						takenNames={[v.entity.name, ...v.candidates.map((c) => c.name)]}
						inline
						placeholder="Type a name, or a new one…"
						inputLabel="Add a person for Claude to choose from"
					/>
				{/key}
				{#if addId !== null}
					<button type="button" class="btn" disabled={full || listBusy} onclick={() => addCandidate(addId!, addOptions.find((o) => o.id === addId)?.display_name ?? '')}>Add</button>
				{:else if addNew}
					<form
						method="POST"
						action="{base}?/addPerson"
						use:enhance={() => {
							addBusy = true;
							const name = addNew ?? '';
							const mine = visit;
							return async ({ result }) => {
								// Made for the name this was submitted on: never add it to another name's list (CODEX9 round 5).
								if (!alive || visit !== mine) return;
								addBusy = false;
								if (result.type === 'error') {
									// No answer (network): the name may or may not have been made. Keep what was typed (CODEX9 round 12).
									await announce(`Couldn't reach the server, so "${name}" may or may not have been made. Reload the page to check before trying again.`, true);
									return;
								}
								if (result.type === 'failure') {
									await announce(String((result.data as { error?: string })?.error ?? "Couldn't add that name."), true);
									return;
								}
								if (result.type === 'success') await addCandidate((result.data as { added: number }).added, name);
							};
						}}
					>
						<input type="hidden" name="name" value={addNew} />
						<button type="submit" class="btn" disabled={addBusy || full || listBusy}>{`Create “${addNew}” and add`}</button>
					</form>
				{/if}
			</div>
		</section>

		<section class="card" aria-labelledby="run-h">
			<h2 id="run-h">{v.building ? 'Sorting' : v.ready ? 'Sort again' : 'Sort'}</h2>
			{#if v.building && prog}
				<p class="progress" aria-live="polite">
					{`${v.building.reask ? 'Re-asking about skipped days: ' : ''}${prog.done} of ${plural(prog.total, 'part', 'parts')} done (${SORT_BATCH_SIZE} days per part).`}
					{#if running}Claude is reading…{:else if v.building.live > 0}Another tab or request is reading part of it.{/if}
				</p>
				<progress max={prog.total} value={prog.done}>{prog.done} of {prog.total}</progress>
				<p class="hint">{`Choosing from: ${v.building.candidates.map((c) => c.name).join(', ')}.`}</p>
				{@render changedCands(v.building.candidates)}
				{#if prog.failed.length > 0}
					<ul class="failed">
						{#each prog.failed as f (f.batchNo)}
							<li>
								<span><strong>{`Part ${f.batchNo} failed`}</strong>{` after ${plural(f.attempts, 'try', 'tries')}: ${f.error}`}</span>
								<form method="POST" action="{base}?/retry" use:enhance={retryResult}>
									<input type="hidden" name="runId" value={v.building.id} />
									<input type="hidden" name="batchNo" value={f.batchNo} />
									<button type="submit" class="btn small" disabled={running}>Try again</button>
								</form>
							</li>
						{/each}
					</ul>
				{/if}
				<div class="row">
					{#if running}
						<button type="button" class="btn" onclick={pause}>Pause</button>
					{:else}
						<button type="button" class="btn primary" onclick={() => loop(v.building!.id)}>Continue sorting</button>
					{/if}
					<form method="POST" action="{base}?/abandon" use:enhance={plainResult()}>
						<input type="hidden" name="runId" value={v.building.id} />
						<button type="submit" class="btn" disabled={running}>Start over</button>
					</form>
				</div>
				{#if v.ready}<p class="hint">The proposals below stay until this finishes.</p>{/if}
			{:else}
				<p class="hint">
					{`About ${plural(calls, 'call', 'calls')} to Claude (${SORT_BATCH_SIZE} days each).`}{#if v.ready}{' '}When it finishes, its proposals
						replace the ones below; days you've already accepted stay where you put them.{/if}
				</p>
				<form method="POST" action="{base}?/start" use:enhance={startResult}>
					{#each data.withIds as id (id)}<input type="hidden" name="with" value={id} />{/each}
					{#each data.withoutIds as id (id)}<input type="hidden" name="without" value={id} />{/each}
					<input type="hidden" name="candFp" value={v.shown.candidates} />
					<input type="hidden" name="daysFp" value={v.shown.days} />
					<button
						type="submit"
						class="btn primary"
						disabled={listBusy || v.candidates.length === 0 || v.candidates.length > data.maxCandidates || v.entity.dayCount === 0}
					>
						{`Sort ${plural(v.entity.dayCount, 'day', 'days')} with Claude`}
					</button>
				</form>
			{/if}
		</section>

		{#if v.ready}
			<section aria-labelledby="res-h">
				<h2 id="res-h">Claude's proposals</h2>
				<p class="hint">
					{#if v.ready.reasked !== null}
						{`Re-asked Claude about ${plural(v.ready.reasked, 'skipped day', 'skipped days')} on ${v.ready.completedAt}, choosing from ${v.ready.candidates.map((c) => c.name).join(', ')}. Days marked “earlier sort” were proposed before that, from that sort's list.`}
					{:else}
						{`Sorted ${v.ready.completedAt}, choosing from ${v.ready.candidates.map((c) => c.name).join(', ')}.`}
					{/if}
					{#if v.ready.accepted > 0}{`${v.ready.accepted} accepted so far.`}{/if}
					{#if v.ready.gone > 0}{`${v.ready.gone} moved or removed by hand since.`}{/if}
				</p>
				{@render changedCands(v.ready.candidates)}
				{#if v.ready.groups.length === 0 && v.ready.skipped.length === 0}
					<p class="card">Nothing left to accept.</p>
				{/if}
				{#each v.ready.groups as g (groupKey(g))}
					{@const inc = included(g)}
					<section class="card group" aria-labelledby="g-{groupKey(g)}">
						<h3 id="g-{groupKey(g)}">
							<span class="kind kind-{g.kind}">{g.kind === 'person' ? 'Person' : g.kind === 'not_person' ? 'Not a person' : "Can't tell"}</span>
							<span>{`${groupTitle(g)}: ${plural(g.days.length, 'day', 'days')}`}</span>
						</h3>
						{#if g.kind === 'person' && g.targetNote}<p class="hint">Note: {g.targetNote}</p>{/if}
						{#if g.noteChanged > 0}
							<p class="warn">
								{`Note changed since Claude sorted: ${g.noteChanged} of these ${g.noteChanged === 1 ? 'was' : 'were'} sorted with the old note. Check them before moving.`}
							</p>
						{/if}
						{#if g.kind === 'unsure'}
							<p class="hint">These stay on “{v.entity.name}”. Move any by hand from Entities, or add a note and sort again.</p>
						{:else}
							<button type="button" class="btn primary" disabled={inc.length === 0} onclick={(e) => openConfirm(g, e.currentTarget)}>
								{actionLabel(g)}
							</button>
							{#if inc.length < g.days.length}<span class="meta">{`${g.days.length - inc.length} left out`}</span>{/if}
						{/if}
						<details class="days">
							<summary>{`Show the ${plural(g.days.length, 'day', 'days')}${g.kind !== 'unsure' ? ' (leave any out)' : ''}`}</summary>
							<ul>
								{#each g.days as d (d.dayId)}
									{@const isOut = Boolean(out[outKey(d)])}
									<li class:out={isOut}>
										<div class="day-head">
											<a href="/correct/day/{d.date}">{d.date}</a>
											{#if d.carried}<span class="tag">earlier sort</span>{/if}
											{#if d.noteChanged}<span class="tag">note changed</span>{/if}
											{#if isOut}<span class="tag">left out</span>{/if}
										</div>
										<p class="snip">{d.snippet.before}<mark>{d.snippet.match}</mark>{d.snippet.after}</p>
										<p class="reason">Claude: {d.reason}</p>
										{#if g.kind !== 'unsure'}
											<button type="button" class="btn small" aria-pressed={isOut} onclick={() => (out = { ...out, [outKey(d)]: !isOut })}>
												{isOut ? 'Put it back in' : 'Leave this one out'}
											</button>
										{/if}
									</li>
								{/each}
							</ul>
						</details>
					</section>
				{/each}

				{#if v.ready.skipped.length > 0}
					<section class="card group" aria-labelledby="skip-h">
						<h3 id="skip-h"><span class="kind kind-skipped">Skipped</span> <span>{`Skipped days: ${v.ready.skipped.length}`}</span></h3>
						<p class="hint">These were left on “{v.entity.name}”. Claude can look at them again with what's there now.</p>
						<form method="POST" action="{base}?/reask" use:enhance={startResult}>
							<input type="hidden" name="runId" value={v.ready.id} />
							{#each v.ready.skipped as d (d.dayId)}<input type="hidden" name="dayId" value={d.dayId} />{/each}
							{#each data.withIds as id (id)}<input type="hidden" name="with" value={id} />{/each}
							{#each data.withoutIds as id (id)}<input type="hidden" name="without" value={id} />{/each}
							<input type="hidden" name="candFp" value={v.shown.candidates} />
							<button
								type="submit"
								class="btn primary"
								disabled={listBusy || Boolean(v.building) || running || v.candidates.length === 0 || v.candidates.length > data.maxCandidates}
							>
								{`Re-ask Claude about the ${plural(v.ready.skipped.length, 'skipped day', 'skipped days')}`}
							</button>
						</form>
						<details class="days">
							<summary>{`Show the ${plural(v.ready.skipped.length, 'skipped day', 'skipped days')}`}</summary>
							<ul>
								{#each v.ready.skipped as d (d.dayId)}
									<li>
										<div class="day-head">
											<a href="/correct/day/{d.date}">{d.date}</a>
											{#if d.carried}<span class="tag">earlier sort</span>{/if}
										</div>
										<p class="why"><strong>Left out:</strong> {d.why}</p>
										<p class="snip">{snip(d)}</p>
										<p class="reason">Claude had said: {d.reason}</p>
									</li>
								{/each}
							</ul>
						</details>
					</section>
				{/if}
			</section>
		{/if}
	{/if}
</div>

{#if confirm}
	<Modal labelledby="acc-h" onclose={() => (confirm = null)} opener={() => confirmOpener}>
		<div class="overlay">
			<div class="box">
				<h3 id="acc-h">{`${confirm.kind === 'person' ? 'Move' : 'Remove'} ${plural(confirm.ids.length, 'day', 'days')}`}</h3>
				{#if confirm.kind === 'person'}
					<p>{`Move these ${plural(confirm.ids.length, 'day', 'days')} from “${v.entity.name}” to “${confirm.targetName}”?`}</p>
				{:else}
					<p>
						{`Remove these ${plural(confirm.ids.length, 'day', 'days')} from “${v.entity.name}”?`} Claude says they aren't about a person. They won't
						come back when the days are read again, and each can be put back under Removed days on Entities.
					</p>
				{/if}
				{#if confirm.rest > 0}
					<p class="warn">{`These are the first ${MAX_BULK_DAYS}, oldest first. The other ${confirm.rest} stay in the group for next time.`}</p>
				{/if}
				<p class="hint">A day that changed since Claude read it is left where it is, and listed under Skipped days.</p>
				<details class="dates">
					<summary>{`The ${plural(confirm.ids.length, 'day', 'days')}`}</summary>
					<p>{confirm.dates.join(', ')}</p>
				</details>
				<form method="POST" action="{base}?/accept" use:enhance={acceptResult}>
					<input type="hidden" name="runId" value={confirm.runId} />
					<input type="hidden" name="kind" value={confirm.kind} />
					<input type="hidden" name="targetId" value={confirm.targetId ?? ''} />
					{#each confirm.ids as id (id)}<input type="hidden" name="dayId" value={id} />{/each}
					{#if confirmError}<p class="error-banner" role="alert">{confirmError}</p>{/if}
					<div class="row">
						<button type="button" class="btn" onclick={() => (confirm = null)}>Cancel</button>
						<button type="submit" class="btn primary" disabled={confirmBusy}>
							{confirm.kind === 'person' ? `Move ${confirm.ids.length}` : `Remove ${confirm.ids.length}`}
						</button>
					</div>
				</form>
			</div>
		</div>
	</Modal>
{/if}

<style>
	.page {
		max-width: 900px;
		margin: 0 auto;
		padding: 1.5rem 1rem 3rem;
	}
	.crumbs {
		display: flex;
		gap: 1rem;
		flex-wrap: wrap;
	}
	.back {
		display: inline-flex;
		align-items: center;
		min-height: 44px;
		font-size: 0.9rem;
		color: #1a4731;
	}
	h1 {
		margin: 0.25rem 0 0.2rem;
		font-size: 1.4rem;
	}
	h2 {
		font-size: 1.1rem;
		margin: 0 0 0.5rem;
	}
	section > h2#res-h {
		margin: 1.5rem 0 0.5rem;
	}
	h3 {
		font-size: 1rem;
		margin: 0 0 0.4rem;
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.5rem;
	}
	.subtitle,
	.hint,
	.meta {
		color: #3d3d3d;
		font-size: 0.9rem;
		margin: 0.25rem 0;
	}
	.status {
		margin: 0.5rem 0;
	}
	.status:focus {
		outline: 2px solid #1a4731;
		outline-offset: 2px;
	}
	.status .ok {
		margin: 0.4rem 0;
		color: #1a4731;
		font-weight: 600;
	}
	.error-banner {
		color: #7a1f1a;
		background: #fdecea;
		border: 1px solid #f5c2c0;
		padding: 0.5rem 0.8rem;
		border-radius: 6px;
		margin: 0.4rem 0;
	}
	.warn {
		color: #5c3b00;
		background: #fff4d6;
		border: 1px solid #e6c46a;
		padding: 0.4rem 0.7rem;
		border-radius: 6px;
		font-size: 0.9rem;
		margin: 0.4rem 0;
	}
	.card {
		border: 1px solid #ddd;
		border-radius: 8px;
		background: #fff;
		padding: 0.9rem 1rem;
		margin: 0 0 1rem;
	}
	.cands {
		list-style: none;
		padding: 0;
		margin: 0.5rem 0;
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
	}
	.cand {
		border-top: 1px solid #eee;
		padding-top: 0.5rem;
	}
	.cand-head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.3rem 0.8rem;
	}
	.cand-name {
		font-weight: 600;
		color: #1a4731;
	}
	.note-form {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		gap: 0.4rem;
		margin-top: 0.3rem;
	}
	.note-label {
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
		flex: 1 1 18rem;
		font-size: 0.85rem;
		color: #222;
	}
	.input {
		min-height: 44px;
		padding: 0.3rem 0.5rem;
		border: 1px solid #999;
		border-radius: 6px;
		font: inherit;
	}
	.add {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
		margin-top: 0.8rem;
		border-top: 1px solid #eee;
		padding-top: 0.6rem;
	}
	.excluded {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.2rem 0.8rem;
		margin-top: 0.6rem;
		font-size: 0.9rem;
	}
	.ex-item {
		display: inline-flex;
		align-items: center;
		gap: 0.3rem;
	}
	.add-label {
		font-weight: 600;
		font-size: 0.9rem;
	}
	.row {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		align-items: center;
		margin-top: 0.5rem;
	}
	.progress {
		margin: 0.2rem 0 0.4rem;
	}
	progress {
		width: 100%;
		height: 1rem;
	}
	.failed {
		list-style: none;
		padding: 0;
		margin: 0.5rem 0;
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
	}
	.failed li {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
		color: #7a1f1a;
	}
	.kind {
		display: inline-block;
		font-size: 0.75rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.03em;
		padding: 0.1rem 0.45rem;
		border-radius: 4px;
		border: 1px solid currentColor;
	}
	.kind-person {
		color: #1a4731;
	}
	.kind-not_person {
		color: #7a1f1a;
	}
	.kind-unsure,
	.kind-skipped {
		color: #3d3d3d;
	}
	.days {
		margin-top: 0.6rem;
	}
	.days > summary {
		display: flex;
		align-items: center;
		min-height: 44px;
		cursor: pointer;
		color: #1a4731;
		font-weight: 600;
	}
	.days ul {
		list-style: none;
		padding: 0;
		margin: 0;
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
	}
	.days li {
		border-top: 1px solid #eee;
		padding-top: 0.5rem;
	}
	.days li.out {
		background: #f3f3f3;
	}
	.days li.out .snip,
	.days li.out .reason {
		text-decoration: line-through;
	}
	.day-head {
		display: flex;
		gap: 0.5rem;
		align-items: center;
		flex-wrap: wrap;
	}
	.day-head a {
		display: inline-flex;
		align-items: center;
		min-height: 44px;
		color: #1a4731;
		font-weight: 600;
	}
	.tag {
		font-size: 0.8rem;
		border: 1px solid #555;
		color: #222;
		border-radius: 4px;
		padding: 0 0.35rem;
	}
	.snip,
	.reason,
	.why {
		margin: 0.15rem 0;
		font-size: 0.9rem;
		color: #222;
	}
	.reason {
		color: #3d3d3d;
		font-style: italic;
	}
	mark {
		background: #fff1a8;
		color: #000;
	}
	.btn {
		min-height: 44px;
		padding: 0.3rem 0.9rem;
		border: 1px solid #bbb;
		border-radius: 6px;
		background: #fff;
		color: #1a4731;
		font: inherit;
		font-size: 0.9rem;
		cursor: pointer;
	}
	.btn.small {
		font-size: 0.85rem;
	}
	.btn.primary {
		background: #2a5f4c;
		border-color: #2a5f4c;
		color: #fff;
	}
	.btn:disabled {
		opacity: 0.55;
		cursor: not-allowed;
	}
	.btn:focus-visible,
	.link:focus-visible,
	a:focus-visible,
	.days > summary:focus-visible {
		outline: 2px solid #1a4731;
		outline-offset: 2px;
	}
	.link:disabled {
		color: #555;
		text-decoration: none;
		cursor: not-allowed;
	}
	.link {
		background: none;
		border: none;
		padding: 0 0.2rem;
		min-height: 44px;
		color: #1a4731;
		text-decoration: underline;
		font: inherit;
		font-size: 0.85rem;
		cursor: pointer;
	}
	.overlay {
		position: fixed;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		background: rgba(0, 0, 0, 0.4);
		padding: 1rem;
	}
	.box {
		background: #fff;
		border-radius: 8px;
		padding: 1.2rem;
		width: min(34rem, 100%);
		max-height: calc(100dvh - 2rem);
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
	}
	.box h3,
	.box p {
		margin: 0;
	}
	.dates {
		font-size: 0.85rem;
		color: #333;
	}
	.dates summary {
		min-height: 44px;
		display: flex;
		align-items: center;
		cursor: pointer;
	}
</style>
