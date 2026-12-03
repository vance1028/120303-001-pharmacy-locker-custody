import { rename, writeFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * 柜端代理与后台服务共用的 JSON 持久化。
 * 状态整体写入临时文件后原子改名，模拟设备掉电时至多丢失最后一次未落盘事务。
 * Map/Set 结构化序列化；clock 是运行期能力，不入库（恢复时由调用方重建）。
 */
export async function saveState(dir, state) {
  await mkdir(dir, { recursive: true });
  const target = join(dir, 'state.json');
  const tmp = join(dir, `.state.${process.pid}.${Date.now()}.tmp`);
  await writeFile(tmp, JSON.stringify(state, replacer, 2), 'utf8');
  await rename(tmp, target);
}

export async function loadState(dir, fallback) {
  let raw;
  try {
    raw = await readFile(join(dir, 'state.json'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
  return hydrate(JSON.parse(raw));
}

function replacer(key, value) {
  if (key === 'clock') return undefined;
  if (value instanceof Map) return { __map__: [...value.entries()].map(([k, v]) => [k, v]) };
  if (value instanceof Set) return { __set__: [...value] };
  return value;
}

function hydrate(value) {
  if (Array.isArray(value)) return value.map(hydrate);
  if (value && typeof value === 'object') {
    if (Array.isArray(value.__set__)) return new Set(value.__set__.map(hydrate));
    if (Array.isArray(value.__map__)) {
      return new Map(value.__map__.map(([k, v]) => [k, hydrate(v)]));
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = hydrate(v);
    return out;
  }
  return value;
}
