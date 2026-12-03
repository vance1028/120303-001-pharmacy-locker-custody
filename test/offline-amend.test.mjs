import assert from 'node:assert/strict';
import test from 'node:test';
import { createState } from '../src/domain/catalog.mjs';
import { createClock } from '../src/domain/clock.mjs';
import { ingest, buildViews } from '../src/engine.mjs';
import { canOpen, anchorClock, RIGHT_BLOCKERS } from '../src/domain/rights.mjs';

function freshAgentState() {
  const state = createState({
    cells: [{ id: 'A-1', evidence: 'tag' }, { id: 'A-2', evidence: 'weight', errorG: 12 }],
    loads: [
      { id: 'l12', cell: 'A-1', seal: 'S12' },
      { id: 'l13', cell: 'A-2', seal: 'S13', loadedG: 98, emptyG: 0 },
    ],
    orders: [{ id: 'P2', seals: ['S12', 'S13'] }],
  });
  state.point = 'A'; // 柜端代理视角
  state.clock = createClock(() => 100);
  anchorClock(state, 'a0', 100);
  return state;
}

test('柜机断网时本地收到 amend：仍锁着的权立即停发，已开门的权给阻断', () => {
  const state = freshAgentState();
  ingest(state, 'requests', { id: 'a1', action: 'grant', order: 'P2', point: 'A', loads: ['l12', 'l13'], validThrough: 180 });
  // l12 已开门（离线期间发生），l13 仍锁着
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 1, operation: 'm1', load: 'l12', kind: 'opened' });

  // 断网期间 amend 到达柜端（local 上下文，不依赖后台）
  const local = ingest(state, 'requests',
    { id: 'am1', action: 'amend', order: 'P2', point: 'B', seals: ['S12', 'S13'] },
    { local: true });

  // l13 的权被本地停发，l12 已见证 opened、开门机会耗尽，无法阻止
  assert.deepEqual(local.stopped.sort(), ['a1#l13']);
  assert.equal(local.blocked.find(b => b.seal === 'S12').code, RIGHT_BLOCKERS.EXHAUSTED);

  // 停发后 l13 不能再开门；l12 的权已耗尽
  const r13 = [...state.rights.values()].find(r => r.loadId === 'l13');
  assert.equal(canOpen(state, r13, 110).reason, RIGHT_BLOCKERS.STOPPED);
  const r12 = [...state.rights.values()].find(r => r.loadId === 'l12');
  assert.equal(r12.status, 'exhausted');
});

test('本地 amend 与后台 amend 对同一请求都幂等，不重复停发', () => {
  const state = freshAgentState();
  ingest(state, 'requests', { id: 'a1', action: 'grant', order: 'P2', point: 'A', loads: ['l13'], validThrough: 180 });
  const req = { id: 'am1', action: 'amend', order: 'P2', point: 'B', seals: ['S13'] };
  ingest(state, 'requests', req, { local: true });
  // 同请求 id 重发（后台补送）走请求幂等
  const again = ingest(state, 'requests', req, { local: true });
  assert.equal(again.kind, 'duplicate');
  const r13 = [...state.rights.values()].find(r => r.loadId === 'l13');
  assert.equal(r13.status, 'stopped');
});

test('离线开门后柜机补交关门证据：确实出柜的核销，证据不足的挂复核，互不影响', () => {
  const state = freshAgentState();
  ingest(state, 'requests', { id: 'a1', action: 'grant', order: 'P2', point: 'A', loads: ['l12', 'l13'], validThrough: 180 });
  // 两个门都在离线期间打开
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 1, operation: 'm1', load: 'l12', kind: 'opened' });
  ingest(state, 'cabinetEvents', { boot: 'a1', seq: 1, operation: 'm2', load: 'l13', kind: 'opened' });
  // 重连后补交关门：l12 封签格读数为空 => 交付；l13 称重格无读数 => 证据不足
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 2, operation: 'm1', load: 'l12', kind: 'closed', seals: [] });
  ingest(state, 'cabinetEvents', { boot: 'a1', seq: 2, operation: 'm2', load: 'l13', kind: 'closed' });

  const views = buildViews(state);
  const l12 = views.loads.find(l => l.loadId === 'l12');
  const l13 = views.loads.find(l => l.loadId === 'l13');
  assert.equal(l12.outcome, 'delivered');
  assert.equal(l12.provedBy, 'a0#2');
  assert.equal(l13.outcome, null); // 证据不足，不核销
  assert.ok(state.journal.some(f => f.type === 'evidence-incomplete' && f.loadId === 'l13'));
});
