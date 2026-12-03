import assert from 'node:assert/strict';
import test from 'node:test';
import { createState } from '../src/domain/catalog.mjs';
import { createClock } from '../src/domain/clock.mjs';
import { ingest } from '../src/engine.mjs';
import { resumeAmend } from '../src/domain/amendments.mjs';

function freshState(offlinePoints = new Set()) {
  const state = createState({
    cells: [
      { id: 'A-1', evidence: 'tag' },
      { id: 'A-2', evidence: 'weight', errorG: 12 },
      { id: 'B-1', evidence: 'tag' },
    ],
    loads: [
      { id: 'l12', cell: 'A-1', seal: 'S12' },
      { id: 'l13', cell: 'A-2', seal: 'S13', loadedG: 98, emptyG: 0 },
    ],
    orders: [{ id: 'P2', seals: ['S12', 'S13'] }],
  });
  state.clock = createClock(() => 100);
  state.offlinePoints = offlinePoints;
  return state;
}

test('两袋均可停发时形成完整改领单', () => {
  const state = freshState();
  ingest(state, 'requests', { id: 'a1', action: 'grant', order: 'P2', point: 'A', loads: ['l12', 'l13'], validThrough: 180 });
  const result = ingest(state, 'requests', { id: 'am1', action: 'amend', order: 'P2', point: 'B', seals: ['S12', 'S13'] });
  assert.equal(result.amendment.status, 'complete');
  assert.deepEqual(result.amendment.items.map(i => i.seal).sort(), ['S12', 'S13']);
  assert.equal(result.amendment.blocked.length, 0);
});

test('一袋开门未决、一袋可停发时形成可办理的部分改领单', () => {
  const state = freshState();
  ingest(state, 'requests', { id: 'a1', action: 'grant', order: 'P2', point: 'A', loads: ['l12', 'l13'], validThrough: 180 });
  // l12 已开门，关门证据未决（tag 格还没关门）
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 1, operation: 'm1', load: 'l12', kind: 'opened' });
  const result = ingest(state, 'requests', { id: 'am1', action: 'amend', order: 'P2', point: 'B', seals: ['S12', 'S13'] });
  assert.equal(result.amendment.status, 'partial');
  assert.deepEqual(result.amendment.items.map(i => i.seal), ['S13']);
  const blocked = result.amendment.blocked.find(b => b.seal === 'S12');
  assert.equal(blocked.code, 'door-open-unresolved');
  assert.ok(blocked.operation === 'm1');
});

test('第一份撤销答复落账后，柜机重连补交门内证据可继续原变更', () => {
  const state = freshState();
  ingest(state, 'requests', { id: 'a1', action: 'grant', order: 'P2', point: 'A', loads: ['l12', 'l13'], validThrough: 180 });
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 1, operation: 'm1', load: 'l12', kind: 'opened' });
  const first = ingest(state, 'requests', { id: 'am1', action: 'amend', order: 'P2', point: 'B', seals: ['S12', 'S13'] });
  assert.equal(first.amendment.status, 'partial');

  // 柜机重连，补交关门证据：S12 确实出柜，按原交接核销
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 2, operation: 'm1', load: 'l12', kind: 'closed', seals: [] });
  assert.equal(state.loads.get('l12').outcome, 'delivered');

  const out = resumeAmend(state, 'am1');
  assert.equal(out.amendment.status, 'complete');
  // S12 已交付，进入历史而不是改投
  assert.ok(out.amendment.history.some(h => h.seal === 'S12' && h.resolvedTo === 'delivered'));
  assert.equal(out.amendment.blocked.length, 0);
});

test('证据不足的袋件须柜员复核解除，复核后空格可再用', () => {
  const state = freshState();
  ingest(state, 'requests', { id: 'a1', action: 'grant', order: 'P2', point: 'A', loads: ['l13'], validThrough: 180 });
  // 开门后关门，但称重格没有读数
  ingest(state, 'cabinetEvents', { boot: 'a1', seq: 1, operation: 'm2', load: 'l13', kind: 'opened' });
  ingest(state, 'cabinetEvents', { boot: 'a1', seq: 2, operation: 'm2', load: 'l13', kind: 'closed' });
  const result = ingest(state, 'requests', { id: 'am2', action: 'amend', order: 'P2', point: 'B', seals: ['S13'] });
  assert.equal(result.amendment.blocked[0].code, 'evidence-incomplete');

  // 柜员扫码收回实物
  ingest(state, 'clerkChecks', { id: 'chk70', load: 'l13', scan: 'S13', action: 'returned' });
  assert.equal(state.loads.get('l13').outcome, 'returned');
  const out = resumeAmend(state, 'am2');
  // 已收回的袋件退出改领流程
  assert.ok(out.amendment.history.some(h => h.seal === 'S13'));
});

test('柜机失联时阻断改投并给出解除条件，重连回执后解除', () => {
  const offline = new Set(['A']);
  const state = freshState(offline);
  ingest(state, 'requests', { id: 'a1', action: 'grant', order: 'P2', point: 'A', loads: ['l12'], validThrough: 180 });
  const result = ingest(state, 'requests', { id: 'am3', action: 'amend', order: 'P2', point: 'B', seals: ['S12'] }, { offlinePoints: offline });
  assert.equal(result.amendment.blocked[0].code, 'cabinet-offline');
  assert.ok(result.amendment.blocked[0].release.includes('重连'));

  // 柜机重连（离线点移除）后续办
  offline.delete('A');
  const out = resumeAmend(state, 'am3', { offlinePoints: offline });
  assert.equal(out.amendment.status, 'complete');
  assert.equal([...state.rights.values()][0].status, 'stopped');
});

test('已完成交付的袋件不能被改领或收回覆盖', () => {
  const state = freshState();
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 1, operation: 'm1', load: 'l12', kind: 'opened' });
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 2, operation: 'm1', load: 'l12', kind: 'closed', seals: [] });
  assert.equal(state.loads.get('l12').outcome, 'delivered');
  const result = ingest(state, 'requests', { id: 'am4', action: 'amend', order: 'P2', point: 'B', seals: ['S12'] });
  assert.equal(result.amendment.blocked[0].code, 'already-delivered');
  // 迟到的柜员收回也不能覆盖
  const clerk = ingest(state, 'clerkChecks', { id: 'chk9', load: 'l12', scan: 'S12', action: 'returned' });
  assert.equal(clerk.kind, 'ignored-delivered');
  assert.equal(state.loads.get('l12').outcome, 'delivered');
});

test('重复的改领请求幂等', () => {
  const state = freshState();
  ingest(state, 'requests', { id: 'am5', action: 'amend', order: 'P2', point: 'B', seals: ['S12'] });
  const again = ingest(state, 'requests', { id: 'am5', action: 'amend', order: 'P2', point: 'B', seals: ['S12'] });
  assert.equal(again.kind, 'duplicate');
  assert.equal(state.amendments.size, 1);
});
