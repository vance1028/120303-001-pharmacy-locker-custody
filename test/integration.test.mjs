import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createConnection } from 'node:net';
import test from 'node:test';
import { fixturePeer } from '../tools/fixture-peer.mjs';
import { CabinetAgent } from '../src/agent.mjs';
import { HandoverService } from '../src/server.mjs';

const catalog = JSON.parse(await readFile(new URL('../inputs.json', import.meta.url), 'utf8'));

async function tempDir(prefix) {
  return mkdtemp(join(tmpdir(), prefix));
}

function startPeer(input) {
  return new Promise((resolve, reject) => {
    const server = fixturePeer(input, () => {});
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

// 让时钟在测试中可控：固定基准秒
let fixedNow = 100;
const clockSource = () => fixedNow;

test('柜端代理：接续替身来件流，掉电重启后偏移与已耗尽权不回退', async t => {
  const dir = await tempDir('agent-e2e-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const peer = await startPeer(catalog);
  t.after(() => new Promise(resolve => peer.server.close(() => resolve())));

  // 首次启动：init + 同步
  let agent = await CabinetAgent.open({ dir, point: 'A', catalog, clockSource });
  await agent.sync(peer.port, { anchorBoot: 'a0' });
  assert.equal(agent.state.offsets.cabinetEvents, catalog.cabinetEvents.length);

  // 资料里 m1 已开门：l12 的权即使存在也必须已耗尽
  const agent2 = await CabinetAgent.open({ dir, point: 'A', catalog, clockSource });
  const decision = agent2.scanCode('P2');
  const l12 = decision.decisions.find(d => d.loadId === 'l12');
  const l13 = decision.decisions.find(d => d.loadId === 'l13');
  // 资料 grant a1 已随 requests 流同步进来
  const rights = [...agent2.state.rights.values()];
  assert.ok(rights.length > 0);
  // l12 在资料中已有 opened（m1），其权必须已耗尽，不能再开门
  assert.equal(l12.open, false);
  assert.equal(l12.reason, 'right-exhausted');
  // l13 的 m2 只有 opened 没有合格关门证据；其权同样因开过门而耗尽
  assert.equal(l13.open, false);
  assert.equal(l13.reason, 'right-exhausted');
  // 重放全部柜机消息（模拟重启后替身重发）：结果不变、无重复开门
  const beforeJournal = agent2.state.journal.length;
  await agent2.sync(peer.port, { anchorBoot: 'a0' });
  assert.equal(agent2.state.journal.length, beforeJournal);
  assert.equal(agent2.state.offsets.cabinetEvents, catalog.cabinetEvents.length);
});

test('柜端代理：断网时本地刷码开门，命令进入发件箱，联机后补发且只补发一次', async t => {
  const dir = await tempDir('agent-offline-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = {
    cells: [{ id: 'A-1', evidence: 'tag' }],
    loads: [{ id: 'l1', cell: 'A-1', seal: 'S1' }],
    orders: [{ id: 'P1', seals: ['S1'] }],
    requests: [
      { id: 'g1', action: 'grant', order: 'P1', point: 'A', loads: ['l1'], validThrough: 180 },
    ],
    cabinetEvents: [],
    clerkChecks: [],
    handoverWire: [],
  };
  const peer = await startPeer(input);
  t.after(() => new Promise(resolve => peer.server.close(() => resolve())));

  const agent = await CabinetAgent.open({ dir, point: 'A', catalog: input, clockSource });
  await agent.sync(peer.port, { anchorBoot: 'a0' });

  // 模拟断网：直接本地刷码（不连接替身）
  const scan = agent.scanCode('P1');
  assert.equal(scan.decisions[0].open, true);
  assert.equal(agent.state.outbox.length, 1);
  await agent.persist();

  // 重启进程（从磁盘恢复）后发件箱仍在，权已 opening 不会再开第二次
  const restarted = await CabinetAgent.open({ dir, point: 'A', catalog: input, clockSource });
  const again = restarted.scanCode('P1');
  assert.equal(again.decisions[0].open, false);
  assert.equal(again.decisions[0].reason, 'door-already-open');

  // 重新联机，补发命令；全部命令获得收讫，且没有产生重复命令
  await restarted.sync(peer.port, { anchorBoot: 'a0' });
  const statuses = restarted.state.outbox.map(i => String(i.status));
  assert.deepEqual(statuses, ['transport-ack']);
  assert.equal(restarted.state.outbox.length, 1);
});

test('交接服务：HTTP 接收来件、视图与审计可查，重启后状态恢复且重发幂等', async t => {
  const dir = await tempDir('service-e2e-');
  t.after(() => rm(dir, { recursive: true, force: true }));

  let service = await HandoverService.open({ dir, catalog, clockSource });
  const port = await service.listen(0);
  t.after(() => service.server?.close());

  async function post(path, body) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.json();
  }
  async function get(path) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`);
    return res.json();
  }

  // 送入资料中的两条柜机消息（l12 开门+空封签关门 => 交付）
  await post('/ingest', { stream: 'cabinetEvents', record: catalog.cabinetEvents[0] });
  await post('/ingest', { stream: 'cabinetEvents', record: catalog.cabinetEvents[1] });
  const views = await get('/views');
  const l12 = views.loads.find(l => l.loadId === 'l12');
  assert.equal(l12.outcome, 'delivered');

  // 重发同一条消息：幂等
  const dup = await post('/ingest', { stream: 'cabinetEvents', record: catalog.cabinetEvents[1] });
  assert.equal(dup.result.kind, 'duplicate');

  await service.close();

  // 重启：状态从磁盘恢复
  service = await HandoverService.open({ dir, catalog, clockSource });
  const port2 = await service.listen(0);
  t.after(() => service.server?.close());
  const restored = await fetch(`http://127.0.0.1:${port2}/views`).then(r => r.json());
  assert.equal(restored.loads.find(l => l.loadId === 'l12').outcome, 'delivered');
  const journal = await fetch(`http://127.0.0.1:${port2}/journal`).then(r => r.json());
  assert.ok(journal.journal.some(f => f.type === 'delivery-confirmed'));
  await service.close();
});

test('交接服务：部分改领单可办理，阻断原因与解除条件可查', async t => {
  const dir = await tempDir('service-amend-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = await HandoverService.open({ dir, catalog, clockSource });
  const port = await service.listen(0);
  t.after(() => service.server?.close());

  async function post(path, body) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  // 发权；l12 随后开门未决
  await post('/ingest', { stream: 'requests', record: catalog.requests[0] });
  await post('/ingest', { stream: 'cabinetEvents', record: catalog.cabinetEvents[0] }); // m1 opened l12
  const amend = await post('/amend', { id: 'am1', action: 'amend', order: 'P2', point: 'B', seals: ['S12', 'S13'] });
  assert.equal(amend.amendment.status, 'partial');
  const blocked = amend.amendment.blocked.find(b => b.seal === 'S12');
  assert.equal(blocked.code, 'door-open-unresolved');
  assert.ok(blocked.release.length > 0);
  assert.deepEqual(amend.amendment.items.map(i => i.seal), ['S13']);
  await service.close();
});
