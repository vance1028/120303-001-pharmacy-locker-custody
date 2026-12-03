import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

/**
 * 柜端代理与本地柜机替身之间的 TCP 客户端：
 * 一页固定为 limit 条 input + 1 条 end，共 limit+1 帧；空页只有 1 条 end。
 * 偏移只是传输位置，消息身份以资料字段为准（幂等在引擎层处理）。
 */
export function connectPeer(port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port });
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      resolve(socket);
    });
  });
}

function exchange(socket, payload, frameLimit) {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    const frames = [];
    const onError = error => {
      lines.close();
      reject(error);
    };
    socket.once('error', onError);
    lines.on('line', line => {
      let frame;
      try {
        frame = JSON.parse(line);
      } catch (error) {
        lines.close();
        reject(error);
        return;
      }
      frames.push(frame);
      if (frame.kind === 'end' || frame.error || frames.length >= frameLimit) {
        lines.removeAllListeners('line');
        lines.close();
        socket.off('error', onError);
        if (frame.error) reject(new Error(frame.error));
        else resolve(frames);
      }
    });
    socket.write(JSON.stringify(payload) + '\n');
  });
}

/**
 * 读取一页记录。返回 {records, next, complete}；网络错误向上抛出由调用方退避重试。
 */
export async function pollOnce(socket, stream, offset, limit = 100) {
  const frames = await exchange(socket, { op: 'poll', stream, offset, limit }, limit + 1);
  const end = frames.find(f => f.kind === 'end');
  const inputs = frames.filter(f => f.kind === 'input');
  if (!end) throw new Error('轮询缺少 end 帧');
  return { records: inputs.map(f => f.record), next: end.next, complete: end.complete };
}

/**
 * 发送控制/办理命令。transport-ack 仅表示终端收到字节，业务结果仍以来件为准。
 */
export async function sendCommand(socket, id, data) {
  const [ack] = await exchange(socket, { op: 'command', id, data }, 1);
  if (ack.error) throw new Error(`command ${id} rejected: ${ack.error}`);
  return ack;
}

/**
 * 接续某条来件流：从持久化偏移读到当前末尾，逐条交给 process 回调。
 * 调用方在回调中推进并落盘偏移；断网重启后从最后偏移续读，重复记录由引擎幂等吸收。
 */
export async function drainStream(socket, stream, offset, limit, process) {
  let cursor = offset;
  for (;;) {
    const page = await pollOnce(socket, stream, cursor, limit);
    let index = 0;
    for (const record of page.records) {
      await process(record, cursor + index);
      index += 1;
    }
    cursor = page.next;
    if (page.complete || page.records.length === 0) {
      return { next: cursor, complete: page.complete };
    }
  }
}
