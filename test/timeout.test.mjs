import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CabinetAgent } from '../src/agent.mjs';
import { fixturePeer } from '../tools/fixture-peer.mjs';

const clock = () => 100;

function startPeer(input) {
  return new Promise((resolve, reject) => {
    const server = fixturePeer(input, () => {});
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

const input = {
  cells: [{ id: 'A-1', evidence: 'tag' }],
  loads: [{ id: 'l1', cell: 'A-1', seal: 'S1' }],
  orders: [{ id: 'P1', seals: ['S1'] }],
  requests: [{ id: 'g1', action: 'grant', order: 'P1', point: 'A', loads: ['l1'], validThrough: 180 }],
  cabinetEvents: [], clerkChecks: [], handoverWire: [],
};

test('回执超时只落可追溯审计，不产生核销；重连后超时命令仍补发并收讫', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'timeout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const peer = await startPeer(input);
  t.after(() => new Promise(r => peer.server.close(() => r())));

  const agent = await CabinetAgent.open({ dir, point: 'A', catalog: input, clockSource: clock });
  await agent.sync(peer.port, { anchorBoot: 'a0' });
  agent.scanCode('P1');
  const commandId = agent.state.outbox[0].id;

  // 模拟柜机回执超时
  const marked = agent.markCommandTimeout(commandId);
  assert.equal(marked.kind, 'timeout-marked');
  // 超时绝不改变实物结论
  assert.equal(agent.state.loads.get('l1').outcome, null);
  assert.ok(agent.state.journal.some(f => f.type === 'command-timeout' && f.note === 'timeout-is-not-delivery'));

  // 重连后补发（timeout 不等于 ack，仍需送达）
  await agent.sync(peer.port, { anchorBoot: 'a0' });
  const item = agent.state.outbox.find(i => i.id === commandId);
  assert.equal(item.status, 'transport-ack');
  // 实物结论依然只能等柜机来件
  assert.equal(agent.state.loads.get('l1').outcome, null);
});

test('已收讫的命令不能再标记超时', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'timeout2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const peer = await startPeer(input);
  t.after(() => new Promise(r => peer.server.close(() => r())));

  const agent = await CabinetAgent.open({ dir, point: 'A', catalog: input, clockSource: clock });
  await agent.sync(peer.port, { anchorBoot: 'a0' });
  agent.scanCode('P1');
  await agent.sync(peer.port, { anchorBoot: 'a0' });
  const commandId = agent.state.outbox[0].id;
  assert.equal(agent.markCommandTimeout(commandId).kind, 'already-acked');
});
