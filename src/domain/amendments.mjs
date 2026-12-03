import { findLoadBySeal, journal } from './catalog.mjs';
import { tryStopRight, RIGHT_BLOCKERS } from './rights.mjs';

/**
 * 改领/撤销的阻断原因与解除路径（药房视图必须能看到具体原因）：
 *  door-open-unresolved : 门已开、关门证据未决 —— 柜机关门回执（delivered/present）解除，
 *                         或柜员查封签解除；当时确实出柜的袋件按原交接继续核销。
 *  evidence-incomplete  : 关门证据不足 —— 柜员实物复核解除。
 *  cabinet-offline      : 柜机失联、命令未达 —— 柜机重连回执解除。
 *  already-delivered    : 已完成交付 —— 终态保留，不可改投。
 *  already-returned     : 柜员已收回 —— 走重新装柜而非改领。
 *  not-found            : 本柜点找不到该封袋的在格装柜。
 */
export const AMEND_BLOCKERS = Object.freeze({
  DOOR_OPEN: 'door-open-unresolved',
  EVIDENCE: 'evidence-incomplete',
  OFFLINE: 'cabinet-offline',
  DELIVERED: 'already-delivered',
  RETURNED: 'already-returned',
  NOT_FOUND: 'load-not-found',
});

function blockerForLoad(state, load, context) {
  if (load.outcome === 'delivered') {
    return { code: AMEND_BLOCKERS.DELIVERED, release: 'terminal: 交付保留，按原交接核销' };
  }
  if (load.outcome === 'returned') {
    return { code: AMEND_BLOCKERS.RETURNED, release: '柜员重新装柜并登记新封签/柜格事实' };
  }
  if (load.outcome === 'transferred') {
    return { code: 'already-transferred', release: '按转柜后的新装柜事实在目标柜点领取' };
  }
  // 开门悬而未决
  const op = [...state.operations.values()].find(o => o.loadId === load.id && o.phase === 'opened');
  if (op) {
    return {
      code: AMEND_BLOCKERS.DOOR_OPEN,
      release: '柜机关门回执判定 delivered/present，或柜员查封签',
      operation: op.id,
    };
  }
  const incomplete = [...state.operations.values()].find(o =>
    o.loadId === load.id && o.phase === 'closed' && o.closeVerdicts.at(-1)?.verdict === 'unknown');
  if (incomplete) {
    return {
      code: AMEND_BLOCKERS.EVIDENCE,
      release: '柜员实物复核（封签重扫/称重）',
      operation: incomplete.id,
    };
  }
  // 仍有实物且权未耗尽：可以明确停发；柜端是否收到停止命令决定 offline 阻断
  const activeRight = [...state.rights.values()].find(
    r => r.loadId === load.id && (r.status === 'issued' || r.status === 'opening'));
  if (activeRight?.status === 'opening') {
    return { code: AMEND_BLOCKERS.DOOR_OPEN, release: '该门已不能可靠阻止；等关门回执或柜员复核' };
  }
  if (context.offlinePoints?.has(load.point)) {
    return { code: AMEND_BLOCKERS.OFFLINE, release: '柜机重连并对停止命令给出回执' };
  }
  return null;
}

/**
 * 处理一条 amend 请求。可改领的袋件先停发取件权并形成（可能部分的）改领单；
 * 被阻断的袋件逐项给出原因与解除条件。第一份答复即落账，后续证据到达时可继续原变更。
 */
