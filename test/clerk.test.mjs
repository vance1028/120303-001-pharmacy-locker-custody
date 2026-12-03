import assert from 'node:assert/strict';
import test from 'node:test';
import { createState } from '../src/domain/catalog.mjs';
import { createClock } from '../src/domain/clock.mjs';
import { ingest } from '../src/engine.mjs';
import { cellReusable } from '../src/domain/clerk.mjs';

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
    ],
    orders: [{ id: 'P2', seals: ['S12', 'S13'] }],
  });
  state.clock = createClock(() => 100);
  return state;
}

test('柜员扫码收回与空格确认是不同结果，且各有审计依据', () => {
  const state = freshState();
  const ret = ingest(state, 'clerkChecks', { id: 'chk70', load: 'l13', scan: 'S13', action: 'returned' });
  assert.equal(ret.kind, 'returned');
  const load = state.loads.get('l13');
  assert.equal(load.outcome, 'returned');
  assert.equal(load.physical, 'with-clerk');
  assert.equal(load.provedBy, 'chk70');

  const vacant = ingest(state, 'clerkChecks', { id: 'chk71', load: 'l13', grams: 0, action: 'vacant' });
  assert.equal(vacant.kind, 'vacant-confirmed');
  assert.ok(cellReusable(state, 'A-2'));
  assert.ok(state.journal.some(f => f.type === 'cell-reusable-after-return'));
});

test('封签不符的扫码拒绝落账', () => {
  const state = freshState();
  const result = ingest(state, 'clerkChecks', { id: 'chk1', load: 'l13', scan: 'WRONG', action: 'returned' });
  assert.equal(result.kind, 'seal-mismatch');
  assert.equal(state.loads.get('l13').outcome, null);
});

test('无既有结论的空格读数不直接核销，登记为未验证空格', () => {
  const state = freshState();
  const result = ingest(state, 'clerkChecks', { id: 'chk2', load: 'l13', grams: 0, action: 'vacant' });
  assert.equal(result.kind, 'vacant-unverified');
  assert.equal(state.loads.get('l13').outcome, null);
});

test('柜员物证转柜：新封签/柜格事实登记后，后续取件与盘点反映新装柜', () => {
  const state = freshState();
  ingest(state, 'clerkChecks', { id: 'chk70', load: 'l13', scan: 'S13', action: 'returned' });
  const transfer = ingest(state, 'handoverWire', {
    id: 'clerk-t', at: 116, kind: 'transfer', from: 'A-2', to: 'B-1', seal: 'S13', provedBy: 'chk70',
  });
  assert.equal(transfer.kind, 'transferred');
  const source = state.loads.get('l13');
  assert.equal(source.outcome, 'transferred');
  const target = state.loads.get(transfer.loadId);
  assert.equal(target.cell, 'B-1');
  assert.equal(target.seal, 'S13');
  assert.equal(target.physical, 'in-cell');
  assert.ok(cellReusable(state, 'A-2'));
});

test('缺少实物复核证明的转柜被拒绝', () => {
  const state = freshState();
  const result = ingest(state, 'handoverWire', {
    id: 'clerk-x', at: 1, kind: 'transfer', from: 'A-2', to: 'B-1', seal: 'S13', provedBy: 'ghost',
  });
  assert.equal(result.kind, 'rejected-no-proof');
});

test('重复柜员办理幂等', () => {
  const state = freshState();
  const check = { id: 'chk70', load: 'l13', scan: 'S13', action: 'returned' };
  ingest(state, 'clerkChecks', check);
  const again = ingest(state, 'clerkChecks', check);
  assert.equal(again.kind, 'duplicate');
  assert.equal(state.journal.filter(f => f.type === 'bag-returned').length, 1);
});
