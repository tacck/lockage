import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db/index.ts';
import { computePublisherStatus, readBoard } from '../src/lockage/board.ts';
import { createTask, getTask, claimTask } from '../src/lockage/claim.ts';
import {
  openTicket,
  updateTicket,
  listTickets,
  linkTaskToTicket,
  getTicket,
  ticketRepos,
  clearIntegrationBranch,
  closeTicketOnMerge,
  markTicketInProgressOnClaim,
  addTicketDependency,
  removeTicketDependency,
  ticketDependencies,
  ticketWarnings,
  TicketDependencyError,
} from '../src/lockage/tickets.ts';
import { takePendingWakes } from '../src/lockage/board.ts';

function freshDb() {
  return openDb({ path: ':memory:', hostId: 'test-host' });
}

test('open_ticket: omitting repos is cross-cutting (no ticket_repos rows)', () => {
  const cdb = freshDb();
  const i = openTicket(cdb, { title: 'overall policy' });
  assert.equal(i.status, 'open');
  assert.equal(i.version, 0);
  assert.deepEqual(ticketRepos(cdb, i.id), [], 'cross-cutting has no repo rows');
  cdb.close();
});

test('open_ticket: specifying repos inserts join rows (duplicates ignored)', () => {
  const cdb = freshDb();
  const i = openTicket(cdb, { title: 'cross', repos: ['app', 'lib', 'app'] });
  assert.deepEqual(ticketRepos(cdb, i.id), ['app', 'lib']);
  cdb.close();
});

test('list_tickets(repo): returns both tickets that have that repo and cross-cutting ones (D-1 query convention)', () => {
  const cdb = freshDb();
  const crossCutting = openTicket(cdb, { title: 'cross-cutting' }); // no repo rows
  const appTicket = openTicket(cdb, { title: 'app-only', repos: ['app'] });
  openTicket(cdb, { title: 'lib-only', repos: ['lib'] }); // should not appear for app

  const forApp = listTickets(cdb, { repo: 'app' });
  const ids = forApp.map((i) => i.id).sort();
  assert.deepEqual(
    ids,
    [crossCutting.id, appTicket.id].sort(),
    'app shows app-only + cross-cutting (lib-only does not appear)',
  );
  cdb.close();
});

test('list_tickets(query): can full-text search the body via FTS5', () => {
  const cdb = freshDb();
  openTicket(cdb, { title: 'login rework', body: 'fix the OAuth token refresh' });
  openTicket(cdb, { title: 'UI tweak', body: 'change the button color' });

  const hits = listTickets(cdb, { query: 'OAuth' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.title, 'login rework');
  cdb.close();
});

test('list_tickets(status): can filter by status', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'a' });
  openTicket(cdb, { title: 'b' });
  updateTicket(cdb, { ticketId: a.id, expectedVersion: 0, status: 'closed' });

  const open = listTickets(cdb, { status: 'open' });
  assert.equal(open.length, 1);
  assert.equal(open[0]?.title, 'b');
  cdb.close();
});

test('update_ticket: partial update with version-CAS, version+1', () => {
  const cdb = freshDb();
  const i = openTicket(cdb, { title: 'x', body: 'old' });
  const r = updateTicket(cdb, {
    ticketId: i.id,
    expectedVersion: 0,
    status: 'in_progress',
    body: 'new',
  });
  assert.ok(r.ok);
  assert.equal(r.ok && r.ticket.status, 'in_progress');
  assert.equal(r.ok && r.ticket.body, 'new');
  assert.equal(r.ok && r.ticket.version, 1);
  cdb.close();
});

test('update_ticket: a version mismatch is conflict (returns the current value)', () => {
  const cdb = freshDb();
  const i = openTicket(cdb, { title: 'x' });
  updateTicket(cdb, { ticketId: i.id, expectedVersion: 0, status: 'in_progress' }); // version→1
  const stale = updateTicket(cdb, { ticketId: i.id, expectedVersion: 0, status: 'closed' });
  assert.ok(!stale.ok && stale.reason === 'conflict');
  assert.equal(stale.ok === false && stale.current?.version, 1);
  // the conflicting side's change did not go in
  assert.equal(getTicket(cdb, i.id)?.status, 'in_progress');
  cdb.close();
});

