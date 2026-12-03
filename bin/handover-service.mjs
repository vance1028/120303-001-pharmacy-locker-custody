#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { HandoverService } from '../src/server.mjs';

/**
 * 药房交接服务
 *
 *   serve --catalog inputs.json --data-dir .data/service --port 8080 [--offline A,B]
 *
 * 启动后监听本机 HTTP；来件经 POST /ingest {stream, record} 进入（可用 tools/device-feed.mjs send）。
 * 状态整体落盘，进程重启后从磁盘恢复，重发来件按身份幂等。
 */
async function main() {
  const { values, positionals } = parseArgs({
    options: {
      catalog: { type: 'string' },
      'data-dir': { type: 'string' },
      port: { type: 'string', default: '0' },
      host: { type: 'string', default: '127.0.0.1' },
      offline: { type: 'string', default: '' },
    },
    allowPositionals: true,
  });
  if (positionals[0] !== 'serve' || !values['data-dir']) {
    throw new Error('用法：serve --data-dir <dir> [--catalog inputs.json] [--port 0]');
  }
  const catalog = values.catalog ? JSON.parse(await readFile(values.catalog, 'utf8')) : {};
  const offlinePoints = new Set(values.offline.split(',').map(s => s.trim()).filter(Boolean));
  const service = await HandoverService.open({
    dir: values['data-dir'],
    catalog,
    offlinePoints,
  });
  const port = await service.listen(Number(values.port), values.host);
  console.log(JSON.stringify({ ok: true, port, host: values.host, offlinePoints: [...offlinePoints] }));

  const shutdown = async () => {
    try {
      await service.close();
      process.exit(0);
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
