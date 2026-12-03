import { evaluateClose } from './evidence.mjs';
import { exhaustOnOpened, rightKey } from './rights.mjs';
import { journal } from './catalog.mjs';

/**
 * 柜机消息身份：boot + seq 在该设备上唯一；operation 是持久化的开门事务标识，
 * boot 是每次启动标识，seq 仅在该次启动中递增。断网后发送顺序可能与 seq 不同，
 * 缺失中间序号表示有未见消息，不能据此推断实物结果。
 */
export function eventId(event) {
  return `${event.boot}#${event.seq}`;
}

export function operationId(event) {
  return event.operation;
}

function ensureOperation(state, event) {
  let op = state.operations.get(event.operation);
  if (!op) {
    op = {
      id: event.operation,
      loadId: event.load,
      boot: event.boot,
      phase: 'unknown',
      openedSeq: null,
      closedSeqs: [],
      closeVerdicts: [],
      deliveryDecided: false,
      // 该事务关联的取件权（若由发权开门）
      rightKey: null,
      witnesses: [],
    };
    state.operations.set(op.id, op);
  }
  return op;
}

function findRightForLoad(state, loadId) {
  // 一个装柜在任一时刻至多有一个活跃权；优先非终态权
  let fallback = null;
  for (const right of state.rights.values()) {
    if (right.loadId !== loadId) continue;
    if (right.status === 'issued' || right.status === 'opening') return right;
    fallback ??= right;
  }
  return fallback;
}

/**
 * 处理一条柜机原始消息。返回处理结果描述；重复消息幂等跳过。
 */
export function handleCabinetEvent(state, event) {
  const id = eventId(event);
  if (state.seen.cabinetEvents.has(id)) {
    return { kind: 'duplicate', id };
  }
  state.seen.cabinetEvents.add(id);

  const load = state.loads.get(event.load);
  if (!load) {
    journal(state, { type: 'event-unknown-load', eventId: id, loadId: event.load });
    return { kind: 'unknown-load', id, loadId: event.load };
  }
  const cell = state.cells.get(load.cell);
  const op = ensureOperation(state, event);
  op.witnesses.push(id);
  state.clock?.noteBoot(event.boot);

  if (event.kind === 'opened') {
    // 重发的 opened（同一 boot/seq）已在幂等处拦截；同一 operation 的第二次开门机会必须被拒绝
    if (op.phase === 'opened' || op.openedSeq !== null) {
      journal(state, { type: 'reopen-blocked', operation: op.id, eventId: id, loadId: load.id });
      return { kind: 'reopen-blocked', operation: op.id, id };
    }
    op.phase = 'opened';
    op.openedSeq = event.seq;

    const right = findRightForLoad(state, load.id);
    if (right) {
      op.rightKey = right.key;
      exhaustOnOpened(state, right, op.id); // 开门机会此刻耗尽
    } else {
      journal(state, { type: 'opened-without-right', operation: op.id, loadId: load.id, eventId: id });
    }
    journal(state, {
      type: 'door-opened',
      operation: op.id,
      loadId: load.id,
      cell: load.cell,
      eventId: id,
      authorized: Boolean(right),
    });
    return { kind: 'opened', operation: op.id, loadId: load.id, authorized: Boolean(right) };
  }

  if (event.kind === 'closed') {
    if (op.closedSeqs.includes(event.seq)) return { kind: 'duplicate-closed', id };
    op.closedSeqs.push(event.seq);
    const openWitnessed = op.phase === 'opened' || op.openedSeq !== null;
    if (!openWitnessed) {
      // 未见对应 opened（缺序号或迟到）：门已关不能直接推断交付，即使读数为空也交复核
      journal(state, { type: 'closed-without-open-witness', operation: op.id, eventId: id, loadId: load.id });
    }
    op.phase = 'closed';

    // 门磁事件自身不证明实物收回；按格内设备能力判定
    const rawVerdict = cell ? evaluateClose(cell, load, event) : 'unknown';
    // 缺少开门见证时，读数只能描述格内现状，不能把取出归到本次交接事务
    const verdict = openWitnessed ? rawVerdict : 'unknown';
    op.closeVerdicts.push({ eventId: id, verdict, event, rawVerdict, openWitnessed });

    if (verdict === 'delivered' && !op.deliveryDecided) {
      op.deliveryDecided = true;
      load.outcome = 'delivered';
      load.physical = 'out-of-cell';
      load.provedBy = id;
      journal(state, {
        type: 'delivery-confirmed',
        operation: op.id,
        loadId: load.id,
        seal: load.seal,
        cell: load.cell,
        eventId: id,
        basis: cell?.evidence ?? 'unknown',
      });
    } else if (verdict === 'present') {
      // 有人开门未拿 / 拿起后在同次开门放回：不得扣减未领袋件
      load.physical = 'in-cell';
      journal(state, {
        type: 'bag-still-present',
        operation: op.id,
        loadId: load.id,
        cell: load.cell,
        eventId: id,
      });
    } else {
      // 证据不足：挂起实物复核，不核销
      journal(state, {
        type: 'evidence-incomplete',
        operation: op.id,
        loadId: load.id,
        cell: load.cell,
        eventId: id,
      });
    }
    return { kind: 'closed', operation: op.id, loadId: load.id, verdict };
  }

  journal(state, { type: 'event-unknown-kind', eventId: id, kind: event.kind });
  return { kind: 'unknown-kind', id };
}

/**
 * 当前处于开门悬而未决（已开门未见合格关门证据）的装柜。
 */
export function unresolvedOpenLoads(state) {
  const result = [];
  for (const op of state.operations.values()) {
    if (op.phase !== 'opened') continue;
    const load = state.loads.get(op.loadId);
    if (load && load.outcome === null) result.push({ operation: op, load });
  }
  return result;
}

/**
 * 证据不完整、等待柜员复核的装柜。
 */
export function evidenceIncompleteLoads(state) {
  const result = [];
  for (const op of state.operations.values()) {
    const last = op.closeVerdicts.at(-1);
    if (op.phase === 'closed' && last?.verdict === 'unknown') {
      const load = state.loads.get(op.loadId);
      if (load && load.outcome === null) result.push({ operation: op, load });
    }
  }
  return result;
}
