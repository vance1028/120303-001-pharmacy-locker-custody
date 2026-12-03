/**
 * 静态编目：柜格、装柜、交接单。编目来自资料文件，load 类请求可在运行期追加新装柜。
 * 同一 cell 可以反复装柜；每次 load 有独立 id，消息里的 load 才是装柜身份，cell 只是位置。
 */

export function pointOfCell(cellId) {
  const dash = String(cellId).indexOf('-');
  return dash < 0 ? String(cellId) : String(cellId).slice(0, dash);
}

export function createState(catalog = {}) {
  const cells = new Map();
  for (const cell of catalog.cells ?? []) {
    cells.set(cell.id, {
      id: cell.id,
      point: pointOfCell(cell.id),
      evidence: cell.evidence,
      errorG: cell.errorG ?? 0,
      // 控制接线代次：当前绑定/待确认绑定/已隔离绑定/本格控制器是否终结
      binding: null,
      controller: null,
      provision: null,
      isolatedBinding: null,
      controllerEnded: false,
      paused: false,
    });
  }
  const loads = new Map();
  for (const load of catalog.loads ?? []) {
    loads.set(load.id, {
      id: load.id,
      cell: load.cell,
      seal: load.seal,
      loadedG: load.loadedG ?? null,
      emptyG: load.emptyG ?? null,
      point: pointOfCell(load.cell),
      // 实物结果，互斥的终态之一；null 表示尚无结论
      outcome: null,
      // 结论依据的消息/办理身份
      provedBy: null,
      // 当前仍在格内（用于判断撤销是否还能停发、空格复用）
      physical: 'in-cell',
      // 若实物被柜员转到其他柜格，新的装柜事实 id
      movedTo: null,
    });
  }
  const orders = new Map();
  for (const order of catalog.orders ?? []) {
    orders.set(order.id, { id: order.id, seals: [...order.seals] });
  }
  return {
    cells,
    loads,
    orders,
    // 取件权：grantId#loadId -> 权记录
    rights: new Map(),
    // 开门事务：operation -> 事务记录
    operations: new Map(),
    // 后台改领单：amendId -> 改领记录
    amendments: new Map(),
    // 控制盒：controllerId -> 代次记录
    controllers: new Map(),
    // 接线绑定：bindingId -> 记录
    bindings: new Map(),
    // 已处理的各流记录身份，保证重发/重启幂等
    seen: {
      requests: new Set(),
      cabinetEvents: new Set(),
      clerkChecks: new Set(),
      handoverWire: new Set(),
    },
    // 不可变的核销/阻断审计事实（可追溯的交付依据）
    journal: [],
    // 柜端待发命令发件箱
    outbox: [],
    // 柜端各流读取偏移与本地计时段锚定
    offsets: {},
    clock: null,
    // 柜点过滤（代理只处理本柜点）；null 表示后台处理全部柜点
    point: null,
  };
}

export function getOrCreateLoad(state, ref) {
  let load = state.loads.get(ref.id);
  if (!load) {
    load = {
      id: ref.id,
      cell: ref.cell,
      seal: ref.seal,
      loadedG: ref.loadedG ?? null,
      emptyG: ref.emptyG ?? null,
      point: pointOfCell(ref.cell),
      outcome: null,
      provedBy: null,
      physical: 'in-cell',
      movedTo: null,
    };
    state.loads.set(ref.id, load);
    if (ref.cell && !state.cells.has(ref.cell)) {
      state.cells.set(ref.cell, {
        id: ref.cell,
        point: pointOfCell(ref.cell),
        evidence: 'tag',
        errorG: 0,
        binding: null,
        controller: null,
        provision: null,
        isolatedBinding: null,
        controllerEnded: false,
        paused: false,
      });
    }
  }
  return load;
}

export function findLoadBySeal(state, seal, point = null) {
  for (const load of state.loads.values()) {
    if (load.seal === seal && (point === null || load.point === point)) return load;
  }
  return null;
}

export function journal(state, fact) {
  state.journal.push({ ...fact, at: state.clock ? state.clock.now() : null });
}

// Map/Set 无法直接 JSON.stringify，导出视图时转换为普通结构。
export function snapshot(state) {
  return JSON.parse(JSON.stringify(state, (_key, value) => {
    if (value instanceof Map) return Object.fromEntries(value);
    if (value instanceof Set) return [...value];
    return value;
  }));
}
