/** Database tests: lookups the gate runs on every agent command stay fast as history grows. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
process.env.SECRET_KEY = 'db-test-secret-'.repeat(4);
process.env.LITTI_ALLOW_SELF_ASSERTED = 'true';
import { initDb, closeDb, getDb, insertPending, insertReceipt, latestByDiffHash, recentReceiptsByApprover } from '../src/chain/db.js';
import { appendReceipt, computeChainHash } from '../src/chain/receipt.js';
import { verifyChain } from '../src/chain/verify.js';
import { buildActionCard } from '../src/agents/builder.js';
import { buildServer, registerPending, setNotifier } from '../src/approval/server.js';
import { issueViewStamp } from '../src/approval/identity.js';
import type { ActionSource, PendingAction } from '../src/types.js';

const dir = mkdtempSync(join(tmpdir(), 'litti-db-'));
let passed = 0;
async function step(name: string, fn: () => Promise<void> | void) { await fn(); passed++; console.log(`  ✓ ${name}`); }

const row = (diff: string, source: ActionSource, createdAt: string): PendingAction => {
  const diffHash = createHash('sha256').update(diff).digest('hex');
  return {
    id: randomUUID(), tier: 1, requiredApprovers: 1, currentApprovals: [], status: 'pending', createdAt, source,
    actionCard: { id: randomUUID(), agent: 'bot', action: 'edit', description: 'd', diff, diffHash, touchedPaths: ['a.ts'], reversible: true, rollbackPlan: '', createdAt } as PendingAction['actionCard'],
    quiz: { question: 'q', options: [], correctIndex: -1 }, quizAnswer: 'a',
  };
};

try {
  initDb(join(dir, 'big.db'));
  const now = Date.now();
  const filler = 'x'.repeat(2000);
  getDb().transaction(() => {
    for (let i = 0; i < 10_000; i++) insertPending(row(`+line ${i} ${filler}`, 'gate', new Date(now - 60_000 + i).toISOString()));
  })();
  const target = '+the change under review';
  const older = row(target, 'gate', new Date(now - 1000).toISOString());
  const newer = row(target, 'gate', new Date(now - 500).toISOString());
  const declared = row(target, 'api', new Date(now - 100).toISOString());
  for (const r of [older, newer, declared]) insertPending(r);

  await step('latestByDiffHash: newest row for that exact diff and source, never another source', () => {
    assert.equal(latestByDiffHash(newer.actionCard.diffHash, 'gate')?.id, newer.id);
    assert.equal(latestByDiffHash(newer.actionCard.diffHash, 'api')?.id, declared.id);
    assert.equal(latestByDiffHash('0'.repeat(64), 'gate'), null);
  });

  await step('latestByDiffHash: under 2 ms with 10k actions of 2 KB diffs (every gate call runs it)', () => {
    const t = performance.now();
    for (let i = 0; i < 50; i++) latestByDiffHash(createHash('sha256').update(`miss ${i}`).digest('hex'), 'gate');
    const avg = (performance.now() - t) / 50;
    assert.ok(avg < 2, `average lookup ${avg.toFixed(2)} ms`);
  });
  // 10k chained receipts, linked here in one pass (appendReceipt would look up the tail each time).
  getDb().transaction(() => {
    let previousHash = '0'.repeat(64);
    for (let i = 0; i < 10_000; i++) {
      const c = buildActionCard({ action: 'edit', description: 'd', diff: `+receipt ${i} ${filler}`, touchedPaths: ['a.ts'], reversible: true, rollbackPlan: '' });
      const base = { format: 2 as const, id: randomUUID(), previousHash, actionCard: c, tier: 1 as const, outcome: 'approved' as const, attentionScore: 90, timestamp: new Date().toISOString(),
        approvals: [{ actionId: c.id, approver: `reviewer${i % 50}`, quizAnswer: 'a', timeSpentMs: 12000, scrolledToBottom: true, timestamp: new Date().toISOString() }] };
      previousHash = computeChainHash(base);
      insertReceipt({ ...base, chainHash: previousHash });
    }
  })();

  await step('appending a receipt stays fast with 10k receipts of 2 KB diffs (under 20 ms)', () => {
    const t = performance.now();
    for (let i = 0; i < 5; i++) {
      const c = buildActionCard({ action: 'edit', description: 'd', diff: `+append ${i}`, touchedPaths: ['a.ts'], reversible: true, rollbackPlan: '' });
      appendReceipt({ actionCard: c, tier: 1, approvals: [], outcome: 'approved', attentionScore: 90 });
    }
    const avg = (performance.now() - t) / 5;
    assert.ok(avg < 20, `average append ${avg.toFixed(1)} ms`);
  });
  setNotifier(null);
  const app = buildServer();
  const wrong = async (approver: string) => {
    const c = buildActionCard({ agent: 'bot', action: 'edit', description: `change by ${approver}`, diff: `+const v = ${randomUUID().length};\n+${randomUUID()}`, touchedPaths: ['a.ts'], reversible: true, rollbackPlan: '' });
    const { id } = registerPending(c, 'http://t');
    const t = performance.now();
    const r = await app.inject({ method: 'POST', url: `/approve/${id}/submit`, payload: { approver, quizAnswer: 'definitely wrong', timeSpentMs: 40000, scrolledToBottom: true, viewStamp: issueViewStamp(id, Date.now() - 40000) } });
    return { ms: performance.now() - t, body: r.json() as { ok: boolean; message: string } };
  };

  await step('submitting a review stays fast with 10k receipts of 2 KB diffs (under 100 ms)', async () => {
    const times: number[] = [];
    for (let i = 0; i < 3; i++) times.push((await wrong(`fast${i}`)).ms);
    const avg = times.reduce((a, b) => a + b, 0) / times.length;
    assert.ok(avg < 100, `average submit ${avg.toFixed(0)} ms`);
  });

  await step('a third wrong answer in a row by the same reviewer is called out as serial', async () => {
    assert.doesNotMatch((await wrong('sam')).body.message, /in a row/);
    assert.doesNotMatch((await wrong('sam')).body.message, /in a row/);
    const third = await wrong('sam');
    assert.equal(third.body.ok, false);
    assert.match(third.body.message, /sam has rubber-stamped 3\+ in a row/);
    assert.doesNotMatch((await wrong('pat')).body.message, /in a row/, 'another reviewer starts clean');
    assert.ok(verifyChain().every(l => l.valid), 'seeded and appended receipts form one valid chain');
  });
  await app.close();
  closeDb();

  await step('a database from an older version is upgraded and its actions are still found', () => {
    const file = join(dir, 'old.db');
    const old = new Database(file);
    old.exec(`CREATE TABLE pending_actions (id TEXT PRIMARY KEY, action_card TEXT NOT NULL, tier INTEGER NOT NULL, required_approvers INTEGER NOT NULL,
      current_approvals TEXT NOT NULL DEFAULT '[]', quiz_question TEXT NOT NULL, quiz_options TEXT NOT NULL, quiz_answer TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, source TEXT)`);
    const r = row('+from an older version', 'gate', new Date().toISOString());
    old.prepare("INSERT INTO pending_actions VALUES (?, ?, 1, 1, '[]', 'q', '[]', 'a', 'pending', ?, 'gate')").run(r.id, JSON.stringify(r.actionCard), r.createdAt);
    // Two receipts by olga from before the reviewer index existed.
    old.exec(`CREATE TABLE receipts (id TEXT PRIMARY KEY, previous_hash TEXT NOT NULL, action_card TEXT NOT NULL, tier INTEGER NOT NULL, approvals TEXT NOT NULL,
      outcome TEXT NOT NULL, attention_score REAL NOT NULL, chain_hash TEXT NOT NULL, created_at TEXT NOT NULL, seq INTEGER)`);
    for (let i = 0; i < 2; i++) {
      old.prepare("INSERT INTO receipts VALUES (?, ?, ?, 1, ?, 'rubber-stamped', 10, 'h', ?, ?)")
        .run(`old-${i}`, 'p', JSON.stringify(r.actionCard), JSON.stringify([{ approver: 'olga', timeSpentMs: 1 }]), r.createdAt, i);
    }
    old.close();
    initDb(file);
    assert.equal(latestByDiffHash(r.actionCard.diffHash, 'gate')?.id, r.id);
    assert.deepEqual(recentReceiptsByApprover('olga').map(x => x.id), ['old-0', 'old-1'], 'older receipts still count toward a streak');
    closeDb();
  });

  console.log(`\ndb: ${passed} passed`);
} catch (err) {
  console.error(`\n❌ db: failed after ${passed}:`, err);
  process.exitCode = 1;
} finally {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
}
