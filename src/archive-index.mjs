// SPDX-License-Identifier: MIT
//
// Keeps a copy of the CawActionsArchive submissions (the replication chain) in this reader's database, so that
// the page can show where each action is on that chain and whether it equals what this reader read from the
// chain CawActions runs on. Uses the same reading and checks as archive-check (src/archive.mjs).
//
// Each submission is fetched once. After that, only its status is read again while it is PENDING, and actions
// this reader had not read yet are compared again from the stored bytes, without the network.

import { getBytes } from 'ethers';
import { decodeActionsAt } from './decode.mjs';
import { CHECKPOINT_SIZE, makeArchiveSource, redactUrls, sameAction, verifySubmission } from './archive.mjs';
import { getMeta, setMeta, tx } from './db.mjs';
import { describeError } from './rpc.mjs';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const nowSec = () => Math.floor(Date.now() / 1000);

const stmtCache = new WeakMap();
function stmts(db) {
  let s = stmtCache.get(db);
  if (s) return s;
  s = {
    accepted: db.prepare("SELECT * FROM actions WHERE status = 'accepted' AND sender_id = ? AND cawonce = ?"),
    ambiguous: db.prepare("SELECT * FROM actions WHERE status = 'ambiguous' AND sender_id = ? AND cawonce = ?"),
    pending: db.prepare("SELECT id, status FROM archive_submissions WHERE status = 0 AND verdict <> 'unread'"),
    unread: db.prepare("SELECT id FROM archive_submissions WHERE verdict = 'unread' ORDER BY id LIMIT ?"),
    maxId: db.prepare('SELECT MAX(id) AS m FROM archive_submissions'),
    upsertSub: db.prepare(`INSERT INTO archive_submissions (id, network_id, start_cp, end_cp, status, finalized_at, tx_hash, block_number,
        chain_ok, checks, action_count, matched, differs, not_read, ambiguous, verdict, note, checked_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET network_id = excluded.network_id, start_cp = excluded.start_cp, end_cp = excluded.end_cp,
        status = excluded.status, finalized_at = excluded.finalized_at, tx_hash = excluded.tx_hash, block_number = excluded.block_number,
        chain_ok = excluded.chain_ok, checks = excluded.checks, action_count = excluded.action_count, matched = excluded.matched,
        differs = excluded.differs, not_read = excluded.not_read, ambiguous = excluded.ambiguous, verdict = excluded.verdict,
        note = excluded.note, checked_at = excluded.checked_at`),
    unreadSub: db.prepare(`INSERT INTO archive_submissions (id, verdict, note, checked_at) VALUES (?, 'unread', ?, ?)
      ON CONFLICT(id) DO UPDATE SET note = excluded.note, checked_at = excluded.checked_at`),
    delActions: db.prepare('DELETE FROM archive_actions WHERE submission_id = ?'),
    insAction: db.prepare('INSERT INTO archive_actions (submission_id, pos, sender_id, cawonce, slice, match) VALUES (?,?,?,?,?,?)'),
    setStatus: db.prepare('UPDATE archive_submissions SET status = ?, finalized_at = ?, checked_at = ? WHERE id = ?'),
    notReadSubs: db.prepare("SELECT DISTINCT submission_id AS id FROM archive_actions WHERE match = 'not_read' LIMIT ?"),
    notReadRows: db.prepare("SELECT pos, slice FROM archive_actions WHERE submission_id = ? AND match = 'not_read'"),
    setMatch: db.prepare('UPDATE archive_actions SET match = ? WHERE submission_id = ? AND pos = ?'),
    counts: db.prepare(`SELECT COUNT(*) AS total, SUM(match = 'equal') AS matched, SUM(match = 'differs') AS differs,
        SUM(match = 'not_read') AS not_read, SUM(match = 'ambiguous') AS ambiguous FROM archive_actions WHERE submission_id = ?`),
    subRow: db.prepare('SELECT chain_ok FROM archive_submissions WHERE id = ?'),
    setCounts: db.prepare('UPDATE archive_submissions SET matched = ?, differs = ?, not_read = ?, ambiguous = ?, verdict = ? WHERE id = ?'),
  };
  stmtCache.set(db, s);
  return s;
}

