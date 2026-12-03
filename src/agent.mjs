import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createState, journal } from './domain/catalog.mjs';
import { createClock } from './domain/clock.mjs';
import { ingest, STREAMS, buildViews } from './engine.mjs';
import { canOpen, markOpening, anchorClock } from './domain/rights.mjs';
import { connectPeer, drainStream, sendCommand } from './peer-client.mjs';
import { saveState, loadState } from './store.mjs';
import { pointOfCell } from './domain/catalog.mjs';

// 与柜点消息协议一致：替身对命令回 kind=transport-ack（仅表示收到字节）
const TRANSPORT_ACK = 'transport-ack';

/**
 * 柜端代理只持有本柜点的静态编目；订单保留（一个订单的分袋可能跨柜点）。
 * 运行期经来件登记的新事实仍由引擎按柜点过滤。
 */
function catalogForPoint(catalog, point) {
  if (point === null || !catalog) return catalog ?? {};
  const cells = (catalog.cells ?? []).filter(cell => pointOfCell(cell.id) === point);
  const cellIds = new Set(cells.map(cell => cell.id));
  const loads = (catalog.loads ?? []).filter(load => cellIds.has(load.cell));
  return { ...catalog, cells, loads };
}

/**
 * 柜端代理：独立运行的本地程序。
 * 后台重启和柜机掉电分别发生 —— 代理把状态、偏移、审计日志、发件箱落在本地磁盘，
 * 关机后重新启动仍能接续自己的消息流；已耗尽的取件权不会因重放再次开门。
 */
export class CabinetAgent {
  constructor({ dir, point, catalog, clockSource }) {
    this.dir = dir;
    this.point = point;
    this.catalogPath = catalog;
    this.clockSource = clockSource;
    this.state = null;
    this.socket = null;
  }

  static async open({ dir, point = null, catalog, clockSource }) {
    await mkdir(dir, { recursive: true });
    const agent = new CabinetAgent({ dir, point, catalog, clockSource });
    const scoped = catalogForPoint(catalog, point);
    const fallback = createState(scoped);
    fallback.point = point;
    fallback.clock = createClock(clockSource);
    const state = await loadState(dir, fallback);
    // 未显式指定柜点时沿用已持久化的柜点；显式指定时以参数为准
    state.point = point ?? state.point ?? null;
    // 时钟是运行期能力，不进入序列化；每次打开都重建，锚点由权记录与联机流程恢复
    state.clock = createClock(clockSource);
    agent.state = state;
    agent.point = state.point;
    return agent;
  }

  async persist() {
    await saveState(this.dir, this.state);
  }

  /**
   * 连接本地替身并把四条来件流从持久化偏移接续到当前末尾。
   * 任一连接失败时抛出，由调用方退避重试；已处理的偏移不会回退。
   */
  async sync(peerPort, { host = '127.0.0.1', limit = 100, anchorBoot = null } = {}) {
    this.peerPort = peerPort;
    this.peerHost = host;
    this.socket = await connectPeer(peerPort, host);
    try {
      // 成功联机本身即可信：为当前计时段注册期限锚（恢复离线权限前服从可核实状态）
      const now = this.state.clock.now();
      if (anchorBoot !== null) anchorClock(this.state, anchorBoot, now);

      for (const stream of STREAMS) {
        const startOffset = this.state.offsets[stream] ?? 0;
        const { next } = await drainStream(this.socket, stream, startOffset, limit, async (record) => {
          ingest(this.state, stream, record, { local: stream === 'requests' });
          this.state.offsets[stream] = (this.state.offsets[stream] ?? startOffset) + 1;
        });
        this.state.offsets[stream] = next;
        await this.persist();
      }
      await this.flushOutbox();
    } finally {
      this.socket.destroy();
      this.socket = null;
    }
    await this.persist();
  }

  /**
   * 患者刷取件码：柜机按可用的本地取件权决定开哪些门。
   * 完全本地决策 —— 不必在现场等柜机恢复联网。开门命令进入发件箱，联机后补发。
   * 返回每个封袋的决策；不可开门的袋件给出具体阻断码。
   */
  scanCode(orderId) {
    const now = this.state.clock.now();
    const decisions = [];
    for (const right of this.state.rights.values()) {
      if (right.orderId !== orderId) continue;
      if (this.point !== null && right.point !== this.point) continue;
      const check = canOpen(this.state, right, now);
      if (!check.ok) {
        decisions.push({ loadId: right.loadId, seal: right.seal, cell: right.cell, open: false, reason: check.reason });
        continue;
      }
      const operation = `local-${right.grantId}-${right.loadId}`;
      markOpening(this.state, right, operation);
      const command = {
        kind: 'open-door',
        cell: right.cell,
        load: right.loadId,
        seal: right.seal,
        grant: right.grantId,
        operation,
      };
      this.state.outbox.push({ id: `cmd-${operation}`, data: command, operation });
      journal(this.state, {
        type: 'local-open-command-queued',
        operation,
        cell: right.cell,
        loadId: right.loadId,
        grantId: right.grantId,
      });
      decisions.push({ loadId: right.loadId, seal: right.seal, cell: right.cell, open: true, operation });
    }
    return { orderId, point: this.point, now, decisions };
  }

  /**
   * 设备复位后无法确定本地计时：清空锚点，恢复离线权限前须重新联机锚定或服从物证。
   */
  deviceReset() {
    this.state.clock.reset();
    journal(this.state, { type: 'device-clock-reset' });
  }

  /**
   * 自提码/柜机回执超时：只标记命令超时并保留可追溯审计，绝不据此核销或改判实物。
   * 交付依据仍只能来自柜机来件（封签/称重+开门见证）或柜员物证。
   */
  markCommandTimeout(commandId) {
    const item = this.state.outbox.find(i => i.id === commandId);
    if (!item) return { kind: 'not-found', id: commandId };
    if (item.status === TRANSPORT_ACK) return { kind: 'already-acked', id: commandId };
    item.status = 'timeout';
    item.timedOutAt = this.state.clock.now();
    journal(this.state, {
      type: 'command-timeout',
      commandId,
      operation: item.operation,
      // 超时不产生实物结论；后续以柜机回执或柜员复核解除
      note: 'timeout-is-not-delivery',
    });
    return { kind: 'timeout-marked', id: commandId };
  }

  async flushOutbox() {
    const pending = this.state.outbox.filter(item => item.status !== TRANSPORT_ACK);
    for (const item of pending) {
      const ownsSocket = !this.socket;
      const socket = this.socket ?? await connectPeer(this.peerPort, this.peerHost ?? '127.0.0.1');
      try {
        const ack = await sendCommand(socket, item.id, item.data);
        item.status = ack.kind; // transport-ack 仅表示收到字节
        journal(this.state, { type: 'command-transport-ack', commandId: item.id, operation: item.operation });
      } finally {
        if (ownsSocket) socket.destroy();
      }
    }
    // 已收讫命令保留在发件箱作为本地审计痕迹（业务结果仍以柜机来件为准）
    await this.persist();
  }

  views() {
    return buildViews(this.state);
  }
}

export async function readCatalog(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}