test('update_ticket: a non-existent ticket is not_found', () => {
  const cdb = freshDb();
  const r = updateTicket(cdb, { ticketId: 'NOPE', expectedVersion: 0, status: 'closed' });
  assert.ok(!r.ok && r.reason === 'not_found');
  cdb.close();
});

test('update_ticket: the FTS5 index follows a body update', () => {
  const cdb = freshDb();
  const i = openTicket(cdb, { title: 't', body: 'alpha' });
  assert.equal(listTickets(cdb, { query: 'alpha' }).length, 1);
  updateTicket(cdb, { ticketId: i.id, expectedVersion: 0, body: 'beta' });
  // the old term does not hit, the new term hits (trigger sync)
  assert.equal(listTickets(cdb, { query: 'alpha' }).length, 0);
  assert.equal(listTickets(cdb, { query: 'beta' }).length, 1);
  cdb.close();
});

test('link_task_to_ticket: link and unlink', () => {
  const cdb = freshDb();
  const ticket = openTicket(cdb, { title: 'parent' });
  const task = createTask(cdb, { repo: 'app', title: 'child' });
  assert.equal(getTask(cdb.db, task.id)?.ticket_id, null);

  const linked = linkTaskToTicket(cdb, task.id, ticket.id);
  assert.equal(linked.ok, true);
  assert.equal(getTask(cdb.db, task.id)?.ticket_id, ticket.id);

  const unlinked = linkTaskToTicket(cdb, task.id, null);
  assert.equal(unlinked.ok, true);
  assert.equal(getTask(cdb.db, task.id)?.ticket_id, null);
  cdb.close();
});

test('link_task_to_ticket: a non-existent task/ticket is rejected', () => {
  const cdb = freshDb();
  const task = createTask(cdb, { repo: 'app', title: 't' });
  const r1 = linkTaskToTicket(cdb, 'NOPE', null);
  assert.ok(!r1.ok && r1.reason === 'task_not_found');
  const r2 = linkTaskToTicket(cdb, task.id, 'NOPE');
  assert.ok(!r2.ok && r2.reason === 'ticket_not_found');
  cdb.close();
});

// ── automatic transition on a late link in link_task_to_ticket (1A / symmetric with claimTask) ──────────────

test('link_task_to_ticket: late-linking an in_progress task to an open ticket does open→in_progress (version unchanged)', () => {
  const cdb = freshDb();
  const ticket = openTicket(cdb, { title: 'late-link target' });
  assert.equal(ticket.status, 'open');
  assert.equal(ticket.version, 0);
  // create a task not linked to a ticket and claim it (= in_progress).
  const task = createTask(cdb, { repo: 'app', title: 'claimed first' });
  const claimed = claimTask(cdb, task.id, 'agent-1', task.version);
  assert.equal(claimed.ok, true);
  assert.equal(getTask(cdb.db, task.id)?.status, 'in_progress');
  // the ticket is still open (not transitioned because it was unlinked at claim time).
  assert.equal(getTicket(cdb, ticket.id)?.status, 'open');

  const linked = linkTaskToTicket(cdb, task.id, ticket.id);
  assert.equal(linked.ok, true);
  const after = getTicket(cdb, ticket.id)!;
  assert.equal(after.status, 'in_progress', 'a late link transitions the parent ticket to in_progress');
  assert.equal(after.version, 0, 'the automatic transition does not bump version (system op / D-B1)');
  cdb.close();
});

test('link_task_to_ticket: late-linking an open (unclaimed) task keeps the ticket open', () => {
  const cdb = freshDb();
  const ticket = openTicket(cdb, { title: 'stays open' });
  const task = createTask(cdb, { repo: 'app', title: 'unclaimed' });
  assert.equal(getTask(cdb.db, task.id)?.status, 'open');

  const linked = linkTaskToTicket(cdb, task.id, ticket.id);
  assert.equal(linked.ok, true);
  const after = getTicket(cdb, ticket.id)!;
  assert.equal(after.status, 'open', 'does not transition for a non-in_progress task (symmetric with claimTask)');
  assert.equal(after.version, 0, 'version is kept too');
  cdb.close();
});