// How one archived action compares with this reader's rows (same rule as compareWithDb in src/archive.mjs)
export function matchArchived(db, a) {
  const s = stmts(db);
  const row = s.accepted.get(a.senderId, a.cawonce);
  if (row) return sameAction(a, row).length ? 'differs' : 'equal';
  if (s.ambiguous.all(a.senderId, a.cawonce).length) return 'ambiguous';
  return 'not_read';
}

export function verdictOf({ chainOk, differs, notRead, matched }) {
  if (!chainOk || differs > 0) return 'failed';
  if (notRead > 0 || matched === 0) return 'partial';
  return 'ok';
}

// Stores the result of verifySubmission (with the calldata it fetched) for one submission
export function storeSubmission(db, r, at = nowSec()) {
  const s = stmts(db);
  const sub = r.sub;
  const chainChecks = r.checks.filter((c) => c.name !== 'actions vs this reader');
  const chainOk = chainChecks.every((c) => c.ok === true);
  const shapeOk = r.checks.find((c) => c.name === 'shape')?.ok === true;
  const rows = [];
  if (shapeOk && r.packed) {
    const buf = getBytes(r.packed);
    const { actions } = decodeActionsAt(buf, 2, buf[0] * 256 + buf[1]);
    actions.forEach((a, pos) => rows.push({ pos, a, match: matchArchived(db, a) }));
  }
  const n = { matched: 0, differs: 0, notRead: 0, ambiguous: 0 };
  for (const x of rows) {
    if (x.match === 'equal') n.matched++; else if (x.match === 'differs') n.differs++;
    else if (x.match === 'not_read') n.notRead++; else n.ambiguous++;
  }
  const verdict = verdictOf({ chainOk, ...n });
  tx(db, () => {
    s.upsertSub.run(sub.id, sub.networkId, sub.startCheckpointId, sub.endCheckpointId, sub.status, sub.finalizedAt,
      r.call?.tx ?? null, r.call?.block ?? null, chainOk ? 1 : 0, JSON.stringify(r.checks), rows.length,
      n.matched, n.differs, n.notRead, n.ambiguous, verdict, null, at);
    s.delActions.run(sub.id);
    for (const x of rows) s.insAction.run(sub.id, x.pos, x.a.senderId, x.a.cawonce, x.a.raw, x.match);
  });
  return { id: sub.id, verdict, actions: rows.length, ...n };
}

// Compares again, from the stored bytes, the archived actions this reader had not read yet. No network.
export function rematchNotRead(db, { maxSubmissions = 50 } = {}) {
  const s = stmts(db);
  let changed = 0;
  for (const { id } of s.notReadSubs.all(maxSubmissions)) {
    tx(db, () => {
      for (const row of s.notReadRows.all(id)) {
        const buf = new Uint8Array(row.slice);
        const [a] = decodeActionsAt(buf, 0, 1).actions;
        const m = matchArchived(db, a);
        if (m !== 'not_read') { s.setMatch.run(m, id, row.pos); changed++; }
      }
      const c = s.counts.get(id);
      const n = { matched: c.matched ?? 0, differs: c.differs ?? 0, notRead: c.not_read ?? 0, ambiguous: c.ambiguous ?? 0 };
      const chainOk = s.subRow.get(id).chain_ok === 1;
      s.setCounts.run(n.matched, n.differs, n.notRead, n.ambiguous, verdictOf({ chainOk, ...n }), id);
    });
  }
  return changed;
}

