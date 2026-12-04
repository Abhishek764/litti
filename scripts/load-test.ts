/**
 * Scenario load test for a running Litti server (team mode, SSO identity header).
 *
 *   journey  N virtual agent+reviewer pairs, each with a unique diff and reviewer:
 *            gate (deny + review link) → open review page → read ≥ minimum time → submit the
 *            right answer → gate again (allow, once) → gate again (deny). Every response is
 *            checked for correctness, not just its status code. Ends with a chain verify.
 *   gate     W workers send unique gate requests for D seconds: throughput and latency.
 *
 * The answer oracle reads the server's SQLite file (WAL, read-only use), like a reviewer who
 * read the diff. Run against a throwaway server, never your real ~/.litti.
 *
 *   tsx scripts/load-test.ts journey --base http://127.0.0.1:39471 --db <file> --users 50
 *   tsx scripts/load-test.ts gate --base http://127.0.0.1:39471 --workers 32 --seconds 10
 */
import { randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
const mode = argv[0];
const opt = (name: string, def: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : def; };
const BASE = opt('base', 'http://127.0.0.1:39471');
const KEY = process.env.LITTI_API_KEY ?? '';
const ID_HEADER = (process.env.LITTI_IDENTITY_HEADER ?? 'x-forwarded-email').toLowerCase();
const RUN = randomUUID().slice(0, 8);

const lat: Record<string, number[]> = {};
const errors: Record<string, number> = {};
const fail = (kind: string) => { errors[kind] = (errors[kind] ?? 0) + 1; };

async function call(name: string, path: string, init: RequestInit = {}): Promise<{ status: number; body: any; text: string }> {
  const t0 = performance.now();
  const res = await fetch(BASE + path, init);
  const text = await res.text();
  (lat[name] ??= []).push(performance.now() - t0);
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, body, text };
}

const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : NaN; };
const report = (extra: Record<string, unknown>) => {
  const rows = Object.fromEntries(Object.entries(lat).map(([k, xs]) => [k, { n: xs.length, p50: +pct(xs, 50).toFixed(1), p95: +pct(xs, 95).toFixed(1), p99: +pct(xs, 99).toFixed(1), max: +Math.max(...xs).toFixed(1) }]));
  console.log(JSON.stringify({ mode, run: RUN, ...extra, latencyMs: rows, errors }, null, 2));
};

