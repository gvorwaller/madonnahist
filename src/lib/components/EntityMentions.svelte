<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { page } from '$app/state';
	import { invalidateAll } from '$app/navigation';
	import { enhance } from '$lib/forms';
	import EntityPicker from './EntityPicker.svelte';
	import Modal from './Modal.svelte';
	import { withBack } from '$lib/return-to';
	import { clueParts, MAX_CLUE_LENGTH } from '$lib/clue';
	import { MAX_BULK_DAYS } from '$lib/entity-sorting';
	import { SORT_MIN_DAYS } from '$lib/entity-sort';

	/**
	 * The entries an entity is mentioned on, a page at a time, each with
	 * "Move to…": this day is about someone else (td-c6e871). Used on
	 * /admin/entities and /admin/entities/cleanup. Reads
	 * /admin/entities/[id]/mentions; writes through /admin/entities actions
	 * (src/lib/server/entity-graph.ts).
	 *
	 * Sorting a crowded name (td-7e04c0, docs/2026-12-04-entity-sorting-plan.md),
	 * on a main (canonical) name only, since an alias's list shows its own
	 * days but a change acts on the whole family (CODEX 7):
	 *   - a clue box narrows the list to days that also mention a word, and
	 *     "Move all N to…" / "Remove all N" act on exactly the days listed;
	 *   - "Not a person" removes a day's link; "Removed days" puts it back.
	 *
	 * Fetches when it mounts, so callers mount it only when it's opened, and
	 * again whenever the page's data reloads (any merge, alias or move on the
	 * page): a list showing where a day was just moved to picks it up
	 * (CODEX9 td-c6e871 #11).
	 */
	interface Option {
		id: number;
		display_name: string;
	}
	interface Props {
		entityId: number;
		/** Canonical names of the same kind: where a day can move to. */
		options: Option[];
		/** A day moved or was removed: the parent reloads its counts. */
		onmoved?: () => void;
		/**
		 * What a move, removal or Put back did, for a page whose card may
		 * vanish with this list (Find duplicates drops a name with no days
		 * left): the page shows it, with a link to the name on
		 * /admin/entities, where removed days stay reachable (CODEX 7).
		 */
		onchanged?: (message: string, link?: { href: string; label: string }) => void;
		pageSize?: number;
		/** Where the day page's "Back to …" link returns (td-8a7e37); see $lib/return-to. */
		back?: string;
		/**
		 * The "Who is this?" note and the Claude sort button at the top. Off
		 * where the page already shows both on the name itself (Find duplicates
		 * cards), so the same note isn't editable in two places.
		 */
		showNote?: boolean;
	}
	const { entityId, options, onmoved, onchanged, pageSize = 15, back, showNote = true }: Props = $props();

	interface Snip {
		where: 'text' | 'note' | 'none';
		before: string;
		match: string;
		after: string;
	}
	interface Mention {
		dayId: number;
		entryDate: string;
		human: boolean;
		via: string[];
		snippet: Snip;
		clueSnippet: Snip | null;
	}
	interface Removed {
		dayId: number;
		entryDate: string;
		blockedAt: string;
		snippet: Snip;
	}
	interface Body {
		mentions: Mention[];
		next: string | null;
		total: number | null;
		familyId: number;
		familyName: string;
		displayName: string;
		entityType: string;
		/** A main name's "Who is this?" note (td-2b4172); null on an alias. */
		note: string | null;
		/** A main name's whole family's day count; null on an alias. */
		dayCount: number | null;
		/** A Claude sort in progress, or proposals to review (td-2b4172). */
		sortState: 'building' | 'ready' | null;
	}

	let loading = $state(true);
	let loadingMore = $state(false);
	let loadError = $state('');
	let mentions = $state<Mention[]>([]);
	let next = $state<string | null>(null);
	let total = $state<number | null>(null);
	let familyId = $state<number | null>(null);
	let familyName = $state('');
	let displayName = $state('');
	let entityType = $state('person');
	let note = $state<string | null>(null);
	let dayCount = $state<number | null>(null);
	let sortState = $state<'building' | 'ready' | null>(null);
	let noteBusy = $state(false);
	let noteMsg = $state('');
	let movingDay = $state<number | null>(null);
	let moveTarget = $state<number | null>(null);
	let moveNewName = $state<string | null>(null);
	let moveError = $state('');
	let removingDay = $state<number | null>(null);
	// The name a per-day form acts on, frozen when it opens (CODEX9 code review #4).
	// The clue is frozen with it: a form must never post a different filter
	// from the one its day was listed under (CODEX9 round 2 #1).
	let formFrom = $state<{ id: number; name: string; clue: string | null } | null>(null);
	let notice = $state<{ text: string; leftOut: { date: string; why: string }[] } | null>(null);
	let summaryEl: HTMLElement | null = $state(null);
	let noticeEl: HTMLElement | null = $state(null);

	// Ids can arrive as strings (Postgres BIGINT through node-pg): compare as numbers.
	const canonical = $derived(familyId !== null && familyId === Number(entityId));
	const notWord = $derived(entityType === 'place' ? 'Not a place' : entityType === 'event' ? 'Not an event' : 'Not a person');

	// ── The clue box ──
	// What's typed, and the clue the list was last asked for. Bulk buttons
	// work only when they agree and the list for it has fully loaded.
	let clueInput = $state('');
	let clue = $state<string | null>(null);
	// Which 500 of a longer match are shown: the cursor just before them,
	// so matches past a first 500 that can't move (destination-blocked)
	// are still reachable (CODEX9 code review #6).
	let windowAfter = $state<string | null>(null);
	let debounce: ReturnType<typeof setTimeout> | undefined;
	const tidy = (s: string) => {
		const t = s.replace(/\s+/g, ' ').trim();
		return t === '' ? null : t.slice(0, MAX_CLUE_LENGTH);
	};
	function onClueInput() {
		clearTimeout(debounce);
		// A new clue makes any open bulk confirm and per-day form stale.
		closeForms();
		debounce = setTimeout(() => applyClue(tidy(clueInput)), 350);
	}
	/** Close every open box: they were opened on the list being replaced. */
	function closeForms() {
		bulk = null;
		movingDay = null;
		removingDay = null;
		formFrom = null;
	}
	function applyClue(c: string | null) {
		clearTimeout(debounce);
		// Only a main name filters (its clue box is the only Clear control).
		if (c !== null && familyId !== null && familyId !== Number(entityId)) {
			clueInput = '';
			return;
		}
		if (c === clue) return;
		closeForms();
		clue = c;
		windowAfter = null;
		notice = null;
		// Start the list over: its depth was for the old clue (AGY2 8).
		mentions = [];
		next = null;
		total = null;
		loading = true;
		void refresh();
	}
	function clearClue() {
		clueInput = '';
		closeForms();
		applyClue(null);
	}

	async function load(after: string | null, limit = pageSize): Promise<Body> {
		const qs = new URLSearchParams({ limit: String(limit) });
		if (after) qs.set('after', after);
		if (clue) qs.set('clue', clue);
		const res = await fetch(`/admin/entities/${entityId}/mentions?${qs}`);
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return (await res.json()) as Body;
	}

	// Each (re)load gets a number; an answer that arrives after a newer load
	// started is dropped, so a slow first fetch can't overwrite a fresh one,
	// nor an old clue's answer a new clue's (CODEX 8).
	let seq = 0;
	// While a refresh rebuilds the list, "Show more" and the bulk buttons
	// wait: a page appended meanwhile would be overwritten (CODEX9 re-review #5).
	let refreshing = $state(false);
	async function refresh() {
		const mine = ++seq;
		refreshing = true;
		// A "Show more" still in flight belongs to the list being replaced;
		// it can't clear its own flag any more (CODEX9 code review #5).
		loadingMore = false;
		// With a clue, the whole match (up to MAX_BULK_DAYS), so "Move all N"
		// moves exactly what's listed. Otherwise as deep as the list was.
		// The endpoint gives at most 100 a page: follow the cursor.
		const want = clue ? MAX_BULK_DAYS : Math.max(pageSize, mentions.length);
		try {
			// Every page must belong to the family the first page named: if
			// the name changes between pages, the pages describe different
			// lists. Start over (a few times at most) rather than mix them
			// (CODEX9 round 5).
			let body: Body;
			let got: Mention[];
			for (let attempt = 0; ; attempt++) {
				body = await load(clue ? windowAfter : null, Math.min(100, want));
				const family = body.familyId;
				got = [...body.mentions];
				let mixed = false;
				while (got.length < want && body.next) {
					if (mine !== seq) return;
					body = await load(body.next, Math.min(100, want - got.length));
					if (body.familyId !== family) {
						mixed = true;
						break;
					}
					got.push(...body.mentions);
				}
				if (mine !== seq) return;
				if (!mixed) break;
				if (attempt >= 2) throw new Error('the name kept changing while it loaded');
			}
			mentions = got;
			next = body.next;
			total = body.total;
			familyId = body.familyId;
			familyName = body.familyName;
			displayName = body.displayName;
			entityType = body.entityType;
			note = body.note;
			dayCount = body.dayCount;
			sortState = body.sortState;
			loadError = '';
		} catch {
			if (mine === seq) {
				loadError = 'Failed to load example entries';
				// A half-loaded match must not be acted on as if it were all of it.
				if (clue) mentions = [];
			}
		} finally {
			if (mine === seq) {
				loading = false;
				refreshing = false;
			}
		}
		if (mine === seq) void loadRemoved();
	}

	$effect(() => {
		void page.data;
		void entityId;
		untrack(() => void refresh());
	});

	async function more() {
		if (!next || refreshing || clue) return;
		const mine = seq;
		loadingMore = true;
		try {
			const body = await load(next);
			if (mine !== seq) return;
			// The family changed since the list loaded (merged, or made a
			// spelling of another): this page belongs to a different list.
			// Start over, so the rows, the clue box and any open form all
			// follow the new family together (CODEX9 round 4).
			if (body.familyId !== familyId) {
				void refresh();
				return;
			}
			const seen = new Set(mentions.map((m) => m.dayId));
			mentions = [...mentions, ...body.mentions.filter((m) => !seen.has(m.dayId))];
			next = body.next;
		} catch {
			if (mine === seq) loadError = 'Failed to load more entries';
		} finally {
			// Only this load's flag: a newer refresh owns the list now (AGY2 8).
			if (mine === seq) loadingMore = false;
		}
	}

	function nextWindow() {
		if (!clue || !next || refreshing) return;
		windowAfter = next;
		notice = null;
		void refresh();
	}
	function firstWindow() {
		if (!clue || refreshing) return;
		windowAfter = null;
		notice = null;
		void refresh();
	}

	// ── Removed days ("Not a person", Put back) ──
	let removed = $state<Removed[]>([]);
	let removedOpen = $state(false);
	let removedError = $state('');
	let removedSeq = 0;
	async function loadRemoved() {
		const mine = ++removedSeq;
		try {
			const res = await fetch(`/admin/entities/${entityId}/removed`);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const body = (await res.json()) as { removed: Removed[] };
			if (mine === removedSeq) removed = body.removed;
		} catch {
			if (mine === removedSeq) removedError = 'Failed to load removed days';
		}
	}

	const targets = $derived(options.filter((o) => Number(o.id) !== familyId));
	const label = (s: Snip) => (s.where === 'note' ? "In the day's note: " : '');

	// The list is settled for the clue typed: safe to act on all of it.
	const settled = $derived(!refreshing && !loading && loadError === '' && tidy(clueInput) === clue);
	const shownIds = $derived(mentions.map((m) => m.dayId));

	// ── Bulk confirm ──
	// The ids, clue and count are frozen when the box opens: what it says is
	// exactly what it posts (CODEX 8).
	// The source name is frozen too: if the list refreshes while the box is
	// open (another tab made this name a spelling of another), the box must
	// not post the new family's id (CODEX9 code review #4).
	let bulk = $state<{ mode: 'move' | 'remove'; ids: number[]; dates: string[]; clue: string; fromId: number; fromName: string } | null>(
		null
	);
	let bulkTarget = $state<number | null>(null);
	let bulkNewName = $state<string | null>(null);
	let bulkError = $state('');
	let bulkBusy = $state(false);
	function openBulk(mode: 'move' | 'remove') {
		if (!settled || !clue || mentions.length === 0 || familyId === null) return;
		bulk = { mode, ids: [...shownIds], dates: mentions.map((m) => m.entryDate), clue, fromId: familyId, fromName: familyName };
		bulkTarget = null;
		bulkNewName = null;
		bulkError = '';
	}

	// The family under an open box changed: close it, change nothing.
	$effect(() => {
		const f = familyId;
		untrack(() => {
			const formOpen = formFrom !== null && (movingDay !== null || removingDay !== null);
			const stale = (bulk !== null && bulk.fromId !== f) || (formOpen && formFrom!.id !== f);
			if (stale) {
				closeForms();
				notice = { text: 'This name was changed elsewhere (merged, or made a spelling of another name) while that was open. Nothing was changed.', leftOut: [] };
			}
			// Now a spelling of another name: the clue box (main names only) is
			// gone, so the filter goes too and its own days show in full
			// (CODEX9 round 2 #2). The notice stays.
			// Typed-but-not-yet-applied text counts too: cancel its timer even
			// when no clue is applied yet (CODEX9 round 3).
			if (f !== null && f !== Number(entityId)) {
				clearTimeout(debounce);
				clueInput = '';
			}
			if (f !== null && f !== Number(entityId) && clue !== null) {
				clue = null;
				windowAfter = null;
				mentions = [];
				next = null;
				total = null;
				void refresh();
			}
		});
	});

	/** After any successful change: say what happened, reload, keep focus on the list. */
	async function changed(data: Record<string, unknown> | undefined, update: (o?: { reset?: boolean; invalidateAll?: boolean }) => Promise<void>, removal: boolean) {
		const text = String(data?.done ?? 'Done.');
		const leftOut = Array.isArray(data?.leftOut) ? (data.leftOut as { date: string; why: string }[]) : [];
		const name = familyName;
		notice = { text, leftOut };
		await update({ reset: false, invalidateAll: true });
		// After the update: Kit's applyAction resets focus, so focusing any
		// earlier is lost (CODEX9 code review #7). If this list is gone (its
		// card left the page), the page decides where focus goes.
		await tick();
		// The result itself: visible and says what happened (CODEX9 round 2 #3).
		if (noticeEl?.isConnected) noticeEl.focus();
		else if (summaryEl?.isConnected && clue) summaryEl.focus();
		onchanged?.(text, removal && name ? { href: `/admin/entities?q=${encodeURIComponent(name)}`, label: `Removed days for "${name}" on Entities` } : undefined);
		onmoved?.();
	}