export function handleAmend(state, request, context = {}) {
  if (state.amendments.has(request.id)) {
    return { kind: 'duplicate', id: request.id, amendment: state.amendments.get(request.id) };
  }
  const amendment = {
    id: request.id,
    orderId: request.order,
    targetPoint: request.point,
    createdAt: state.clock?.now() ?? null,
    status: 'partial',
    items: [],
    blocked: [],
    history: [],
  };

  for (const seal of request.seals ?? []) {
    const load = findLoadBySeal(state, seal);
    if (!load) {
      amendment.blocked.push({ seal, code: AMEND_BLOCKERS.NOT_FOUND, release: '核对装柜来件' });
      continue;
    }
    const blocker = blockerForLoad(state, load, context);
    if (blocker) {
      amendment.blocked.push({ seal, loadId: load.id, ...blocker });
      continue;
    }
    // 可办理：停发该袋所有未开门的权
    const stops = [];
    for (const right of state.rights.values()) {
      if (right.loadId !== load.id) continue;
      const result = tryStopRight(state, right, `amend:${request.id}`);
      stops.push({ rightKey: right.key, ...result });
    }
    amendment.items.push({
      seal,
      loadId: load.id,
      fromPoint: load.point,
      status: 'rerouted',
      stops,
    });
  }

  if (amendment.blocked.length === 0) amendment.status = 'complete';
  if (amendment.items.length === 0) amendment.status = 'blocked';
  state.amendments.set(request.id, amendment);
  journal(state, {
    type: 'amend-decided',
    amendId: request.id,
    orderId: request.order,
    targetPoint: request.point,
    rerouted: amendment.items.map(i => i.seal),
    blocked: amendment.blocked.map(b => ({ seal: b.seal, code: b.code })),
  });
  return { kind: 'amend-decided', amendment };
}

/**
 * 柜机重连并补交门内证据后，继续同一份变更：重新评估被阻断项，能解除的转入改领单。
 */
export function resumeAmend(state, amendId, context = {}) {
  const amendment = state.amendments.get(amendId);
  if (!amendment) return { kind: 'not-found', id: amendId };
  const remaining = [];
  for (const entry of amendment.blocked) {
    const load = entry.loadId ? state.loads.get(entry.loadId) : findLoadBySeal(state, entry.seal);
    if (!load) {
      remaining.push(entry);
      continue;
    }
    if (load.outcome === 'delivered') {
      amendment.history.push({ seal: entry.seal, resolvedTo: 'delivered', provedBy: load.provedBy });
      continue; // 已出柜的按原交接核销，退出改领
    }
    if (load.outcome === 'returned') {
      amendment.history.push({ seal: entry.seal, resolvedTo: 'returned', provedBy: load.provedBy });
      continue; // 柜员已收回：走重新装柜，不再改投
    }
    if (load.outcome === 'transferred') {
      // 物证已转到独立柜格：新装柜事实可在目标柜点继续领取
      amendment.items.push({
        seal: entry.seal,
        loadId: load.movedTo,
        fromPoint: load.point,
        status: 'rerouted-via-transfer',
      });
      amendment.history.push({ seal: entry.seal, resolvedTo: 'transferred', toLoad: load.movedTo });
      continue;
    }
    const blocker = blockerForLoad(state, load, context);
    if (blocker) {
      remaining.push({ ...entry, ...blocker });
      continue;
    }
    for (const right of state.rights.values()) {
      if (right.loadId !== load.id) continue;
      tryStopRight(state, right, `amend-resume:${amendId}`);
    }
    amendment.items.push({ seal: entry.seal, loadId: load.id, fromPoint: load.point, status: 'rerouted' });
    amendment.history.push({ seal: entry.seal, resolvedTo: 'rerouted' });
  }
  amendment.blocked = remaining;
  amendment.status = remaining.length === 0 ? 'complete' : (amendment.items.length ? 'partial' : 'blocked');
  journal(state, { type: 'amend-resumed', amendId, blockedLeft: remaining.map(b => b.code) });
  return { kind: 'amend-resumed', amendment };
}

/**
 * 柜端视角：收到 amend 后对本柜点仍 issued 的权立即本地停发（离线可执行的部分）。
 */
export function applyAmendLocally(state, request) {
  const stopped = [];
  const blocked = [];
  for (const seal of request.seals ?? []) {
    const load = findLoadBySeal(state, seal, state.point);
    if (!load) continue;
    for (const right of state.rights.values()) {
      if (right.loadId !== load.id) continue;
      const result = tryStopRight(state, right, `local-amend:${request.id}`);
      if (result.stopped) stopped.push(right.key);
      else blocked.push({ seal, rightKey: right.key, code: result.reason ?? RIGHT_BLOCKERS.OPENING });
    }
  }
  journal(state, { type: 'local-amend-applied', amendId: request.id, stopped, blocked: blocked.map(b => b.code) });
  return { stopped, blocked };
}
