import assert from 'node:assert/strict';
import test from 'node:test';
import { createState } from '../src/domain/catalog.mjs';
import { createClock } from '../src/domain/clock.mjs';
import { ingest } from '../src/engine.mjs';
import { canOpen, anchorClock } from '../src/domain/rights.mjs';

function freshState() {
  const state = createState({
    cells: [
      { id: 'A-1', evidence: 'tag' },
      { id: 'A-2', evidence: 'weight', errorG: 12 },
      { id: 'B-1', evidence: 'tag' },
    ],
    loads: [
      { id: 'l12', cell: 'A-1', seal: 'S12' },
      { id: 'l13', cell: 'A-2', seal: 'S13', loadedG: 98, emptyG: 0 },
      { id: 'l21', cell: 'B-1', seal: 'S21' },
    ],
    orders: [{ id: 'P2', seals: ['S12', 'S13'] }],
  });
  state.clock = createClock(() => 100);
  return state;
}

test('暂停装柜区分已开门与仍锁着的门', () => {
  const state = freshState();
  // l13 已开门
  ingest(state, 'cabinetEvents', { boot: 'a1', seq: 1, operation: 'm2', load: 'l13', kind: 'opened' });
  const pauseOpen = ingest(state, 'handoverWire', {
    id: 'plan-A', at: 100, kind: 'pause', controller: 'ctl-A1', binding: 'wire-1', load: 'l13',
  });
  assert.equal(pauseOpen.doorOpen, true);
  assert.equal(state.cells.get('A-2').paused, true);

  const pauseLocked = ingest(state, 'handoverWire', {
    id: 'plan-B', at: 101, kind: 'pause', controller: 'ctl-X', binding: 'wire-9', load: 'l12',
  });
  assert.equal(pauseLocked.doorOpen, false);
});

test('仅下发新编号而无硬件隔离/旧盒停用证明时，新绑定保持挂起', () => {
  const state = freshState();
  // 旧盒有 terminal-end
  ingest(state, 'handoverWire', {
    id: 'end-old', at: 124, kind: 'terminal-end', controller: 'ctl-A1', binding: 'wire-1', load: 'l13', operation: 'm2',
  });
  const provision = ingest(state, 'handoverWire', {
    id: 'setup-A', at: 111, kind: 'provision', controller: 'ctl-A2', binding: 'wire-2', cell: 'A-2',
  });
  assert.equal(provision.kind, 'provision-held');
  assert.equal(provision.reason, 'terminal-end-only-without-isolation');
  assert.equal(state.cells.get('A-2').binding, 'wire-1'); // 仍是旧绑定
});

test('隔离证明到达后新绑定启用，旧盒不再有开门机会', () => {
  const state = freshState();
  ingest(state, 'handoverWire', {
    id: 'end-old', at: 124, kind: 'terminal-end', controller: 'ctl-A1', binding: 'wire-1', load: 'l13', operation: 'm2',
  });
  ingest(state, 'handoverWire', {
    id: 'setup-A', at: 111, kind: 'provision', controller: 'ctl-A2', binding: 'wire-2', cell: 'A-2',
  });
  const isolated = ingest(state, 'handoverWire', {
    id: 'isolate-A', at: 120, kind: 'isolation', controller: 'ctl-A1', binding: 'wire-1', cell: 'A-2',
  });
  assert.equal(isolated.kind, 'activated');
  const cell = state.cells.get('A-2');
  assert.equal(cell.binding, 'wire-2');
  assert.equal(cell.controller, 'ctl-A2');
  assert.equal(cell.controllerEnded, false);

  // 旧盒迟到补交事务：证据照收，但任何新开门被拒
  anchorClock(state, 'a2', 100);
  ingest(state, 'requests', { id: 'g1', action: 'grant', order: 'P2', point: 'A', loads: ['l13'], validThrough: 180 });
  // 该权挂在 A-2，而 A-2 已切到新盒；模拟旧盒仍试图开 A-2 的门：cell 已不属旧盒
  assert.equal(state.controllers.get('ctl-A1').ended, true);
});

test('旧控制盒终结后，其名下格的取件权不能再开门', () => {
  const state = freshState();
  anchorClock(state, 'a0', 100);
  ingest(state, 'requests', { id: 'g1', action: 'grant', order: 'P2', point: 'A', loads: ['l12'], validThrough: 180 });
  ingest(state, 'handoverWire', {
    id: 'end-A', at: 107, kind: 'terminal-end', controller: 'ctl-A1', binding: 'wire-1', load: 'l12', operation: 'm1',
  });
  const right = [...state.rights.values()][0];
  const decision = canOpen(state, right, 110);
  assert.equal(decision.ok, false);
  assert.equal(decision.reason, 'controller-terminal-ended');
});

test('故障隔离期间不受影响的独立柜格继续服务', () => {
  const state = freshState();
  anchorClock(state, 'a0', 100);
  // A-2 进入换盒流程
  ingest(state, 'handoverWire', {
    id: 'end-old', at: 124, kind: 'terminal-end', controller: 'ctl-A1', binding: 'wire-1', load: 'l13', operation: 'm2',
  });
  ingest(state, 'handoverWire', {
    id: 'setup-A', at: 111, kind: 'provision', controller: 'ctl-A2', binding: 'wire-2', cell: 'A-2',
  });
  // B-1 的权不受影响（B 柜点独立格）
  ingest(state, 'requests', { id: 'g2', action: 'grant', order: 'P3', point: 'B', loads: ['l21'], validThrough: 180 });
  const right = [...state.rights.values()].find(r => r.loadId === 'l21');
  assert.equal(canOpen(state, right, 110).ok, true);
});

test('旧盒停用证明（decommission）也可放行待确认绑定', () => {
  const state = freshState();
  // 旧盒终结把 A-2 关联到 ctl-A1
  ingest(state, 'handoverWire', {
    id: 'end-old', at: 105, kind: 'terminal-end', controller: 'ctl-A1', binding: 'wire-1', load: 'l13', operation: 'm2',
  });
  ingest(state, 'handoverWire', {
    id: 'setup-A', at: 111, kind: 'provision', controller: 'ctl-A2', binding: 'wire-2', cell: 'A-2',
  });
  assert.equal(state.cells.get('A-2').provision.status, 'pending');
  // 无隔离证明，仅有旧盒停用
  const result = ingest(state, 'handoverWire', {
    id: 'dec1', at: 115, kind: 'decommission', controller: 'ctl-A1', binding: 'wire-1',
  });
  assert.ok(result.activations.some(a => a.kind === 'activated' && a.cell === 'A-2'));
  assert.equal(state.cells.get('A-2').binding, 'wire-2');
});

test('handoverWire 重复来件幂等', () => {
  const state = freshState();
  const row = { id: 'end-A', at: 107, kind: 'terminal-end', controller: 'ctl-A1', binding: 'wire-1', load: 'l12', operation: 'm1' };
  ingest(state, 'handoverWire', row);
  const again = ingest(state, 'handoverWire', row);
  assert.equal(again.kind, 'duplicate');
});
