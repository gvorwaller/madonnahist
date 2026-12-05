#!/usr/bin/env node
// Sorting a crowded name with Claude, Part 3 (td-2b4172,
// docs/2026-12-04-entity-sorting-plan.md): candidates, "Who is this?" notes,
// runs and batches, the step loop, failures and late answers, accepting a
// group, skipped days and re-ask, and what merges do to sorts and notes.
//
// Starts its own dev server on the isolated test stack, on a free port,
// with MADONNAHIST_LLM_STUB=1 set by this script, so it can never reach the
// paid Claude API whatever server is already running (CODEX9 final pass #4).
// The stub (src/lib/entity-sort.ts stubSortAnswer) proposes the candidate
// whose surname appears in the day, "not_person" for Goliath, else
// "unsure"; "zqxfail" makes a batch's answer invalid, "zqxghost" names a
// person who wasn't offered, "zqxslow" delays that one call.
//
// Self-provisions an admin, a viewer, fixture days in 1916 and entities
// whose slugs start with "zqxcs", and removes them in a finally block.
//
// Usage: node scripts/test-entity-claude-sort.mjs   (or: npm run test:entity-claude-sort)

import argon2 from 'argon2';
import pg from 'pg';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import * as devalue from 'devalue';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

for (const line of readFileSync(path.join(REPO_ROOT, '.env.test'), 'utf8').split('\n')) {
	const t = line.trim();
	if (!t || t.startsWith('#') || !t.includes('=')) continue;
	const k = t.slice(0, t.indexOf('=')).trim();
	if (process.env[k] === undefined) process.env[k] = t.slice(t.indexOf('=') + 1).trim();
}
let BASE = '';
const stackProblems = [
	process.env.MADONNAHIST_ENV !== 'test' && 'MADONNAHIST_ENV is not test',
	!['127.0.0.1', 'localhost'].includes(process.env.PGHOST ?? '') && 'PGHOST is not local',
	process.env.PGPORT !== '15434' && 'PGPORT is not 15434',
	process.env.PGDATABASE !== 'madonnahist_test' && 'PGDATABASE is not madonnahist_test',
	process.env.MADONNAHIST_OBJECT_STORE !== 'local' && 'MADONNAHIST_OBJECT_STORE is not local'
].filter(Boolean);
if (stackProblems.length > 0) {
	console.error(`refusing: not the isolated test stack (${stackProblems.join('; ')})`);
	process.exit(1);
}
const COOKIE = 'madonnahist_session';
const PASS = 'CsTest!2026';
const ADMIN = '_cs_admin';
const VIEWER = '_cs_viewer';
const SESSION = '_cs_test';
const YEAR = 1916;

const owner = new pg.Pool({
	host: process.env.PGHOST,
	port: Number(process.env.PGPORT),
	database: process.env.PGDATABASE,
	user: process.env.MIGRATION_PGUSER,
	password: process.env.MIGRATION_PGPASSWORD
});
const q = (sql, params) => owner.query(sql, params);

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
	if (ok) pass++;
	else fail++;
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || !detail ? '' : `  (${detail})`}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Our own stubbed server ──
let server = null;
async function freePort() {
	return new Promise((res, rej) => {
		const srv = net.createServer();
		srv.on('error', rej);
		srv.listen(0, '127.0.0.1', () => {
			const { port } = srv.address();
			srv.close(() => res(port));
		});
	});
}
async function startServer() {
	const port = await freePort();
	BASE = `http://127.0.0.1:${port}`;
	server = spawn('npx', ['vite', 'dev', '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--mode', 'test'], {
		cwd: REPO_ROOT,
		env: { ...process.env, MADONNAHIST_LLM_STUB: '1', MADONNAHIST_LLM_STUB_DELAY_MS: '800', ANTHROPIC_API_KEY: '' },
		detached: true,
		stdio: 'ignore'
	});
	for (let i = 0; i < 180; i++) {
		try {
			const r = await fetch(`${BASE}/login`);
			if (r.status === 200) return;
		} catch {
			/* not up yet */
		}
		await sleep(500);
	}
	throw new Error('the stubbed test server did not start');
}
function stopServer() {
	if (!server) return;
	try {
		process.kill(-server.pid, 'SIGTERM');
	} catch {
		/* already gone */
	}
}

// ── HTTP ──
async function login(username) {
	const res = await fetch(`${BASE}/login?/login`, {
		method: 'POST',
		redirect: 'manual',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE },
		body: new URLSearchParams({ username, password: PASS })
	});
	const set = res.headers.getSetCookie?.() ?? [];
	const m = set.map((c) => c.match(new RegExp(`${COOKIE}=([^;]+)`))).find(Boolean);
	if (!m) throw new Error(`login ${username}: ${res.status}`);
	return `${COOKIE}=${m[1]}`;
}
/** POST a form action; returns {status, type, data} with data decoded. */
async function act(cookie, route, action, fields) {
	const body = new URLSearchParams();
	for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) body.append(k, String(x));
	const res = await fetch(`${BASE}${route}?/${action}`, {
		method: 'POST',
		redirect: 'manual',
		headers: { cookie, Origin: BASE, Accept: 'application/json', 'x-sveltekit-action': 'true', 'Content-Type': 'application/x-www-form-urlencoded' },
		body
	});
	const text = await res.text();
	let j = {};
	try {
		j = JSON.parse(text);
	} catch {
		/* html */
	}
	let data = null;
	try {
		data = j.data ? devalue.parse(j.data) : null;
	} catch {
		/* not devalue */
	}
	return { status: res.status, type: j.type, data: data ?? {}, error: data?.error ?? '' };
}
/** One step. With `signal`, a request (headers or body) still going when it fires comes back as {aborted: true}. */
async function step(cookie, id, runId, signal = undefined) {
	try {
		const res = await fetch(`${BASE}/admin/entities/${id}/sort/step`, {
			method: 'POST',
			redirect: 'manual',
			headers: { cookie, Origin: BASE, 'Content-Type': 'application/json' },
			body: JSON.stringify({ runId }),
			signal
		});
		const text = await res.text();
		let body = {};
		try {
			body = JSON.parse(text);
		} catch {
			/* not JSON */
		}
		return { status: res.status, body };
	} catch (e) {
		if (signal?.aborted) return { status: 0, aborted: true, body: {} };
		throw e;
	}
}
/** Step until the run is ready, failed or gone. */
async function sortAll(cookie, id, runId, max = 40) {
	let last;
	for (let i = 0; i < max; i++) {
		last = await step(cookie, id, runId);
		if (last.status !== 200 || ['ready', 'failed', 'gone'].includes(last.body.state)) return last;
		if (last.body.state === 'waiting') await sleep(1000);
	}
	return last;
}
async function view(cookie, id, qs = '') {
	const res = await fetch(`${BASE}/admin/entities/${id}/sort/__data.json${qs}`, { headers: { cookie }, redirect: 'manual' });
	if (res.status !== 200) return { status: res.status };
	const j = await res.json();
	const nodes = (j.nodes ?? []).filter((n) => n?.type === 'data').map((n) => devalue.unflatten(n.data));
	return { status: 200, ...nodes.at(-1) };
}
/** Sort, as the page does: with the fingerprints of the people and days it shows. */
async function startSort(cookie, id, fields = {}) {
	const qs = new URLSearchParams();
	if (fields.with !== undefined) qs.set('with', [fields.with].flat().join(','));
	if (fields.without !== undefined) qs.set('without', [fields.without].flat().join(','));
	const v = await view(cookie, id, qs.toString() ? `?${qs}` : '');
	const shown = v.view?.shown ?? {};
	return act(cookie, `/admin/entities/${id}/sort`, 'start', { ...fields, candFp: shown.candidates ?? '', daysFp: shown.days ?? '' });
}
/** Re-ask, as the page does: with the fingerprint of the people it shows. */
async function reaskSort(cookie, id, fields) {
	const qs = new URLSearchParams();
	if (fields.with !== undefined) qs.set('with', [fields.with].flat().join(','));
	if (fields.without !== undefined) qs.set('without', [fields.without].flat().join(','));
	const v = await view(cookie, id, qs.toString() ? `?${qs}` : '');
	return act(cookie, `/admin/entities/${id}/sort`, 'reask', { ...fields, candFp: v.view?.shown?.candidates ?? '' });
}
async function mentions(cookie, id) {
	const res = await fetch(`${BASE}/admin/entities/${id}/mentions`, { headers: { cookie }, redirect: 'manual' });
	return { status: res.status, body: await res.json().catch(() => ({})) };
}

