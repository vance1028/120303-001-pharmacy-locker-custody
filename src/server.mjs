import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { createState } from './domain/catalog.mjs';
import { createClock } from './domain/clock.mjs';
import { ingest, STREAMS, buildViews, orderSummary } from './engine.mjs';
import { handleAmend, resumeAmend } from './domain/amendments.mjs';
import { saveState, loadState } from './store.mjs';

/**
 * 药房交接服务：后台可独立重启，状态落盘；重发的来件按记录身份幂等吸收。
 * HTTP:
 *   POST /ingest        {stream, record}  接收任一资料流来件
 *   GET  /views         袋件结果/柜格/改领/取件权/控制盒视图
 *   GET  /orders/:id    单个交接单的分袋状态
 *   GET  /journal       不可变审计事实（可追溯的交付依据）
 *   POST /amend         直接办理一条改领请求（也可经 /ingest 进入）
 *   POST /amend/:id/resume  柜机补交证据后继续原变更
 */
export class HandoverService {
  constructor({ dir, catalog, clockSource, offlinePoints = new Set() }) {
    this.dir = dir;
    this.catalog = catalog;
    this.clockSource = clockSource;
    this.offlinePoints = offlinePoints;
    this.state = null;
    this.server = null;
  }

  static async open({ dir, catalog, clockSource, offlinePoints }) {
    await mkdir(dir, { recursive: true });
    const service = new HandoverService({ dir, catalog, clockSource, offlinePoints });
    const fallback = createState(catalog);
    fallback.clock = createClock(clockSource);
    service.state = await loadState(dir, fallback);
    // 时钟是运行期能力，不进入序列化；打开时重建，期限锚在重新联机时恢复
    service.state.clock = createClock(clockSource);
    return service;
  }

  ingestPacket(stream, record) {
    if (!STREAMS.includes(stream)) {
      const error = new Error(`未知数据流 ${stream}`);
      error.statusCode = 400;
      throw error;
    }
    const result = ingest(this.state, stream, record, { offlinePoints: this.offlinePoints });
    return result;
  }

  amend(request) {
    return handleAmend(this.state, request, { offlinePoints: this.offlinePoints });
  }

  resume(amendId) {
    return resumeAmend(this.state, amendId, { offlinePoints: this.offlinePoints });
  }

  async persist() {
    await saveState(this.dir, this.state);
  }

  listen(port = 0, host = '127.0.0.1') {
    this.server = createServer((req, res) => this.handle(req, res));
    return new Promise(resolve => {
      this.server.listen(port, host, () => resolve(this.server.address().port));
    });
  }

  async close() {
    await this.persist();
    await new Promise((resolve, reject) =>
      this.server.close(error => error ? reject(error) : resolve()));
  }

  async handle(req, res) {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'POST' && url.pathname === '/ingest') {
        const body = await readJson(req);
        if (!body || typeof body !== 'object' || !body.stream || !body.record) {
          return send(400, { error: '需要 {stream, record}' });
        }
        const result = this.ingestPacket(body.stream, body.record);
        await this.persist();
        return send(200, { ok: true, result });
      }
      if (req.method === 'POST' && url.pathname === '/amend') {
        const body = await readJson(req);
        const result = this.amend(body);
        await this.persist();
        return send(200, result);
      }
      const resumeMatch = url.pathname.match(/^\/amend\/([^/]+)\/resume$/);
      if (req.method === 'POST' && resumeMatch) {
        const result = this.resume(resumeMatch[1]);
        await this.persist();
        return send(200, result);
      }
      if (req.method === 'GET' && url.pathname === '/views') {
        return send(200, buildViews(this.state));
      }
      if (req.method === 'GET' && url.pathname === '/journal') {
        return send(200, { journal: this.state.journal });
      }
      const orderMatch = url.pathname.match(/^\/orders\/([^/]+)$/);
      if (req.method === 'GET' && orderMatch) {
        return send(200, { orderId: orderMatch[1], bags: orderSummary(this.state, orderMatch[1]) });
      }
      send(404, { error: 'not-found' });
    } catch (error) {
      send(error.statusCode ?? 500, { error: error.message });
    }
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(Object.assign(error, { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}
