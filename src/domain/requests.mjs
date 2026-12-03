import { getOrCreateLoad, journal, pointOfCell } from './catalog.mjs';
import { createRightsForGrant } from './rights.mjs';
import { handleAmend, applyAmendLocally } from './amendments.mjs';

/**
 * 药房来件 requests：grant 发权、amend 变更、load 装柜。
 * 同一请求 id 重发须幂等。代理只处理本柜点来件，后台处理全部。
 */
export function handleRequest(state, request, context = {}) {
  if (state.seen.requests.has(request.id)) {
    return { kind: 'duplicate', id: request.id };
  }

  // amend 的 point 是目标柜点；源柜点代理仍需处理以停发本柜点权，故不按 point 拦截
  if (state.point !== null && request.action !== 'amend' && request.point && request.point !== state.point) {
    return { kind: 'ignored-other-point', id: request.id, point: request.point };
  }

  state.seen.requests.add(request.id);
  const now = state.clock?.now() ?? null;

  switch (request.action) {
    case 'grant': {
      const created = createRightsForGrant(state, request, now);
      journal(state, {
        type: 'grant-recorded',
        grantId: request.id,
        orderId: request.order,
        point: request.point,
        loads: created.map(c => ({ loadId: c.loadId, ok: c.ok, reason: c.reason ?? null })),
        validThrough: request.validThrough ?? null,
      });
      return { kind: 'grant', grantId: request.id, created };
    }

    case 'load': {
      const load = getOrCreateLoad(state, {
        id: request.load,
        cell: request.cell,
        seal: request.seal,
      });
      // 登记订单归属（若订单未知则建最小记录）
      if (!state.orders.has(request.order)) {
        state.orders.set(request.order, { id: request.order, seals: [request.seal] });
      }
      journal(state, {
        type: 'load-recorded',
        requestId: request.id,
        orderId: request.order,
        loadId: load.id,
        cell: load.cell,
        seal: load.seal,
        point: pointOfCell(load.cell),
      });
      return { kind: 'load', loadId: load.id, cell: load.cell };
    }

    case 'amend': {
      if (context.local === true) {
        const local = applyAmendLocally(state, request);
        return { kind: 'local-amend', amendId: request.id, ...local };
      }
      return handleAmend(state, request, context);
    }

    default:
      journal(state, { type: 'request-unknown-action', requestId: request.id, action: request.action });
      return { kind: 'unknown-action', id: request.id };
  }
}