test('link_task_to_ticket: late-linking an in_progress task to a closed ticket keeps it closed (one-way)', () => {
  const cdb = freshDb();
  const ticket = openTicket(cdb, { title: 'already closed' });
  assert.deepEqual(closeTicketOnMerge(cdb, ticket.id), { ok: true, closed: true });
  const closed = getTicket(cdb, ticket.id)!;
  assert.equal(closed.status, 'closed');

  const task = createTask(cdb, { repo: 'app', title: 'in_progress' });
  const claimed = claimTask(cdb, task.id, 'agent-1', task.version);
  assert.equal(claimed.ok, true);

  const linked = linkTaskToTicket(cdb, task.id, ticket.id);
  assert.equal(linked.ok, true);
  const after = getTicket(cdb, ticket.id)!;
  assert.equal(after.status, 'closed', 'closed does not return to in_progress (open→in_progress one-way)');
  assert.equal(after.version, closed.version, 'version is kept too');
  cdb.close();
});

test('link_task_to_ticket: unlinking with ticket_id=null does not interfere with the ticket', () => {
  const cdb = freshDb();
  const ticket = openTicket(cdb, { title: 'parent to unlink' });
  // link an in_progress task once (the ticket becomes in_progress here).
  const task = createTask(cdb, { repo: 'app', title: 'in_progress' });
  assert.equal(claimTask(cdb, task.id, 'agent-1', task.version).ok, true);
  assert.equal(linkTaskToTicket(cdb, task.id, ticket.id).ok, true);
  const linked = getTicket(cdb, ticket.id)!;
  assert.equal(linked.status, 'in_progress');

  // prepare another open ticket and confirm its state does not change on the unlink operation.
  const other = openTicket(cdb, { title: 'unrelated open' });

  // unlink with ticket_id=null. does not interfere with the parent ticket (in_progress) nor the other ticket (open).
  const unlinked = linkTaskToTicket(cdb, task.id, null);
  assert.equal(unlinked.ok, true);
  assert.equal(getTask(cdb.db, task.id)?.ticket_id, null, 'the task is unlinked');
  const afterParent = getTicket(cdb, ticket.id)!;
  assert.equal(afterParent.status, 'in_progress', 'unlinking does not revert the parent ticket\'s status');
  assert.equal(afterParent.version, linked.version, 'the parent ticket\'s version is kept too');
  assert.equal(getTicket(cdb, other.id)?.status, 'open', 'does not interfere with the unrelated ticket');
  cdb.close();
});

// ── clear_integration_branch (problem B B-3 / D-B1) ──────────────────────────

/** Set integration_branch directly (normally a system column the merge path sets. a direct write for tests). */
function setIntegrationBranch(cdb: ReturnType<typeof freshDb>, ticketId: string, branch: string): void {
  cdb.db.prepare('UPDATE tickets SET integration_branch = ? WHERE id = ?').run(branch, ticketId);
}

test('clear_integration_branch: if a value is set, reset to NULL and cleared:true, without bumping version', () => {
  const cdb = freshDb();
  const i = openTicket(cdb, { title: 'B-3' });
  setIntegrationBranch(cdb, i.id, 'lockage/ticket/ib');
  const before = getTicket(cdb, i.id)!;
  assert.equal(before.integration_branch, 'lockage/ticket/ib');

  const r = clearIntegrationBranch(cdb, i.id);
  assert.deepEqual(r, { ok: true, cleared: true });
  const after = getTicket(cdb, i.id)!;
  assert.equal(after.integration_branch, null);
  assert.equal(after.version, before.version, 'clearing a system column does not bump version (separate from update_ticket)');
  cdb.close();
});

test('clear_integration_branch: if already NULL, cleared:false (idempotent)', () => {
  const cdb = freshDb();
  const i = openTicket(cdb, { title: 'B-3' });
  const r = clearIntegrationBranch(cdb, i.id);
  assert.deepEqual(r, { ok: true, cleared: false });
  cdb.close();
});

test('clear_integration_branch: a missing ticket is not_found', () => {
  const cdb = freshDb();
  const r = clearIntegrationBranch(cdb, 'NOPE');
  assert.deepEqual(r, { ok: false, reason: 'not_found' });
  cdb.close();
});

test('clear_integration_branch: the expected_branch guard only clears on a name match (does not wrongly erase a re-aggregation new branch)', () => {
  const cdb = freshDb();
  const i = openTicket(cdb, { title: 'B-3' });
  setIntegrationBranch(cdb, i.id, 'lockage/ticket/NEW');

  // guarding with the old branch name does not match and does not clear
  const r1 = clearIntegrationBranch(cdb, i.id, 'lockage/ticket/OLD');
  assert.deepEqual(r1, { ok: true, cleared: false });
  assert.equal(getTicket(cdb, i.id)!.integration_branch, 'lockage/ticket/NEW', 'the new branch is protected');

  // with the correct name it clears
  const r2 = clearIntegrationBranch(cdb, i.id, 'lockage/ticket/NEW');
  assert.deepEqual(r2, { ok: true, cleared: true });
  assert.equal(getTicket(cdb, i.id)!.integration_branch, null);
  cdb.close();
});

