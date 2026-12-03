/**
 * 柜机本地单调计时的模型。
 * 不同柜端不共享设备时钟；停电后进入新的计时段（boot），新计时段没有注册期限锚。
 * 设备复位后若无法确定本地计时，恢复离线权限之前须服从可核实的柜机状态（联机锚定或物证）。
 */
export function createClock(monotonicSource = () => Math.floor(Date.now() / 1000)) {
  let ticks = monotonicSource();
  const anchors = new Map(); // boot -> 锚定时的本地秒
  let currentBoot = null;

  return {
    now() {
      ticks = monotonicSource();
      return ticks;
    },
    // 联机成功时为当前 boot 注册锚点
    anchor(boot, nowSeconds) {
      currentBoot = boot;
      if (!anchors.has(boot)) anchors.set(boot, nowSeconds);
    },
    noteBoot(boot) {
      if (currentBoot !== boot) currentBoot = boot;
    },
    isTrusted(boot) {
      return boot !== null && anchors.has(boot);
    },
    currentBoot() {
      return currentBoot;
    },
    // 模拟设备复位：清空所有锚点，复位后未重新联机前期限不可判断
    reset() {
      anchors.clear();
      currentBoot = null;
    },
  };
}
