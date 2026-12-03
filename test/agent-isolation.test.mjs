import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CabinetAgent } from '../src/agent.mjs';
import { fixturePeer } from '../tools/fixture-peer.mjs';
import { readFile } from 'node:fs/promises';

const catalog = JSON.parse(await readFile(new URL('../inputs.json', import.meta.url), 'utf8'));
const clock = () => 100;

function startPeer(input) {
  return new Promise((resolve, reject) => {
    const server = fixturePeer(input, () => {});
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('两个柜点代理各自只持有本柜点的格与装柜，转柜分别登记转出与转入', async t => {
  const dirA = await mkdtemp(join(tmpdir(), 'iso-a-'));
  const dirB = await mkdtemp(join(tmpdir(), 'iso-b-'));
  t.after(() => Promise.all([rm(dirA, { recursive: true, force: true }), rm(dirB, { recursive: true, force: true })]));
  const peerA = await startPeer(catalog);
  const peerB = await startPeer(catalog);
  t.after(() => Promise.all([
    new Promise(r => peerA.server.close(() => r())),
    new Promise(r => peerB.server.close(() => r())),
  ]));

  const agentA = await CabinetAgent.open({ dir: dirA, point: 'A', catalog, clockSource: clock });
  await agentA.sync(peerA.port, { anchorBoot: 'a0' });
  const agentB = await CabinetAgent.open({ dir: dirB, point: 'B', catalog, clockSource: clock });
  await agentB.sync(peerB.port, { anchorBoot: 'b0' });

  // A 代理只有 A 格，l13 标记转出
  assert.deepEqual([...agentA.state.cells.keys()].sort(), ['A-1', 'A-2']);
  const l13 = agentA.state.loads.get('l13');
  assert.equal(l13.outcome, 'transferred');
  assert.ok(l13.movedTo.startsWith('xfer-clerk-t'));
  // A 代理不持有 B 格
  assert.ok(!agentA.state.cells.has('B-1'));

  // B 代理只有 B 格，登记转入的新 load
  assert.deepEqual([...agentB.state.cells.keys()], ['B-1']);
  const inbound = [...agentB.state.loads.values()].find(l => l.cell === 'B-1' && l.seal === 'S13');
  assert.ok(inbound);
  assert.equal(inbound.physical, 'in-cell');
  assert.equal(inbound.provedBy, 'chk70');
  // B 代理不持有 A 的装柜
  assert.ok(!agentB.state.loads.has('l12'));
});

test('柜机关机重启后接续自己的消息流：偏移续读、重复记录幂等、审计只增不重', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'restart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const peer = await startPeer(catalog);
  t.after(() => new Promise(r => peer.server.close(() => r())));

  const first = await CabinetAgent.open({ dir, point: 'A', catalog, clockSource: clock });
  await first.sync(peer.port, { anchorBoot: 'a0' });
  const offsetsAfterFirst = { ...first.state.offsets };
  const journalAfterFirst = first.state.journal.length;
  const deliveredAfterFirst = first.state.journal.filter(f => f.type === 'delivery-confirmed').length;

  // 模拟关机：丢弃内存对象，从磁盘重新打开
  const restarted = await CabinetAgent.open({ dir, point: 'A', catalog, clockSource: clock });
  assert.deepEqual(restarted.state.offsets, offsetsAfterFirst);
  // 再次同步：偏移已到末尾，不应产生任何重复审计
  await restarted.sync(peer.port, { anchorBoot: 'a0' });
  assert.equal(restarted.state.journal.length, journalAfterFirst);
  assert.equal(
    restarted.state.journal.filter(f => f.type === 'delivery-confirmed').length,
    deliveredAfterFirst,
  );
  // 已耗尽的权在重启后依然耗尽
  for (const right of restarted.state.rights.values()) {
    assert.notEqual(right.status, 'issued');
  }
});

test('设备复位后未重新联机前，离线权因计时不可信而不能开门', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'reset-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = {
    cells: [{ id: 'A-1', evidence: 'tag' }],
    loads: [{ id: 'l1', cell: 'A-1', seal: 'S1' }],
    orders: [{ id: 'P1', seals: ['S1'] }],
    requests: [{ id: 'g1', action: 'grant', order: 'P1', point: 'A', loads: ['l1'], validThrough: 180 }],
    cabinetEvents: [], clerkChecks: [], handoverWire: [],
  };
  const peer = await startPeer(input);
  t.after(() => new Promise(r => peer.server.close(() => r())));

  const agent = await CabinetAgent.open({ dir, point: 'A', catalog: input, clockSource: clock });
  await agent.sync(peer.port, { anchorBoot: 'a0' });
  // 联机锚定期间可以开门
  assert.equal(agent.scanCode('P1').decisions[0].open, true);

  // 设备复位：计时锚失效；重新打开后未再联机
  agent.deviceReset();
  await agent.persist();
  const restarted = await CabinetAgent.open({ dir, point: 'A', catalog: input, clockSource: clock });
  // 先前的开门命令仍在，但权已 opening；新的开门不被允许
  const decision = restarted.scanCode('P1').decisions[0];
  assert.equal(decision.open, false);
  assert.ok(['door-already-open', 'local-clock-unanchored'].includes(decision.reason));
});