test('close_ticket_on_merge: flips open to closed and closed:true, without bumping version', () => {
  const cdb = freshDb();
  const i = openTicket(cdb, { title: 'B-3 close' });
  const before = getTicket(cdb, i.id)!;
  assert.equal(before.status, 'open');

  const r = closeTicketOnMerge(cdb, i.id);
  assert.deepEqual(r, { ok: true, closed: true });
  const after = getTicket(cdb, i.id)!;
  assert.equal(after.status, 'closed');
  assert.equal(
    after.version,
    before.version,
    'close-after-merge does not bump version (system op. separate from update_ticket / D-B1)',
  );
  cdb.close();
});

test('close_ticket_on_merge: in_progress can also be flipped to closed (one-way)', () => {
  const cdb = freshDb();
  const i = openTicket(cdb, { title: 'B-3 inprog' });
  // to in_progress (via the user-edit path update_ticket. version bumps).
  const u = updateTicket(cdb, { ticketId: i.id, expectedVersion: i.version, status: 'in_progress' });
  assert.equal(u.ok, true);
  const mid = getTicket(cdb, i.id)!;
  assert.equal(mid.status, 'in_progress');

  const r = closeTicketOnMerge(cdb, i.id);
  assert.deepEqual(r, { ok: true, closed: true });
  const after = getTicket(cdb, i.id)!;
  assert.equal(after.status, 'closed');
  assert.equal(after.version, mid.version, 'close does not bump version (kept even for in_progress→closed)');
  cdb.close();
});

test('close_ticket_on_merge: if already closed, closed:false (idempotent, version kept)', () => {
  const cdb = freshDb();
  const i = openTicket(cdb, { title: 'B-3 idem' });
  const first = closeTicketOnMerge(cdb, i.id);
  assert.deepEqual(first, { ok: true, closed: true });
  const afterFirst = getTicket(cdb, i.id)!;

  const second = closeTicketOnMerge(cdb, i.id);
  assert.deepEqual(second, { ok: true, closed: false }, 'the second time does nothing');
  const afterSecond = getTicket(cdb, i.id)!;
  assert.equal(afterSecond.version, afterFirst.version, 'a re-call does not bump version');
  cdb.close();
});

test('close_ticket_on_merge: a missing ticket is not_found', () => {
  const cdb = freshDb();
  const r = closeTicketOnMerge(cdb, 'NOPE');
  assert.deepEqual(r, { ok: false, reason: 'not_found' });
  cdb.close();
});

// ── mark_ticket_in_progress_on_claim (1A / claim-linked status transition. symmetric with closeTicketOnMerge) ──

test('mark_ticket_in_progress_on_claim: flips open to in_progress and changed:true, without bumping version', () => {
  const cdb = freshDb();
  const i = openTicket(cdb, { title: '1A open' });
  const before = getTicket(cdb, i.id)!;
  assert.equal(before.status, 'open');
  assert.equal(before.version, 0);

  const r = markTicketInProgressOnClaim(cdb, i.id);
  assert.deepEqual(r, { ok: true, changed: true });
  const after = getTicket(cdb, i.id)!;
  assert.equal(after.status, 'in_progress');
  assert.equal(
    after.version,
    before.version,
    'a claim-linked status transition does not bump version (system op. separate from update_ticket / D-B1)',
  );
  cdb.close();
});

test('mark_ticket_in_progress_on_claim: if already in_progress, changed:false (idempotent, version kept)', () => {
  const cdb = freshDb();
  const i = openTicket(cdb, { title: '1A inprog' });
  // set to in_progress via the user-edit path (version→1).
  const u = updateTicket(cdb, { ticketId: i.id, expectedVersion: 0, status: 'in_progress' });
  assert.equal(u.ok, true);
  const mid = getTicket(cdb, i.id)!;
  assert.equal(mid.status, 'in_progress');

  const r = markTicketInProgressOnClaim(cdb, i.id);
  assert.deepEqual(r, { ok: true, changed: false }, 'the second time does nothing (falls outside WHERE status=open)');
  const after = getTicket(cdb, i.id)!;
  assert.equal(after.status, 'in_progress');
  assert.equal(after.version, mid.version, 'a re-call does not bump version');
  cdb.close();
});

