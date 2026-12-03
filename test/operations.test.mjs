import assert from 'node:assert/strict';
import test from 'node:test';
import { createState, journal as _j } from '../src/domain/catalog.mjs';
import { createClock } from '../src/domain/clock.mjs';
import { ingest } from '../src/engine.mjs';
import { handleCabinetEvent, eventId } from '../src/domain/operations.mjs';

function catalog() {
  return {
    cells: [
      { id: 'A-1', evidence: 'tag' },
      { id: 'A-2', evidence: 'weight', errorG: 12 },
    ],
    loads: [
      { id: 'l12', cell: 'A-1', seal: 'S12' },
      { id: 'l13', cell: 'A-2', seal: 'S13', loadedG: 98, emptyG: 0 },
    ],
    orders: [{ id: 'P2', seals: ['S12', 'S13'] }],
  };
}

function freshState() {
  const state = createState(catalog());
  state.clock = createClock(() => 100);
  return state;
}

test('开门未拿/同次开门放回不扣减未领袋件', () => {
  const state = freshState();
  ingest(state, 'requests', { id: 'a1', action: 'grant', order: 'P2', point: 'A', loads: ['l12', 'l13'], validThrough: 180 });
  // A-1 开门后关门，封签仍在格内
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 1, operation: 'm1', load: 'l12', kind: 'opened' });
  const closed = ingest(state, 'cabinetEvents', { boot: 'a0', seq: 2, operation: 'm1', load: 'l12', kind: 'closed', seals: ['S12'] });
  assert.equal(closed.verdict, 'present');
  const load = state.loads.get('l12');
  assert.equal(load.outcome, null);
  assert.equal(load.physical, 'in-cell');
  // 取件权已耗尽（开过门），但袋件未核销
  const right = [...state.rights.values()].find(r => r.loadId === 'l12');
  assert.equal(right.status, 'exhausted');
});

test('封签格关门无封签即核销交付，且落审计依据', () => {
  const state = freshState();
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 1, operation: 'm1', load: 'l12', kind: 'opened' });
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 2, operation: 'm1', load: 'l12', kind: 'closed', seals: [] });
  const load = state.loads.get('l12');
  assert.equal(load.outcome, 'delivered');
  assert.equal(load.physical, 'out-of-cell');
  assert.ok(state.journal.some(f => f.type === 'delivery-confirmed' && f.basis === 'tag'));
});

test('重启/重发旧开门消息不会再次发出已耗尽的取件权', () => {
  const state = freshState();
  ingest(state, 'requests', { id: 'a1', action: 'grant', order: 'P2', point: 'A', loads: ['l12'], validThrough: 180 });
  const opened = { boot: 'a0', seq: 1, operation: 'm1', load: 'l12', kind: 'opened' };
  ingest(state, 'cabinetEvents', opened);
  // 完全相同的消息重发（重启后重放）
  const replay = ingest(state, 'cabinetEvents', { ...opened });
  assert.equal(replay.kind, 'duplicate');
  const right = [...state.rights.values()].find(r => r.loadId === 'l12');
  assert.equal(right.status, 'exhausted');
  // 同一 operation 的另一序号 opened 也不能再获得开门机会
  const second = ingest(state, 'cabinetEvents', { boot: 'a0', seq: 3, operation: 'm1', load: 'l12', kind: 'opened' });
  assert.equal(second.kind, 'reopen-blocked');
});

test('旧柜格传感记录不会被解释成后来一次装柜：消息按 load 身份归属', () => {
  const state = freshState();
  // 同一 cell 的两次装柜
  ingest(state, 'requests', { id: 'ld2', action: 'load', order: 'P9', point: 'A', load: 'l99', cell: 'A-1', seal: 'S99' });
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 1, operation: 'm1', load: 'l12', kind: 'opened' });
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 2, operation: 'm1', load: 'l12', kind: 'closed', seals: [] });
  // 旧事务消息属于 l12，l99 不受影响
  assert.equal(state.loads.get('l12').outcome, 'delivered');
  assert.equal(state.loads.get('l99').outcome, null);
  assert.equal(state.operations.get('m1').loadId, 'l12');
});

test('只收到门已关、缺少封签/称重读数时不推断交付，转证据不足', () => {
  const state = freshState();
  ingest(state, 'cabinetEvents', { boot: 'a1', seq: 1, operation: 'm2', load: 'l13', kind: 'opened' });
  const result = ingest(state, 'cabinetEvents', { boot: 'a1', seq: 2, operation: 'm2', load: 'l13', kind: 'closed' });
  assert.equal(result.verdict, 'unknown');
  assert.equal(state.loads.get('l13').outcome, null);
  assert.ok(state.journal.some(f => f.type === 'evidence-incomplete'));
});

test('称重格读数在误差区无法判定时保持未决', () => {
  const state = freshState();
  // 构造误差覆盖：errorG 拉大到 60，98g 与 0g 区间重叠
  state.cells.get('A-2').errorG = 60;
  ingest(state, 'cabinetEvents', { boot: 'a1', seq: 1, operation: 'm2', load: 'l13', kind: 'opened' });
  const result = ingest(state, 'cabinetEvents', { boot: 'a1', seq: 2, operation: 'm2', load: 'l13', kind: 'closed', grams: 50 });
  assert.equal(result.verdict, 'unknown');
  assert.equal(state.loads.get('l13').outcome, null);
});

test('未见证 opened 的关门消息不推断交付', () => {
  const state = freshState();
  const result = ingest(state, 'cabinetEvents', { boot: 'a2', seq: 9, operation: 'm9', load: 'l12', kind: 'closed', seals: [] });
  assert.equal(result.kind, 'closed');
  assert.equal(result.verdict, 'unknown');
  assert.equal(state.loads.get('l12').outcome, null);
  assert.ok(state.journal.some(f => f.type === 'closed-without-open-witness'));
});
