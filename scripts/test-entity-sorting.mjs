#!/usr/bin/env node
// Sorting a crowded name, Parts 1 and 2 (td-7e04c0,
// docs/2026-12-04-entity-sorting-plan.md): the clue filter, bulk move,
// a new name on the spot, "Not a person" and Put back, plus the fixes to
// /admin/entities made alongside.
//
// Runs against a dev server on the isolated test stack:
//   MADONNAHIST_LLM_STUB=1 npx vite dev --host 127.0.0.1 --port 5177 --strictPort --mode test
// and spawns the real enrichment worker (stubbed) for re-extraction.
//
// Self-provisions an admin, a viewer, fixture days in 1915 and entities whose
// slugs start with "zqxsrt", and removes them in a finally block.
//
// Usage: node scripts/test-entity-sorting.mjs [baseUrl]   (or: npm run test:entity-sorting)

import argon2 from 'argon2';
import pg from 'pg';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import * as devalue from 'devalue';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

for (const line of readFileSync(path.join(REPO_ROOT, '.env.test'), 'utf8').split('\n')) {
	const t = line.trim();
	if (!t || t.startsWith('#') || !t.includes('=')) continue;
	const k = t.slice(0, t.indexOf('=')).trim();
	if (process.env[k] === undefined) process.env[k] = t.slice(t.indexOf('=') + 1).trim();
}
const BASE = process.argv[2] ?? 'http://127.0.0.1:5177';
// Exactly the repo's isolated test stack (CLAUDE.md, docs/local-test-environment.md),
// not merely something that looks like one (CODEX9 td-c6e871 #4).
const stackProblems = [
	process.env.MADONNAHIST_ENV !== 'test' && 'MADONNAHIST_ENV is not test',
	!['127.0.0.1', 'localhost'].includes(process.env.PGHOST ?? '') && 'PGHOST is not local',
	process.env.PGPORT !== '15434' && 'PGPORT is not 15434',
	process.env.PGDATABASE !== 'madonnahist_test' && 'PGDATABASE is not madonnahist_test',
	process.env.MADONNAHIST_OBJECT_STORE !== 'local' && 'MADONNAHIST_OBJECT_STORE is not local',
	!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(BASE) && 'the server URL is not local'
].filter(Boolean);
if (stackProblems.length > 0) {
	console.error(`refusing: not the isolated test stack (${stackProblems.join('; ')})`);
	process.exit(1);
}
const COOKIE = 'madonnahist_session';
const PASS = 'SrtTest!2026';
const ADMIN = '_srt_admin';
const VIEWER = '_srt_viewer';
const SESSION = '_srt_test';
const YEAR = 1915;
const LOCK_DAY = 81011;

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
/** POST a form action; returns {status, type, data} from the action JSON. */
async function act(cookie, route, action, fields) {
	const body = new URLSearchParams();
	for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) body.append(k, String(x));
	const res = await fetch(`${BASE}${route}?/${action}`, {
		method: 'POST',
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
		data = j.data ? JSON.parse(j.data) : null;
	} catch {
		/* devalue */
	}
	// devalue: [ {key: idx...}, values... ] — pull "error"/"done" strings out simply.
	const flat = Array.isArray(data) ? data : [];
	const str = flat.filter((x) => typeof x === 'string');
	return { status: res.status, type: j.type, text: str.join(' | '), raw: text };
}
/** Current evidence fingerprints of (mainId, each id), as the page would have them. */
async function fingerprints(cookie, mainId, ids) {
	const res = await fetch(`${BASE}/admin/entities/cleanup/check?mainId=${mainId}&candidateIds=${ids.join(',')}`, { headers: { cookie } });
	return (await res.json().catch(() => ({}))).fingerprints ?? {};
}
/**
 * A cleanup-page action. A mergeGroup without a mainId is sent the way the
 * page sends it: the kept name as the main name, with the current
 * fingerprint of every other name. Pass mainId to control it exactly.
 */
async function cleanupAct(cookie, action, fields) {
	if (action === 'mergeGroup' && !('mainId' in fields)) {
		const others = [fields.id].flat().map(Number).filter((x) => x !== Number(fields.keepId));
		const fps = await fingerprints(cookie, fields.keepId, others);
		fields = { ...fields, mainId: fields.keepId, ...Object.fromEntries(Object.entries(fps).map(([k, v]) => [`fp:${k}`, v])) };
		for (const x of others) if (!(String(x) in fps)) fields[`fp:${x}`] = '0'.repeat(32); // not canonical: let the server say why
	}
	return act(cookie, '/admin/entities/cleanup', action, fields);
}
async function checkApi(cookie, mainId, candidateIds, fingerprints) {
	const res = await fetch(`${BASE}/admin/entities/cleanup/check`, {
		method: 'POST',
		headers: { cookie, Origin: BASE, 'Content-Type': 'application/json' },
		body: JSON.stringify({ mainId, candidateIds, ...(fingerprints ? { fingerprints } : {}) })
	});
	return { status: res.status, body: await res.json().catch(() => ({})) };
}
async function mentions(cookie, id, qs = '') {
	const res = await fetch(`${BASE}/admin/entities/${id}/mentions${qs}`, { headers: { cookie } });
	return { status: res.status, body: await res.json().catch(() => ({})) };
}

