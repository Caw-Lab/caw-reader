// SPDX-License-Identifier: MIT
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AbiCoder, concat, hexlify, keccak256, toBeHex, zeroPadValue } from 'ethers';
import { openDb } from '../src/db.mjs';
import { commitmentOf } from '../src/archive.mjs';
import { syncArchive, archiveSummary, rematchNotRead, verdictOf } from '../src/archive-index.mjs';
import { makeApi } from '../src/server.mjs';
import { packActions, encodeAction } from './helpers.mjs';

const h32 = (n) => zeroPadValue(toBeHex(n), 32);

// A submission built independently of src/archive.mjs (same rule as the contract)
function build({ id = 1, startCp = 3, cps = 2, entryHash = h32(777), base = 0 }) {
  const list = [];
  for (let i = 0; i < cps * 32; i++) {
    const k = base + i;
    list.push(i % 4 === 0
      ? { type: 0, senderId: 2 + (k % 3), cawonce: 1000 + k, text: 'post ' + k }
      : { type: 1, senderId: 9, receiverId: 2, receiverCawonce: 1000 + k - 1, cawonce: 1000 + k });
  }
  const packed = hexlify(packActions(list));
  const r = list.map((_, i) => h32(5000 + base + i));
  let h = entryHash;
  const cpHashes = [];
  list.forEach((a, i) => { h = keccak256(concat([h, r[i], keccak256(encodeAction(a))])); if ((i + 1) % 32 === 0) cpHashes.push(h); });
  const coder = AbiCoder.defaultAbiCoder();
  let layer = cpHashes.map((x, i) => keccak256(keccak256(coder.encode(['uint256', 'bytes32'], [startCp + i, x]))));
  while (layer.length > 1) {
    const next = [];
    for (let i = 0; i < layer.length; i += 2) {
      if (i + 1 === layer.length) next.push(layer[i]);
      else next.push(BigInt(layer[i]) < BigInt(layer[i + 1]) ? keccak256(concat([layer[i], layer[i + 1]])) : keccak256(concat([layer[i + 1], layer[i]])));
    }
    layer = next;
  }
  const merkleRoot = layer[0];
  const sub = { id, networkId: 1, merkleRoot, startCheckpointId: startCp, endCheckpointId: startCp + cps - 1, finalizedAt: 100, status: 0, dataCommitment: commitmentOf(packed, r, entryHash) };
  const hashes = new Map([[startCp - 1, entryHash], ...cpHashes.map((x, i) => [startCp + i, x])]);
  return { list, sub, call: { tx: '0x' + String(id).padStart(64, '0'), block: 10 + id, packed, r, merkleRoot, entryHash }, hashes, last: h };
}

// A fake archive chain holding the given submissions. Counts the calldata fetches.
function fakeSource(subs, { failCall = new Set() } = {}) {
  const byId = new Map(subs.map((s) => [s.sub.id, s]));
  const hashes = new Map(subs.flatMap((s) => [...s.hashes]));
  const src = {
    calls: 0,
    status: new Map(),
    async nextSubmissionId() { return subs.length + 1; },
    async submission(idNo) { const s = byId.get(idNo); return { ...s.sub, status: src.status.get(idNo) ?? s.sub.status }; },
    async submitCall(sub) { src.calls++; if (failCall.has(sub.id)) throw new Error('No response from RPC (https://arb.example/v2/SECRETKEY)'); return byId.get(sub.id).call; },
    async checkpointHash(net, cp) { return hashes.get(cp); },
  };
  return src;
}

function addActions(db, list, { status = 'accepted', change = null } = {}) {
  if (!db.prepare('SELECT 1 FROM batches WHERE id = 1').get()) {
    db.prepare("INSERT INTO batches (id, block_number, block_time, tx_hash, log_index, contract, kind, network_id, validator_id, action_count, batch_hash, resolved) VALUES (1, 1, 1, '0x1', 0, 'actions', 'sig', 1, 9, 1, '0x', 1)").run();
  }
  const ins = db.prepare(`INSERT INTO actions (seq, batch_id, idx, status, type, sender_id, receiver_id, receiver_cawonce, network_id, cawonce, recipients, amounts, text)
    VALUES (?,1,?,?,?,?,?,?,?,?,?,?,?)`);
  let seq = (db.prepare('SELECT MAX(seq) AS m FROM actions').get().m ?? 0) + 1;
  for (const x of list) {
    const a = change ? change(x) : x;
    ins.run(seq, seq, status, a.type ?? 0, a.senderId, a.receiverId ?? 0, a.receiverCawonce ?? 0, 1, a.cawonce, '[]', '[]', a.text ? new TextEncoder().encode(a.text) : new Uint8Array());
    seq++;
  }
}

