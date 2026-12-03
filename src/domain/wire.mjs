import { journal } from './catalog.mjs';

/**
 * handoverWire 是不同岗位提交的来件核对流：
 *  pause        暂停装柜通知 —— 须区分已开门和仍锁着的门
 *  terminal-end 旧取件事务终结（关乎旧取件事务）
 *  provision    待确认启用的新绑定
 *  isolation    物理接线已隔离的硬件证明
 *  transfer     柜员依物证转柜（在 clerk 模块处理）
 *
 * 换盒安全规则：
 *  - 旧控制盒返修连网补交事务时，仍要能证明旧装柜的交付，但不能再获得任何下一次开门机会；
 *  - 不能确认旧盒已停用时，若该门缺硬件隔离确认，不能靠下发一个新编号就允许重新开门；
 *  - 新绑定只有在（该格）有 isolation 硬件证明，或旧控制盒已 decommission 时才能启用。
 */

function ensureController(state, id) {
  let controller = state.controllers.get(id);
  if (!controller) {
    controller = {
      id,
      ended: false,
      decommissioned: false,
      endedOperations: new Set(),
      endedLoads: new Set(),
    };
    state.controllers.set(id, controller);
  }
  return controller;
}

function ensureBinding(state, id, controllerId) {
  let binding = state.bindings.get(id);
  if (!binding) {
    binding = { id, controller: controllerId, isolated: false, paused: false };
    state.bindings.set(id, binding);
  }
  return binding;
}

export function handleWire(state, row) {
  if (state.seen.handoverWire.has(row.id)) {
    return { kind: 'duplicate', id: row.id };
  }
  state.seen.handoverWire.add(row.id);

  switch (row.kind) {
    case 'pause': {
      const controller = ensureController(state, row.controller);
      ensureBinding(state, row.binding, row.controller);
      const cell = state.loads.get(row.load)?.cell;
      // 区分已开门与仍锁着的门
      const operation = [...state.operations.values()].find(o => o.loadId === row.load);
      const doorOpen = operation?.phase === 'opened';
      if (cell) {
        const cellRec = state.cells.get(cell);
        if (cellRec) cellRec.paused = true;
      }
      journal(state, {
        type: 'loading-paused',
        wireId: row.id,
        controller: row.controller,
        binding: row.binding,
        loadId: row.load,
        cell: cell ?? null,
        doorOpen,
      });
      return { kind: 'paused', loadId: row.load, doorOpen, cell: cell ?? null };
    }

    case 'terminal-end': {
      const controller = ensureController(state, row.controller);
      ensureBinding(state, row.binding, row.controller);
      controller.endedOperations.add(row.operation);
      controller.endedLoads.add(row.load);
      // 终结针对具体旧事务；控制器在任一终结后不得再获得新的开门机会
      controller.ended = true;
      const cell = state.loads.get(row.load)?.cell;
      if (cell) {
        const cellRec = state.cells.get(cell);
        if (cellRec) {
          cellRec.controllerEnded = true;
          cellRec.controller = row.controller;
          cellRec.binding = row.binding;
        }
      }
      journal(state, {
        type: 'terminal-end-recorded',
        wireId: row.id,
        controller: row.controller,
        binding: row.binding,
        loadId: row.load,
        operation: row.operation,
        cell: cell ?? null,
      });
      return { kind: 'terminal-end', loadId: row.load, operation: row.operation };
    }

    case 'provision': {
      ensureController(state, row.controller);
      ensureBinding(state, row.binding, row.controller);
      const cellRec = state.cells.get(row.cell);
      const provision = {
        wireId: row.id,
        controller: row.controller,
        binding: row.binding,
        cell: row.cell,
        status: 'pending',
      };
      if (cellRec) cellRec.provision = provision;
      const activated = tryActivate(state, row.cell);
      journal(state, {
        type: 'provision-recorded',
        wireId: row.id,
        controller: row.controller,
        binding: row.binding,
        cell: row.cell,
        activated: activated.kind === 'activated',
      });
      return activated;
    }

    case 'isolation': {
      const binding = ensureBinding(state, row.binding, row.controller);
      ensureController(state, row.controller);
      binding.isolated = true;
      const cellRec = state.cells.get(row.cell);
      if (cellRec) cellRec.isolatedBinding = row.binding;
      journal(state, {
        type: 'isolation-recorded',
        wireId: row.id,
        controller: row.controller,
        binding: row.binding,
        cell: row.cell,
      });
      // 隔离证明到达后，待确认绑定若等的就是这格，可以启用
      return tryActivate(state, row.cell);
    }

    case 'decommission': {
      // 岗位核对后确认旧盒已停用（断网换盒场景的显式停用证明）
      const controller = ensureController(state, row.controller);
      controller.decommissioned = true;
      journal(state, { type: 'controller-decommissioned', wireId: row.id, controller: row.controller });
      // 可能放行等待该控制器停用的待确认绑定
      const results = [];
      for (const cellRec of state.cells.values()) {
        if (cellRec.provision?.status === 'pending') results.push(tryActivate(state, cellRec.id));
      }
      return { kind: 'decommissioned', controller: row.controller, activations: results };
    }

    default:
      journal(state, { type: 'wire-unknown-kind', wireId: row.id, kind: row.kind });
      return { kind: 'unknown-kind', id: row.id };
  }
}