</script>

<div class="em">
	{#if showNote && canonical && entityType === 'person'}
		<!-- The note Claude reads when sorting a crowded name (td-2b4172). -->
		<div class="who">
			<form
				method="POST"
				action="/admin/entities?/setNote"
				use:enhance={() => {
					noteBusy = true;
					noteMsg = '';
					return async ({ result }) => {
						noteBusy = false;
						if (result.type === 'error') {
							// No answer (network): keep what was typed and say so (CODEX9 td-2b4172 final pass #3).
							noteMsg = "Couldn't reach the server, so the note may not have been saved. Reload the page to check before saving again.";
							return;
						}
						if (result.type === 'failure') {
							noteMsg = (result.data as { error?: string })?.error ?? "Couldn't save the note.";
							return;
						}
						if (result.type === 'success') {
							noteMsg = 'Note saved.';
							// The page's own data too: its merge and alias boxes preview
							// joined notes from it (CODEX9 td-2b4172 #12). This list reloads
							// with it.
							await invalidateAll();
						}
					};
				}}
			>
				<input type="hidden" name="id" value={familyId} />
				<input type="hidden" name="shown" value={note ?? ''} />
				<label class="clue-label" for="note-{entityId}">Who is this?</label>
				<div class="clue-row">
					<input
						id="note-{entityId}"
						type="text"
						name="note"
						class="clue-input"
						value={note ?? ''}
						placeholder="e.g. Gaylon's brother; wife Carol"
						autocomplete="off"
					/>
					<button type="submit" class="btn" disabled={noteBusy}>Save note</button>
				</div>
			</form>
			{#if noteMsg}<p class="note-msg" role="status">{noteMsg}</p>{/if}
			{#if sortState === 'ready'}
				<a class="sort-link" href="/admin/entities/{familyId}/sort">Review Claude's proposals</a>
			{:else if sortState === 'building'}
				<a class="sort-link" href="/admin/entities/{familyId}/sort">Continue sorting with Claude</a>
			{:else if dayCount !== null && dayCount >= SORT_MIN_DAYS}
				<a class="sort-link" href="/admin/entities/{familyId}/sort">Sort these {dayCount} days with Claude</a>
			{/if}
		</div>
	{/if}
	{#if canonical}
		<div class="clue-bar">
			<label class="clue-label" for="clue-{entityId}">Show only days that also mention:</label>
			<div class="clue-row">
				<input
					id="clue-{entityId}"
					type="search"
					class="clue-input"
					bind:value={clueInput}
					oninput={onClueInput}
					onkeydown={(e) => {
						if (e.key === 'Enter') {
							e.preventDefault();
							applyClue(tidy(clueInput));
						}
					}}
					maxlength={MAX_CLUE_LENGTH}
					placeholder="e.g. Carol"
					autocomplete="off"
				/>
				{#if clueInput}<button type="button" class="btn" onclick={clearClue}>Clear</button>{/if}
			</div>
		</div>
	{/if}

	<!-- Always present (hidden without a clue): focus lands here after a list shrinks. -->
	<p class="summary" class:sr={!clue} tabindex="-1" bind:this={summaryEl}>
		{#if clue}
			{#if loading || refreshing}
				Finding days that mention “{clue}”…
			{:else if total === 0}
				No days of "{familyName}" mention “{clue}”.
			{:else if windowAfter && total !== null}
				Showing {mentions.length} later {mentions.length === 1 ? 'day' : 'days'} of the {total} that mention “{clue}”.
			{:else if total !== null && total > mentions.length}
				Showing the first {mentions.length} of {total} days that mention “{clue}”.
			{:else if total !== null}
				{total} {total === 1 ? 'day mentions' : 'days mention'} “{clue}”.
			{/if}
		{/if}
	</p>

	{#if notice}
		<div class="notice" role="status" tabindex="-1" bind:this={noticeEl}>
			<p>{notice.text}</p>
			{#if notice.leftOut.length > 0}
				<ul class="left-out">
					{#each notice.leftOut as l (l.date)}<li>{l.date}: {l.why}. Move it by hand if you're sure.</li>{/each}
				</ul>
			{/if}
		</div>
	{/if}

	{#if canonical && clue && mentions.length > 0}
		<div class="bulk-actions">
			<button type="button" class="btn primary" disabled={!settled} onclick={() => openBulk('move')}
				>Move all {mentions.length} to…</button
			>
			<button type="button" class="btn" disabled={!settled} onclick={() => openBulk('remove')}
				>{notWord}: remove all {mentions.length}</button
			>
		</div>
	{/if}

	{#if clue && !loading && (next || windowAfter)}
		<div class="bulk-actions">
			{#if next}<button type="button" class="btn" disabled={refreshing} onclick={nextWindow}>Show the next matches</button>{/if}
			{#if windowAfter}<button type="button" class="btn" disabled={refreshing} onclick={firstWindow}>Back to the first matches</button>{/if}
		</div>
	{/if}

	{#if loading}
		<p class="note">Loading example entries…</p>
	{:else if loadError && mentions.length === 0}
		<p class="note">{loadError}</p>
	{:else if mentions.length === 0}
		{#if !clue}<p class="note">No entries found.</p>{/if}
	{:else}
		<ul class="mentions">
			{#each mentions as m (m.dayId)}
				<li>
					<div class="line">
						<a class="date" href={withBack(`/correct/day/${m.entryDate}`, back)}>{m.entryDate}</a>
						<span class="text">
							{label(m.snippet)}{#if m.snippet.where === 'none'}<em>(name not found in the text)</em>
							{/if}{#each clueParts(m.snippet.before, clue) as p, i (i)}{#if p.hit}<mark class="clue">{p.t}</mark>{:else}{p.t}{/if}{/each}{#if m.snippet.match}<mark>{m.snippet.match}</mark>{/if}{#each clueParts(m.snippet.after, clue) as p, i (i)}{#if p.hit}<mark class="clue">{p.t}</mark>{:else}{p.t}{/if}{/each}
							{#if m.clueSnippet}
								<span class="clue-line"
									>{label(m.clueSnippet)}{m.clueSnippet.before}<mark class="clue">{m.clueSnippet.match}</mark>{m.clueSnippet.after}</span
								>
							{/if}
						</span>
						{#if m.via.length > 0}<span class="tag">as {m.via.join(', ')}</span>{/if}
						{#if m.human}<span class="tag">linked by hand</span>{/if}
						{#if movingDay !== m.dayId && removingDay !== m.dayId && familyId !== null}
							<span class="day-actions">
								<button
									type="button"
									class="move"
									onclick={() => {
										movingDay = m.dayId;
										removingDay = null;
										formFrom = familyId === null ? null : { id: familyId, name: familyName, clue };
										moveTarget = null;
										moveNewName = null;
										moveError = '';
									}}>Not this one → move to…</button
								>
								{#if canonical}
									<button
										type="button"
										class="move"
										onclick={() => {
											removingDay = m.dayId;
											movingDay = null;
											formFrom = familyId === null ? null : { id: familyId, name: familyName, clue };
											moveError = '';
										}}>{notWord}</button
									>
								{/if}
							</span>
						{/if}
					</div>
					{#if movingDay === m.dayId && formFrom}
						<form
							method="POST"
							action="/admin/entities?/moveDay"
							class="move-form"
							use:enhance={() => {
								const day = m.dayId;
								return async ({ result, update }) => {
									if (result.type === 'failure') {
										moveError = (result.data as { error?: string })?.error ?? 'Move failed';
										return;
									}
									if (result.type === 'success') {
										mentions = mentions.filter((x) => x.dayId !== day);
										if (movingDay === day) movingDay = null;
										await changed(result.data, update, false);
									} else {
										await update();
									}
								};
							}}
						>
							<input type="hidden" name="dayId" value={m.dayId} />
							<input type="hidden" name="fromId" value={formFrom.id} />
							<input type="hidden" name="clue" value={formFrom.clue ?? ''} />
							<input type="hidden" name="toId" value={moveTarget ?? ''} />
							<input type="hidden" name="newName" value={moveTarget ? '' : (moveNewName ?? '')} />
							<span class="move-label">Move {m.entryDate} from "{formFrom.name}" to:</span>
							<EntityPicker
								options={targets}
								bind:selectedId={moveTarget}
								bind:newName={moveNewName}
								allowCreate
								takenNames={[formFrom.name, displayName]}
								inline
								placeholder="Type a name…"
								inputLabel="Move {m.entryDate} to"
							/>
							<div class="move-actions">
								<button type="submit" class="btn primary" disabled={!moveTarget && !moveNewName}>Move</button>
								<button type="button" class="btn" onclick={() => (movingDay = null)}>Cancel</button>
							</div>
							{#if moveError}<p class="error" role="alert">{moveError}</p>{/if}
						</form>
					{/if}
					{#if removingDay === m.dayId && formFrom}
						<form
							method="POST"
							action="/admin/entities?/removeDays"
							class="move-form"
							use:enhance={() => {
								const day = m.dayId;
								return async ({ result, update }) => {
									if (result.type === 'failure') {
										moveError = (result.data as { error?: string })?.error ?? 'Remove failed';
										return;
									}
									if (result.type === 'success') {
										mentions = mentions.filter((x) => x.dayId !== day);
										if (removingDay === day) removingDay = null;
										await changed(result.data, update, true);
									} else {
										await update();
									}
								};
							}}
						>
							<input type="hidden" name="dayId" value={m.dayId} />
							<input type="hidden" name="fromId" value={formFrom.id} />
							<input type="hidden" name="clue" value={formFrom.clue ?? ''} />
							<span class="move-label"
								>Remove {m.entryDate} from "{formFrom.name}"? It won't come back when the day is read again. You can put it back under
								Removed days.</span
							>
							<div class="move-actions">
								<button type="submit" class="btn primary">Remove</button>
								<button type="button" class="btn" onclick={() => (removingDay = null)}>Cancel</button>
							</div>
							{#if moveError}<p class="error" role="alert">{moveError}</p>{/if}
						</form>
					{/if}
				</li>
			{/each}
		</ul>
		{#if next && !clue}
			<button type="button" class="btn" onclick={more} disabled={loadingMore || refreshing}>
				{loadingMore ? 'Loading…' : 'Show more entries'}
			</button>
		{/if}
		{#if loadError}<p class="note">{loadError}</p>{/if}
	{/if}

	{#if canonical && removed.length > 0}
		<div class="removed">
			<button type="button" class="btn" aria-expanded={removedOpen} onclick={() => (removedOpen = !removedOpen)}>
				Removed days ({removed.length}) {removedOpen ? '▴' : '▾'}
			</button>
			{#if removedOpen}
				<ul class="mentions">
					{#each removed as r (r.dayId)}
						<li>
							<div class="line">
								<a class="date" href={withBack(`/correct/day/${r.entryDate}`, back)}>{r.entryDate}</a>
								<span class="text">{label(r.snippet)}{r.snippet.before}{#if r.snippet.match}<mark>{r.snippet.match}</mark>{/if}{r.snippet.after}</span>
								<form
									method="POST"
									action="/admin/entities?/putBack"
									use:enhance={() => {
										const day = r.dayId;
										return async ({ result, update }) => {
											if (result.type === 'failure') {
												removedError = (result.data as { error?: string })?.error ?? 'Put back failed';
												return;
											}
											if (result.type === 'success') {
												removedError = '';
												removed = removed.filter((x) => x.dayId !== day);
												await changed(result.data, update, false);
											} else {
												await update();
											}
										};
									}}
								>
									<input type="hidden" name="dayId" value={r.dayId} />
									<input type="hidden" name="entityId" value={familyId} />
									<input type="hidden" name="blockedAt" value={r.blockedAt} />
									<button type="submit" class="move">Put back</button>
								</form>
							</div>
						</li>
					{/each}
				</ul>
			{/if}
		</div>
	{/if}
	{#if removedError}<p class="error" role="alert">{removedError}</p>{/if}
</div>

{#if bulk}
	<Modal labelledby="bulk-h-{entityId}" onclose={() => (bulk = null)} opener={() => summaryEl}>
		<div class="overlay">
			<div class="box">
				<h3 id="bulk-h-{entityId}">
					{bulk.mode === 'move' ? 'Move' : 'Remove'}
					{bulk.ids.length}
					{bulk.ids.length === 1 ? 'day' : 'days'}
				</h3>
				{#if bulk.mode === 'move'}
					<p>Move these {bulk.ids.length} days that mention “{bulk.clue}” from "{bulk.fromName}" to:</p>
					<EntityPicker
						options={targets}
						bind:selectedId={bulkTarget}
						bind:newName={bulkNewName}
						allowCreate
						takenNames={[bulk.fromName, displayName]}
						inline
						placeholder="Type a name, or a new one…"
						inputLabel="Move these days to"
					/>
					{#if bulkNewName && !bulkTarget}<p class="hint">"{bulkNewName}" will be created as a new name.</p>{/if}
				{:else}
					<p>
						Remove these {bulk.ids.length} days that mention “{bulk.clue}” from "{bulk.fromName}"? They won't come back when the days are
						read again. Each one can be put back under Removed days.
					</p>
				{/if}
				<details class="dates">
					<summary>The {bulk.ids.length} days</summary>
					<p>{bulk.dates.join(', ')}</p>
				</details>
				<form
					method="POST"
					action={bulk.mode === 'move' ? '/admin/entities?/moveDays' : '/admin/entities?/removeDays'}
					use:enhance={() => {
						const mine = bulk;
						bulkBusy = true;
						return async ({ result, update }) => {
							bulkBusy = false;
							if (result.type === 'failure') {
								bulkError = (result.data as { error?: string })?.error ?? 'That did not work';
								return;
							}
							if (result.type === 'success') {
								if (bulk === mine) bulk = null;
								await changed(result.data, update, mine?.mode === 'remove');
							} else {
								await update();
							}
						};
					}}
				>
					{#each bulk.ids as id (id)}<input type="hidden" name="dayId" value={id} />{/each}
					<input type="hidden" name="fromId" value={bulk.fromId} />
					<input type="hidden" name="clue" value={bulk.clue} />
					{#if bulk.mode === 'move'}
						<input type="hidden" name="toId" value={bulkTarget ?? ''} />
						<input type="hidden" name="newName" value={bulkTarget ? '' : (bulkNewName ?? '')} />
					{/if}
					{#if bulkError}<p class="error" role="alert">{bulkError}</p>{/if}
					<div class="move-actions">
						<button type="button" class="btn" onclick={() => (bulk = null)}>Cancel</button>
						<button type="submit" class="btn primary" disabled={bulkBusy || (bulk.mode === 'move' && !bulkTarget && !bulkNewName)}>
							{bulk.mode === 'move' ? `Move ${bulk.ids.length}` : `Remove ${bulk.ids.length}`}
						</button>
					</div>
				</form>
			</div>
		</div>
	</Modal>
{/if}

<style>
	.who {
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
		padding-bottom: 0.5rem;
		border-bottom: 1px solid #e3e3e3;
	}
	.note-msg {
		margin: 0;
		font-size: 0.85rem;
		color: #1a4731;
		font-weight: 600;
	}
	.sort-link {
		display: inline-flex;
		align-items: center;
		align-self: flex-start;
		min-height: 44px;
		padding: 0 0.9rem;
		border: 1px solid #2a5f4c;
		border-radius: 6px;
		color: #1a4731;
		font-weight: 600;
		text-decoration: none;
	}
	.sort-link:focus-visible {
		outline: 2px solid #1a4731;
		outline-offset: 2px;
	}
	.em {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	.clue-bar {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		max-width: 30rem;
	}
	.clue-label {
		font-size: 0.85rem;
		color: #333;
	}
	.clue-row {
		display: flex;
		gap: 0.4rem;
	}
	.clue-input {
		flex: 1;
		min-height: 44px;
		padding: 0.4rem 0.6rem;
		font: inherit;
		border: 1px solid #999;
		border-radius: 4px;
		box-sizing: border-box;
	}
	.clue-input:focus-visible {
		outline: 2px solid #1a4731;
		outline-offset: 1px;
	}
	.summary {
		margin: 0;
		font-size: 0.85rem;
		color: #333;
	}
	.sr {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip: rect(0 0 0 0);
		white-space: nowrap;
	}
	.summary:focus {
		outline: none;
	}
	.notice {
		padding: 0.5rem 0.7rem;
		border: 1px solid #2a5f4c;
		border-radius: 6px;
		background: #eef5f0;
		color: #14382a;
		font-size: 0.85rem;
	}
	.notice:focus-visible,
	.notice:focus {
		outline: 3px solid #1a4731;
		outline-offset: 2px;
	}
	.notice p {
		margin: 0;
	}
	.left-out {
		margin: 0.3rem 0 0;
		padding-left: 1.2rem;
	}
	.bulk-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem;
	}
	.mentions {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	.line {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 0.25rem 0.6rem;
		font-size: 0.9rem;
		line-height: 1.45;
	}
	.date {
		font-family: ui-monospace, Menlo, monospace;
		font-size: 0.85rem;
		color: #1a4731;
	}
	.text {
		flex: 1 1 20rem;
		color: #222;
	}
	.text em {
		color: #444;
		margin-right: 0.3rem;
	}
	.clue-line {
		display: block;
		margin-top: 0.15rem;
		color: #333;
	}
	mark {
		background: #f5d78e;
		color: #2b2417;
		padding: 0 0.1em;
	}
	mark.clue {
		background: #cfe3f5;
		color: #10263a;
		outline: 1px solid #5d87ad;
	}
	.tag {
		font-size: 0.8rem;
		color: #3d3d3d;
		background: #eee;
		border-radius: 4px;
		padding: 0.05rem 0.4rem;
	}
	.day-actions {
		display: inline-flex;
		flex-wrap: wrap;
		gap: 0.3rem;
	}
	.move,
	.btn {
		min-height: 44px;
		padding: 0.3rem 0.8rem;
		border: 1px solid #bbb;
		border-radius: 6px;
		background: #fff;
		color: #1a4731;
		font: inherit;
		font-size: 0.85rem;
		cursor: pointer;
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
	.move:focus-visible,
	.btn:focus-visible {
		outline: 2px solid #1a4731;
		outline-offset: 2px;
	}
	.move-form {
		margin: 0.4rem 0 0.2rem;
		padding: 0.6rem;
		border: 1px solid #ddd;
		border-radius: 6px;
		background: #fff;
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		max-width: 30rem;
	}
	.move-label {
		font-size: 0.85rem;
		color: #333;
	}
	.move-actions {
		display: flex;
		gap: 0.4rem;
	}
	.removed {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		align-items: flex-start;
	}
	.note {
		margin: 0.4rem 0 0;
		font-size: 0.85rem;
		font-style: italic;
		color: #444;
	}
	.hint {
		margin: 0;
		font-size: 0.85rem;
		color: #333;
	}
	.error {
		margin: 0;
		color: #7a1f1a;
		font-size: 0.85rem;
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
		color: #222;
	}
	.box h3 {
		margin: 0;
	}
	.box p {
		margin: 0;
	}
	.dates {
		font-size: 0.85rem;
		color: #333;
	}
	.dates summary {
		cursor: pointer;
		min-height: 44px;
		display: flex;
		align-items: center;
	}
</style>