test('A correct submission is stored with every action, and the receipt shows where the post is', async () => {
  const s = build({ startCp: 3, cps: 2 });
  const db = openDb(':memory:');
  addActions(db, s.list);
  const src = fakeSource([s]);
  const r = await syncArchive(db, src, { at: () => 50 });
  assert.deepEqual(r.stored, [{ id: 1, verdict: 'ok', actions: 64, matched: 64, differs: 0, notRead: 0, ambiguous: 0 }]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM archive_actions').get().n, 64);

  const api = makeApi(db, () => null);
  // action 36 is a post (36 % 4 == 0): checkpoint 3 + 1, index 4
  const post = s.list[36];
  const d = api('/api/posts/' + post.senderId + '/' + post.cawonce, new URLSearchParams());
  assert.equal(d.archive.length, 1);
  assert.deepEqual({ ...d.archive[0] }, {
    submissionId: 1, networkId: 1, position: 36, checkpoint: 4, indexInCheckpoint: 4, checkpointSize: 32,
    status: 0, statusName: 'PENDING', finalizedAt: 100, tx: s.call.tx, block: 11, match: 'equal', verdict: 'ok',
  });

  const st = api('/api/status', new URLSearchParams()).archive;
  assert.equal(st.submissions, 1); assert.equal(st.ok, 1); assert.equal(st.pending, 1);
  assert.equal(st.lastCheckpoint, 4); assert.equal(st.actions, 64); assert.equal(st.matched, 64);

  const list = api('/api/archive', new URLSearchParams());
  assert.equal(list.items[0].verdict, 'ok');
  assert.equal(list.items[0].checks.length, 7);
});

test('A second pass reads only the status of PENDING submissions, not the calldata again', async () => {
  const s = build({});
  const db = openDb(':memory:');
  addActions(db, s.list);
  const src = fakeSource([s]);
  await syncArchive(db, src);
  assert.equal(src.calls, 1);
  src.status.set(1, 1);
  const r = await syncArchive(db, src);
  assert.equal(src.calls, 1);
  assert.equal(r.statusChanged, 1);
  assert.equal(archiveSummary(db, { maxAgeMs: 0 }).finalized, 1);
  // once FINALIZED it is not read again
  const r2 = await syncArchive(db, src);
  assert.equal(r2.statusChanged, 0);
});

test('Actions not read yet are compared again from the stored bytes, without the network', async () => {
  const s = build({});
  const db = openDb(':memory:');
  addActions(db, s.list.slice(0, 10));
  const src = fakeSource([s]);
  const r = await syncArchive(db, src);
  assert.equal(r.stored[0].verdict, 'partial');
  assert.equal(r.stored[0].notRead, 54);
  addActions(db, s.list.slice(10));
  assert.equal(rematchNotRead(db), 54);
  const sum = archiveSummary(db, { maxAgeMs: 0 });
  assert.equal(sum.ok, 1); assert.equal(sum.notRead, 0); assert.equal(sum.matched, 64);
  assert.equal(src.calls, 1);
});

test('An action that differs from this reader fails the submission; an ambiguous one does not', async () => {
  const s = build({});
  const db = openDb(':memory:');
  const post = s.list[0];
  addActions(db, s.list.slice(1));
  addActions(db, [post], { change: (a) => ({ ...a, text: 'something else' }) });
  const r = await syncArchive(db, fakeSource([s]));
  assert.equal(r.stored[0].verdict, 'failed');
  assert.equal(r.stored[0].differs, 1);

  const db2 = openDb(':memory:');
  addActions(db2, s.list.slice(1));
  addActions(db2, [post, { ...post, text: 'other candidate' }], { status: 'ambiguous' });
  const r2 = await syncArchive(db2, fakeSource([s]));
  assert.equal(r2.stored[0].verdict, 'ok');
  assert.equal(r2.stored[0].ambiguous, 1);
});

test('A check against the chain that fails is stored as failed', async () => {
  const s = build({});
  s.hashes.set(4, h32(1));
  const db = openDb(':memory:');
  addActions(db, s.list);
  const r = await syncArchive(db, fakeSource([s]));
  assert.equal(r.stored[0].verdict, 'failed');
  assert.equal(r.stored[0].matched, 64);
});

test('A submission that cannot be read is recorded with the URL hidden, and tried again next time', async () => {
  const s = build({});
  const db = openDb(':memory:');
  addActions(db, s.list);
  const fail = new Set([1]);
  const src = fakeSource([s], { failCall: fail });
  const r = await syncArchive(db, src);
  assert.deepEqual(r.unread, [1]);
  const row = db.prepare('SELECT verdict, note FROM archive_submissions WHERE id = 1').get();
  assert.equal(row.verdict, 'unread');
  assert.doesNotMatch(row.note, /SECRETKEY/);
  assert.equal(archiveSummary(db, { maxAgeMs: 0 }).unread, 1);
  fail.clear();
  const r2 = await syncArchive(db, src);
  assert.equal(r2.stored[0].verdict, 'ok');
  assert.equal(archiveSummary(db, { maxAgeMs: 0 }).unread, 0);
});

test('At most maxNew submissions are fetched per pass, and the rest is reported as more', async () => {
  const a = build({ id: 1, startCp: 1, cps: 1, entryHash: '0x' + '00'.repeat(32), base: 0 });
  const b = build({ id: 2, startCp: 2, cps: 1, entryHash: a.last, base: 32 });
  const c = build({ id: 3, startCp: 3, cps: 1, entryHash: b.last, base: 64 });
  const db = openDb(':memory:');
  addActions(db, [...a.list, ...b.list, ...c.list]);
  const src = fakeSource([a, b, c]);
  const r = await syncArchive(db, src, { maxNew: 2 });
  assert.deepEqual(r.stored.map((x) => x.id), [1, 2]);
  assert.equal(r.more, true);
  const r2 = await syncArchive(db, src, { maxNew: 2 });
  assert.deepEqual(r2.stored.map((x) => x.id), [3]);
  assert.equal(r2.more, false);
  const sum = archiveSummary(db, { maxAgeMs: 0 });
  assert.equal(sum.ok, 3); assert.equal(sum.lastCheckpoint, 3); assert.equal(sum.actions, 96);
});

test('Without any copy, the status has no archive part and a receipt has an empty list', () => {
  const db = openDb(':memory:');
  const api = makeApi(db, () => null);
  assert.equal(api('/api/status', new URLSearchParams()).archive, null);
  addActions(db, [{ type: 0, senderId: 2, cawonce: 7, text: 'x' }]);
  assert.deepEqual(api('/api/posts/2/7', new URLSearchParams()).archive, []);
});

test('verdictOf', () => {
  assert.equal(verdictOf({ chainOk: true, differs: 0, notRead: 0, matched: 5 }), 'ok');
  assert.equal(verdictOf({ chainOk: false, differs: 0, notRead: 0, matched: 5 }), 'failed');
  assert.equal(verdictOf({ chainOk: true, differs: 1, notRead: 0, matched: 5 }), 'failed');
  assert.equal(verdictOf({ chainOk: true, differs: 0, notRead: 2, matched: 5 }), 'partial');
  assert.equal(verdictOf({ chainOk: true, differs: 0, notRead: 0, matched: 0 }), 'partial');
});

test('Config: cawArchive.pollMinutes defaults to 15, 0 turns the copy off, and bad values are refused', async () => {
  const { loadConfig } = await import('../src/config.mjs');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'cr-arch-'));
  const write = (name, extra) => { const f = join(dir, name); writeFileSync(f, JSON.stringify({ cawActions: '0x73246104f57001EDC6d0659Fa37Afb672a76E763', ledger: '0x73246104f57001EDC6d0659Fa37Afb672a76E763', ...extra })); return f; };
  const archive = (x) => ({ cawArchive: { rpcUrl: 'https://rpc.example', address: '0x3B526a24a740F8FD5Ed9688E109414Ec10786B8D', ...x } });
  assert.equal((await loadConfig(write('a.json', archive({})))).cawArchive.pollMinutes, 15);
  assert.equal((await loadConfig(write('b.json', archive({ pollMinutes: 0 })))).cawArchive.pollMinutes, 0);
  await assert.rejects(loadConfig(write('c.json', archive({ pollMinutes: -1 }))), /pollMinutes/);
  await assert.rejects(loadConfig(write('d.json', archive({ pollMinutes: 1.5 }))), /pollMinutes/);
});

test('After a failure the next pass waits the normal interval, and a status that cannot be read does not stop the pass', async () => {
  const subs = [];
  let prev = '0x' + '00'.repeat(32);
  for (let i = 1; i <= 12; i++) { const b = build({ id: i, startCp: i, cps: 1, entryHash: prev, base: (i - 1) * 32 }); subs.push(b); prev = b.last; }
  const db = openDb(':memory:');
  addActions(db, subs.flatMap((x) => x.list));
  const fail = new Set(subs.map((x) => x.sub.id));
  const src = fakeSource(subs, { failCall: fail });
  const r = await syncArchive(db, src, { maxNew: 10 });
  assert.equal(r.unread.length, 10);
  assert.equal(r.more, false);

  // the first two are stored; the status read of one of them fails on the next pass
  fail.clear();
  await syncArchive(db, src, { maxNew: 10 });
  const orig = src.submission;
  src.submission = async (idNo) => { if (idNo === 1) throw new Error('No response from RPC'); return orig(idNo); };
  src.status.set(2, 1);
  const r2 = await syncArchive(db, src, { maxNew: 10 });
  assert.equal(r2.statusChanged, 1);
  assert.equal(archiveSummary(db, { maxAgeMs: 0 }).ok, 12);
});