/**
 * 启用某格的待确认新绑定。条件（满足其一）：
 *  1. 该格已有对应物理接线 isolation 证明；
 *  2. 新绑定之外、该格原控制盒已有 decommission 证明。
 * 仅 terminal-end 不足以确认旧盒停用；缺硬件隔离确认时禁止仅靠新编号重新开门。
 */
export function tryActivate(state, cellId) {
  const cellRec = state.cells.get(cellId);
  if (!cellRec?.provision || cellRec.provision.status !== 'pending') {
    return { kind: 'no-pending-provision', cell: cellId };
  }
  const provision = cellRec.provision;
  const isolated = cellRec.isolatedBinding !== null;
  const oldControllerEnded = cellRec.controllerEnded;
  const oldControllerDecommissioned = cellRec.controller
    ? state.controllers.get(cellRec.controller)?.decommissioned === true
    : false;

  if (!isolated && !oldControllerDecommissioned) {
    journal(state, {
      type: 'provision-held',
      cell: cellId,
      binding: provision.binding,
      reason: oldControllerEnded
        ? 'terminal-end-only-without-isolation'
        : 'no-isolation-no-decommission',
    });
    return {
      kind: 'provision-held',
      cell: cellId,
      reason: oldControllerEnded
        ? 'terminal-end-only-without-isolation'
        : 'no-isolation-no-decommission',
      release: '收到该格 isolation 硬件证明，或旧控制盒 decommission 证明后启用',
    };
  }

  // 启用新绑定
  cellRec.binding = provision.binding;
  cellRec.controller = provision.controller;
  cellRec.controllerEnded = false;
  cellRec.paused = false;
  cellRec.provision = { ...provision, status: 'active' };
  journal(state, {
    type: 'provision-activated',
    cell: cellId,
    binding: provision.binding,
    controller: provision.controller,
    basis: isolated ? 'isolation' : 'decommission',
  });
  return { kind: 'activated', cell: cellId, binding: provision.binding, controller: provision.controller };
}

/**
 * 旧控制盒迟到的补交事务：接受其证据（证明旧装柜交付），但拒绝任何新开门机会。
 */
export function acceptLateControllerEvidence(state, row) {
  const controller = state.controllers.get(row.controller);
  if (controller?.ended || controller?.decommissioned) {
    journal(state, {
      type: 'late-evidence-accepted-no-future-open',
      controller: row.controller,
      wireId: row.id,
      loadId: row.load,
      operation: row.operation,
    });
    return { accepted: true, futureOpenAllowed: false };
  }
  return { accepted: true, futureOpenAllowed: true };
}
