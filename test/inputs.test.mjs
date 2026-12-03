import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { packets, send } from '../tools/device-feed.mjs';

const file = new URL('../inputs.json', import.meta.url);
const input = JSON.parse(await readFile(file, 'utf8'));

const stream = "cabinetEvents";

test('现场来件包含用于联调的字段关系', () => {
  assert.equal(new Set(input.loads.map(load => load.id)).size, input.loads.length);
  const cells = new Map(input.cells.map(cell => [cell.id, cell]));
  for (const load of input.loads) assert.ok(cells.has(load.cell));
  assert.ok(input.cabinetEvents.some(event => event.kind === 'closed' && !('seals' in event) && !('grams' in event)));
  assert.ok(input.cabinetEvents.some(event => input.cabinetEvents.filter(other => other.boot === event.boot && other.seq === event.seq).length > 1));
  assert.ok(input.clerkChecks.some(check => input.loads.some(load => load.id === check.load && load.seal === check.scan)));
  assert.ok(input.handoverWire.find(row=>row.kind==='provision').at < input.handoverWire.find(row=>row.kind==='isolation').at);
  assert.ok(input.handoverWire.some(row=>row.kind==='transfer' && row.to==='B-1' && row.seal==='S13'));
});

test('消息保持资料顺序并原样送达本机接收端', async t => {
  const received = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    response.writeHead(204).end();
  });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await send(file, stream, 'http://127.0.0.1:' + server.address().port + '/packets');
  assert.deepEqual(received, input[stream].map(record => ({ stream, record })));
});

test('未公布的数据流会给出错误', async () => {
  await assert.rejects(packets(file, 'toString'), /对象数组/);
});
