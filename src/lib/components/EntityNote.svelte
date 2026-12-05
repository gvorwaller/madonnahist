<script lang="ts">
	import { onDestroy, tick } from 'svelte';
	import { invalidateAll } from '$app/navigation';
	import { enhance } from '$lib/forms';
	import { MAX_NOTE_LENGTH } from '$lib/entity-sort';

	/**
	 * A person's one-line "Who is this?" note, shown on the name itself
	 * (Find duplicates cards), with Add / Edit opening a small form. Claude
	 * reads the note when sorting a crowded name (td-2b4172). Writes through
	 * /admin/entities?/setNote, which refuses a save when the note changed
	 * since the form was opened.
	 */
	interface Props {
		id: number;
		name: string;
		/** The note as the page loaded it; null when there is none. */
		note: string | null;
	}
	const { id, name, note }: Props = $props();
	// The same person can be on several cards: ids must be unique per instance.
	const uid = $props.id();

	let editing = $state(false);
	let busy = $state(false);
	let msg = $state('');
	let msgIsError = $state(false);
	/** The note when the form opened: the server refuses the save if it changed since. */
	let shown = $state('');
	let draft = $state('');
	let inputEl = $state<HTMLInputElement>();
	let openerEl = $state<HTMLButtonElement>();
	let msgEl = $state<HTMLParagraphElement>();
	let alive = true;
	onDestroy(() => (alive = false));

	async function open() {
		shown = note ?? '';
		draft = note ?? '';
		msg = '';
		editing = true;
		await tick();
		inputEl?.focus();
	}

	async function close() {
		editing = false;
		await tick();
		openerEl?.focus();
	}

	function say(text: string, error: boolean) {
		msg = text;
		msgIsError = error;
	}
</script>

<div class="note">
	{#if editing}
		<form
			method="POST"
			action="/admin/entities?/setNote"
			use:enhance={() => {
				busy = true;
				msg = '';
				return async ({ result }) => {
					busy = false;
					if (!alive) return;
					if (result.type === 'error') {
						// No answer (network): keep what was typed and say so.
						say("Couldn't reach the server, so the note may not have been saved. Reload the page to check before saving again.", true);
						return;
					}
					if (result.type === 'failure') {
						say((result.data as { error?: string })?.error ?? "Couldn't save the note.", true);
						return;
					}
					if (result.type === 'success') {
						// The page's notes (and its merge previews) reload with it.
						await invalidateAll();
						if (!alive) return;
						editing = false;
						say('Note saved.', false);
						await tick();
						msgEl?.focus();
					}
				};
			}}
		>
			<input type="hidden" name="id" value={id} />
			<input type="hidden" name="shown" value={shown} />
			<label class="label" for="who-{uid}">Who is {name}?</label>
			<div class="row">
				<input
					id="who-{uid}"
					bind:this={inputEl}
					bind:value={draft}
					type="text"
					name="note"
					maxlength={MAX_NOTE_LENGTH}
					placeholder="e.g. Gaylon's brother; wife Carol"
					autocomplete="off"
					onkeydown={(e) => {
						if (e.key === 'Escape') {
							e.preventDefault();
							close();
						}
					}}
				/>
				<button type="submit" class="btn primary" disabled={busy}>Save note</button>
				<button type="button" class="btn" disabled={busy} onclick={close}>Cancel</button>
			</div>
			<p class="hint">One line Claude reads when sorting days. Leave it empty to remove the note.</p>
		</form>
	{:else if note}
		<p class="current">
			<span class="label">Who is this:</span>
			<span class="text">{note}</span>
			<button type="button" class="btn small" bind:this={openerEl} onclick={open} aria-label="Edit the note for {name}">Edit note</button>
		</p>
	{:else}
		<button type="button" class="btn small" bind:this={openerEl} onclick={open} aria-label="Who is {name}? Add a note">Who is this? Add a note</button>
	{/if}
	{#if msg}
		<p class="msg" class:error={msgIsError} role="status" tabindex="-1" bind:this={msgEl}>{msg}</p>
	{/if}
</div>

<style>
	.note {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.3rem;
	}
	form {
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
		width: 100%;
	}
	.row {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem;
	}
	input {
		flex: 1 1 16rem;
		min-height: 44px;
		padding: 0.4rem 0.6rem;
		font: inherit;
		border: 1px solid #767676;
		border-radius: 4px;
	}
	input:focus-visible {
		outline: 2px solid #1a4731;
		outline-offset: 1px;
	}
	.label {
		font-size: 0.85rem;
		color: #333;
		font-weight: 600;
	}
	.current {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.4rem;
		margin: 0;
	}
	.text {
		color: #1a1a1a;
	}
	.hint {
		margin: 0;
		font-size: 0.8rem;
		color: #333;
	}
	.msg {
		margin: 0;
		font-size: 0.85rem;
		font-weight: 600;
		color: #1a4731;
	}
	.msg.error {
		color: #8a1c16;
	}
	.msg:focus-visible {
		outline: 3px solid #1a4731;
		outline-offset: 2px;
	}
	.btn {
		min-height: 44px;
		padding: 0.3rem 0.9rem;
		border: 1px solid #767676;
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
		background: #1a4731;
		border-color: #1a4731;
		color: #fff;
	}
	.btn:disabled {
		opacity: 0.55;
		cursor: not-allowed;
	}
	.btn:focus-visible {
		outline: 2px solid #1a4731;
		outline-offset: 2px;
	}
</style>