// ── Fixtures ──
let adminId;
const fixtureDayIds = [];
async function mkUser(username, role) {
	const hash = await argon2.hash(PASS, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
	return (
		await q(
			`INSERT INTO users (username, display_name, role, password_hash) VALUES ($1, $1, $2, $3)
			 ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = EXCLUDED.role RETURNING id`,
			[username, role, hash]
		)
	).rows[0].id;
}
let dayCounter = 0;
/** A fixture day in 1916 (one per date, in order). Text or note always contains "Zqxcs". */
async function mkDay(text, note = null) {
	const d = new Date(Date.UTC(YEAR, 0, 1 + dayCounter++));
	const date = d.toISOString().slice(0, 10);
	const [y, m] = date.split('-').map(Number);
	let page = (await q(`SELECT id FROM calendar_pages WHERE year = $1 AND month = $2`, [y, m])).rows[0];
	if (!page) {
		page = (
			await q(`INSERT INTO calendar_pages (year, month, page_image_path, capture_session) VALUES ($1, $2, 'fixtures/cs/p.jpg', $3) RETURNING id`, [y, m, SESSION])
		).rows[0];
	}
	const id = Number(
		(
			await q(
				`INSERT INTO calendar_days (page_id, entry_date, corrected_text, day_narrative, correction_status) VALUES ($1, $2, $3, $4, 'accepted') RETURNING id`,
				[page.id, date, text, note]
			)
		).rows[0].id
	);
	fixtureDayIds.push(id);
	return id;
}
async function mkEnt(name, type = 'person') {
	const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
	return Number((await q(`INSERT INTO entities (slug, display_name, entity_type) VALUES ($1, $2, $3) RETURNING id`, [slug, name, type])).rows[0].id);
}
const link = (dayId, entityId, source = 'ai') =>
	q(`INSERT INTO day_entities (day_id, entity_id, source, confidence_score) VALUES ($1, $2, $3, $4)`, [dayId, entityId, source, source === 'ai' ? 0.8 : null]);
const links = async (dayId) => (await q(`SELECT entity_id::int AS e, source FROM day_entities WHERE day_id = $1 ORDER BY entity_id`, [dayId])).rows;
const linked = async (dayId, e) => (await links(dayId)).some((l) => l.e === e);
const proposals = async (runId) =>
	(await q(`SELECT day_id::int AS d, batch_no, kind, proposed_entity_id::int AS p, reason, evidence_fp, skipped_reason, consumed_at FROM entity_sort_proposals WHERE run_id = $1 ORDER BY day_id`, [runId])).rows;
const runRow = async (runId) => (await q(`SELECT status, only_days FROM entity_sort_runs WHERE id = $1`, [runId])).rows[0];
const noteOf = async (id) => (await q(`SELECT metadata->>'note' AS n, metadata ? 'note' AS has FROM entities WHERE id = $1`, [id])).rows[0];
const audits = async (action, entityId) =>
	Number((await q(`SELECT count(*)::int n FROM audit_log WHERE action = $1 AND entity_id = $2 AND user_id = $3`, [action, entityId, adminId])).rows[0].n);
/** The server's evidence digest (src/lib/server/entity-sort.ts evidenceFp) for a day of `familyId`'s sort, recomputed here. */
async function fpOf(dayId, familyId) {
	const d = (await q(`SELECT corrected_text, day_narrative FROM calendar_days WHERE id = $1`, [dayId])).rows[0];
	const l = (
		await q(
			`SELECT de.entity_id::text AS e, de.source, de.created_at::text AS at, (m.id = $2 OR m.alias_of_entity_id = $2) AS fam
			   FROM day_entities de JOIN entities m ON m.id = de.entity_id WHERE de.day_id = $1`,
			[dayId, familyId]
		)
	).rows
		.map((r) => ({ e: Number(r.e), fam: r.fam, source: r.source, at: r.at }))
		.sort((a, b) => a.e - b.e);
	const enc = (s) => (s === null ? 'n' : `s${s.length}:${s}`);
	const links = l.map((x) => `${x.e}${x.fam ? 'f' : ''}`).join(',');
	const rev = l.filter((x) => x.fam).map((x) => `${x.e}:${x.source}:${x.at}`).join(',');
	return createHash('md5').update(`${enc(d.corrected_text)}|${enc(d.day_narrative)}|${links}|${rev}`).digest('hex');
}
const refused = (r) => r.type === 'failure' || r.status >= 300 || r.type === 'error' || r.type === 'redirect';

async function cleanup() {
	const ids = (await q(`SELECT id FROM users WHERE username = ANY($1)`, [[ADMIN, VIEWER]])).rows.map((r) => r.id);
	const ours = `SELECT id FROM calendar_days
	               WHERE id = ANY($1::int[])
	                  OR (entry_date BETWEEN '${YEAR}-01-01' AND '${YEAR}-12-31'
	                      AND (corrected_text ILIKE '%zqxcs%' OR day_narrative ILIKE '%zqxcs%'))`;
	await q(`DELETE FROM job_runs WHERE (payload->>'day_id')::int IN (${ours})`, [fixtureDayIds]);
	await q(`DELETE FROM calendar_days WHERE id IN (${ours})`, [fixtureDayIds]);
	await q(`DELETE FROM calendar_days WHERE page_id IN (SELECT id FROM calendar_pages WHERE capture_session = $1)`, [SESSION]);
	await q(`DELETE FROM calendar_pages WHERE capture_session = $1`, [SESSION]);
	await q(`DELETE FROM day_entity_blocks WHERE entity_id IN (SELECT id FROM entities WHERE slug LIKE 'zqxcs%')`);
	await q(`UPDATE entities SET alias_of_entity_id = NULL WHERE slug LIKE 'zqxcs%'`);
	await q(`DELETE FROM entities WHERE slug LIKE 'zqxcs%'`);
	if (ids.length) {
		await q(`DELETE FROM sessions WHERE user_id = ANY($1)`, [ids]);
		await q(`DELETE FROM audit_log WHERE user_id = ANY($1)`, [ids]);
		await q(`DELETE FROM users WHERE id = ANY($1)`, [ids]);
	}
}

async function main() {
	await cleanup();
	adminId = await mkUser(ADMIN, 'admin');
	await mkUser(VIEWER, 'viewer');
	const admin = await login(ADMIN);
	const viewer = await login(VIEWER);
	let r;
	let v;

	// ── Fixtures: one crowded name, 28 days (two batches) ──
	const DAVID = await mkEnt('Zqxcsdavid');
	const DAVE = await mkEnt('Zqxcsdave');
	await q(`UPDATE entities SET alias_of_entity_id = $1 WHERE id = $2`, [DAVID, DAVE]);
	const VOR = await mkEnt('Zqxcsdavid Zqxcsvorwaller'); // a new person: no days yet
	const CAROL = await mkEnt('Zqxcsdavid Zqxcscarol'); // marked "not the same" as Zqxcsdavid
	await q(`INSERT INTO entity_not_same (entity_a, entity_b) VALUES ($1, $2)`, [Math.min(DAVID, CAROL), Math.max(DAVID, CAROL)]);
	const SETH = await mkEnt('Zqxcsseth Zqxcsbrown'); // a different first name: only when added
	const OTHER = await mkEnt('Zqxcsother Person');
	const v1 = await mkDay('Zqxcsdavid Zqxcsvorwaller came for dinner.');
	const v2 = await mkDay('Called Zqxcsdavid about the Zqxcsvorwaller reunion.');
	const v3 = await mkDay('Zqxcsdavid stayed over.', 'Zqxcsvorwaller cousin, by the note only.');
	const c1 = await mkDay('Zqxcsdavid & Zqxcscarol for chicken.');
	const c2 = await mkDay('Zqxcsdavid&Zqxcscarol came over.');
	const c3 = await mkDay('Pizza with Zqxcsdavid and Zqxcscarol.');
	const c4 = await mkDay('Zqxcsdavid, Zqxcscarol and kids.');
	const go = await mkDay('FHE on Zqxcsdavid and Goliath.');
	const gh = await mkDay('Zqxcsdavid zqxghost visited.');
	const sb = await mkDay('Zqxcsdavid with Zqxcsbrown kids.');
	const fill = [];
	for (let i = 0; i < 17; i++) fill.push(await mkDay(`Zqxcsdavid came by (${i}).`));
	const viaAlias = await mkDay('Zqxcsdave phoned.');
	const all = [v1, v2, v3, c1, c2, c3, c4, go, gh, sb, ...fill];
	for (const d of all) await link(d, DAVID);
	await link(viaAlias, DAVE);
	all.push(viaAlias);
	check('fixture: 28 days on the name (two batches of 25)', all.length === 28);

	// ── Access ──
	const vv = await view(viewer, DAVID);
	check("viewer can't open the sort page", vv.status !== 200, String(vv.status));
	const vs = await step(viewer, DAVID, 1);
	check("viewer can't step a sort", vs.status === 403 || vs.status >= 300, String(vs.status));
	for (const [action, fields] of [
		['start', {}],
		['reask', {}],
		['abandon', { runId: 1 }],
		['retry', { runId: 1, batchNo: 1 }],
		['accept', { runId: 1, kind: 'not_person', dayId: v1 }],
		['setNote', { id: VOR, note: 'x', shown: '' }],
		['addPerson', { name: 'Zqxcsviewer Made' }]
	]) {
		r = await act(viewer, `/admin/entities/${DAVID}/sort`, action, fields);
		check(`viewer can't ${action}`, refused(r), `${r.status} ${r.type}`);
	}
	r = await act(viewer, '/admin/entities', 'setNote', { id: VOR, note: 'x', shown: '' });
	check("viewer can't set a note on Entities", refused(r), `${r.status} ${r.type}`);
	check('nothing changed for the viewer', (await q(`SELECT count(*)::int n FROM entity_sort_runs WHERE entity_id = $1`, [DAVID])).rows[0].n === 0 && !(await noteOf(VOR)).has);

	// ── Candidates ──
	v = await view(admin, DAVID);
	const candIds = (v.view?.candidates ?? []).map((c) => c.id);
	check('candidates: a new zero-day person with the same first name', candIds.includes(VOR), JSON.stringify(candIds));
	check('candidates: a person marked "not the same" still counts', candIds.includes(CAROL));
	check('candidates: not a different first name, not the name itself, not its alias', !candIds.includes(SETH) && !candIds.includes(DAVID) && !candIds.includes(DAVE));
	check('the page counts the whole family\'s days', v.view?.entity?.dayCount === 28, String(v.view?.entity?.dayCount));
	v = await view(admin, DAVID, `?with=${SETH}`);
	check('?with= adds a person, marked as added', (v.view?.candidates ?? []).some((c) => c.id === SETH && c.auto === false));
	v = await view(admin, DAVE);
	check('the sort page of an alias points at its main name', v.view?.entity?.aliasOf?.id === DAVID && v.view.candidates.length === 0);

	// ── Notes ──
	const E = '/admin/entities';
	r = await act(admin, E, 'setNote', { id: CAROL, note: '  Gaylon\'s   brother;  wife Zqxcscarol ', shown: '' });
	let n = await noteOf(CAROL);
	check('a note is saved, tidied', r.type === 'success' && n.n === "Gaylon's brother; wife Zqxcscarol", JSON.stringify([r.type, n]));
	check('…and audited', (await audits('entity_note', CAROL)) === 1);
	await q(`UPDATE entities SET metadata = metadata || '{"keep":"me"}'::jsonb WHERE id = $1`, [CAROL]);
	r = await act(admin, E, 'setNote', { id: CAROL, note: 'Wife Zqxcscarol', shown: 'stale text' });
	check('a note saved from a stale box is refused', r.type === 'failure' && /changed since/.test(r.error) && (await noteOf(CAROL)).n === "Gaylon's brother; wife Zqxcscarol", r.error);
	r = await act(admin, E, 'setNote', { id: CAROL, note: 'x'.repeat(201), shown: "Gaylon's brother; wife Zqxcscarol" });
	check('a note over 200 characters is refused', r.type === 'failure');
	r = await act(admin, `/admin/entities/${DAVID}/sort`, 'setNote', { id: CAROL, note: 'Wife Zqxcscarol', shown: "Gaylon's brother; wife Zqxcscarol" });
	check('the sort page saves notes too, keeping other metadata', r.type === 'success' && (await noteOf(CAROL)).n === 'Wife Zqxcscarol' && (await q(`SELECT metadata->>'keep' k FROM entities WHERE id = $1`, [CAROL])).rows[0].k === 'me');
	r = await act(admin, E, 'setNote', { id: DAVE, note: 'x', shown: '' });
	check("an alias can't have a note", r.type === 'failure');
	r = await act(admin, E, 'setNote', { id: VOR, note: 'Gaylon\'s brother', shown: '' });
	r = await act(admin, E, 'setNote', { id: VOR, note: '   ', shown: "Gaylon's brother" });
	n = await noteOf(VOR);
	check('clearing a note removes the key, not an empty string', r.type === 'success' && n.has === false, JSON.stringify(n));
	await act(admin, E, 'setNote', { id: VOR, note: "Gaylon's brother", shown: '' });
	r = await act(admin, E, 'delete', { id: VOR });
	check('a zero-day person with a note is kept: Delete refused', r.type === 'failure' && (await q(`SELECT 1 FROM entities WHERE id = $1`, [VOR])).rowCount === 1);
	const mm = await mentions(admin, DAVID);
	check('the mentions list gives the main name its note and day count', mm.body.note === null && mm.body.dayCount === 28, JSON.stringify([mm.body.note, mm.body.dayCount]));
	const ma = await mentions(admin, DAVE);
	check('…and nothing for an alias', ma.body.note === null && ma.body.dayCount === null);

	// ── Starting ──
	const LONER = await mkEnt('Zqxcsloner');
	const ld = await mkDay('Zqxcsloner alone.');
	await link(ld, LONER);
	r = await startSort(admin, LONER, {});
	check('no one to choose from: Sort refused', r.type === 'failure' && /Add at least one person/.test(r.error), r.error);
	r = await startSort(admin, DAVE, {});
	check('an alias can\'t be sorted', r.type === 'failure' && /spelling of/.test(r.error), r.error);
	const [s1, s2] = await Promise.all([
		startSort(admin, DAVID, { with: SETH }),
		startSort(admin, DAVID, { with: SETH })
	]);
	const run1 = s1.data.started?.runId;
	check('two tabs pressing Sort get one building run', run1 && s2.data.started?.runId === run1 && [s1, s2].filter((x) => x.data.started?.resumed).length === 1, JSON.stringify([s1.data, s2.data]));
	const batches = (await q(`SELECT batch_no, cardinality(day_ids) n, status FROM entity_sort_batches WHERE run_id = $1 ORDER BY batch_no`, [run1])).rows;
	check('the days are frozen into batches of 25', batches.length === 2 && batches[0].n === 25 && batches[1].n === 3 && batches.every((b) => b.status === 'pending'), JSON.stringify(batches));
	const snap = (await q(`SELECT candidates FROM entity_sort_runs WHERE id = $1`, [run1])).rows[0].candidates.map((c) => Number(c.id));
	check('the run keeps who Claude chooses from, added people included', snap.includes(VOR) && snap.includes(CAROL) && snap.includes(SETH), JSON.stringify(snap));
	check('starting is audited', (await audits('entity_sort_start', DAVID)) === 1);

	// ── Stepping ──
	let st = await step(admin, DAVID, run1);
	check('a step answers one batch and says to carry on', st.status === 200 && st.body.state === 'working' && st.body.done === 1 && st.body.total === 2, JSON.stringify(st.body));
	st = await sortAll(admin, DAVID, run1);
	check('the last step makes the run ready', st.body.state === 'ready' && (await runRow(run1)).status === 'ready', JSON.stringify(st.body));
	let props = await proposals(run1);
	const by = new Map(props.map((p) => [p.d, p]));
	check('one proposal per day', props.length === 28, String(props.length));
	check('surname in the text → that person', [v1, v2].every((d) => by.get(d)?.kind === 'person' && by.get(d)?.p === VOR));
	check('a clue only in the day\'s note reaches Claude', by.get(v3)?.p === VOR, JSON.stringify(by.get(v3)));
	check('"& Zqxcscarol" days → the Carol person', [c1, c2, c3, c4].every((d) => by.get(d)?.p === CAROL));
	check('an added person can be proposed', by.get(sb)?.p === SETH);
	check('Goliath → not a person', by.get(go)?.kind === 'not_person');
	check('a person Claude wasn\'t offered → can\'t tell, saying so', by.get(gh)?.kind === 'unsure' && /not on the list/.test(by.get(gh)?.reason ?? ''), JSON.stringify(by.get(gh)));
	check('the rest → can\'t tell', fill.every((d) => by.get(d)?.kind === 'unsure'));
	check('a day linked through a spelling is sorted too', by.has(viaAlias));
	check('each proposal records the evidence Claude read', by.get(v1)?.evidence_fp === (await fpOf(v1, DAVID)));
	st = await step(admin, DAVID, run1);
	check('stepping a finished run just says ready', st.body.state === 'ready');

	v = await view(admin, DAVID);
	const groups = v.view?.ready?.groups ?? [];
	const gVor = groups.find((g) => g.targetId === VOR);
	const gCarol = groups.find((g) => g.targetId === CAROL);
	const gNot = groups.find((g) => g.kind === 'not_person');
	const gUnsure = groups.find((g) => g.kind === 'unsure');
	check('the page groups proposals by person, then not a person, then can\'t tell', groups.length === 5 && groups.at(-1).kind === 'unsure' && groups.at(-2).kind === 'not_person' && groups[0].targetId === CAROL,
		JSON.stringify(groups.map((g) => [g.kind, g.targetName, g.days.length])));
	check('…with each group\'s days and Claude\'s reasons', gVor?.days.length === 3 && gCarol?.days.length === 4 && gNot?.days.length === 1 && gUnsure?.days.length === 19 && gVor.days.every((d) => d.reason));

	// ── Accepting ──
	const S = `/admin/entities/${DAVID}/sort`;
	r = await act(admin, S, 'accept', { runId: run1, kind: 'person', targetId: VOR, dayId: [v1, gh] });
	check('a day from another group refuses the whole accept', r.type === 'failure' && /changed since the page loaded/.test(r.error) && (await linked(v1, DAVID)), r.error);
	r = await act(admin, S, 'accept', { runId: run1, kind: 'person', targetId: VOR, dayId: Array.from({ length: 501 }, (_, i) => i + 1) });
	check('more than 500 days refused', r.type === 'failure');
	r = await act(admin, S, 'accept', { runId: run1, kind: 'person', targetId: VOR, dayId: [v1, v2, v3] });
	check('Move these 3: moved, with a report', r.type === 'success' && /Moved 3 days from "Zqxcsdavid" to "Zqxcsdavid Zqxcsvorwaller"/.test(r.data.done), JSON.stringify(r.data));
	check('…each day now linked to the person by hand, not to the name', (await Promise.all([v1, v2, v3].map(async (d) => (await linked(d, VOR)) && !(await linked(d, DAVID))))).every(Boolean));
	check('…blocked from the name, so re-extraction can\'t bring it back', (await q(`SELECT count(*)::int n FROM day_entity_blocks WHERE entity_id = $1 AND day_id = ANY($2) AND reason = 'moved'`, [DAVID, [v1, v2, v3]])).rows[0].n === 3);
	check('…marked accepted, and audited', (await proposals(run1)).filter((p) => [v1, v2, v3].includes(p.d)).every((p) => p.consumed_at) && (await audits('entity_sort_accept', DAVID)) === 1);
	r = await act(admin, S, 'accept', { runId: run1, kind: 'person', targetId: VOR, dayId: [v1] });
	check('replaying an accepted group is refused, nothing changes', r.type === 'failure' && (await linked(v1, VOR)));
	// Moved back by hand: the accepted proposal doesn't come back.
	await act(admin, E, 'moveDay', { dayId: v1, fromId: VOR, toId: DAVID });
	r = await act(admin, S, 'accept', { runId: run1, kind: 'person', targetId: VOR, dayId: [v1] });
	check('a day moved back by hand can\'t be re-accepted from the old proposal', r.type === 'failure' && (await linked(v1, DAVID)));

	// Changed text, renamed person, blocked day, changed note.
	await q(`UPDATE calendar_days SET corrected_text = corrected_text || ' (edited)' WHERE id = $1`, [c1]);
	await q(`INSERT INTO day_entity_blocks (day_id, entity_id, blocked_by, reason) VALUES ($1, $2, $3, 'moved')`, [c2, CAROL, adminId]);
	await act(admin, E, 'setNote', { id: CAROL, note: 'Wife Zqxcscarol; lives in Ogden', shown: 'Wife Zqxcscarol' });
	v = await view(admin, DAVID);
	const gC2 = (v.view?.ready?.groups ?? []).find((g) => g.targetId === CAROL);
	check('the page leaves out changed and blocked days, with reasons', gC2?.days.length === 2 && (v.view.ready.skipped ?? []).some((d) => d.dayId === c1 && /changed since Claude/.test(d.why)) && v.view.ready.skipped.some((d) => d.dayId === c2 && /earlier said/.test(d.why)),
		JSON.stringify([gC2?.days.length, v.view?.ready?.skipped]));
	check('a changed note only warns', gC2?.noteChanged === 2 && gC2.days.every((d) => d.noteChanged));
	r = await act(admin, S, 'accept', { runId: run1, kind: 'person', targetId: CAROL, dayId: [c1, c2, c3, c4] });
	check('an old tab posting all 4: 2 move, 2 left out with reasons', r.type === 'success' && /Moved 2 days/.test(r.data.done) && r.data.skipped?.length === 2, JSON.stringify(r.data));
	check('…and the report says which moved days were sorted before the note changed', /2 of the moved days were sorted before the note on "Zqxcsdavid Zqxcscarol" changed/.test(r.data.done ?? ''), r.data.done);
	check('…the changed day and the blocked day stay on the name', (await linked(c1, DAVID)) && (await linked(c2, DAVID)) && !(await linked(c1, CAROL)));
	check('…a changed note didn\'t stop the moves', (await linked(c3, CAROL)) && (await linked(c4, CAROL)));
	props = await proposals(run1);
	check('…and the skips are remembered for re-ask', props.find((p) => p.d === c1)?.skipped_reason && props.find((p) => p.d === c2)?.skipped_reason && !props.find((p) => p.d === c1)?.consumed_at);

	// Renamed person: every day of its group is left out.
	await act(admin, E, 'rename', { id: SETH, displayName: 'Zqxcsseth Zqxcsbrown Jr' });
	r = await act(admin, S, 'accept', { runId: run1, kind: 'person', targetId: SETH, dayId: [sb] });
	check('a renamed person: its days are left out, saying so', r.type === 'success' && /renamed/.test(r.data.skipped?.[0]?.why ?? '') && (await linked(sb, DAVID)), JSON.stringify(r.data));

	// Not a person.
	r = await act(admin, S, 'accept', { runId: run1, kind: 'not_person', dayId: [go] });
	check('Remove these 1: removed, blocked as "removed" (Put back works from Entities)', r.type === 'success' && !(await linked(go, DAVID)) && (await q(`SELECT reason FROM day_entity_blocks WHERE day_id = $1 AND entity_id = $2`, [go, DAVID])).rows[0]?.reason === 'removed');
	r = await act(admin, S, 'accept', { runId: run1, kind: 'person', targetId: CAROL, dayId: [fill[0]] });
	check("a can't-tell day can't be accepted", r.type === 'failure');
	r = await act(admin, S, 'accept', { runId: run1, kind: 'unsure', dayId: [fill[0]] });
	check("…nor posted as its own group", r.type === 'failure');

	// Overlapping accepts of the same days: one wins, the other is refused.
	const PAM = await mkEnt('Zqxcspam');
	const PAMX = await mkEnt('Zqxcspam Zqxcsx');
	const p1 = await mkDay('Zqxcspam Zqxcsx was here.');
	const p2 = await mkDay('Zqxcspam Zqxcsx again.');
	await link(p1, PAM);
	await link(p2, PAM);
	const pr = (await startSort(admin, PAM, {})).data.started.runId;
	await sortAll(admin, PAM, pr);
	const [a1, a2] = await Promise.all([
		act(admin, `/admin/entities/${PAM}/sort`, 'accept', { runId: pr, kind: 'person', targetId: PAMX, dayId: [p1, p2] }),
		act(admin, `/admin/entities/${PAM}/sort`, 'accept', { runId: pr, kind: 'person', targetId: PAMX, dayId: [p1, p2] })
	]);
	check('two tabs accepting the same group: one moves, one is refused', [a1, a2].filter((x) => x.type === 'success').length === 1 && [a1, a2].filter((x) => x.type === 'failure').length === 1,
		JSON.stringify([a1.type, a2.type, a1.error, a2.error]));
	check('…each day moved once', (await q(`SELECT count(*)::int n FROM audit_log WHERE action = 'entity_move_day' AND entity_id = $1`, [PAM])).rows[0].n === 2);

	// ── Re-ask about the skipped days ──
	v = await view(admin, DAVID);
	const skippedIds = (v.view.ready.skipped ?? []).map((d) => d.dayId).sort((a, b) => a - b);
	check('skipped so far: changed, blocked, renamed', skippedIds.join() === [c1, c2, sb].sort((a, b) => a - b).join(), JSON.stringify(skippedIds));
	r = await reaskSort(admin, DAVID, { runId: run1, dayId: skippedIds.slice(1), with: SETH });
	check('Re-ask naming a different set of days than are skipped now is refused', r.type === 'failure' && /skipped days changed/.test(r.error), r.error);
	r = await reaskSort(admin, DAVID, { runId: run1 + 999, dayId: skippedIds, with: SETH });
	check('Re-ask naming a run that isn\'t the current one is refused', r.type === 'failure' && /newer sort/.test(r.error), r.error);
	check('…neither started anything', (await q(`SELECT count(*)::int n FROM entity_sort_runs WHERE entity_id = $1 AND status = 'building'`, [DAVID])).rows[0].n === 0);
	r = await reaskSort(admin, DAVID, { runId: run1, dayId: skippedIds, with: SETH });
	const run2 = r.data.started?.runId;
	check('Re-ask starts a run over just the skipped days', run2 && (await runRow(run2)).only_days?.slice().sort((a, b) => a - b).join() === skippedIds.join(), JSON.stringify([r.data, await runRow(run2)]));
	r = await reaskSort(admin, DAVID, { runId: run1, dayId: skippedIds });
	check('…and can\'t be started twice', r.type === 'failure');
	check('the mentions list says a sort is in progress', (await mentions(admin, DAVID)).body.sortState === 'building');
	v = await view(admin, DAVID);
	check('while it runs, the old proposals are still shown', v.view.ready?.id === run1 && v.view.building?.id === run2 && v.view.building.reask === true);
	st = await sortAll(admin, DAVID, run2);
	check('the re-ask run finishes and replaces the old one', st.body.state === 'ready' && (await runRow(run1)).status === 'replaced' && (await runRow(run2)).status === 'ready');
	props = await proposals(run2);
	const by2 = new Map(props.map((p) => [p.d, p]));
	check('re-asked days have fresh proposals (the renamed person still found)', by2.get(c1)?.batch_no !== null && !by2.get(c1)?.skipped_reason && by2.get(c1)?.evidence_fp === (await fpOf(c1, DAVID)) && by2.get(sb)?.p === SETH,
		JSON.stringify([by2.get(c1), by2.get(sb)]));
	check('unaccepted proposals that weren\'t re-asked are carried over', by2.has(fill[0]) && by2.get(fill[0]).kind === 'unsure' && by2.has(gh));
	check('accepted ones aren\'t', !by2.has(v2) && !by2.has(c3) && !by2.has(go));
	check('…and then that there are proposals to review, whatever the day count', (await mentions(admin, DAVID)).body.sortState === 'ready');
	r = await act(admin, S, 'accept', { runId: run1, kind: 'person', targetId: CAROL, dayId: [c1] });
	check('an old tab accepting from the replaced run is refused', r.type === 'failure' && /newer sort/.test(r.error), r.error);
	st = await step(admin, LONER, run2);
	check("a step naming another name's run is refused, not answered with that run's progress", st.status === 404 && !st.body.state, JSON.stringify(st));
	r = await act(admin, S, 'accept', { runId: run2, kind: 'person', targetId: SETH, dayId: [sb] });
	check('the re-asked day can now be accepted', r.type === 'success' && (await linked(sb, SETH)), JSON.stringify(r.data));

	// ── Failures and Try again ──
	const JOHN = await mkEnt('Zqxcsjohn');
	const JS = await mkEnt('Zqxcsjohn Zqxcssmith');
	const j1 = await mkDay('Zqxcsjohn zqxfail here.');
	await link(j1, JOHN);
	const jr = (await startSort(admin, JOHN, {})).data.started.runId;
	const s1f = await step(admin, JOHN, jr);
	check('a bad answer: the batch goes back to pending and says why', s1f.body.state === 'working' && (await q(`SELECT status, attempts, last_error FROM entity_sort_batches WHERE run_id = $1`, [jr])).rows[0].last_error?.includes("couldn't be used"),
		JSON.stringify((await q(`SELECT status, attempts, last_error FROM entity_sort_batches WHERE run_id = $1`, [jr])).rows[0]));
	await step(admin, JOHN, jr);
	const s3f = await step(admin, JOHN, jr);
	const fb = (await q(`SELECT status, attempts FROM entity_sort_batches WHERE run_id = $1`, [jr])).rows[0];
	check('after 3 tries the batch is failed, and the run says so', s3f.body.state === 'failed' && fb.status === 'failed' && fb.attempts === 3 && s3f.body.failed?.[0]?.batchNo === 1, JSON.stringify([s3f.body, fb]));
	const s4f = await step(admin, JOHN, jr);
	check('a failed batch blocks completion: no more calls, no ready run', s4f.body.state === 'failed' && (await runRow(jr)).status === 'building' && (await q(`SELECT attempts FROM entity_sort_batches WHERE run_id = $1`, [jr])).rows[0].attempts === 3);
	await q(`UPDATE calendar_days SET corrected_text = 'Zqxcsjohn Zqxcssmith here.' WHERE id = $1`, [j1]);
	r = await act(admin, `/admin/entities/${JOHN}/sort`, 'retry', { runId: jr, batchNo: 1 });
	st = await sortAll(admin, JOHN, jr);
	check('Try again: the batch is asked again and the run finishes', r.type === 'success' && st.body.state === 'ready' && (await proposals(jr))[0]?.p === JS, JSON.stringify([r.type, st.body]));
	r = await act(admin, `/admin/entities/${JOHN}/sort`, 'retry', { runId: jr, batchNo: 1 });
	check('Try again on a finished run is refused', r.type === 'failure');

	// ── A reclaimed batch's late answer is discarded ──
	const MARK = await mkEnt('Zqxcsmark');
	const MK = await mkEnt('Zqxcsmark Zqxcsjones');
	const k1 = await mkDay('Zqxcsmark Zqxcsjones zqxslow.');
	await link(k1, MARK);
	const kr = (await startSort(admin, MARK, {})).data.started.runId;
	const slowA = step(admin, MARK, kr);
	await sleep(1200);
	const claimA = (await q(`SELECT claim_token FROM entity_sort_batches WHERE run_id = $1`, [kr])).rows[0].claim_token;
	// A's claim "goes stale"; the day changes; B takes the batch over.
	await q(`UPDATE entity_sort_batches SET claimed_at = NOW() - interval '3 minutes' WHERE run_id = $1`, [kr]);
	await q(`UPDATE calendar_days SET day_narrative = 'Zqxcsjones note added.' WHERE id = $1`, [k1]);
	const slowB = step(admin, MARK, kr);
	await sleep(600);
	const claimB = (await q(`SELECT claim_token FROM entity_sort_batches WHERE run_id = $1`, [kr])).rows[0].claim_token;
	const [ra, rb] = await Promise.all([slowA, slowB]);
	const kb = (await q(`SELECT status, attempts FROM entity_sort_batches WHERE run_id = $1`, [kr])).rows[0];
	const kp = await proposals(kr);
	check('a stale claim is taken over with a new token', claimA && claimB && claimA !== claimB);
	check("the first request's late answer is discarded; the second's is kept", kb.status === 'done' && kb.attempts === 2 && kp.length === 1 && kp[0].evidence_fp === (await fpOf(k1, MARK)),
		JSON.stringify([kb, kp, ra.body, rb.body]));
	check('…and the run is ready', (await runRow(kr)).status === 'ready');

	// ── Abandon ──
	const run3 = (await startSort(admin, DAVID, {})).data.started.runId;
	await q(`UPDATE entity_sort_batches SET status = 'claimed', claim_token = 'x', claimed_at = NOW(), attempts = 1 WHERE run_id = $1 AND batch_no = 1`, [run3]);
	r = await act(admin, S, 'abandon', { runId: run3 });
	check('Start over is refused while Claude is reading part of it', r.type === 'failure' && (await runRow(run3)).status === 'building', r.error);
	await q(`UPDATE entity_sort_batches SET claimed_at = NOW() - interval '3 minutes' WHERE run_id = $1`, [run3]);
	r = await act(admin, S, 'abandon', { runId: run3 });
	check('…and works once that claim is stale', r.type === 'success' && (await runRow(run3)).status === 'abandoned');
	st = await step(admin, DAVID, run3);
	check('an abandoned run takes no more steps', st.body.state === 'gone' && (await q(`SELECT count(*)::int n FROM entity_sort_proposals WHERE run_id = $1`, [run3])).rows[0].n === 0);
	check('the ready run is untouched', (await runRow(run2)).status === 'ready');

	// ── Deleting an unused proposed name drops its proposals ──
	const ZED = await mkEnt('Zqxcszed');
	const ZEDP = await mkEnt('Zqxcszed Zqxcsunused');
	const z1 = await mkDay('Zqxcszed Zqxcsunused visit.');
	await link(z1, ZED);
	const zr = (await startSort(admin, ZED, {})).data.started.runId;
	await sortAll(admin, ZED, zr);
	check('fixture: a proposal names the unused person', (await proposals(zr))[0]?.p === ZEDP);
	r = await act(admin, E, 'delete', { id: ZEDP });
	check('deleting the unused proposed name works, and its proposals go with it', r.type === 'success' && (await proposals(zr)).length === 0, JSON.stringify([r.type, r.error]));


	// ── Renaming the sorted name retires its sorts (CODEX9 code review #1) ──
	const REN = await mkEnt('Zqxcsren');
	await mkEnt('Zqxcsren Zqxcspike');
	const rd = [];
	for (let i = 0; i < 26; i++) rd.push(await mkDay(`Zqxcsren came (${i}).`));
	for (const d of rd) await link(d, REN);
	let rr = (await startSort(admin, REN, {})).data.started.runId;
	await step(admin, REN, rr);
	await act(admin, E, 'rename', { id: REN, displayName: 'Zqxcsrenamed' });
	st = await step(admin, REN, rr);
	check('renamed between batches: the building sort stops, no more calls', st.body.state === 'gone' && (await runRow(rr)).status === 'abandoned' &&
		(await q(`SELECT count(*)::int n FROM entity_sort_batches WHERE run_id = $1 AND status = 'done'`, [rr])).rows[0].n === 1, JSON.stringify(st.body));
	const RTWO = await mkEnt('Zqxcsrtwo');
	await mkEnt('Zqxcsrtwo Zqxcsquill');
	const r2d = await mkDay('Read about David and Goliath with Carol.');
	await link(r2d, RTWO, 'human');
	rr = (await startSort(admin, RTWO, {})).data.started.runId;
	await sortAll(admin, RTWO, rr);
	check('fixture: a "not a person" proposal for the old name', (await proposals(rr))[0]?.kind === 'not_person');
	await act(admin, E, 'rename', { id: RTWO, displayName: 'Zqxcsrtwo Carol' });
	check('renamed after sorting: the ready sort is retired', (await runRow(rr)).status === 'replaced');
	r = await act(admin, `/admin/entities/${RTWO}/sort`, 'accept', { runId: rr, kind: 'not_person', dayId: [r2d] });
	check('…so an old proposal can\'t remove the renamed name\'s link', r.type === 'failure' && (await linked(r2d, RTWO)) &&
		(await q(`SELECT 1 FROM day_entity_blocks WHERE day_id = $1 AND entity_id = $2`, [r2d, RTWO])).rowCount === 0, r.error);

	// ── Too many automatic matches (CODEX9 code review #4) ──
	const MANY = await mkEnt('Zqxcsmany');
	const md = await mkDay('Zqxcsmany came.');
	await link(md, MANY);
	const manyIds = [];
	for (let i = 0; i < 31; i++) manyIds.push(await mkEnt(`Zqxcsmany P${String(i).padStart(2, '0')}`));
	v = await view(admin, MANY);
	check('31 automatic matches are all listed, with the limit', v.view?.candidates?.length === 31 && v.maxCandidates === 30);
	r = await startSort(admin, MANY, {});
	check('…and Sort is refused, saying to leave some out', r.type === 'failure' && /at most 30/.test(r.error), r.error);
	v = await view(admin, MANY, `?without=${manyIds[0]}`);
	check('an automatic match can be taken off the list, and is listed as taken off', v.view?.candidates?.length === 30 && v.view.excluded?.[0]?.id === manyIds[0]);
	v = await view(admin, MANY, `?without=${manyIds[0]}&with=${SETH}`);
	check('an added person over the limit is shown, not silently dropped', v.view?.candidates?.length === 31 && v.view.candidates.some((c) => c.id === SETH));
	r = await startSort(admin, MANY, { without: manyIds[0] });
	const manyRun = r.data.started?.runId;
	const manySnap = manyRun ? (await q(`SELECT candidates FROM entity_sort_runs WHERE id = $1`, [manyRun])).rows[0].candidates.map((c) => Number(c.id)) : [];
	check('…with one taken off, Sort works and leaves that person out', manySnap.length === 30 && !manySnap.includes(manyIds[0]), JSON.stringify([r.error, manySnap.length]));
	if (manyRun) await act(admin, `/admin/entities/${MANY}/sort`, 'abandon', { runId: manyRun });

	// ── Sort can't start on a name being made an alias (CODEX9 code review #5) ──
	const RACE = await mkEnt('Zqxcsrace');
	const RACEK = await mkEnt('Zqxcsrace Keeper');
	const rcd = await mkDay('Zqxcsrace Keeper came.');
	await link(rcd, RACE);
	const held = await owner.connect();
	await held.query('BEGIN');
	await held.query('SELECT pg_advisory_xact_lock(81010, 0)');
	await held.query('UPDATE entities SET alias_of_entity_id = $1 WHERE id = $2', [RACEK, RACE]);
	const racing = startSort(admin, RACE, {});
	await sleep(1500);
	await held.query('COMMIT');
	held.release();
	r = await racing;
	check('Sort waits for an alias in progress, then refuses: no run on the alias', r.type === 'failure' && /spelling of/.test(r.error) &&
		(await q(`SELECT count(*)::int n FROM entity_sort_runs WHERE entity_id = $1`, [RACE])).rows[0].n === 0, JSON.stringify([r.type, r.error]));

	// ── A person the admin ruled out for a day isn't proposed for it (CODEX9 code review #7) ──
	const RULE = await mkEnt('Zqxcsrule');
	const BAKER = await mkEnt('Zqxcsrule Zqxcsbaker');
	const ru = await mkDay('Zqxcsrule Zqxcsbaker came.');
	await link(ru, RULE);
	await q(`INSERT INTO day_entity_blocks (day_id, entity_id, blocked_by, reason) VALUES ($1, $2, $3, 'moved')`, [ru, BAKER, adminId]);
	const rur = (await startSort(admin, RULE, {})).data.started.runId;
	await sortAll(admin, RULE, rur);
	const rp = (await proposals(rur))[0];
	check("Claude naming a ruled-out person → can't tell, saying so", rp?.kind === 'unsure' && /isn't about/.test(rp?.reason ?? ''), JSON.stringify(rp));

	// ── Snippets find the name as a whole word (CODEX9 code review #9) ──
	const DAN = await mkEnt('Zqxcsdan');
	const dd = await mkDay(`Zqxcsdana called early. ${'Busy day at the shop. '.repeat(12)}Zqxcsdan and Carol visited.`);
	await link(dd, DAN);
	const dm = (await mentions(admin, DAN)).body.mentions?.[0];
	check('the list shows "Zqxcsdan" at "Zqxcsdan and Carol", not inside "Zqxcsdana"', /^ and Carol/.test(dm?.snippet?.after ?? ''), JSON.stringify(dm?.snippet));


	// ── Renaming a spelling of the sorted name retires its sorts (CODEX9 round 2 #1) ──
	const AL = await mkEnt('Zqxcsal');
	const ALS = await mkEnt('Zqxcsally');
	await q(`UPDATE entities SET alias_of_entity_id = $1 WHERE id = $2`, [AL, ALS]);
	await mkEnt('Zqxcsal Zqxcsmoss');
	const ald = [];
	for (let i = 0; i < 26; i++) ald.push(await mkDay(i === 0 ? 'FHE on Goliath.' : `Zqxcsally came (${i}).`));
	for (const d of ald) await link(d, ALS);
	let alr = (await startSort(admin, AL, {})).data.started.runId;
	await step(admin, AL, alr);
	await act(admin, E, 'rename', { id: ALS, displayName: 'Zqxcsally Renamed' });
	st = await step(admin, AL, alr);
	check('a spelling renamed between batches: the sort of its main name stops', st.body.state === 'gone' && (await runRow(alr)).status === 'abandoned', JSON.stringify(st.body));
	alr = (await startSort(admin, AL, {})).data.started.runId;
	await sortAll(admin, AL, alr);
	check('fixture: "not a person" proposed for a day linked through the spelling', (await proposals(alr)).find((x) => x.d === ald[0])?.kind === 'not_person');
	await act(admin, E, 'rename', { id: ALS, displayName: 'Zqxcsally Again' });
	r = await act(admin, `/admin/entities/${AL}/sort`, 'accept', { runId: alr, kind: 'not_person', dayId: [ald[0]] });
	check('a spelling renamed after sorting: the old proposal can\'t be accepted', r.type === 'failure' && (await runRow(alr)).status === 'replaced' && (await linked(ald[0], ALS)), r.error);

	// ── A candidate renamed after Start isn't offered under the new name (CODEX9 round 2 #2) ──
	const CN = await mkEnt('Zqxcscn');
	const FIRST = await mkEnt('Zqxcscn Zqxcsfirst');
	const cnd = await mkDay('Zqxcscn Zqxcsfirst and Zqxcssecond came.');
	await link(cnd, CN);
	const cnr = (await startSort(admin, CN, {})).data.started.runId;
	await act(admin, E, 'rename', { id: FIRST, displayName: 'Zqxcscn Zqxcssecond' });
	await sortAll(admin, CN, cnr);
	const cnp = (await proposals(cnr))[0];
	check('a candidate renamed after Start: Claude isn\'t offered them, so no proposal names them', cnp?.kind === 'unsure' && cnp.p === null, JSON.stringify(cnp));
	v = await view(admin, CN);
	const snapC = v.view?.ready?.candidates?.find((c) => c.id === FIRST);
	check('…and the page says so', snapC?.name === 'Zqxcscn Zqxcsfirst' && /renamed “Zqxcscn Zqxcssecond”/.test(snapC?.changed ?? ''), JSON.stringify(snapC));

	// ── Lists of people are refused, not cut short (CODEX9 round 2 #4) ──
	r = await act(admin, `/admin/entities/${CN}/sort`, 'start', { with: 'x1' });
	check('a bad id in the list is refused', r.type === 'failure' && r.error === 'Invalid request', JSON.stringify([r.type, r.error]));
	r = await act(admin, `/admin/entities/${CN}/sort`, 'start', { with: Array.from({ length: 1001 }, (_, i) => i + 1).join(',') });
	check('a list over 1000 is refused, not cut short', r.type === 'failure' && r.error === 'Invalid request', JSON.stringify([r.type, r.error]));
	const longUrl = await fetch(`${BASE}/admin/entities/${CN}/sort/__data.json?with=${Array.from({ length: 1001 }, (_, i) => i + 1).join(',')}`, { headers: { cookie: admin } });
	const lj = await longUrl.json().catch(() => ({}));
	check('…in the address too', (lj.nodes ?? []).some((n) => n?.type === 'error' && n.status === 400) || lj.type === 'error', JSON.stringify(lj).slice(0, 200));


	// ── Another tab finishes the last part between this tab's reads (CODEX9 round 4) ──
	// Not deterministic over HTTP, so run the interleaving many times: three
	// tabs poll as fast as they can while a slow last batch is answered.
	const bad = [];
	for (let round = 0; round < 8; round++) {
		const RF = await mkEnt(`Zqxcsfin${round}`);
		await mkEnt(`Zqxcsfin${round} Zqxcsend`);
		const fd = await mkDay(`Zqxcsfin${round} Zqxcsend zqxslow.`);
		await link(fd, RF);
		const fr = (await startSort(admin, RF, {})).data.started.runId;
		let done = false;
		const ok = (x) => x.status === 200 && ['working', 'waiting', 'ready'].includes(x.body.state);
		// The slow request's own answer is checked too: a poller finishing the run mustn't hide its error.
		// One deadline for the whole round, on every request in it: a stalled
		// request (even mid-body) fails the round instead of hanging the suite.
		const signal = AbortSignal.timeout(30000);
		const owner = step(admin, RF, fr, signal).then((x) => {
			done = true;
			if (!ok(x)) bad.push({ round, who: 'owner', status: x.status, body: x.body });
		});
		await sleep(300);
		const poll = async () => {
			while (true) {
				if (signal.aborted) {
					bad.push({ round, who: 'poller', timedOut: true });
					return;
				}
				const x = await step(admin, RF, fr, signal);
				if (!ok(x)) bad.push({ round, who: 'poller', status: x.status, body: x.body });
				if (x.body.state === 'ready' || x.status !== 200 || (done && x.body.state !== 'waiting')) return;
			}
		};
		await Promise.all([poll(), poll(), poll(), owner]);
		if ((await runRow(fr)).status !== 'ready') bad.push({ round, run: await runRow(fr) });
	}
	check('tabs polling while another finishes the last part only ever see working, waiting or ready', bad.length === 0, JSON.stringify(bad.slice(0, 3)));


	// ── Re-ask with a changed list: carried proposals are labelled as such (CODEX9 round 8) ──
	const RX = await mkEnt('Zqxcsrx');
	const RXA = await mkEnt('Zqxcsrx Zqxcsalpha');
	const RXB = await mkEnt('Zqxcsrx Zqxcsbeta');
	const rxa = await mkDay('Zqxcsrx Zqxcsalpha came.');
	const rxb = await mkDay('Zqxcsrx Zqxcsbeta came.');
	await link(rxa, RX);
	await link(rxb, RX);
	const rx1 = (await startSort(admin, RX, {})).data.started.runId;
	await sortAll(admin, RX, rx1);
	await q(`UPDATE calendar_days SET corrected_text = corrected_text || ' (edited)' WHERE id = $1`, [rxb]);
	r = await reaskSort(admin, RX, { runId: rx1, dayId: [rxb], without: RXA });
	const rx2 = r.data.started?.runId;
	await sortAll(admin, RX, rx2);
	v = await view(admin, RX, `?without=${RXA}`);
	const rg = v.view?.ready;
	const gA = rg?.groups?.find((g) => g.targetId === RXA);
	const gB = rg?.groups?.find((g) => g.targetId === RXB);
	check('fixture: the re-ask chose from Beta only, and Alpha\'s older proposal was carried', rg?.id === rx2 && !rg.candidates.some((c) => c.id === RXA) && gA?.days?.[0]?.dayId === rxa, JSON.stringify(rg?.groups?.map((g) => [g.targetName, g.days.length])));
	check('the view says this run re-asked 1 day, so the heading doesn\'t claim all came from its list', rg?.reasked === 1);
	check('the carried proposal is marked as from an earlier sort; the re-asked one isn\'t', gA?.days?.[0]?.carried === true && gB?.days?.[0]?.carried === false, JSON.stringify([gA?.days?.[0], gB?.days?.[0]]));
	// Then the carried day changes: it moves to Skipped, and keeps its label there (CODEX9 round 9).
	await q(`UPDATE calendar_days SET corrected_text = corrected_text || ' (edited)' WHERE id = $1`, [rxa]);
	const html = await (await fetch(`${BASE}/admin/entities/${RX}/sort?without=${RXA}`, { headers: { cookie: admin } })).text();
	const skipLi = (html.match(/<li[^>]*>(?:(?!<\/li>)[\s\S])*Left out:(?:(?!<\/li>)[\s\S])*<\/li>/g) ?? []).find((li) => li.includes(`/correct/day/`) && li.includes('Zqxcsalpha'));
	check('a carried day that becomes skipped is still marked "earlier sort" on the page', !!skipLi && skipLi.includes('earlier sort'), (skipLi ?? html.slice(0, 200)).slice(0, 300));


	// ── A name made a spelling of the sorted one after Claude read its day (CODEX9 round 10) ──
	const DV = await mkEnt('Zqxcsdv');
	await mkEnt('Zqxcsdv Zqxcsxu');
	const DVY = await mkEnt('Zqxcsdavey');
	const dvd = await mkDay('Read Zqxcsdv and Goliath with Zqxcsdavey.');
	await link(dvd, DV);
	await link(dvd, DVY, 'human');
	const dvr = (await startSort(admin, DV, {})).data.started.runId;
	await sortAll(admin, DV, dvr);
	check('fixture: "not a person" proposed for the day', (await proposals(dvr))[0]?.kind === 'not_person');
	r = await act(admin, E, 'setAlias', { id: DVY, targetId: DV });
	check('fixture: Zqxcsdavey is now a spelling of Zqxcsdv', r.type === 'success', r.error);
	r = await act(admin, `/admin/entities/${DV}/sort`, 'accept', { runId: dvr, kind: 'not_person', dayId: [dvd] });
	check('the old proposal leaves the day alone, saying the names linked to it changed', r.type === 'success' && /Removed 0 days/.test(r.data.done) && /names linked to it, changed/.test(r.data.skipped?.[0]?.why ?? ''), JSON.stringify(r.data));
	const dvl = await links(dvd);
	check('…both links survive, the human one too', dvl.some((l) => l.e === DV) && dvl.some((l) => l.e === DVY && l.source === 'human') &&
		(await q(`SELECT 1 FROM day_entity_blocks WHERE day_id = $1`, [dvd])).rowCount === 0, JSON.stringify(dvl));


	// ── Removed and put back by hand after Claude read it (CODEX9 round 11) ──
	const PB = await mkEnt('Zqxcspb');
	await mkEnt('Zqxcspb Zqxcsyu');
	const pbd = await mkDay('FHE on Zqxcspb and Goliath.');
	await link(pbd, PB, 'human');
	const pbr = (await startSort(admin, PB, {})).data.started.runId;
	await sortAll(admin, PB, pbr);
	check('fixture: "not a person" proposed for the day', (await proposals(pbr))[0]?.kind === 'not_person');
	r = await act(admin, E, 'removeDays', { dayId: pbd, fromId: PB });
	const pbAt = (await q(`SELECT blocked_at::text AS at FROM day_entity_blocks WHERE day_id = $1 AND entity_id = $2`, [pbd, PB])).rows[0]?.at;
	r = await act(admin, E, 'putBack', { dayId: pbd, entityId: PB, blockedAt: pbAt });
	check('fixture: removed, then put back by hand', r.type === 'success' && (await linked(pbd, PB)), r.error);
	r = await act(admin, `/admin/entities/${PB}/sort`, 'accept', { runId: pbr, kind: 'not_person', dayId: [pbd] });
	check('the old proposal then changes nothing: the day is left out', r.type === 'success' && /Removed 0 days/.test(r.data.done) && r.data.skipped?.length === 1, JSON.stringify(r.data));
	check('…the put-back link stays, by hand, with no block', (await links(pbd)).some((l) => l.e === PB && l.source === 'human') &&
		(await q(`SELECT 1 FROM day_entity_blocks WHERE day_id = $1 AND entity_id = $2`, [pbd, PB])).rowCount === 0);


	// ── Sort covers only what the page showed (CODEX9 final pass #1) ──
	const SH = await mkEnt('Zqxcssh');
	await mkEnt('Zqxcssh Zqxcsone');
	const shd = await mkDay('Zqxcssh Zqxcsone came.');
	await link(shd, SH);
	const shown0 = (await view(admin, SH)).view.shown;
	const extraDay = await mkDay('Zqxcssh later.');
	await link(extraDay, SH);
	r = await act(admin, `/admin/entities/${SH}/sort`, 'start', { candFp: shown0.candidates, daysFp: shown0.days });
	check('a day added since the page loaded: Sort refused, nothing started', r.type === 'failure' && /days of "Zqxcssh" changed/.test(r.error) &&
		(await q(`SELECT count(*)::int n FROM entity_sort_runs WHERE entity_id = $1`, [SH])).rows[0].n === 0, r.error);
	const shown1 = (await view(admin, SH)).view.shown;
	await mkEnt('Zqxcssh Zqxcstwo');
	r = await act(admin, `/admin/entities/${SH}/sort`, 'start', { candFp: shown1.candidates, daysFp: shown1.days });
	check('a person added since the page loaded: Sort refused', r.type === 'failure' && /people Claude would choose from changed/.test(r.error), r.error);
	r = await act(admin, `/admin/entities/${SH}/sort`, 'start', {});
	check('Sort without what the page showed is refused', r.type === 'failure' && r.error === 'Invalid request');
	r = await startSort(admin, SH, {});
	const shRun = r.data.started?.runId;
	check('with what the page shows now, Sort works', !!shRun && (await q(`SELECT cardinality(day_ids) n FROM entity_sort_batches WHERE run_id = $1`, [shRun])).rows[0]?.n === 2, JSON.stringify(r));
	await sortAll(admin, SH, shRun);
	await q(`UPDATE calendar_days SET corrected_text = corrected_text || ' (edited)' WHERE id = $1`, [shd]);
	const shown2 = (await view(admin, SH)).view.shown;
	await mkEnt('Zqxcssh Zqxcsthree');
	r = await act(admin, `/admin/entities/${SH}/sort`, 'reask', { runId: shRun, dayId: [shd], candFp: shown2.candidates });
	check('Re-ask is refused too when the people changed since the page loaded', r.type === 'failure' && /people Claude would choose from changed/.test(r.error), r.error);


	// ── Sort with a sort already under way: only the same scope resumes (CODEX9 final pass, round 2) ──
	const PZ = await mkEnt('Zqxcspz');
	const PZC = await mkEnt('Zqxcspz Zqxcsoak');
	await mkEnt('Zqxcspz Zqxcselm');
	for (let i = 0; i < 25; i++) await link(await mkDay(`Zqxcspz came (${i}).`), PZ);
	const pzOld = (await view(admin, PZ)).view.shown; // tab B: 25 days
	await link(await mkDay('Zqxcspz came (25).'), PZ);
	const pzNew = (await view(admin, PZ)).view.shown; // tab A: 26 days
	const pzA = await act(admin, `/admin/entities/${PZ}/sort`, 'start', { candFp: pzNew.candidates, daysFp: pzNew.days });
	const pzRun = pzA.data.started?.runId;
	check('fixture: tab A started a 26-day sort and left it paused', !!pzRun && pzA.data.started.resumed === false);
	r = await act(admin, `/admin/entities/${PZ}/sort`, 'start', { candFp: pzOld.candidates, daysFp: pzOld.days });
	check("tab B's older 25-day Sort doesn't take over A's run", r.type === 'failure' && /already under way/.test(r.error) && !r.data.started, r.error);
	const pzOther = (await view(admin, PZ, `?without=${PZC}`)).view.shown;
	r = await act(admin, `/admin/entities/${PZ}/sort`, 'start', { candFp: pzOther.candidates, daysFp: pzNew.days });
	check('…nor does a Sort with different people', r.type === 'failure' && /already under way/.test(r.error), r.error);
	check('…and neither moved the run on', (await q(`SELECT count(*)::int n FROM entity_sort_batches WHERE run_id = $1 AND status <> 'pending'`, [pzRun])).rows[0].n === 0);
	r = await act(admin, `/admin/entities/${PZ}/sort`, 'start', { candFp: pzNew.candidates, daysFp: pzNew.days });
	check('the same scope (a double click, a second tab) resumes the run', r.data.started?.runId === pzRun && r.data.started.resumed === true, JSON.stringify(r.data));
	await act(admin, `/admin/entities/${PZ}/sort`, 'abandon', { runId: pzRun });

	// ── Merges: notes and sorts follow ──
	const NA = await mkEnt('Zqxcsnote Alpha');
	const NB = await mkEnt('Zqxcsnote Beta');
	const NC = await mkEnt('Zqxcsnote Gamma');
	await act(admin, E, 'setNote', { id: NB, note: 'Beta note', shown: '' });
	r = await act(admin, E, 'setAlias', { id: NB, targetId: NA });
	check('setAlias moves a lone note to the main name', r.type === 'success' && (await noteOf(NA)).n === 'Beta note' && (await noteOf(NB)).has === false, JSON.stringify([r.type, r.error, await noteOf(NA)]));
	await act(admin, E, 'setNote', { id: NC, note: 'Gamma note', shown: '' });
	r = await act(admin, E, 'mergeInto', { sourceId: NC, targetId: NA });
	check('a merge with two notes joins them', r.type === 'success' && (await noteOf(NA)).n === 'Beta note / Zqxcsnote Gamma: Gamma note', JSON.stringify([r.type, r.error, await noteOf(NA)]));

	const SURV = await mkEnt('Zqxcsdavid Survivor');
	const run4 = (await startSort(admin, DAVID, {})).data.started.runId;
	r = await act(admin, E, 'mergeInto', { sourceId: DAVID, targetId: SURV });
	check('fixture: the sorted name merged into another', r.type === 'success', r.error);
	check('…its building sort is abandoned and its ready one replaced', (await runRow(run4)).status === 'abandoned' && (await runRow(run2)).status === 'replaced');
	st = await step(admin, DAVID, run4);
	check('…a step on it does nothing', st.body.state === 'gone');
	r = await act(admin, S, 'accept', { runId: run2, kind: 'person', targetId: SETH, dayId: [fill[1]] });
	check('…accepting from it says to sort the survivor', r.type === 'failure' && /spelling of "Zqxcsdavid Survivor"/.test(r.error), r.error);

	// ── Find duplicates cards: the note and the sort button on each name ──
	// Not hidden inside "Entries for …" (Gaylon, 2026-12-05: the page "looks
	// precisely the same as before").
	const CARD = await mkEnt('Zqxcskaleidoscope');
	const CARDSM = await mkEnt('Zqxcskaleidoscope Zqxcssmith');
	for (let i = 0; i < 21; i++) await link(await mkDay(`Zqxcskaleidoscope came by (${i}).`), CARD);
	await link(await mkDay('Zqxcskaleidoscope Zqxcssmith wrote.'), CARDSM);
	let main = await cardOf(admin, CARD);
	check('card: the crowded name has "Sort these 21 days with Claude" on it', sortButton(main, CARD) === 'Sort these 21 days with Claude', `${sortButton(main, CARD)} | ${main.slice(0, 300)}`);
	check("card: a name with 1 day has no sort button", sortButton(main, CARDSM) === null);
	check('card: each name offers "Who is this? Add a note"', occurrences(main, 'Who is this? Add a note') === 2, `${occurrences(main, 'Who is this? Add a note')}: ${[...main.matchAll(/class="cand-name[^"]*">([^<]*)</g)].map((m) => m[1]).join(', ')}`);
	r = await act(admin, '/admin/entities', 'setNote', { id: CARDSM, note: 'Zqxcskaleidoscope\'s neighbor; wife Ann', shown: '' });
	check('card: a note saved…', r.type === 'success', JSON.stringify(r));
	main = await cardOf(admin, CARD);
	check('…shows on its name, with Edit note', /Who is this:/.test(main) && main.includes('neighbor; wife Ann') && main.includes('>Edit note<') && occurrences(main, 'Who is this? Add a note') === 1);
	const cr = (await startSort(admin, CARD, { with: CARDSM })).data.started?.runId;
	main = await cardOf(admin, CARD);
	check('card: a sort under way says Continue sorting', sortButton(main, CARD) === 'Continue sorting Zqxcskaleidoscope with Claude', String(sortButton(main, CARD)));
	await sortAll(admin, CARD, cr);
	main = await cardOf(admin, CARD);
	check("card: a finished sort says Review Claude's proposals", sortButton(main, CARD) === "Review Claude's proposals for Zqxcskaleidoscope", String(sortButton(main, CARD)));
}

/** The server-rendered Find duplicates card whose main name is `id`. */
async function cardOf(cookie, id) {
	const res = await fetch(`${BASE}/admin/entities/cleanup?type=person`, { headers: { cookie }, redirect: 'manual' });
	const html = await res.text();
	const at = html.indexOf(`aria-labelledby="g-${id}"`);
	if (at < 0) return '';
	const end = html.indexOf('<section', at);
	return html.slice(at, end < 0 ? undefined : end);
}
const htmlText = (t) => t.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim();
/** The text of the card's sort button for name `id`, or null. */
function sortButton(html, id) {
	const m = html.match(new RegExp(`href="/admin/entities/${id}/sort"[^>]*>([^<]*)<`));
	return m ? htmlText(m[1]) : null;
}
const occurrences = (html, text) => html.split(text).length - 1;

const SUITE_LOCK = [81098, 3];
const suiteLock = await owner.connect();
let gotLock = false;
for (let waited = 0; !gotLock; waited += 2) {
	gotLock = (await suiteLock.query('SELECT pg_try_advisory_lock($1, $2) AS ok', SUITE_LOCK)).rows[0].ok;
	if (gotLock) break;
	if (waited === 0) console.log('Another run of this suite is going; waiting for it to finish…');
	if (waited >= 900) {
		console.error('refusing: another run of this suite has held the lock for 15 minutes');
		suiteLock.release();
		await owner.end();
		process.exit(1);
	}
	await sleep(2000);
}

try {
	await startServer();
	await main();
} catch (e) {
	console.error('ERROR', e);
	fail++;
} finally {
	await cleanup().catch((e) => {
		console.error('cleanup failed', e);
		fail++;
	});
	stopServer();
	await suiteLock.query('SELECT pg_advisory_unlock($1, $2)', SUITE_LOCK).catch(() => {});
	suiteLock.release();
	await owner.end();
	console.log(`\n${pass}/${pass + fail} passed`);
	if (fail) process.exitCode = 1;
}