test('mark_ticket_in_progress_on_claim: does not touch closed, changed:false (open→in_progress one-way)', () => {
  const cdb = freshDb();
  const i = openTicket(cdb, { title: '1A closed' });
  assert.deepEqual(closeTicketOnMerge(cdb, i.id), { ok: true, closed: true });
  const closed = getTicket(cdb, i.id)!;
  assert.equal(closed.status, 'closed');

  const r = markTicketInProgressOnClaim(cdb, i.id);
  assert.deepEqual(r, { ok: true, changed: false }, 'closed does not return to in_progress (one-way)');
  const after = getTicket(cdb, i.id)!;
  assert.equal(after.status, 'closed', 'stays closed');
  assert.equal(after.version, closed.version, 'version is kept too');
  cdb.close();
});

test('mark_ticket_in_progress_on_claim: a missing ticket is not_found', () => {
  const cdb = freshDb();
  const r = markTicketInProgressOnClaim(cdb, 'NOPE');
  assert.deepEqual(r, { ok: false, reason: 'not_found' });
  cdb.close();
});

// ---------- チケット間依存 (ticket_edges) ----------

function edgeCount(cdb: ReturnType<typeof freshDb>): number {
  return (cdb.db.prepare('SELECT COUNT(*) AS n FROM ticket_edges').get() as { n: number }).n;
}

test('add_ticket_dependency: 辺を追加でき、重複は冪等', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const b = openTicket(cdb, { title: 'B' });
  assert.deepEqual(addTicketDependency(cdb, a.id, b.id), { ok: true });
  assert.deepEqual(addTicketDependency(cdb, a.id, b.id), { ok: true });
  assert.equal(edgeCount(cdb), 1);
  const d = ticketDependencies(cdb, b.id);
  assert.deepEqual(d.depends_on.map((t) => [t.id, t.status]), [[a.id, 'open']]);
  assert.deepEqual(ticketDependencies(cdb, a.id).blocks.map((t) => t.id), [b.id]);
  cdb.close();
});

test('add_ticket_dependency: self / not_found / cycle (直接・間接) を拒否する', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const b = openTicket(cdb, { title: 'B' });
  const c = openTicket(cdb, { title: 'C' });
  const self = addTicketDependency(cdb, a.id, a.id);
  assert.ok(!self.ok && self.reason === 'self');
  const nf = addTicketDependency(cdb, a.id, 'nope');
  assert.ok(!nf.ok && nf.reason === 'not_found');
  addTicketDependency(cdb, a.id, b.id);
  addTicketDependency(cdb, b.id, c.id);
  const direct = addTicketDependency(cdb, b.id, a.id);
  assert.ok(!direct.ok && direct.reason === 'cycle');
  const indirect = addTicketDependency(cdb, c.id, a.id); // A→B→C→A
  assert.ok(!indirect.ok && indirect.reason === 'cycle');
  assert.equal(edgeCount(cdb), 2);
  cdb.close();
});

test('remove_ticket_dependency: 削除でき、存在しなければ removed:false', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const b = openTicket(cdb, { title: 'B' });
  addTicketDependency(cdb, a.id, b.id);
  assert.deepEqual(removeTicketDependency(cdb, a.id, b.id), { ok: true, removed: true });
  assert.deepEqual(removeTicketDependency(cdb, a.id, b.id), { ok: true, removed: false });
  assert.equal(edgeCount(cdb), 0);
  cdb.close();
});

test('open_ticket(dependsOn): 先行への辺が作られ、存在しない id なら何も作られない', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const b = openTicket(cdb, { title: 'B', dependsOn: [a.id, a.id] });
  assert.deepEqual(ticketDependencies(cdb, b.id).depends_on.map((t) => t.id), [a.id]);

  const before = listTickets(cdb).length;
  assert.throws(() => openTicket(cdb, { title: 'C', dependsOn: [a.id, 'missing'] }), TicketDependencyError);
  assert.equal(listTickets(cdb).length, before);
  assert.equal(edgeCount(cdb), 1);
  cdb.close();
});