/** A page's load data, as the browser gets it (SvelteKit __data.json). */
async function pageData(cookie, route) {
	const res = await fetch(`${BASE}${route}/__data.json`, { headers: { cookie } });
	const j = await res.json();
	return (j.nodes ?? []).filter((n) => n?.type === 'data').map((n) => devalue.unflatten(n.data));
}

// ── Fixtures ──
let adminId;
let viewerId;
const day = {}; // date → id
// Every fixture day, whichever page it landed on: mkDay reuses a month page
// that already exists, which cleanup-by-page would miss (CODEX9 re-review
// #6). Fixture text or note always contains "Zqxsrt", so a rerun after a
// crash finds them too.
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
async function mkDay(date, text, note = null) {
	const [y, m] = date.split('-').map(Number);
	let page = (await q(`SELECT id FROM calendar_pages WHERE year = $1 AND month = $2`, [y, m])).rows[0];
	if (!page) {
		page = (
			await q(`INSERT INTO calendar_pages (year, month, page_image_path, capture_session) VALUES ($1, $2, 'fixtures/dup/p.jpg', $3) RETURNING id`, [y, m, SESSION])
		).rows[0];
	}
	const id = (
		await q(
			`INSERT INTO calendar_days (page_id, entry_date, corrected_text, day_narrative, correction_status) VALUES ($1, $2, $3, $4, 'accepted') RETURNING id`,
			[page.id, date, text, note]
		)
	).rows[0].id;
	day[date] = id;
	fixtureDayIds.push(Number(id));
	return id;
}
async function mkEnt(name, type = 'person', id = null) {
	const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
	if (id) return Number((await q(`INSERT INTO entities (id, slug, display_name, entity_type) VALUES ($1, $2, $3, $4) RETURNING id`, [id, slug, name, type])).rows[0].id);
	return Number((await q(`INSERT INTO entities (slug, display_name, entity_type) VALUES ($1, $2, $3) RETURNING id`, [slug, name, type])).rows[0].id);
}
const link = (dayId, entityId, source = 'ai', conf = 0.8) =>
	q(`INSERT INTO day_entities (day_id, entity_id, source, confidence_score) VALUES ($1, $2, $3, $4)`, [dayId, entityId, source, source === 'ai' ? conf : null]);
const ent = async (id) => (await q(`SELECT id, display_name, alias_of_entity_id FROM entities WHERE id = $1`, [id])).rows[0];
const links = async (dayId) =>
	(await q(`SELECT entity_id::int AS e, source, confidence_score AS c FROM day_entities WHERE day_id = $1 ORDER BY entity_id`, [dayId])).rows;
const audits = async (action, entityId) =>
	Number((await q(`SELECT count(*)::int n FROM audit_log WHERE action = $1 AND entity_id = $2 AND user_id = $3`, [action, entityId, adminId])).rows[0].n);

async function dropBarrier() {
	await q(`DROP TRIGGER IF EXISTS zqxsrt_barrier ON day_entities`);
	await q(`DROP FUNCTION IF EXISTS zqxsrt_barrier()`);
}

async function cleanup() {
	await dropBarrier();
	const ids = (await q(`SELECT id FROM users WHERE username = ANY($1)`, [[ADMIN, VIEWER]])).rows.map((r) => r.id);
	const ours = `SELECT id FROM calendar_days
	               WHERE id = ANY($1::int[])
	                  OR (entry_date BETWEEN '${YEAR}-01-01' AND '${YEAR}-12-31'
	                      AND (corrected_text ILIKE '%zqxsrt%' OR day_narrative ILIKE '%zqxsrt%'))`;
	await q(`DELETE FROM job_runs WHERE (payload->>'day_id')::int IN (${ours})`, [fixtureDayIds]);
	await q(`DELETE FROM calendar_days WHERE id IN (${ours})`, [fixtureDayIds]);
	await q(`DELETE FROM job_runs WHERE (payload->>'day_id')::int IN (SELECT d.id FROM calendar_days d JOIN calendar_pages p ON p.id = d.page_id WHERE p.capture_session = $1)`, [SESSION]);
	await q(`DELETE FROM calendar_days WHERE page_id IN (SELECT id FROM calendar_pages WHERE capture_session = $1)`, [SESSION]);
	await q(`DELETE FROM calendar_pages WHERE capture_session = $1`, [SESSION]);
	await q(`DELETE FROM day_entity_blocks WHERE entity_id IN (SELECT id FROM entities WHERE slug LIKE 'zqxsrt%')`);
	await q(`UPDATE entities SET alias_of_entity_id = NULL WHERE slug LIKE 'zqxsrt%'`);
	await q(`DELETE FROM entities WHERE slug LIKE 'zqxsrt%'`);
	if (ids.length) {
		await q(`DELETE FROM day_corrections WHERE editor_user_id = ANY($1)`, [ids]);
		await q(`DELETE FROM sessions WHERE user_id = ANY($1)`, [ids]);
		await q(`DELETE FROM audit_log WHERE user_id = ANY($1)`, [ids]);
		await q(`DELETE FROM users WHERE id = ANY($1)`, [ids]);
	}
}