// One pass: read the status of PENDING submissions again, fetch new (or earlier unreadable) submissions, up to
// maxNew of them, and compare again the actions not read yet. Returns what it did; more = there is more to fetch.
export async function syncArchive(db, source, { maxNew = 10, at = nowSec } = {}) {
  const s = stmts(db);
  const out = { stored: [], unread: [], statusChanged: 0, rematched: 0, more: false };
  const next = await source.nextSubmissionId();

  // Only PENDING submissions can still change; FINALIZED and SLASHED are final
  // (one that cannot be read now is read again next pass; it does not stop the rest)
  for (const k of s.pending.all()) {
    let sub;
    try { sub = await source.submission(k.id); } catch { continue; }
    if (sub.status !== k.status) { s.setStatus.run(sub.status, sub.finalizedAt, at(), k.id); out.statusChanged++; }
  }

  // Earlier unreadable ones first, then the ids after the highest one stored (a failure is stored as unread, so there are no gaps)
  const todo = s.unread.all(maxNew + 1).map((x) => x.id);
  for (let idNo = (s.maxId.get().m ?? 0) + 1; idNo < next && todo.length <= maxNew; idNo++) todo.push(idNo);
  for (const idNo of todo.slice(0, maxNew)) {
    try {
      const sub = await source.submission(idNo);
      const r = await verifySubmission(source, sub, db);
      out.stored.push(storeSubmission(db, r, at()));
    } catch (e) {
      s.unreadSub.run(idNo, redactUrls(describeError(e)).slice(0, 300), at());
      out.unread.push(idNo);
    }
  }
  // Come back soon only while submissions are being read; after a failure, wait for the normal interval
  out.more = todo.length > maxNew && out.unread.length === 0;
  out.rematched = rematchNotRead(db);
  return out;
}

// Runs in the background of `run` when cawArchive is set. Errors are recorded and retried at the next pass;
// they never stop the main reading loop.
export async function runArchiveLoop(db, cfg, { signal, log = () => {}, makeSource = makeArchiveSource } = {}) {
  const everyMs = (cfg.cawArchive.pollMinutes ?? 15) * 60_000;
  const source = makeSource(cfg);
  setMeta(db, 'archive_chain', JSON.stringify({ chainId: cfg.cawArchive.chainId, address: cfg.cawArchive.address }));
  while (!signal?.aborted) {
    let more = false;
    try {
      const r = await syncArchive(db, source);
      more = r.more;
      setMeta(db, 'archive_last_ok', Date.now());
      setMeta(db, 'archive_last_error', '');
      for (const x of r.stored) log('Archive submission ' + x.id + ': ' + x.verdict + ' (' + x.matched + ' of ' + x.actions + ' actions equal this reader)');
      if (r.unread.length) log('Archive submission(s) not read this time (will try again): ' + r.unread.join(', '));
      if (r.statusChanged) log('Archive: ' + r.statusChanged + ' submission status change(s)');
    } catch (e) {
      const msg = redactUrls(describeError(e)).slice(0, 300);
      setMeta(db, 'archive_last_error', msg);
      log('Archive pass interrupted (will try again): ' + msg);
    }
    await sleep(more ? 60_000 : everyMs);
  }
}

// For /api/status. Sums over submissions (one row each), so it does not scan the actions; reused for 30 s
const summaryCache = new WeakMap();
export function archiveSummary(db, { maxAgeMs = 30_000 } = {}) {
  const hit = summaryCache.get(db);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.value;
  const value = readSummary(db);
  summaryCache.set(db, { at: Date.now(), value });
  return value;
}
function readSummary(db) {
  const chain = getMeta(db, 'archive_chain');
  const r = db.prepare(`SELECT COUNT(*) AS submissions, SUM(verdict = 'ok') AS ok, SUM(verdict = 'failed') AS failed,
      SUM(verdict = 'partial') AS partial, SUM(verdict = 'unread') AS unread,
      SUM(status = 0) AS pending, SUM(status = 1) AS finalized, SUM(status = 2) AS slashed,
      MAX(CASE WHEN verdict <> 'unread' THEN end_cp END) AS last_cp,
      SUM(action_count) AS actions, SUM(matched) AS matched, SUM(differs) AS differs, SUM(not_read) AS not_read, SUM(ambiguous) AS ambiguous
    FROM archive_submissions`).get();
  if (!chain && !r.submissions) return null;
  const n = (v) => v ?? 0;
  return {
    chain: chain ? JSON.parse(chain) : null,
    submissions: r.submissions, ok: n(r.ok), failed: n(r.failed), partial: n(r.partial), unread: n(r.unread),
    pending: n(r.pending), finalized: n(r.finalized), slashed: n(r.slashed), lastCheckpoint: r.last_cp ?? null,
    actions: n(r.actions), matched: n(r.matched), differs: n(r.differs), notRead: n(r.not_read), ambiguous: n(r.ambiguous),
    checkpointSize: CHECKPOINT_SIZE,
    lastOk: Number(getMeta(db, 'archive_last_ok')) || null, lastError: getMeta(db, 'archive_last_error') || null,
  };
}