test('list_tickets: depends_on と blocked_by_open を返す', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const b = openTicket(cdb, { title: 'B', dependsOn: [a.id] });
  let items = listTickets(cdb);
  const bi = items.find((t) => t.id === b.id)!;
  assert.deepEqual(bi.depends_on, [{ id: a.id, status: 'open' }]);
  assert.equal(bi.blocked_by_open, 1);
  assert.equal(items.find((t) => t.id === a.id)!.blocked_by_open, 0);
  closeTicketOnMerge(cdb, a.id);
  items = listTickets(cdb);
  assert.equal(items.find((t) => t.id === b.id)!.blocked_by_open, 0);
  cdb.close();
});

test('先行未完了でも update_ticket / claim は成功し、warnings が付く (warn-never-block)', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const b = openTicket(cdb, { title: 'B', dependsOn: [a.id] });
  const r = updateTicket(cdb, { ticketId: b.id, expectedVersion: b.version, status: 'in_progress' });
  assert.ok(r.ok);
  const w = ticketWarnings(cdb, b.id);
  assert.equal(w.warnings?.[0].code, 'open_predecessor_tickets');
  assert.deepEqual(w.warnings?.[0].tickets.map((t) => t.id), [a.id]);

  const t = createTask(cdb, { repo: 'r', title: 't', ticketId: b.id });
  const c = claimTask(cdb, t.id, 'agent-1', t.version);
  assert.ok(c.ok);

  closeTicketOnMerge(cdb, a.id);
  assert.deepEqual(ticketWarnings(cdb, b.id), {});
  assert.deepEqual(ticketWarnings(cdb, null), {});
  cdb.close();
});

test('先行チケット close で後続の担当者へ wake が届く (updateTicket / closeTicketOnMerge)', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const b = openTicket(cdb, { title: 'B', dependsOn: [a.id] });
  updateTicket(cdb, { ticketId: b.id, expectedVersion: b.version, assignee: 'agent-b' });
  const a2 = getTicket(cdb, a.id)!;
  updateTicket(cdb, { ticketId: a.id, expectedVersion: a2.version, status: 'closed' });
  const wakes = takePendingWakes(cdb, 'agent-b', 'ticket_ready');
  assert.equal(wakes.length, 1);
  assert.deepEqual(JSON.parse(wakes[0].payload!), {
    reason: 'ticket_dependency_done',
    ticket: a.id,
    ready_ticket: b.id,
  });

  // closeTicketOnMerge 経路
  const c = openTicket(cdb, { title: 'C' });
  const d = openTicket(cdb, { title: 'D', dependsOn: [c.id] });
  updateTicket(cdb, { ticketId: d.id, expectedVersion: d.version, assignee: 'agent-d' });
  closeTicketOnMerge(cdb, c.id);
  assert.equal(takePendingWakes(cdb, 'agent-d', 'ticket_ready').length, 1);
  cdb.close();
});

test('wake: 担当者なし / 他の先行が未完了の間は届かない', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const x = openTicket(cdb, { title: 'X' });
  const b = openTicket(cdb, { title: 'B', dependsOn: [a.id, x.id] });
  // 担当者なし
  closeTicketOnMerge(cdb, a.id);
  assert.equal((cdb.db.prepare('SELECT COUNT(*) AS n FROM wakes').get() as { n: number }).n, 0);
  // 担当者あり、ただし X が未完了の間は通知しない → X が閉じた時点で通知
  const b1 = getTicket(cdb, b.id)!;
  updateTicket(cdb, { ticketId: b.id, expectedVersion: b1.version, assignee: 'agent-b' });
  assert.equal((cdb.db.prepare('SELECT COUNT(*) AS n FROM wakes').get() as { n: number }).n, 0);
  closeTicketOnMerge(cdb, x.id);
  assert.equal(takePendingWakes(cdb, 'agent-b', 'ticket_ready').length, 1);
  cdb.close();
});

test('ticket_edges: チケット削除で辺が CASCADE 削除される', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const b = openTicket(cdb, { title: 'B', dependsOn: [a.id] });
  cdb.db.prepare('DELETE FROM tickets WHERE id = ?').run(a.id);
  assert.equal(edgeCount(cdb), 0);
  assert.equal(getTicket(cdb, b.id)!.id, b.id);
  cdb.close();
});

