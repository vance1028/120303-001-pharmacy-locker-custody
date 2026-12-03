import { pointOfCell, journal, getOrCreateLoad } from './catalog.mjs';

/**
 * 柜员现场办理是最高强度的实物事实来源：封签重扫、门重新关好、柜员交回实物可先后出现。
 * 撤销、完成交付、柜员实际收回和空格可再用是不同结果，必须分别落账。
 */
export function handleClerkCheck(state, check) {
  if (state.seen.clerkChecks.has(check.id)) {
    return { kind: 'duplicate', id: check.id };
  }
  state.seen.clerkChecks.add(check.id);

  const load = state.loads.get(check.load);
  if (!load) {
    // 跨柜点到达的物证复核（如目标柜点为转柜校验封签）：登记来件身份与审计，供 transfer 引用
    journal(state, {
      type: 'clerk-check-foreign-load',
      checkId: check.id,
      loadId: check.load,
      scan: check.scan ?? null,
      action: check.action,
    });
    return { kind: 'foreign-load-check-registered', id: check.id };
  }

  if (check.action === 'returned') {
    if (check.scan !== load.seal) {
      journal(state, {
        type: 'clerk-seal-mismatch',
        checkId: check.id,
        loadId: load.id,
        expected: load.seal,
        scanned: check.scan,
      });
      return { kind: 'seal-mismatch', id: check.id };
    }
    // 已经完成交付的袋件不能被"收回"覆盖：已完成的取件要保留
    if (load.outcome === 'delivered') {
      journal(state, {
        type: 'clerk-return-ignored-delivered',
        checkId: check.id,
        loadId: load.id,
      });
      return { kind: 'ignored-delivered', id: check.id };
    }
    load.outcome = 'returned';
    load.physical = 'with-clerk';
    load.provedBy = check.id;
    journal(state, {
      type: 'bag-returned',
      checkId: check.id,
      loadId: load.id,
      seal: load.seal,
      cell: load.cell,
    });
    return { kind: 'returned', loadId: load.id };
  }

  if (check.action === 'vacant') {
    // 空格确认：只在没有未决交付/收回结论时把柜格置为可再用
    if (load.outcome === 'delivered') {
      load.physical = 'out-of-cell';
      journal(state, { type: 'cell-reusable-after-delivery', checkId: check.id, loadId: load.id, cell: load.cell });
      return { kind: 'vacant-confirmed', loadId: load.id };
    }
    if (load.outcome === 'returned') {
      load.physical = 'with-clerk';
      journal(state, { type: 'cell-reusable-after-return', checkId: check.id, loadId: load.id, cell: load.cell });
      return { kind: 'vacant-confirmed', loadId: load.id };
    }
    // 无既有结论：仅登记空格事实，不直接核销袋件（门磁不证明实物收回）
    journal(state, {
      type: 'vacant-without-custody-conclusion',
      checkId: check.id,
      loadId: load.id,
      cell: load.cell,
      grams: check.grams ?? null,
    });
    load.physical = 'cell-vacant-unverified';
    return { kind: 'vacant-unverified', loadId: load.id };
  }

  journal(state, { type: 'clerk-unknown-action', checkId: check.id, action: check.action });
  return { kind: 'unknown-action', id: check.id };
}

/**
 * handoverWire 的 transfer：柜员依实际物证把可取袋转到独立柜格。
 * provedBy 必须指向一条已登记的柜员实物复核；目标格登记新的装柜事实。
 */
export function handleTransfer(state, row) {
  // provedBy 必须指向一条已登记的柜员实物复核（本地收回，或跨柜点到达的物证登记）
  const validProof = state.journal.some(fact =>
    fact.checkId === row.provedBy &&
    (fact.type === 'bag-returned' || fact.type === 'clerk-check-foreign-load'));
  if (!validProof) {
    journal(state, { type: 'transfer-rejected-no-proof', wireId: row.id, provedBy: row.provedBy, seal: row.seal });
    return { kind: 'rejected-no-proof', id: row.id };
  }
  const source = [...state.loads.values()].find(load => load.seal === row.seal && load.cell === row.from);
  const newLoadId = `xfer-${row.id}-${source?.id ?? row.seal}`;
  // 幂等：同一转柜来件重发时，目标装柜已存在则直接返回
  if (state.loads.has(newLoadId)) {
    return { kind: 'transferred', loadId: newLoadId, sourceLoadId: source?.id ?? null, duplicate: true };
  }
  if (!source) {
    // 目标柜点代理：源装柜在另一柜点，本地只登记转入的新装柜事实
    getOrCreateLoad(state, { id: newLoadId, cell: row.to, seal: row.seal });
    const inbound = state.loads.get(newLoadId);
    inbound.physical = 'in-cell';
    inbound.provedBy = row.provedBy;
    journal(state, {
      type: 'bag-transfer-received',
      wireId: row.id,
      seal: row.seal,
      toLoad: newLoadId,
      fromCell: row.from,
      toCell: row.to,
      provedBy: row.provedBy,
    });
    return { kind: 'transfer-received', loadId: newLoadId };
  }
  if (source.outcome === 'delivered') {
    return { kind: 'ignored-delivered', id: row.id };
  }
  source.movedTo = newLoadId;
  source.physical = 'moved';
  // 转柜是区别于收回/交付/撤销的独立结果：源装柜记录为 transferred
  source.outcome = 'transferred';
  // 源柜点代理不持有目标格：仅当目标格属于本柜点（或后台全局视角）才登记新装柜
  const samePoint = state.point === null || pointOfCell(row.to) === state.point;
  if (samePoint && !state.loads.has(newLoadId)) {
    getOrCreateLoad(state, { id: newLoadId, cell: row.to, seal: row.seal });
  }
  if (state.loads.has(newLoadId)) {
    const target = state.loads.get(newLoadId);
    target.physical = 'in-cell';
    target.provedBy = row.provedBy;
  }
  journal(state, {
    type: 'bag-transferred',
    wireId: row.id,
    seal: row.seal,
    fromLoad: source.id,
    toLoad: newLoadId,
    fromCell: row.from,
    toCell: row.to,
    provedBy: row.provedBy,
  });
  return { kind: 'transferred', loadId: newLoadId, sourceLoadId: source.id };
}

/**
 * 柜格能否再装柜：格内当前装柜已有终态且实物不在格内。
 */
export function cellReusable(state, cellId) {
  const occupants = [...state.loads.values()].filter(load => load.cell === cellId);
  if (occupants.length === 0) return true;
  return occupants.every(load =>
    load.physical === 'out-of-cell' ||
    load.physical === 'with-clerk' ||
    load.physical === 'moved' ||
    load.physical === 'cell-vacant-unverified');
}
