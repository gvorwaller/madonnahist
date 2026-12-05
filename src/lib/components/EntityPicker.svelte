<script lang="ts">
	interface Option {
		id: number;
		display_name: string;
	}

	let {
		options,
		selectedId = $bindable(null),
		placeholder = 'Type a name…',
		inputLabel = 'Search entities',
		inline = false,
		allowCreate = false,
		newName = $bindable(null),
		takenNames = []
	}: {
		options: Option[];
		selectedId?: number | null;
		placeholder?: string;
		inputLabel?: string;
		/**
		 * Show the list in the page's flow, pushing what's below down, instead
		 * of floating over it. For a picker inside something that scrolls or
		 * clips (e.g. a table that scrolls sideways), where a floating list
		 * would be cut off and its last choices couldn't be tapped.
		 */
		inline?: boolean;
		/**
		 * Offer `Create "…"` for typed text that isn't already a name
		 * (td-7e04c0). Choosing it sets `newName` and clears `selectedId`;
		 * the server makes the name only if the action succeeds.
		 */
		allowCreate?: boolean;
		/** The new name chosen with `Create "…"`, or null. */
		newName?: string | null;
		/**
		 * Names that exist but aren't offered (e.g. the name being sorted):
		 * no `Create "…"` for them either (CODEX9 code review #2). The server
		 * checks again under its lock.
		 */
		takenNames?: string[];
	} = $props();

	// Initialize the text from an existing selection (e.g. editing an alias
	// that is already set). Capturing only the initial value is deliberate:
	// after mount the input text belongs to the user.
	// svelte-ignore state_referenced_locally
	let queryText = $state(options.find((o) => o.id === selectedId)?.display_name ?? '');
	let open = $state(false);
	let wrapper: HTMLElement | undefined = $state(undefined);
	let input: HTMLInputElement | undefined = $state(undefined);
	let refocusing = false;
	const uid = $props.id();
	const listId = `${uid}-list`;

	const filtered = $derived.by(() => {
		const q = queryText.trim().toLowerCase();
		if (q === '') return options.slice(0, 12);
		return options.filter((o) => o.display_name.toLowerCase().includes(q)).slice(0, 12);
	});

	// The typed text, tidied, when it isn't an existing name (any case).
	const createText = $derived.by(() => {
		if (!allowCreate) return null;
		const t = queryText.replace(/\s+/g, ' ').trim();
		if (t === '' || t.length > 100) return null;
		const low = t.toLowerCase();
		const tidy = (n: string) => n.replace(/\s+/g, ' ').trim().toLowerCase();
		if (takenNames.some((n) => tidy(n) === low)) return null;
		return options.some((o) => tidy(o.display_name) === low) ? null : t;
	});

	function chooseNew(t: string) {
		selectedId = null;
		newName = t;
		queryText = t;
		open = false;
		if (wrapper?.contains(document.activeElement) && document.activeElement !== input) {
			refocusing = true;
			input?.focus();
			refocusing = false;
		}
	}

	function choose(o: Option) {
		selectedId = o.id;
		newName = null;
		queryText = o.display_name;
		open = false;
		// Chosen from the keyboard (Tab to an option, Enter): that option is
		// about to be removed with the list, which would drop focus to <body>,
		// out of a surrounding dialog (CODEX td-eb28c8 round 2). Keep it on the
		// input, list closed. A tap keeps focus on the input already.
		if (wrapper?.contains(document.activeElement) && document.activeElement !== input) {
			refocusing = true;
			input?.focus();
			refocusing = false;
		}
	}

	function handleInput() {
		// Any typing invalidates the previous selection until a new choice.
		open = true;
		selectedId = null;
		newName = null;
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter') {
			// Choose the top match instead of submitting the surrounding form.
			e.preventDefault();
			if (open && filtered.length > 0) choose(filtered[0]);
			else if (open && createText) chooseNew(createText);
		} else if (e.key === 'Escape' && open) {
			// Close the list without also closing a surrounding modal: a
			// native <dialog> closes on Escape unless the key is cancelled.
			e.preventDefault();
			e.stopPropagation();
			open = false;
		}
	}

	function handleFocusOut(e: FocusEvent) {
		if (wrapper && e.relatedTarget instanceof Node && wrapper.contains(e.relatedTarget)) return;
		open = false;
		const sel = options.find((o) => o.id === selectedId);
		if (sel) queryText = sel.display_name;
		else if (newName) queryText = newName;
	}
