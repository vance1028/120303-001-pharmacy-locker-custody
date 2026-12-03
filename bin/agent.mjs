#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { CabinetAgent } from '../src/agent.mjs';

/**
 * 柜端代理（独立运行的本地程序）
 *
 *   init   --point A --catalog inputs.json --data-dir .data/agent-A
 *   sync   --data-dir ... --peer-port 7000 [--boot a0]      接续四条来件流并补发命令
 *   scan   --data-dir ... --order P2                        本地刷码决策（离线可用）
 *   reset  --data-dir ...                                   设备复位，清除本地计时锚
 *   views  --data-dir ...                                   输出本地状态视图
 */
async function main() {
  const { values, positionals } = parseArgs({
    options: {
      point: { type: 'string' },
      catalog: { type: 'string' },
      'data-dir': { type: 'string' },
      'peer-port': { type: 'string' },
      boot: { type: 'string' },
      order: { type: 'string' },
      host: { type: 'string', default: '127.0.0.1' },
    },
    allowPositionals: true,
  });
  const action = positionals[0];
  const dir = values['data-dir'];
  if (!dir) throw new Error('需要 --data-dir');

  if (action === 'init') {
    if (!values.point || !values.catalog) throw new Error('init 需要 --point 与 --catalog');
    const catalog = JSON.parse(await readFile(values.catalog, 'utf8'));
    const agent = await CabinetAgent.open({ dir, point: values.point, catalog });
    await agent.persist();
    console.log(JSON.stringify({ ok: true, point: values.point, dir }));
    return;
  }

  // 后续命令从落盘状态打开；catalog 仅在首次落盘缺失时使用
  const catalog = values.catalog ? JSON.parse(await readFile(values.catalog, 'utf8')) : {};
  const agent = await CabinetAgent.open({
    dir,
    point: values.point ?? catalog.point ?? null,
    catalog,
  });

  if (action === 'sync') {
    if (!values['peer-port']) throw new Error('sync 需要 --peer-port');
    await agent.sync(Number(values['peer-port']), {
      host: values.host,
      anchorBoot: values.boot ?? null,
    });
    console.log(JSON.stringify({ ok: true, offsets: agent.state.offsets, outbox: agent.state.outbox.length }));
    return;
  }
  if (action === 'scan') {
    if (!values.order) throw new Error('scan 需要 --order');
    console.log(JSON.stringify(agent.scanCode(values.order), null, 2));
    await agent.persist();
    return;
  }
  if (action === 'reset') {
    agent.deviceReset();
    await agent.persist();
    console.log(JSON.stringify({ ok: true, clockReset: true }));
    return;
  }
  if (action === 'views') {
    console.log(JSON.stringify(agent.views(), null, 2));
    return;
  }
  throw new Error(`未知动作 ${action ?? ''}（init|sync|scan|reset|views）`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