test('wake: closed への再更新では重複通知しない', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const b = openTicket(cdb, { title: 'B', dependsOn: [a.id] });
  updateTicket(cdb, { ticketId: b.id, expectedVersion: b.version, assignee: 'agent-b' });
  const a1 = getTicket(cdb, a.id)!;
  const r1 = updateTicket(cdb, { ticketId: a.id, expectedVersion: a1.version, status: 'closed' });
  assert.ok(r1.ok);
  const a2 = getTicket(cdb, a.id)!;
  // closed のまま再度 closed を送っても通知は増えない
  const r2 = updateTicket(cdb, { ticketId: a.id, expectedVersion: a2.version, status: 'closed' });
  assert.ok(r2.ok);
  assert.equal(takePendingWakes(cdb, 'agent-b', 'ticket_ready').length, 1);
  cdb.close();
});

test('blocked_by_open: list_tickets と read 系 (ticketDependencies) で同じ件数を返す', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const x = openTicket(cdb, { title: 'X' });
  const b = openTicket(cdb, { title: 'B', dependsOn: [a.id, x.id] });
  const open = (id: string) =>
    ticketDependencies(cdb, id).depends_on.filter((t) => t.status !== 'closed').length;
  const fromList = () => listTickets(cdb).find((t) => t.id === b.id)!.blocked_by_open;
  assert.equal(typeof fromList(), 'number');
  assert.equal(fromList(), 2);
  assert.equal(fromList(), open(b.id));
  closeTicketOnMerge(cdb, a.id);
  assert.equal(fromList(), 1);
  assert.equal(fromList(), open(b.id));
  cdb.close();
});

test('wake: 複数先行の最後の 1 件が close された時点で 1 回だけ通知する', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const x = openTicket(cdb, { title: 'X' });
  const b = openTicket(cdb, { title: 'B', dependsOn: [a.id, x.id] });
  updateTicket(cdb, { ticketId: b.id, expectedVersion: b.version, assignee: 'agent-b' });
  const a1 = getTicket(cdb, a.id)!;
  updateTicket(cdb, { ticketId: a.id, expectedVersion: a1.version, status: 'closed' });
  assert.equal(takePendingWakes(cdb, 'agent-b', 'ticket_ready').length, 0);
  const x1 = getTicket(cdb, x.id)!;
  updateTicket(cdb, { ticketId: x.id, expectedVersion: x1.version, status: 'closed' });
  const wakes = takePendingWakes(cdb, 'agent-b', 'ticket_ready');
  assert.equal(wakes.length, 1);
  assert.equal(JSON.parse(wakes[0].payload!).ticket, x.id);
  cdb.close();
});

test('wake: 後続チケット配下の未完了タスクの担当者にも ticket_ready が届く (重複排除、done/abandoned は除外)', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const b = openTicket(cdb, { title: 'B', dependsOn: [a.id] });
  // チケット担当者ラベルは人名、タスクは別のエージェント
  updateTicket(cdb, { ticketId: b.id, expectedVersion: b.version, assignee: 'alice' });
  const t1 = createTask(cdb, { repo: 'app', title: 't1', ticketId: b.id });
  const t2 = createTask(cdb, { repo: 'app', title: 't2', ticketId: b.id });
  const t3 = createTask(cdb, { repo: 'app', title: 't3', ticketId: b.id });
  const t4 = createTask(cdb, { repo: 'app', title: 't4', ticketId: b.id });
  const setAssignee = cdb.db.prepare('UPDATE tasks SET assignee = ?, status = ? WHERE id = ?');
  setAssignee.run('agent-1', 'in_progress', t1.id);
  setAssignee.run('agent-1', 'in_progress', t2.id); // 同じ担当は 1 回だけ
  setAssignee.run('agent-done', 'done', t3.id); // 完了済みは対象外
  setAssignee.run('agent-ab', 'abandoned', t4.id); // abandoned も対象外
  closeTicketOnMerge(cdb, a.id);
  assert.equal(takePendingWakes(cdb, 'agent-1', 'ticket_ready').length, 1);
  assert.equal(takePendingWakes(cdb, 'alice', 'ticket_ready').length, 1);
  assert.equal(takePendingWakes(cdb, 'agent-done', 'ticket_ready').length, 0);
  assert.equal(takePendingWakes(cdb, 'agent-ab', 'ticket_ready').length, 0);
  cdb.close();
});