/** A unique, Tier 1 sized change: one non-sensitive file, a few lines. */
function uniqueDiff(i: number): { diff: string; file: string } {
  const file = `src/feature_${RUN}_${i}.ts`;
  const diff = [
    `diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, '@@ -1,3 +1,4 @@',
    ` export const name${i} = 'feature';`, `-export const limit${i} = ${i};`, `+export const limit${i} = ${i + 1000};`,
    `+export function total_${RUN}_${i}(a: number) { return a * ${i + 7}; }`, ' export default name;',
  ].join('\n');
  return { diff, file };
}

const gateBody = (i: number) => {
  const { diff, file } = uniqueDiff(i);
  return JSON.stringify({ agent: `agent-${RUN}-${i}`, action: 'edit', command: `git commit -m "change ${i}"`, description: `git commit -m "change ${i}"`, diff, repo: `repo-${RUN}`, touchedPaths: [file], reversible: true });
};
const jsonHeaders = { 'content-type': 'application/json', 'x-litti-key': KEY };
const unesc = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

async function journey(i: number, answerFor: (id: string) => string): Promise<boolean> {
  const body = gateBody(i);
  const reviewer = `reviewer-${RUN}-${i}@example.com`;
  const g1 = await call('gate:new', '/api/gate', { method: 'POST', headers: jsonHeaders, body });
  if (g1.status !== 200 || g1.body?.decision !== 'deny' || !g1.body?.id || g1.body?.tier !== 1) { fail(`gate:new ${g1.status} ${g1.body?.decision} tier=${g1.body?.tier}`); return false; }
  const id = g1.body.id as string;

  const page = await call('review:page', `/approve/${id}`, { headers: { [ID_HEADER]: reviewer } });
  const stamp = /id="viewStamp" value="([^"]*)"/.exec(page.text)?.[1];
  if (page.status !== 200 || !stamp || !page.text.includes(id.slice(0, 8))) { fail(`review:page ${page.status} stamp=${Boolean(stamp)}`); return false; }
  const opened = Date.now();

  await new Promise(r => setTimeout(r, 10_400)); // Tier 1 minimum reading time is 10 s, measured by the server
  const sub = await call('review:submit', `/approve/${id}/submit`, {
    method: 'POST', headers: { 'content-type': 'application/json', [ID_HEADER]: reviewer },
    body: JSON.stringify({ quizAnswer: answerFor(id), timeSpentMs: Date.now() - opened, scrolledToBottom: true, viewStamp: unesc(stamp) }),
  });
  if (sub.status !== 200 || sub.body?.ok !== true) { fail(`review:submit ${sub.status} ${String(sub.body?.message).slice(0, 60)}`); return false; }

  const g2 = await call('gate:approved', '/api/gate', { method: 'POST', headers: jsonHeaders, body });
  if (g2.body?.decision !== 'allow' || g2.body?.id !== id) { fail(`gate:approved ${g2.status} ${g2.body?.decision}`); return false; }
  const g3 = await call('gate:replay', '/api/gate', { method: 'POST', headers: jsonHeaders, body });
  if (g3.body?.decision !== 'deny' || g3.body?.id === id) { fail(`gate:replay ${g3.status} ${g3.body?.decision} sameId=${g3.body?.id === id}`); return false; }
  return true;
}

if (mode === 'journey') {
  const users = Number(opt('users', '20'));
  const { initDb, getPending } = await import('../src/chain/db.js');
  const { sampleAnswer } = await import('../src/agents/challenges.js');
  initDb(opt('db', ''));
  const answerFor = (id: string) => { const p = getPending(id); if (!p) throw new Error(`oracle: ${id} not in db`); return sampleAnswer(p); };
  const before = (await call('chain:verify', '/api/chain/verify', { headers: { 'x-litti-key': KEY } })).body.length;
  const t0 = performance.now();
  const results = await Promise.all(Array.from({ length: users }, (_, i) => journey(i, answerFor).catch(e => { fail(`exception ${(e as Error).message.slice(0, 60)}`); return false; })));
  const wallS = (performance.now() - t0) / 1000;
  const chain = (await call('chain:verify', '/api/chain/verify', { headers: { 'x-litti-key': KEY } })).body as { valid: boolean }[];
  const ok = results.filter(Boolean).length;
  report({ users, correct: ok, correctRate: +(ok / users).toFixed(4), wallS: +wallS.toFixed(1), receiptsAdded: chain.length - before, chainValid: chain.every(l => l.valid) });
} else if (mode === 'gate') {
  const workers = Number(opt('workers', '16'));
  const until = performance.now() + Number(opt('seconds', '10')) * 1000;
  let n = 0, ok = 0;
  const worker = async (w: number) => {
    while (performance.now() < until) {
      const i = w * 1_000_000 + n++;
      const r = await call('gate:new', '/api/gate', { method: 'POST', headers: jsonHeaders, body: gateBody(i) }).catch(() => null);
      if (r?.status === 200 && r.body?.decision === 'deny' && r.body?.tier === 1) ok++; else fail(`gate ${r?.status ?? 'network'}`);
    }
  };
  const t0 = performance.now();
  await Promise.all(Array.from({ length: workers }, (_, w) => worker(w)));
  const s = (performance.now() - t0) / 1000;
  report({ workers, requests: n, correct: ok, reqPerSec: +(n / s).toFixed(1) });
} else {
  console.error('usage: tsx scripts/load-test.ts journey|gate [--base URL] [--db FILE] [--users N] [--workers W] [--seconds S]');
  process.exit(2);
}
