import assert from 'node:assert/strict';
import test from 'node:test';
import { createState } from '../src/domain/catalog.mjs';
import { createClock } from '../src/domain/clock.mjs';
import { ingest } from '../src/engine.mjs';
import { canOpen, anchorClock, RIGHT_BLOCKERS } from '../src/domain/rights.mjs';

function stateWithClock(current) {
  const state = createState({
    cells: [{ id: 'A-1', evidence: 'tag' }],
    loads: [{ id: 'l12', cell: 'A-1', seal: 'S12' }],
    orders: [{ id: 'P2', seals: ['S12'] }],
  });
  const box = { t: current };
  state.clock = createClock(() => box.t);
  state.advance = seconds => { box.t += seconds; };
  state.time = () => box.t;
  return state;
}

test('未联机锚定时，离线权期限不可判断，拒绝开门', () => {
  const state = stateWithClock(10);
  ingest(state, 'requests', { id: 'a1', action: 'grant', order: 'P2', point: 'A', loads: ['l12'], validThrough: 180 });
  const right = [...state.rights.values()][0];
  const decision = canOpen(state, right, state.time());
  assert.equal(decision.ok, false);
  assert.equal(decision.reason, RIGHT_BLOCKERS.CLOCK_UNANCHORED);
});

test('联机锚定后可在有效期内开门，超期拒绝', () => {
  const state = stateWithClock(100);
  ingest(state, 'requests', { id: 'a1', action: 'grant', order: 'P2', point: 'A', loads: ['l12'], validThrough: 180 });
  const right = [...state.rights.values()][0];
  anchorClock(state, 'a0', state.time()); // 锚定在 100，期限到 280
  assert.equal(canOpen(state, right, 150).ok, true);
  state.advance(200); // 现在 300 > 280
  assert.equal(canOpen(state, right, state.time()).ok, false);
});

test('设备复位清空计时锚，恢复离线权限前须重新联机', () => {
  const state = stateWithClock(100);
  ingest(state, 'requests', { id: 'a1', action: 'grant', order: 'P2', point: 'A', loads: ['l12'], validThrough: 180 });
  anchorClock(state, 'a0', 100);
  const right = [...state.rights.values()][0];
  assert.equal(canOpen(state, right, 120).ok, true);
  state.clock.reset();
  assert.equal(canOpen(state, right, 120).reason, RIGHT_BLOCKERS.CLOCK_UNANCHORED);
  // 新计时段重新联机锚定后恢复
  anchorClock(state, 'a1', 120);
  assert.equal(canOpen(state, right, 130).ok, true);
});

test('撤销只能停发仍锁着的权，已开门的权给出阻断原因', () => {
  const state = stateWithClock([100]);
  anchorClock(state, 'a0', 100);
  ingest(state, 'requests', { id: 'a1', action: 'grant', order: 'P2', point: 'A', loads: ['l12'], validThrough: 180 });
  const right = [...state.rights.values()][0];
  // 开门
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 1, operation: 'm1', load: 'l12', kind: 'opened' });
  assert.equal(right.status, 'exhausted');
  // 撤销到达：无法可靠阻止该门
  const result = ingest(state, 'requests', { id: 'a2', action: 'amend', order: 'P2', point: 'B', seals: ['S12'] });
  assert.equal(result.kind, 'amend-decided');
  assert.equal(result.amendment.blocked[0].code, 'door-open-unresolved');
  assert.ok(result.amendment.blocked[0].release.includes('回执'));
});

test('同一袋件不能同时在两个柜点可领取：改领停发原柜点权', () => {
  const state = stateWithClock([100]);
  anchorClock(state, 'a0', 100);
  ingest(state, 'requests', { id: 'a1', action: 'grant', order: 'P2', point: 'A', loads: ['l12'], validThrough: 180 });
  const before = ingest(state, 'requests', { id: 'a2', action: 'amend', order: 'P2', point: 'B', seals: ['S12'] });
  assert.equal(before.amendment.status, 'complete');
  const right = [...state.rights.values()][0];
  assert.equal(right.status, 'stopped');
  assert.equal(canOpen(state, right, 100).reason, RIGHT_BLOCKERS.STOPPED);
});
