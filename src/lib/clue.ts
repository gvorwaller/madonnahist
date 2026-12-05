/**
 * The clue box on a name's list of days (td-7e04c0, plan Part 1): "show only
 * days that also mention: [ Carol ]". One clue, matched case-insensitively
 * in a day's corrected text or its note.
 *
 * Whole words: "Dan" must not match "Dana". But a clue can start or end in
 * punctuation ("& Carol"), and the text around it may have none
 * ("David&Carol"), so a boundary is required only at an end of the clue
 * that is a letter or digit (CODEX 8, AGY2 4). Calendar cells keep their
 * line breaks, so a space in the clue matches any run of whitespace
 * ("& Carol" matches "&\nCarol"), and may be absent beside punctuation.
 *
 * The same clue is matched twice: in Postgres (which days are listed, and
 * the recheck under the locks before a bulk move) and in JS (where to cut
 * the clue's snippet). Both patterns come from here so they agree.
 */

export const MAX_CLUE_LENGTH = 40;

const ALNUM = /[\p{L}\p{N}]/u;

/** Trimmed, inner whitespace collapsed; null when empty or too long. */
export function normalizeClue(raw: unknown): string | null {
	if (typeof raw !== 'string') return null;
	const c = raw.replace(/\s+/g, ' ').trim();
	if (c.length === 0 || c.length > MAX_CLUE_LENGTH) return null;
	return c;
}

function build(clue: string, escape: (s: string) => string, before: string, after: string): string {
	// A space between two words needs whitespace ("David Carol" isn't
	// "DavidCarol"); a space beside punctuation is optional ("& Carol"
	// matches "David&Carol").
	const words = clue.split(' ');
	let body = escape(words[0]);
	for (let i = 1; i < words.length; i++) {
		const joined = ALNUM.test(words[i - 1][words[i - 1].length - 1]) && ALNUM.test(words[i][0]);
		body += (joined ? '\\s+' : '\\s*') + escape(words[i]);
	}
	const head = ALNUM.test(clue[0]) ? before : '';
	const tail = ALNUM.test(clue[clue.length - 1]) ? after : '';
	return head + body + tail;
}

/** A Postgres ARE for `~*`. Pass it as a query parameter. */
export function cluePgPattern(clue: string): string {
	return build(clue, (s) => s.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&'), '(^|[^[:alnum:]])', '($|[^[:alnum:]])');
}

/**
 * The same match in JS: on the server to cut a snippet around the clue, in
 * the page to highlight it. `global` for splitting text into parts.
 */
export function clueJsRegex(clue: string, global = false): RegExp {
	return new RegExp(
		build(clue, (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'), '(?<![\\p{L}\\p{N}])', '(?![\\p{L}\\p{N}])'),
		global ? 'giu' : 'iu'
	);
}

/** `text` cut into parts, each marked when it's a clue match (for <mark>, never {@html}). */
export function clueParts(text: string, clue: string | null): { t: string; hit: boolean }[] {
	if (!clue || !text) return [{ t: text, hit: false }];
	const out: { t: string; hit: boolean }[] = [];
	let last = 0;
	for (const m of text.matchAll(clueJsRegex(clue, true))) {
		if (m[0].length === 0) continue;
		if (m.index > last) out.push({ t: text.slice(last, m.index), hit: false });
		out.push({ t: m[0], hit: true });
		last = m.index + m[0].length;
	}
	if (last < text.length) out.push({ t: text.slice(last), hit: false });
	return out.length ? out : [{ t: text, hit: false }];
}
