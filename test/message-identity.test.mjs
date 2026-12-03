import assert from 'node:assert/strict';
import test from 'node:test';
import { createState } from '../src/domain/catalog.mjs';
import { createClock } from '../src/domain/clock.mjs';
import { ingest } from '../src/engine.mjs';

function freshState() {
  const state = createState({
    cells: [
      { id: 'A-1', evidence: 'tag' },
      { id: 'A-2', evidence: 'weight', errorG: 12 },
    ],
    loads: [
      { id: 'l12', cell: 'A-1', seal: 'S12' },
      { id: 'l13', cell: 'A-2', seal: 'S13', loadedG: 98, emptyG: 0 },
    ],
    orders: [],
  });
  state.clock = createClock(() => 100);
  return state;
}

test('缺失中间序号：只收到 seq=9 的关门，缺失的 opened 不能推断结果', () => {
  const state = freshState();
  // 没有 seq=8 opened，直接来 seq=9 closed（即使封签读数为空）
  const result = ingest(state, 'cabinetEvents', {
    boot: 'a0', seq: 9, operation: 'm1', load: 'l12', kind: 'closed', seals: [],
  });
  assert.equal(result.verdict, 'unknown');
  assert.equal(state.loads.get('l12').outcome, null);
  assert.ok(state.journal.some(f => f.type === 'closed-without-open-witness'));
});

test('断网后乱序到达：seq 顺序与发送顺序不同，按身份而非 seq 判定', () => {
  const state = freshState();
  // 先到 seq=2 closed，后到 seq=1 opened（断网重发导致乱序）
  const closed = ingest(state, 'cabinetEvents', {
    boot: 'a1', seq: 2, operation: 'm2', load: 'l13', kind: 'closed',
  });
  assert.equal(closed.verdict, 'unknown'); // 先到关门，缺 opened 见证
  const opened = ingest(state, 'cabinetEvents', {
    boot: 'a1', seq: 1, operation: 'm2', load: 'l13', kind: 'opened',
  });
  assert.equal(opened.kind, 'opened');
  // 袋件仍未核销：乱序的关门不能追溯成交付
  assert.equal(state.loads.get('l13').outcome, null);
});

test('同一 boot/seq 重复（资料中的重放）严格幂等', () => {
  const state = freshState();
  const event = { boot: 'a0', seq: 11, operation: 'm1', load: 'l12', kind: 'closed', seals: [] };
  // 先补 opened 让关门有见证
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 9, operation: 'm1', load: 'l12', kind: 'opened' });
  const first = ingest(state, 'cabinetEvents', event);
  assert.equal(first.verdict, 'delivered');
  // 资料里 a0#11 出现两次：第二次必须幂等
  const second = ingest(state, 'cabinetEvents', { ...event });
  assert.equal(second.kind, 'duplicate');
  // 交付只确认一次
  assert.equal(state.journal.filter(f => f.type === 'delivery-confirmed').length, 1);
  assert.equal(state.loads.get('l12').outcome, 'delivered');
});

test('不同 boot 的相同 seq 是不同消息，不被误判为重复', () => {
  const state = freshState();
  // 两个 boot 各有 seq=1，身份不同
  const e1 = ingest(state, 'cabinetEvents', { boot: 'a0', seq: 1, operation: 'm1', load: 'l12', kind: 'opened' });
  const e2 = ingest(state, 'cabinetEvents', { boot: 'a1', seq: 1, operation: 'm2', load: 'l13', kind: 'opened' });
  assert.equal(e1.kind, 'opened');
  assert.equal(e2.kind, 'opened');
  assert.notEqual(e1.operation, e2.operation);
});