/**
 * Accept a fixture day again (which enqueues its extraction job) and return
 * that job's id. Only this fixture day's jobs are touched: other local work
 * on the test stack keeps its queue (CODEX9 #4).
 */
async function enqueueFixture(dayId, text = null) {
	await q(`DELETE FROM job_runs WHERE job_type = 'entity_extract' AND (payload->>'day_id')::int = $1 AND status IN ('pending', 'in_progress')`, [dayId]);
	await q(
		`INSERT INTO day_corrections (day_id, corrected_text, status_after, editor_user_id)
		 VALUES ($1, COALESCE($3, (SELECT coalesce(corrected_text, 'x') FROM calendar_days WHERE id = $1)), 'accepted', $2)`,
		[dayId, adminId, text]
	);
	const job = await q(
		`SELECT id FROM job_runs WHERE job_type = 'entity_extract' AND (payload->>'day_id')::int = $1 AND status = 'pending' ORDER BY id DESC LIMIT 1`,
		[dayId]
	);
	if (!job.rows[0]) throw new Error(`no extraction job was queued for fixture day ${dayId}`);
	return Number(job.rows[0].id);
}

/** Accept the day again and run the stubbed worker on exactly that day's job. */
async function reextract(dayId, entities) {
	const jobId = await enqueueFixture(dayId);
	const r = spawnSync('npx', ['tsx', 'backend/workers/enrichment-worker.ts', `--job-ids=${jobId}`], {
		cwd: REPO_ROOT,
		encoding: 'utf8',
		env: { ...process.env, MADONNAHIST_LLM_STUB: '1', MADONNAHIST_LLM_STUB_JSON: JSON.stringify({ entities, tags: [] }) }
	});
	if (r.status !== 0) throw new Error(`worker failed: ${r.stderr}`);
	return jobId;
}
const P = (name, confidence = 0.9) => ({ type: 'person', name, confidence });

const blocks = async (dayId) =>
	(await q(`SELECT entity_id::int AS e, reason, blocked_at::text AS at FROM day_entity_blocks WHERE day_id = $1 ORDER BY entity_id`, [dayId])).rows;
const entBySlug = async (slug) => (await q(`SELECT id::int AS id, display_name, alias_of_entity_id FROM entities WHERE entity_type = 'person' AND slug = $1`, [slug])).rows;
const anyAudits = async (action) => Number((await q(`SELECT count(*)::int n FROM audit_log WHERE action = $1 AND user_id = $2`, [action, adminId])).rows[0].n);
const isFailure = (r) => r.type === 'failure' || r.status >= 400;
const ids = (body) => (body.mentions ?? []).map((m) => m.dayId).sort((a, b) => a - b);
const sorted = (a) => [...a].sort((x, y) => x - y);
async function removedOf(cookie, id) {
	const res = await fetch(`${BASE}/admin/entities/${id}/removed`, { headers: { cookie } });
	return { status: res.status, body: await res.json().catch(() => ({})) };
}
const E = '/admin/entities';

