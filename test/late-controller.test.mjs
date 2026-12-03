import assert from 'node:assert/strict';
import test from 'node:test';
import { createState } from '../src/domain/catalog.mjs';
import { createClock } from '../src/domain/clock.mjs';
import { ingest } from '../src/engine.mjs';
import { acceptLateControllerEvidence } from '../src/domain/wire.mjs';

function freshState() {
  const state = createState({
    cells: [{ id: 'A-1', evidence: 'tag' }],
    loads: [{ id: 'l12', cell: 'A-1', seal: 'S12' }],
    orders: [{ id: 'P2', seals: ['S12'] }],
  });
  state.clock = createClock(() => 100);
  return state;
}

test('旧控制盒返修补交事务：证据被接受，但不再获得任何开门机会', () => {
  const state = freshState();
  // 旧盒已终结
  ingest(state, 'handoverWire', {
    id: 'end-A', at: 107, kind: 'terminal-end', controller: 'ctl-A1', binding: 'wire-1', load: 'l12', operation: 'm1',
  });
  // 旧盒迟到补交的开门/关门证据仍被接受，且能证明旧装柜交付
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 1, operation: 'm1', load: 'l12', kind: 'opened' });
  ingest(state, 'cabinetEvents', { boot: 'a0', seq: 2, operation: 'm1', load: 'l12', kind: 'closed', seals: [] });
  assert.equal(state.loads.get('l12').outcome, 'delivered');

  // 显式的迟到证据受理：未来开门被拒
  const verdict = acceptLateControllerEvidence(state, {
    id: 'late1', controller: 'ctl-A1', load: 'l12', operation: 'm1',
  });
  assert.equal(verdict.accepted, true);
  assert.equal(verdict.futureOpenAllowed, false);
  assert.ok(state.journal.some(f => f.type === 'late-evidence-accepted-no-future-open'));
});

test('未终结的控制盒补交事务时未来开门仍允许（对照）', () => {
  const state = freshState();
  const verdict = acceptLateControllerEvidence(state, {
    id: 'late2', controller: 'ctl-fresh', load: 'l12', operation: 'm9',
  });
  assert.equal(verdict.futureOpenAllowed, true);
});
