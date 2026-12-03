# 柜端代理与药房交接服务

本目录实现两个独立进程，共用同一套事件溯源领域规则，全部用 Node.js 内置库，无第三方依赖。

## 角色与进程

- **柜端代理（`bin/agent.mjs`，`src/agent.mjs`）**：跑在自提柜现场的本地程序，可独立关机/重启。
  状态、各流读取偏移、审计日志、命令发件箱全部落本地磁盘；断网时仍可按本地取件权开门。
- **药房交接服务（`bin/handover-service.mjs`，`src/server.mjs`）**：后台 HTTP 服务，可独立重启。
  接收任一资料流来件，产出袋件结果、改领阻断、柜格可用性与控制盒代次视图。
- **本地柜机替身（`tools/fixture-peer.mjs`）**：TCP 一行一个 JSON，按偏移分页提供来件、对命令回收讫。

后台重启与柜机掉电分别发生：两者各自持久化，互不依赖对方在线。

## 目录结构

```
src/
  store.mjs              原子落盘 + Map/Set 结构化序列化（clock 是运行期能力，不入库）
  peer-client.mjs        TCP 轮询/命令客户端，按偏移续读，重连退避由调用方负责
  engine.mjs             来件分派、柜点过滤、对外视图
  agent.mjs              柜端代理：同步、本地刷码、发件箱、超时、复位
  server.mjs             交接服务 HTTP 接口
  domain/
    catalog.mjs          柜格/装柜/订单编目与状态骨架
    clock.mjs            本地单调计时、计时段（boot）锚定、复位失锚
    evidence.mjs         封签/称重/门磁证据判定（误差区与缺读数=未知）
    rights.mjs           取件权状态机与本地开门准入
    operations.mjs       开门事务、消息身份幂等、交付核销、重放拦截
    amendments.mjs       改领单、阻断原因、证据到达后续办
    clerk.mjs            柜员收回/空格/物证转柜
    wire.mjs             暂停/终结/待确认绑定/硬件隔离/换盒安全
```

## 运行

```bash
# 1. 启动本地柜机替身（资料里的四条来件流）
node tools/fixture-peer.mjs inputs.json 7000

# 2. 柜端代理：初始化 A 柜点 → 接续来件流 → 本地刷码
node bin/agent.mjs init --point A --catalog inputs.json --data-dir .data/agentA
node bin/agent.mjs sync --data-dir .data/agentA --peer-port 7000 --boot a0
node bin/agent.mjs scan --data-dir .data/agentA --order P2
node bin/agent.mjs views --data-dir .data/agentA
node bin/agent.mjs reset --data-dir .data/agentA      # 设备复位，清计时锚

# 3. 药房交接服务（HTTP）
node bin/handover-service.mjs serve --catalog inputs.json --data-dir .data/svc --port 8080
node tools/device-feed.mjs send inputs.json cabinetEvents http://127.0.0.1:8080/ingest
curl http://127.0.0.1:8080/views
curl http://127.0.0.1:8080/orders/P2
curl http://127.0.0.1:8080/journal
# 办理改领 / 证据到达后续办
curl -X POST http://127.0.0.1:8080/amend -d '{"id":"am1","action":"amend","order":"P2","point":"B","seals":["S12","S13"]}'
curl -X POST http://127.0.0.1:8080/amend/am1/resume
```

## 关键规则与实现位置

| 业务要求 | 实现 |
| --- | --- |
| 取件权对应实际在格封袋与本次装柜 | `rights.mjs`：权绑定 grant+load+cell+seal，按 load 身份而非柜格 |
| 开门未拿/同次开门放回不扣减 | `evidence.mjs` + `operations.mjs`：封签仍在/称重近装柜判 `present`，不核销 |
| 门已关不能直接推断交付 | 门磁只改事务相位；无封签/称重读数或无 opened 见证一律 `unknown` |
| 称重误差区内不可区分 | 误差覆盖有袋/空格区间时判 `unknown`，交实物复核 |
| 重启/重发不再次发权、不重放交付 | 消息身份 `boot#seq` 幂等；同一 operation 第二次 opened 拦截；权状态只进不退 |
| 旧传感记录不算新装柜 | 消息按 `load` 归属事务，同一 cell 多次装柜互不串账 |
| 撤销区分可停发与不可阻止的门 | `amendments.mjs`：issued 可停发；opening/证据未决列阻断并给解除条件 |
| 部分改领单 | 能停发的先成单，被阻断项逐项落 `blocked`，证据到达后 `resumeAmend` 续办 |
| 已完成取件保留，不可被收回/改领覆盖 | delivered 为终态，迟到收回返回 `ignored-delivered` |
| 撤销/交付/收回/空格复用是不同结果 | load 的 `outcome` 与 `physical` 分别记账，各有独立审计事件 |
| 同一袋不能同时在两柜点可领 | 改领先停原柜点权；转柜后源 load 置 transferred，新 load 在目标格登记 |
| 柜机失联/开门悬置/证据不足的阻断原因 | 改领单 `blocked[].code` + `release`（柜机回执/柜员查封签/重连） |
| 设备复位后计时不可信 | `clock.mjs` 复位清锚；未重新联机前有效期判断返回 `local-clock-unanchored` |
| 回执超时保留追溯依据但不核销 | `markCommandTimeout` 只落 `command-timeout` 审计，实物结论只认柜机来件/物证 |
| 暂停装柜区分已开门/锁着的门 | `wire.mjs` pause 记录 `doorOpen` |
| 换盒：旧盒能补交证据但不再开门 | terminal-end 置 `controllerEnded`；旧盒证据照收，新开门被 `canOpen` 拒 |
| 无硬件隔离不能靠新编号重开门 | provision 缺 isolation/decommission 时保持 `provision-held` |
| 柜员物证转独立柜格、其他格继续服务 | `clerk.mjs` transfer 建新装柜事实；柜点过滤保证独立格互不影响 |
| 不同岗位来件可核对 | handoverWire 各 kind 幂等落账，激活条件可追溯 |

## 测试

```bash
npm test
```

覆盖证据判定、取件权与时钟、开门事务幂等、改领阻断与续办、柜员复核与转柜、
控制盒代次、代理掉电续流、多柜点隔离、回执超时，以及代理↔替身↔服务的端到端集成。