async function main() {
	await cleanup();
	adminId = await mkUser(ADMIN, 'admin');
	viewerId = await mkUser(VIEWER, 'viewer');
	const admin = await login(ADMIN);
	const viewer = await login(VIEWER);
	let r;

	// ── Fixtures: one crowded name ──
	const DAVID = await mkEnt('Zqxsrtdavid');
	const c1 = await mkDay('1915-01-01', 'Went to Zqxsrtdavid & Carol for chicken.');
	const c2 = await mkDay('1915-01-02', 'Zqxsrtdavid&Carol came over.');
	const c3 = await mkDay('1915-01-03', 'Pizza at Zqxsrtdavid &\nCarol tonight.');
	const n1 = await mkDay('1915-01-04', 'Zqxsrtdavid came for dinner.', 'With Carol and the kids.');
	const s1 = await mkDay('1915-01-05', "Dana's boys Seth, Daniel and Zqxsrtdavid spend night.");
	const dn = await mkDay('1915-01-06', 'Danny and Zqxsrtdavid fished.');
	const d1 = await mkDay('1915-01-07', 'Dan and Zqxsrtdavid went hunting.');
	const rr = await mkDay('1915-01-08', 'Zqxsrtdavid (R) visit.');
	const go = await mkDay('1915-01-09', 'FHE on Zqxsrtdavid and Goliath.');
	for (const d of [c1, c2, c3, n1, s1, dn, d1, rr, go]) await link(d, DAVID);

	// ── Access ──
	r = await act(viewer, E, 'moveDays', { dayId: c1, fromId: DAVID, newName: 'Zqxsrt Viewer' });
	check('viewer can\'t bulk move', r.status >= 300 || r.type === 'error' || r.type === 'redirect', `${r.status} ${r.type}`);
	r = await act(viewer, E, 'removeDays', { dayId: c1, fromId: DAVID });
	check('viewer can\'t remove', r.status >= 300 || r.type === 'error' || r.type === 'redirect', `${r.status} ${r.type}`);
	r = await act(viewer, E, 'putBack', { dayId: c1, entityId: DAVID, blockedAt: '2026-01-01 00:00:00+00' });
	check('viewer can\'t put back', r.status >= 300 || r.type === 'error' || r.type === 'redirect', `${r.status} ${r.type}`);
	const vr = await removedOf(viewer, DAVID);
	check('viewer can\'t read removed days', vr.status === 403 || vr.status >= 300, String(vr.status));
	const vm = await mentions(viewer, DAVID, '?clue=Carol');
	check('viewer can\'t filter mentions', vm.status === 403 || vm.status >= 300, String(vm.status));
	check('nothing changed for the viewer', (await links(c1)).some((l) => l.e === DAVID) && (await entBySlug('zqxsrt-viewer')).length === 0);

	// ── Clue filter ──
	let m = await mentions(admin, DAVID, '?clue=Carol&limit=100');
	check('clue "Carol": text, no-space, line-break and note-only days, with a total', m.body.total === 4 && ids(m.body).join() === sorted([c1, c2, c3, n1]).join(), JSON.stringify([m.body.total, ids(m.body)]));
	const noteDay = (m.body.mentions ?? []).find((x) => x.dayId === n1);
	check('a clue only in the note gets its own snippet, labelled', noteDay?.clueSnippet?.where === 'note' && /carol/i.test(noteDay?.clueSnippet?.match ?? ''), JSON.stringify(noteDay?.clueSnippet));
	const inline = (m.body.mentions ?? []).find((x) => x.dayId === c1);
	check('a clue inside the name\'s snippet gets no second snippet', inline && inline.clueSnippet === null);
	m = await mentions(admin, DAVID, '?clue=%26%20Carol&limit=100');
	check('clue "& Carol" matches "& Carol", "&Carol" and "&\\nCarol", not the note', ids(m.body).join() === sorted([c1, c2, c3]).join(), JSON.stringify(ids(m.body)));
	m = await mentions(admin, DAVID, '?clue=Dan&limit=100');
	check('clue "Dan" is a whole word: not "Dana\'s", "Danny" or "Daniel"', ids(m.body).join() === String(d1), JSON.stringify(ids(m.body)));
	m = await mentions(admin, DAVID, '?clue=(R)&limit=100');
	check('regex characters in a clue are literal', ids(m.body).join() === String(rr), JSON.stringify(ids(m.body)));
	m = await mentions(admin, DAVID, '?clue=carol&limit=1');
	check('a page of a clue list still reports the full total', m.body.total === 4 && m.body.mentions.length === 1 && m.body.next !== null);
	m = await mentions(admin, DAVID, `?clue=${'x'.repeat(41)}`);
	check('a clue over 40 characters is refused', m.status === 400, String(m.status));
	m = await mentions(admin, DAVID, '?clue=Nobodyhere');
	check('a clue nothing matches: total 0', m.body.total === 0 && m.body.mentions.length === 0);
	m = await mentions(admin, DAVID);
	check('without a clue: no total, all days', m.body.total === null && m.body.mentions.length === 9);

	// ── Bulk move to a new name ──
	const movesBefore = await audits('entity_move_day', DAVID);
	r = await act(admin, E, 'moveDays', { dayId: [c1, c2, c3, n1], fromId: DAVID, clue: 'Carol', newName: 'Zqxsrt David Carol' });
	const DC = (await entBySlug('zqxsrt-david-carol'))[0]?.id;
	check('bulk move to a new name succeeds and says so', r.type === 'success' && r.text.includes('Moved 4 days') && DC !== undefined, r.text || r.raw.slice(0, 200));
	let ok = true;
	for (const d of [c1, c2, c3, n1]) {
		const l = await links(d);
		const b = await blocks(d);
		ok &&= !l.some((x) => x.e === DAVID) && l.some((x) => x.e === DC && x.source === 'human') && b.some((x) => x.e === DAVID && x.reason === 'moved');
	}
	check('…each day: old link gone, human link to the new name, a "moved" block', ok);
	check('…one move audit per day, one create audit', (await audits('entity_move_day', DAVID)) === movesBefore + 4 && (await audits('entity_create', DC)) === 1);
	check('…the other days are untouched', (await links(s1)).some((l) => l.e === DAVID) && (await links(go)).some((l) => l.e === DAVID));

	// Exactly the posted ids.
	const SONS = await mkEnt('Zqxsrt David Dana Son');
	r = await act(admin, E, 'moveDays', { dayId: [s1], fromId: DAVID, clue: 'Seth', toId: SONS });
	check('bulk moves exactly the posted days', r.type === 'success' && (await links(s1)).some((l) => l.e === SONS) && (await links(d1)).some((l) => l.e === DAVID), r.text);

	// Stale: a day no longer on the name refuses everything, and makes no new name.
	r = await act(admin, E, 'moveDays', { dayId: [c1, d1], fromId: DAVID, newName: 'Zqxsrt Orphan' });
	check('a stale day refuses the whole bulk move (409)', isFailure(r) && /no longer mention/.test(r.text), `${r.status} ${r.text}`);
	check('…nothing moved and no new name left behind', (await links(d1)).some((l) => l.e === DAVID) && (await entBySlug('zqxsrt-orphan')).length === 0);

	// Clue lost: the day's text changed since the list was shown.
	const k1 = await mkDay('1915-02-01', 'Zqxsrtdavid & Kim came.');
	const k2 = await mkDay('1915-02-02', 'Zqxsrtdavid & Kim left.');
	await link(k1, DAVID);
	await link(k2, DAVID);
	await q(`UPDATE calendar_days SET corrected_text = 'Zqxsrtdavid & Pat left.' WHERE id = $1`, [k2]);
	r = await act(admin, E, 'moveDays', { dayId: [k1, k2], fromId: DAVID, clue: 'Kim', toId: SONS });
	check('a day that no longer matches the clue refuses the bulk move', isFailure(r) && /no longer mention "Kim"/.test(r.text) && (await links(k1)).some((l) => l.e === DAVID), `${r.status} ${r.text}`);

	// A correction saved while the move waits for the day's row: the move sees it.
	await q(`UPDATE calendar_days SET corrected_text = 'Zqxsrtdavid & Kim left.' WHERE id = $1`, [k2]);
	const holder = await owner.connect();
	await holder.query('BEGIN');
	await holder.query(`UPDATE calendar_days SET corrected_text = 'Zqxsrtdavid & Lee left.' WHERE id = $1`, [k2]);
	let settled = false;
	const pending = act(admin, E, 'moveDays', { dayId: [k1, k2], fromId: DAVID, clue: 'Kim', toId: SONS }).then((o) => {
		settled = true;
		return o;
	});
	await sleep(800);
	check('a bulk move waits for a day row being saved', !settled);
	await holder.query('COMMIT');
	holder.release();
	r = await pending;
	check('…then sees the new text and refuses', isFailure(r) && /no longer mention "Kim"/.test(r.text), `${r.status} ${r.text}`);

	// Destination blocks: bulk leaves the day out; one day by hand overrides.
	const bd = await mkDay('1915-02-03', 'Zqxsrtdavid & Kim again.');
	await link(bd, DAVID);
	await q(`INSERT INTO day_entity_blocks (day_id, entity_id, blocked_by, reason) VALUES ($1, $2, $3, 'moved')`, [bd, SONS, adminId]);
	await q(`UPDATE calendar_days SET corrected_text = 'Zqxsrtdavid & Kim left.' WHERE id = $1`, [k2]);
	r = await act(admin, E, 'moveDays', { dayId: [k1, bd], fromId: DAVID, clue: 'Kim', toId: SONS });
	check('bulk: a day the destination blocks is left out and reported', r.type === 'success' && r.text.includes('Moved 1 day') && r.text.includes('1915-02-03') && (await links(bd)).some((l) => l.e === DAVID), r.text);
	check('…the other day moved', (await links(k1)).some((l) => l.e === SONS));
	r = await act(admin, E, 'moveDay', { dayId: bd, fromId: DAVID, toId: SONS });
	check('one day by hand overrides the destination block (move back works)', r.type === 'success' && (await links(bd)).some((l) => l.e === SONS) && !(await blocks(bd)).some((b) => b.e === SONS), r.text);

	// Already linked to the destination: only loses the old name.
	const al = await mkDay('1915-02-04', 'Zqxsrtdavid & Kim and Dana.');
	await link(al, DAVID);
	await link(al, SONS);
	r = await act(admin, E, 'moveDays', { dayId: [al, k2], fromId: DAVID, clue: 'Kim', toId: SONS });
	check('a day already linked to the destination is reported, and ends human', r.type === 'success' && /already linked/.test(r.text) && (await links(al)).some((l) => l.e === SONS && l.source === 'human') && !(await links(al)).some((l) => l.e === DAVID), r.text);

	// New name refusals.
	const x1 = await mkDay('1915-02-05', 'Zqxsrtdavid sang.');
	await link(x1, DAVID);
	r = await act(admin, E, 'moveDays', { dayId: [x1], fromId: DAVID, newName: 'zqxsrt   david carol' });
	check('a new name that already exists is refused and names it', isFailure(r) && /"Zqxsrt David Carol" already exists/.test(r.text) && (await links(x1)).some((l) => l.e === DAVID), r.text);
	const ALIAS = await mkEnt('Zqxsrt Davey');
	await q(`UPDATE entities SET alias_of_entity_id = $1 WHERE id = $2`, [DC, ALIAS]);
	r = await act(admin, E, 'moveDays', { dayId: [x1], fromId: DAVID, newName: 'Zqxsrt Davey' });
	check('a new name that is an alias points to its main name', isFailure(r) && /spelling of "Zqxsrt David Carol"/.test(r.text), r.text);
	r = await act(admin, E, 'moveDays', { dayId: [x1], fromId: DAVID, newName: '!!!' });
	check('a new name with no letters or digits is refused', isFailure(r) && (await links(x1)).some((l) => l.e === DAVID), r.text);
	r = await act(admin, E, 'moveDays', { dayId: [x1], fromId: DAVID, newName: 'Zqxsrt ' + 'x'.repeat(100) });
	check('a new name over 100 characters is refused', isFailure(r), r.text);

	// Other refusals.
	r = await act(admin, E, 'moveDays', { dayId: Array.from({ length: 501 }, (_, i) => i + 1), fromId: DAVID, toId: SONS });
	check('more than 500 days is refused', r.type === 'failure' && /Invalid move/.test(r.text), `${r.type} ${r.text}`);
	const PLACE = await mkEnt('Zqxsrtplace', 'place');
	r = await act(admin, E, 'moveDays', { dayId: [x1], fromId: DAVID, toId: PLACE });
	check('a move to a different kind of name is refused', isFailure(r), r.text);
	r = await act(admin, E, 'moveDays', { dayId: [x1], fromId: ALIAS, toId: SONS });
	check('a bulk move from an alias is refused (acts on whole families only)', isFailure(r), r.text);

	// Two tabs create the same new name at once: one wins, no orphan.
	const t1 = await mkDay('1915-02-06', 'Zqxsrtdavid & Sam.');
	const t2 = await mkDay('1915-02-07', 'Zqxsrtdavid & Sam again.');
	await link(t1, DAVID);
	await link(t2, DAVID);
	const [ra, rb] = await Promise.all([
		act(admin, E, 'moveDays', { dayId: [t1], fromId: DAVID, newName: 'Zqxsrt Sam David' }),
		act(admin, E, 'moveDays', { dayId: [t2], fromId: DAVID, newName: 'Zqxsrt Sam David' })
	]);
	const made = await entBySlug('zqxsrt-sam-david');
	check('two tabs creating one new name: one succeeds, one is told it exists', [ra, rb].filter((o) => o.type === 'success').length === 1 && [ra, rb].filter(isFailure).length === 1 && made.length === 1, `${ra.type} ${rb.type} ${made.length}`);

	// ── CODEX9 code review ──
	// #1: "Move all 1" is a bulk move: it must not erase an earlier removal at the destination.
	const ov = await mkDay('1915-06-01', 'Zqxsrtdavid & Max fishing.');
	await link(ov, DAVID);
	await q(`INSERT INTO day_entity_blocks (day_id, entity_id, blocked_by, reason) VALUES ($1, $2, $3, 'removed')`, [ov, SONS, adminId]);
	r = await act(admin, E, 'moveDays', { dayId: [ov], fromId: DAVID, clue: 'Max', toId: SONS });
	check('#1 "Move all 1" leaves a destination-blocked day alone and keeps the removal', r.type === 'success' && r.text.includes('Moved 0 days') && (await links(ov)).some((l) => l.e === DAVID) && (await blocks(ov)).some((b) => b.e === SONS && b.reason === 'removed'), r.text);
	r = await act(admin, E, 'moveDay', { dayId: ov, fromId: DAVID, toId: SONS });
	check('#1 …while the same day moved by hand overrides it', r.type === 'success' && (await links(ov)).some((l) => l.e === SONS) && !(await blocks(ov)).some((b) => b.e === SONS), r.text);
	// #2: a renamed name keeps its old slug; Create must not make a second one with the same name.
	const RN = await mkEnt('Zqxsrtrenamee');
	const rnDay = await mkDay('1915-06-02', 'Zqxsrtrenamee spoke.');
	await link(rnDay, RN);
	await act(admin, E, 'rename', { id: RN, displayName: 'Zqxsrt Renamed Person' });
	r = await act(admin, E, 'moveDay', { dayId: rnDay, fromId: RN, newName: 'zqxsrt  renamed person' });
	check('#2 Create with the (renamed) source\'s own name is refused', isFailure(r) && /already exists/.test(r.text) && (await q(`SELECT count(*)::int n FROM entities WHERE lower(display_name) = 'zqxsrt renamed person'`)).rows[0].n === 1, r.text);
	// #3: a single move or removal from a filtered list rechecks the clue.
	const cc3 = await mkDay('1915-06-03', 'Zqxsrtdavid & Carol again.');
	await link(cc3, DAVID);
	await q(`UPDATE calendar_days SET corrected_text = 'Zqxsrtdavid & Jean again.' WHERE id = $1`, [cc3]);
	r = await act(admin, E, 'moveDay', { dayId: cc3, fromId: DAVID, toId: SONS, clue: 'Carol' });
	check('#3 one day moved from a "Carol" list after Carol was corrected away: refused', isFailure(r) && /no longer mention "Carol"/.test(r.text) && (await links(cc3)).some((l) => l.e === DAVID), r.text);
	r = await act(admin, E, 'removeDays', { dayId: cc3, fromId: DAVID, clue: 'Carol' });
	check('#3 …and one day removed from it: refused', isFailure(r) && (await links(cc3)).some((l) => l.e === DAVID), r.text);

	// ── Not a person ──
	r = await act(admin, E, 'removeDays', { dayId: go, fromId: DAVID });
	check('"Not a person" removes the link and says so', r.type === 'success' && r.text.includes('Removed 1 day') && !(await links(go)).some((l) => l.e === DAVID), r.text);
	check('…leaves a "removed" block and an audit row', (await blocks(go)).some((b) => b.e === DAVID && b.reason === 'removed') && (await audits('entity_remove_day', DAVID)) === 1);
	// The stub also names a second, unblocked person: proof the extraction
	// really ran, not just that the link was already gone (CODEX9 code review #8).
	const job = await reextract(go, [P('Zqxsrtdavid'), P('Zqxsrtgoliathwitness')]);
	const jr = (await q(`SELECT status, last_error FROM job_runs WHERE id = $1`, [job])).rows[0];
	const witness = (await entBySlug('zqxsrtgoliathwitness'))[0]?.id;
	check('…and stays removed when the day is read again (extraction ran: job done, other name linked)', jr?.status === 'done' && !jr.last_error && !!witness && (await links(go)).some((l) => l.e === witness) && !(await links(go)).some((l) => l.e === DAVID), JSON.stringify([jr, witness, await links(go)]));
	let rm = await removedOf(admin, DAVID);
	let entry = (rm.body.removed ?? []).find((x) => x.dayId === go);
	check('the day is listed under Removed days, with an exact (microsecond) time', !!entry && /\.\d{4,6}[+-]/.test(entry.blockedAt), JSON.stringify(entry));
	r = await act(admin, E, 'putBack', { dayId: go, entityId: DAVID, blockedAt: entry.blockedAt });
	check('Put back works with the time the page showed', r.type === 'success' && (await links(go)).some((l) => l.e === DAVID && l.source === 'human') && !(await blocks(go)).some((b) => b.e === DAVID), r.text);
	check('…audited', (await audits('entity_restore_day', DAVID)) === 1);
	r = await act(admin, E, 'putBack', { dayId: go, entityId: DAVID, blockedAt: entry.blockedAt });
	check('Put back twice: the second changes nothing (409)', isFailure(r) && (await links(go)).filter((l) => l.e === DAVID).length === 1, r.text);
	// remove → restore → remove again; the first removal's time is stale.
	r = await act(admin, E, 'removeDays', { dayId: go, fromId: DAVID });
	r = await act(admin, E, 'putBack', { dayId: go, entityId: DAVID, blockedAt: entry.blockedAt });
	check('an old tab\'s Put back after a new removal changes nothing', isFailure(r) && !(await links(go)).some((l) => l.e === DAVID) && (await blocks(go)).some((b) => b.e === DAVID && b.reason === 'removed'), r.text);
	// remove → restore → move; an old Put back can't undo the move.
	rm = await removedOf(admin, DAVID);
	entry = rm.body.removed.find((x) => x.dayId === go);
	await act(admin, E, 'putBack', { dayId: go, entityId: DAVID, blockedAt: entry.blockedAt });
	await act(admin, E, 'moveDay', { dayId: go, fromId: DAVID, toId: SONS });
	r = await act(admin, E, 'putBack', { dayId: go, entityId: DAVID, blockedAt: entry.blockedAt });
	check('an old tab\'s Put back after a move changes nothing', isFailure(r) && (await links(go)).some((l) => l.e === SONS) && !(await links(go)).some((l) => l.e === DAVID), r.text);
	check('moved days are not listed under Removed days', !(await removedOf(admin, DAVID)).body.removed.some((x) => x.dayId === go));

	// Removing a day that already has a "moved" block records the removal.
	const mb = await mkDay('1915-03-01', 'Zqxsrtdavid odd day.');
	await link(mb, DAVID);
	await q(`INSERT INTO day_entity_blocks (day_id, entity_id, blocked_by, blocked_at, reason) VALUES ($1, $2, NULL, '2001-01-01', 'moved')`, [mb, DAVID]);
	await act(admin, E, 'removeDays', { dayId: mb, fromId: DAVID });
	const mbb = (await blocks(mb)).find((b) => b.e === DAVID);
	check('removing over a "moved" block makes it "removed", now, by this admin', mbb?.reason === 'removed' && !mbb.at.startsWith('2001'), JSON.stringify(mbb));

	// Bulk removal with a clue.
	const g1 = await mkDay('1915-03-02', 'Zqxsrtdavid and Goliath story.');
	const g2 = await mkDay('1915-03-03', 'Read Zqxsrtdavid and Goliath.');
	await link(g1, DAVID);
	await link(g2, DAVID);
	r = await act(admin, E, 'removeDays', { dayId: [g1, g2], fromId: DAVID, clue: 'Goliath' });
	check('remove all shown with a clue', r.type === 'success' && r.text.includes('Removed 2 days') && !(await links(g1)).some((l) => l.e === DAVID) && !(await links(g2)).some((l) => l.e === DAVID), r.text);

	// ── Removals survive merges and aliases ──
	const A = await mkEnt('Zqxsrtann');
	const B = await mkEnt('Zqxsrtanne');
	const ma = await mkDay('1915-04-01', 'Zqxsrtann not a person here.');
	const mb2 = await mkDay('1915-04-02', 'Zqxsrtann mixed day.');
	await link(ma, A);
	await link(mb2, A);
	await act(admin, E, 'removeDays', { dayId: ma, fromId: A });
	await act(admin, E, 'removeDays', { dayId: mb2, fromId: A });
	const aTime = (await blocks(ma)).find((b) => b.e === A).at;
	await q(`INSERT INTO day_entity_blocks (day_id, entity_id, reason) VALUES ($1, $2, 'moved')`, [mb2, B]); // B has a "moved" block on the same day
	r = await act(admin, E, 'mergeInto', { sourceId: A, targetId: B });
	check('merge succeeds', r.type === 'success', r.text || r.raw.slice(0, 200));
	const mbB = (await blocks(ma)).find((b) => b.e === B);
	check('a removal follows a merge with its reason and exact time', mbB?.reason === 'removed' && mbB.at === aTime, JSON.stringify(await blocks(ma)));
	check('"removed" beats "moved" when both families blocked the day', (await blocks(mb2)).find((b) => b.e === B)?.reason === 'removed', JSON.stringify(await blocks(mb2)));
	rm = await removedOf(admin, B);
	entry = rm.body.removed.find((x) => x.dayId === ma);
	r = await act(admin, E, 'putBack', { dayId: ma, entityId: B, blockedAt: entry?.blockedAt ?? '' });
	check('…and Put back works on the survivor', r.type === 'success' && (await links(ma)).some((l) => l.e === B), r.text);
	// The reverse: the survivor's "removed" stays when the source only had "moved".
	const C = await mkEnt('Zqxsrtcal');
	const D = await mkEnt('Zqxsrtcalvin');
	const cd = await mkDay('1915-04-03', 'Zqxsrtcal day.');
	await link(cd, D);
	await act(admin, E, 'removeDays', { dayId: cd, fromId: D });
	await q(`INSERT INTO day_entity_blocks (day_id, entity_id, reason) VALUES ($1, $2, 'moved')`, [cd, C]);
	r = await act(admin, E, 'setAlias', { id: C, targetId: D });
	check('setAlias keeps the survivor\'s "removed" over the alias\'s "moved"', r.type === 'success' && (await blocks(cd)).find((b) => b.e === D)?.reason === 'removed' && !(await blocks(cd)).some((b) => b.e === C), JSON.stringify(await blocks(cd)));
	// setAlias carries a removal too.
	const F = await mkEnt('Zqxsrtfred');
	const G = await mkEnt('Zqxsrtfreddy');
	const fd = await mkDay('1915-04-04', 'Zqxsrtfreddy day.');
	await link(fd, G);
	await act(admin, E, 'removeDays', { dayId: fd, fromId: G });
	r = await act(admin, E, 'setAlias', { id: G, targetId: F });
	check('setAlias carries a removal to the main name', r.type === 'success' && (await blocks(fd)).find((b) => b.e === F)?.reason === 'removed', JSON.stringify(await blocks(fd)));

	// ── Last day removed: still reachable, not deletable ──
	const L = await mkEnt('Zqxsrtlastone');
	const ld = await mkDay('1915-05-01', 'Zqxsrtlastone only day.');
	await link(ld, L);
	await act(admin, E, 'removeDays', { dayId: ld, fromId: L });
	let data = (await pageData(admin, E)).find((n) => n?.entities);
	let row = data?.entities.find((e) => Number(e.id) === L);
	check('a name with its last day removed shows its removed count and no Delete', row?.mention_count === 0 && row?.removed_count === 1 && row?.is_unused === false, JSON.stringify(row));
	rm = await removedOf(admin, L);
	check('…its Removed days still load', rm.body.removed?.length === 1);
	r = await act(admin, E, 'delete', { id: L });
	check('…and Delete is refused', isFailure(r) && (await ent(L)) !== undefined, r.text);
	const U = await mkEnt('Zqxsrtunused');
	data = (await pageData(admin, E)).find((n) => n?.entities);
	check('a truly unused name offers Delete', data?.entities.find((e) => Number(e.id) === U)?.is_unused === true);

	// ── Alias lists name the family they act on ──
	m = await mentions(admin, ALIAS);
	check('an alias\'s list reports its main name as familyName', m.body.familyName === 'Zqxsrt David Carol' && m.body.displayName === 'Zqxsrt Davey', JSON.stringify([m.body.familyName, m.body.displayName]));
	const ar = await removedOf(admin, ALIAS);
	check('an alias has no Removed days of its own', ar.body.canonical === false && ar.body.removed.length === 0);

	// ── Rename (now under the graph lock) ──
	r = await act(admin, E, 'rename', { id: '', displayName: 'X' });
	check('rename with no id is refused (400), not "not found"', r.status === 400 || isFailure(r), `${r.status} ${r.text}`);
	r = await act(admin, E, 'rename', { id: U, displayName: '  Zqxsrt   Unused  Two ' });
	check('rename tidies spaces and is audited', r.type === 'success' && (await ent(U)).display_name === 'Zqxsrt Unused Two' && (await audits('entity_rename', U)) === 1, r.text);
	r = await act(admin, E, 'rename', { id: U, displayName: 'Zqxsrt Unused Two' });
	check('renaming to the same name writes no audit row', r.type === 'success' && (await audits('entity_rename', U)) === 1);

	// ── Page renders ──
	const page = await fetch(`${BASE}/admin/entities`, { headers: { cookie: admin } });
	const html = await page.text();
	check('Entities page renders, with absolute form actions', page.status === 200 && !/action="\?\//.test(html), String(page.status));
	const cl = await fetch(`${BASE}/admin/entities/cleanup?type=person`, { headers: { cookie: admin } });
	check('Find duplicates renders', cl.status === 200);
}

// One run at a time (shared fixture users and names).
const SUITE_LOCK = [81098, 2];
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
	await main();
} catch (e) {
	console.error('ERROR', e);
	fail++;
} finally {
	await cleanup().catch((e) => {
		console.error('cleanup failed', e);
		fail++;
	});
	await suiteLock.query('SELECT pg_advisory_unlock($1, $2)', SUITE_LOCK).catch(() => {});
	suiteLock.release();
	await owner.end();
	console.log(`\n${pass}/${pass + fail} passed`);
	if (fail) process.exitCode = 1;
}