test('wake: チケット担当者がなくてもタスク担当者がいれば通知する', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const b = openTicket(cdb, { title: 'B', dependsOn: [a.id] });
  const t = createTask(cdb, { repo: 'app', title: 't', ticketId: b.id });
  cdb.db.prepare(`UPDATE tasks SET assignee = 'agent-t', status = 'in_progress' WHERE id = ?`).run(t.id);
  closeTicketOnMerge(cdb, a.id);
  assert.equal(takePendingWakes(cdb, 'agent-t', 'ticket_ready').length, 1);
  cdb.close();
});

test('wake: ticket_ready は task_ready として取れず、task_ready は混ざらない', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const b = openTicket(cdb, { title: 'B', dependsOn: [a.id] });
  updateTicket(cdb, { ticketId: b.id, expectedVersion: b.version, assignee: 'agent-b' });
  closeTicketOnMerge(cdb, a.id);
  assert.equal(takePendingWakes(cdb, 'agent-b', 'task_ready').length, 0);
  assert.equal(takePendingWakes(cdb, 'agent-b', 'ticket_ready').length, 1);
  cdb.close();
});

test('remove_ticket_dependency: 最後の未完了の先行を外すと後続へ通知する', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const x = openTicket(cdb, { title: 'X' });
  const b = openTicket(cdb, { title: 'B', dependsOn: [a.id, x.id] });
  updateTicket(cdb, { ticketId: b.id, expectedVersion: b.version, assignee: 'agent-b' });
  closeTicketOnMerge(cdb, a.id);
  assert.equal(takePendingWakes(cdb, 'agent-b', 'ticket_ready').length, 0);
  // X が未完了で残っている。X を外すと unblock される
  removeTicketDependency(cdb, x.id, b.id);
  const wakes = takePendingWakes(cdb, 'agent-b', 'ticket_ready');
  assert.equal(wakes.length, 1);
  assert.equal(JSON.parse(wakes[0].payload!).ready_ticket, b.id);
  // 存在しない辺の削除では通知しない
  removeTicketDependency(cdb, x.id, b.id);
  assert.equal(takePendingWakes(cdb, 'agent-b', 'ticket_ready').length, 0);
  cdb.close();
});

test('remove_ticket_dependency: 他の未完了の先行が残る / 後続が closed なら通知しない', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const x = openTicket(cdb, { title: 'X' });
  const b = openTicket(cdb, { title: 'B', dependsOn: [a.id, x.id] });
  updateTicket(cdb, { ticketId: b.id, expectedVersion: b.version, assignee: 'agent-b' });
  removeTicketDependency(cdb, a.id, b.id); // X がまだ未完了
  assert.equal(takePendingWakes(cdb, 'agent-b', 'ticket_ready').length, 0);
  closeTicketOnMerge(cdb, b.id);
  removeTicketDependency(cdb, x.id, b.id); // 後続が closed
  assert.equal(takePendingWakes(cdb, 'agent-b', 'ticket_ready').length, 0);
  cdb.close();
});

test('list_tickets: depends_on は作成順で、依存なしは空 / blocked_by_open と一致する (一括取得)', () => {
  const cdb = freshDb();
  const a = openTicket(cdb, { title: 'A' });
  const x = openTicket(cdb, { title: 'X' });
  const b = openTicket(cdb, { title: 'B', dependsOn: [x.id, a.id] });
  const c = openTicket(cdb, { title: 'C', dependsOn: [b.id] });
  closeTicketOnMerge(cdb, a.id);
  const list = listTickets(cdb);
  const byId = new Map(list.map((t) => [t.id, t]));
  assert.deepEqual(byId.get(a.id)!.depends_on, []);
  assert.equal(byId.get(a.id)!.blocked_by_open, 0);
  const sortById = (l: Array<{ id: string; status: string }>) =>
    [...l].sort((p, q) => p.id.localeCompare(q.id));
  assert.deepEqual(sortById(byId.get(b.id)!.depends_on), sortById([
    { id: a.id, status: 'closed' },
    { id: x.id, status: 'open' },
  ]));
  assert.equal(byId.get(b.id)!.blocked_by_open, 1);
  assert.deepEqual(byId.get(c.id)!.depends_on, [{ id: b.id, status: 'open' }]);
  for (const t of list) {
    assert.deepEqual(
      t.depends_on,
      ticketDependencies(cdb, t.id).depends_on.map((d) => ({ id: d.id, status: d.status })),
    );
  }
  cdb.close();
});