</script>

<div class="picker" bind:this={wrapper} onfocusout={handleFocusOut}>
	<input
		type="text"
		class="picker-input"
		bind:this={input}
		bind:value={queryText}
		oninput={handleInput}
		onfocus={() => {
			if (!refocusing) open = true;
		}}
		onkeydown={handleKeydown}
		{placeholder}
		aria-label={inputLabel}
		role="combobox"
		aria-expanded={open}
		aria-controls={listId}
		aria-autocomplete="list"
		autocomplete="off"
	/>
	{#if open}
		<ul class="picker-list" class:inline id={listId} role="listbox">
			{#each filtered as o (o.id)}
				<li>
					<!-- pointerdown preventDefault: Safari doesn't focus buttons on
					     click, so without this the input's focusout fires first with
					     relatedTarget=null, the list unmounts, and the click never
					     lands (reported in production 2026-07-22). Keeping focus on
					     the input lets the click reach choose(). -->
					<button
						type="button"
						class="picker-option"
						onpointerdown={(e) => e.preventDefault()}
						onclick={() => choose(o)}
						role="option"
						aria-selected={o.id === selectedId}
					>
						{o.display_name}
					</button>
				</li>
			{:else}
				{#if !createText}<li class="picker-empty">No matches</li>{/if}
			{/each}
			{#if createText}
				<li>
					<button
						type="button"
						class="picker-option picker-create"
						onpointerdown={(e) => e.preventDefault()}
						onclick={() => chooseNew(createText)}
						role="option"
						aria-selected={newName === createText}
					>
						Create "{createText}"
					</button>
				</li>
			{/if}
			{#if queryText.trim() === '' && options.length > 12}
				<li class="picker-empty">Type to search {options.length} entries…</li>
			{/if}
		</ul>
	{/if}
</div>

<style>
	.picker {
		position: relative;
		width: 100%;
	}
	.picker-input {
		width: 100%;
		padding: 0.5rem 0.6rem;
		font: inherit;
		border: 1px solid #999;
		border-radius: 4px;
		box-sizing: border-box;
	}
	.picker-input:focus-visible {
		outline: 2px solid #1a4731;
		outline-offset: 1px;
	}
	.picker-list {
		position: absolute;
		z-index: 30;
		top: calc(100% + 2px);
		left: 0;
		right: 0;
		margin: 0;
		padding: 0.25rem;
		list-style: none;
		background: #fff;
		border: 1px solid #999;
		border-radius: 4px;
		box-shadow: 0 4px 14px rgba(0, 0, 0, 0.15);
		max-height: 16rem;
		overflow-y: auto;
	}
	.picker-list.inline {
		position: static;
		margin-top: 2px;
		box-shadow: none;
	}
	.picker-option {
		display: block;
		width: 100%;
		min-height: 44px;
		padding: 0.5rem 0.6rem;
		background: none;
		border: none;
		font: inherit;
		color: #222;
		text-align: left;
		cursor: pointer;
		border-radius: 3px;
	}
	.picker-option:hover,
	.picker-option:focus-visible {
		background: #e8efe9;
		outline: none;
	}
	.picker-option[aria-selected='true'] {
		font-weight: 600;
	}
	.picker-create {
		border-top: 1px solid #ddd;
		color: #1a4731;
		font-weight: 600;
	}
	.picker-empty {
		padding: 0.5rem 0.6rem;
		font-size: 0.85rem;
		font-style: italic;
		color: #555;
	}
</style>
