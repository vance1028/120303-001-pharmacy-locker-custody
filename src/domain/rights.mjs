/**
 * 取件权对应实际在格内的封袋与本次装柜。
 * 生命周期：issued -> opening（已发开门命令/已观察到开门）-> exhausted（该次开门机会已用尽）
 *           或 stopped（撤销/改领时仍可可靠阻止）。
 * 已耗尽的权不能因重启或开门消息重发再次生效；同一 operation 只对应一次开门机会。
 */

export const RIGHT_BLOCKERS = Object.freeze({
  NOT_FOUND: 'right-not-found',
  EXHAUSTED: 'right-exhausted',
  STOPPED: 'right-stopped',
  OPENING: 'door-already-open',
  EXPIRED: 'grant-expired',
  CLOCK_UNANCHORED: 'local-clock-unanchored',
  NOT_AT_POINT: 'grant-for-other-point',
  NO_CONTROLLER: 'no-active-controller-binding',
  CONTROLLER_ENDED: 'controller-terminal-ended',
  BINDING_PAUSED: 'binding-paused',
});

export function rightKey(grantId, loadId) {
  return `${grantId}#${loadId}`;
}

export function createRightsForGrant(state, request, nowSeconds) {
  const created = [];
  for (const loadId of request.loads ?? []) {
    const load = state.loads.get(loadId);
    if (!load) {
      created.push({ loadId, ok: false, reason: 'load-unknown' });
      continue;
    }
    const key = rightKey(request.id, loadId);
    if (state.rights.has(key)) {
      created.push({ loadId, ok: false, reason: 'duplicate-grant' });
      continue;
    }
    const right = {
      key,
      grantId: request.id,
      orderId: request.order,
      loadId,
      point: request.point,
      cell: load.cell,
      seal: load.seal,
      status: 'issued',
      // 有效时间由药房给出（秒）；柜端在本地单调计时有效时锚定
      validThrough: request.validThrough ?? null,
      anchoredEpoch: null,
      anchoredAt: null,
      operation: null,
      stopReasons: [],
    };
    state.rights.set(key, right);
    created.push({ loadId, ok: true, right });
  }
  return created;
}

/**
 * 柜端在一次新的本地计时段（boot）首次成功联机时注册期限锚。
 * 停电后新计时段没有注册期限锚；设备不能确认本地计时有效时，联机前无法可靠判断离线权期限。
 */
export function anchorClock(state, boot, nowSeconds) {
  if (!state.clock) return;
  state.clock.anchor(boot, nowSeconds);
  for (const right of state.rights.values()) {
    // 重新锚定只刷新时间锚，绝不改变权的生命周期状态
    // （opening/exhausted/stopped 不能因重新联机而变回可开门）
    if (right.status === 'issued') {
      right.anchoredEpoch = boot;
      right.anchoredAt = nowSeconds;
    } else if (right.anchoredEpoch === null) {
      right.anchoredEpoch = boot;
    }
  }
}

/**
 * 柜端判断某权此刻能否在本地开门。返回 {ok, reason?}。
 */
export function canOpen(state, right, nowSeconds) {
  if (right.status === 'exhausted') return { ok: false, reason: RIGHT_BLOCKERS.EXHAUSTED };
  if (right.status === 'stopped') return { ok: false, reason: RIGHT_BLOCKERS.STOPPED };
  if (right.status === 'opening') return { ok: false, reason: RIGHT_BLOCKERS.OPENING };
  if (state.point !== null && right.point !== state.point) {
    return { ok: false, reason: RIGHT_BLOCKERS.NOT_AT_POINT };
  }
  const cell = state.cells.get(right.cell);
  if (!cell) return { ok: false, reason: RIGHT_BLOCKERS.NO_CONTROLLER };
  if (cell.controllerEnded) return { ok: false, reason: RIGHT_BLOCKERS.CONTROLLER_ENDED };
  if (cell.paused && !cell.isolatedBinding) return { ok: false, reason: RIGHT_BLOCKERS.BINDING_PAUSED };

  // 有效期检查需要可信本地计时
  if (right.validThrough !== null) {
    const epoch = right.anchoredEpoch ?? state.clock.currentBoot();
    if (!state.clock || !state.clock.isTrusted(epoch)) {
      return { ok: false, reason: RIGHT_BLOCKERS.CLOCK_UNANCHORED };
    }
    const deadline = (right.anchoredAt ?? nowSeconds) + right.validThrough;
    if (nowSeconds > deadline) return { ok: false, reason: RIGHT_BLOCKERS.EXPIRED };
  }
  return { ok: true };
}

/**
 * 开门命令已在本地发出：权转入 opening。开门是不可靠阻止点。
 */
export function markOpening(state, right, operation) {
  right.status = 'opening';
  right.operation = operation;
}

/**
 * 观察到 opened 消息后耗尽本次开门机会。重复 opened / 重启重放不得再次发权。
 */
export function exhaustOnOpened(state, right, operation) {
  if (right.status === 'exhausted') return false;
  right.status = 'exhausted';
  right.operation = operation;
  return true;
}

/**
 * 撤销/改领时，只有仍 issued 且门未开的权能可靠停止。
 * 返回 {stopped, blocked}，blocked 给出不能停发的具体原因。
 */
export function tryStopRight(state, right, reason) {
  if (right.status === 'issued') {
    right.status = 'stopped';
    right.stopReasons.push(reason);
    return { stopped: true };
  }
  const map = { opening: RIGHT_BLOCKERS.OPENING, exhausted: RIGHT_BLOCKERS.EXHAUSTED, stopped: RIGHT_BLOCKERS.STOPPED };
  return { stopped: false, reason: map[right.status] ?? 'right-not-stoppable' };
}
