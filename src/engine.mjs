import { journal, pointOfCell, snapshot } from './domain/catalog.mjs';
import { handleCabinetEvent } from './domain/operations.mjs';
import { handleClerkCheck, handleTransfer, cellReusable } from './domain/clerk.mjs';
import { handleRequest } from './domain/requests.mjs';
import { handleWire } from './domain/wire.mjs';

/**
 * 事件溯源引擎：所有外部来件按资料流身份幂等进入同一组领域规则。
 * 柜端代理设置 state.point 后，自动过滤非本柜点的来件（独立柜格互不影响）。
 */
function referencedPoints(state, stream, record) {
  if (stream === 'requests') {
    // grant/load 的 point 是本柜点；amend 的 point 是目标柜点，
    // 但源柜点代理也要收到它来停发本柜点的权，故 amend 不按 point 过滤（按封签在本地解析）
    if (record.action === 'amend') return [];
    return record.point ? [record.point] : [];
  }
  if (stream === 'cabinetEvents') {
    const load = state.loads.get(record.load);
    return load ? [load.point] : [];
  }
  if (stream === 'clerkChecks') {
    const load = state.loads.get(record.load);
    // 引用本地未知装柜的复核（如目标柜点收到的转柜物证）放行，由处理器登记
    if (!load) return [];
    return [load.point];
  }
  if (stream === 'handoverWire') {
    const points = new Set();
    if (record.cell) points.add(pointOfCell(record.cell));
    if (record.from) points.add(pointOfCell(record.from));
    if (record.to) points.add(pointOfCell(record.to));
    if (record.load) {
      const load = state.loads.get(record.load);
      if (load) points.add(load.point);
    }
    // transfer 跨柜点：源柜点代理办理转出，目标柜点代理办理转入登记
    if (record.kind === 'transfer' && state.point !== null) {
      const involved = pointOfCell(record.from) === state.point || pointOfCell(record.to) === state.point;
      return involved ? [] : ['__other-point__'];
    }
    return [...points];
  }
  return [];
}

export function ingest(state, stream, record, context = {}) {
  if (state.point !== null) {
    const points = referencedPoints(state, stream, record);
    // 编目尚未登记的来件（如 load 请求本身）不做柜点过滤，交给处理器登记
    if (points.length > 0 && !points.includes(state.point)) {
      return { kind: 'ignored-other-point', stream, point: state.point };
    }
  }

  switch (stream) {
    case 'requests':
      return handleRequest(state, record, context);
    case 'cabinetEvents':
      return handleCabinetEvent(state, record);
    case 'clerkChecks':
      return handleClerkCheck(state, record);
    case 'handoverWire':
      if (record.kind === 'transfer') return handleTransfer(state, record);
      return handleWire(state, record);
    default:
      journal(state, { type: 'unknown-stream', stream });
      return { kind: 'unknown-stream', stream };
  }
}

export const STREAMS = ['requests', 'cabinetEvents', 'clerkChecks', 'handoverWire'];

/**
 * 药房/柜员视图：袋件结果、改领阻断、柜格可用性、控制盒代次。
 */
export function buildViews(state) {
  const loads = [...state.loads.values()].map(load => ({
    loadId: load.id,
    cell: load.cell,
    point: load.point,
    seal: load.seal,
    outcome: load.outcome,
    physical: load.physical,
    provedBy: load.provedBy,
    movedTo: load.movedTo,
  }));

  const cells = [...state.cells.values()].map(cell => ({
    cellId: cell.id,
    point: cell.point,
    evidence: cell.evidence,
    paused: cell.paused,
    controllerEnded: cell.controllerEnded,
    binding: cell.binding,
    isolatedBinding: cell.isolatedBinding,
    provision: cell.provision,
    reusable: cellReusable(state, cell.id),
  }));

  const amendments = [...state.amendments.values()].map(a => ({
    id: a.id,
    orderId: a.orderId,
    targetPoint: a.targetPoint,
    status: a.status,
    rerouted: a.items.map(i => ({ seal: i.seal, loadId: i.loadId, fromPoint: i.fromPoint })),
    blocked: a.blocked.map(b => ({
      seal: b.seal,
      loadId: b.loadId ?? null,
      code: b.code,
      release: b.release,
      operation: b.operation ?? null,
    })),
  }));

  const rights = [...state.rights.values()].map(r => ({
    key: r.key,
    grantId: r.grantId,
    orderId: r.orderId,
    loadId: r.loadId,
    point: r.point,
    cell: r.cell,
    seal: r.seal,
    status: r.status,
    operation: r.operation,
    anchored: r.anchoredEpoch !== null,
  }));

  const controllers = [...state.controllers.values()].map(c => ({
    id: c.id,
    ended: c.ended,
    decommissioned: c.decommissioned,
    endedOperations: [...c.endedOperations],
  }));

  return { loads, cells, amendments, rights, controllers, journal: state.journal };
}

export function orderSummary(state, orderId) {
  const seals = state.orders.get(orderId)?.seals ?? [];
  return seals.map(seal => {
    const load = [...state.loads.values()].find(l => l.seal === seal);
    if (!load) return { seal, status: 'unknown' };
    return {
      seal,
      loadId: load.id,
      cell: load.cell,
      point: load.point,
      outcome: load.outcome ?? 'pending',
      physical: load.physical,
      provedBy: load.provedBy,
    };
  });
}

export function stateSnapshot(state) {
  return snapshot(state);
}
