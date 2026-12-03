import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateClose } from '../src/domain/evidence.mjs';

const tagCell = { id: 'A-1', evidence: 'tag', errorG: 0 };
const weightCell = { id: 'A-2', evidence: 'weight', errorG: 12 };
const load = { id: 'l13', seal: 'S13', loadedG: 98, emptyG: 0 };

test('封签格：关门无该封签证明已取走，封签仍在证明放回', () => {
  assert.equal(evaluateClose(tagCell, load, { kind: 'closed', seals: [] }), 'delivered');
  assert.equal(evaluateClose(tagCell, load, { kind: 'closed', seals: ['S13'] }), 'present');
  assert.equal(evaluateClose(tagCell, load, { kind: 'closed', seals: ['OTHER'] }), 'delivered');
});

test('封签格：只报门已关、没有封签读数时证据不足', () => {
  assert.equal(evaluateClose(tagCell, load, { kind: 'closed' }), 'unknown');
});

test('称重格：误差覆盖范围内有袋与空格不可区分', () => {
  assert.equal(evaluateClose(weightCell, load, { kind: 'closed', grams: 0 }), 'delivered');
  assert.equal(evaluateClose(weightCell, load, { kind: 'closed', grams: 98 }), 'present');
  // 8g 同时落在空袋(0±12)与装袋(98±12=86..110)之外？8 在 0±12 内、不在 86..110 内 => delivered
  assert.equal(evaluateClose(weightCell, load, { kind: 'closed', grams: 8 }), 'delivered');
  // 86g：在 0±12（-12..12）之外、在 98±12（86..110）内 => present
  assert.equal(evaluateClose(weightCell, load, { kind: 'closed', grams: 86 }), 'present');
  // 12g：恰在空格误差边界且不在装袋区间 => delivered
  assert.equal(evaluateClose(weightCell, load, { kind: 'closed', grams: 12 }), 'delivered');
});

test('称重格：重量观测缺失视为未知，门磁本身不证明交付', () => {
  assert.equal(evaluateClose(weightCell, load, { kind: 'closed' }), 'unknown');
  assert.equal(evaluateClose(weightCell, load, { kind: 'closed', grams: null }), 'unknown');
});

test('未知能力的柜格一律证据不足', () => {
  assert.equal(evaluateClose({ id: 'X', evidence: 'magnet' }, load, { kind: 'closed' }), 'unknown');
});
