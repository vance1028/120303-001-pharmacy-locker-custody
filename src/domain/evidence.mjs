/**
 * 关门证据判定。
 * tag 格：关门时报告格内封签；空数组即格内无封签。
 * weight 格：报告克数与设备误差；误差覆盖范围内无法区分有袋与空格，重量缺失视为未知。
 * 门磁（opened/closed）本身只证明门的状态，不证明实物去向。
 *
 * 返回：
 *   'delivered' —— 可据本次关门证明袋已出柜（取走）
 *   'present'   —— 可据本次关门证明袋仍在格内（拿起后放回 / 开门未拿）
 *   'unknown'   —— 证据不足，交实物复核，不得据此核销或扣减
 */
export function evaluateClose(cell, load, event) {
  if (cell.evidence === 'tag') {
    if (!Object.hasOwn(event, 'seals')) return 'unknown'; // 门已关但无封签读数
    const seals = event.seals;
    if (!Array.isArray(seals)) return 'unknown';
    if (seals.includes(load.seal)) return 'present';
    return 'delivered'; // 格内已无该封签
  }

  if (cell.evidence === 'weight') {
    if (!Object.hasOwn(event, 'grams')) return 'unknown'; // 重量观测缺失视为未知
    const grams = event.grams;
    if (typeof grams !== 'number' || !Number.isFinite(grams)) return 'unknown';
    const error = cell.errorG ?? 0;
    // 装柜基准缺失时无法比较
    if (typeof load.loadedG !== 'number' || typeof load.emptyG !== 'number') return 'unknown';

    const nearEmpty = Math.abs(grams - load.emptyG) <= error;
    const nearLoaded = Math.abs(grams - load.loadedG) <= error;
    if (nearEmpty && !nearLoaded) return 'delivered';
    if (nearLoaded && !nearEmpty) return 'present';
    return 'unknown'; // 误差覆盖，有袋/空格不可区分
  }

  return 'unknown';
}
