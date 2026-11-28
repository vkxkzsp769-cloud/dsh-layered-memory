/**
 * 可移植记忆：跨设备的导出、导入与合并。
 *
 * 对应参考实现 Roadmap 里那条
 * 「portable memory: cross-Agent / cross-framework / cross-device import,
 *   export, and live migration」的第一段（导出/导入）。实时迁移不做。
 *
 * 设计上要解决四个真问题，不是把 JSON 倒出来那么简单：
 *
 * 1. **自包含**。导出文件必须脱离原设备也能读懂。所以带上格式版本、
 *    导出时间、来源设备标识、以及全部三层数据。
 * 2. **可校验**。传输会坏。带内容校验和，导入时先验，坏了就拒收，
 *    不做「读进来一半」这种半吊子状态。
 * 3. **可合并**。两台设备可能都积累过，导入不是覆盖而是合并。
 *    策略：同一 id 保留「更完整」的那份（证据多、hits 多、信息量足）。
 * 4. **证据可失效但不可丢失**。evidence 里的 session_id 在别的设备上
 *    根本不存在——那不是错误，只是那台机器上没有这段历史。
 *    所以导入时保留 session_id 原样，但标记来源设备，避免误以为能在本机下钻。
 *
 * @module lib/portable
 */

import { createHash } from 'node:crypto';

/** 导出格式版本。格式不兼容时靠它拒绝，而不是靠猜。 */
export const PORTABLE_FORMAT = 'dsh-layered-memory';
export const PORTABLE_VERSION = 1;

/**
 * 计算一段字符串的短校验和（16 位十六进制）。
 * 用途是发现传输损坏，不是密码学安全，所以 sha256 截断足够。
 * @param {string} text - 被校验的字符串。
 * @returns {string} 16 字符十六进制摘要。
 */
export function checksum(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

/**
 * 对参与校验的内容做稳定序列化。
 *
 * 直接用 JSON.stringify 会受对象键顺序影响，同一份数据换个顺序校验和就变。
 * 这里按键名排序递归序列化，保证同样的内容永远得到同样的校验和。
 *
 * @param {unknown} value - 任意可 JSON 化的值。
 * @returns {string} 稳定字符串。
 */
export function stableStringify(value) {
  const walk = (node) => {
    if (node === null || typeof node !== 'object') return JSON.stringify(node ?? null);
    if (Array.isArray(node)) return '[' + node.map(walk).join(',') + ']';
    const keys = Object.keys(node).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + walk(node[k])).join(',') + '}';
  };
  return walk(value);
}

/**
 * 判断两条同 id 记录哪条更「完整」。
 *
 * 「完整」不等于「更新」——后者会丢数据：A 设备记得事实本体加三条证据，
 * B 设备只补了一句同义说法且时间更晚，按时间取就会丢掉那三条证据。
 * 所以按信息量排：证据数 > hits > 别名数 > 文本长度 > 时间。
 *
 * @param {object} a - 候选 A。
 * @param {object} b - 候选 B。
 * @returns {number} 正数表示 a 更完整。
 */
export function completeness(a, b) {
  const score = (record) => {
    const evidence = Array.isArray(record.evidence) ? record.evidence.length : 0;
    const aliases = Array.isArray(record.aliases) ? record.aliases.length : 0;
    const atoms = Array.isArray(record.atom_ids) ? record.atom_ids.length : 0;
    const lines = Array.isArray(record.lines) ? record.lines.length : 0;
    const text = typeof record.text === 'string' ? record.text.length : 0;
    const summary = typeof record.summary === 'string' ? record.summary.length : 0;
    return evidence * 1000 + (record.hits || 0) * 100 + aliases * 10 + atoms * 5 + lines * 5 + text + summary;
  };
  const diff = score(a) - score(b);
  if (diff !== 0) return diff;
  // 信息量打平时用时间兜底，保证合并结果稳定（同样输入必得同样输出）
  return (a.updated_at || a.last_seen_at || a.created_at || 0) - (b.updated_at || b.last_seen_at || b.created_at || 0);
}

/**
 * 把三层数据打成一个可移植包。
 *
 * @param {object} input - 输入。
 * @param {object[]} input.atoms - L1 记录。
 * @param {object[]} input.scenarios - L2 记录。
 * @param {object | null} input.persona - L3 记录。
 * @param {string} [input.device] - 来源设备标识。
 * @returns {object} 可序列化的导出包。
 */
export function buildPackage({ atoms, scenarios, persona, device }) {
  const body = {
    format: PORTABLE_FORMAT,
    version: PORTABLE_VERSION,
    exported_at: Date.now(),
    device: String(device || 'unknown'),
    counts: {
      atoms: atoms.length,
      scenarios: scenarios.length,
      persona: persona ? 1 : 0,
    },
    // 排序保证同样的数据每次导出的字节一致，便于比对与去重
    data: {
      atoms: [...atoms].sort((x, y) => String(x.id).localeCompare(String(y.id))),
      scenarios: [...scenarios].sort((x, y) => String(x.id).localeCompare(String(y.id))),
      persona: persona || null,
    },
  };
  // 校验和只覆盖 data，不覆盖导出时间 —— 否则同样内容在不同时刻导出会得到
  // 不同校验和，「这两份是不是同一批数据」就没法用校验和判断了。
  body.checksum = checksum(stableStringify(body.data));
  return body;
}

/**
 * 校验一个导入包是否可用。
 * @param {unknown} pkg - 待校验的对象。
 * @returns {{ok: true, pkg: object} | {ok: false, reason: string}} 校验结果。
 */
export function validatePackage(pkg) {
  if (!pkg || typeof pkg !== 'object') return { ok: false, reason: '不是一个对象' };
  const candidate = pkg;
  if (candidate.format !== PORTABLE_FORMAT) {
    return { ok: false, reason: '格式不匹配：期望 ' + PORTABLE_FORMAT + '，实际 ' + String(candidate.format) };
  }
  if (candidate.version !== PORTABLE_VERSION) {
    return {
      ok: false,
      reason: '版本不兼容：期望 ' + PORTABLE_VERSION + '，实际 ' + String(candidate.version),
    };
  }
  const data = candidate.data;
  if (!data || typeof data !== 'object') return { ok: false, reason: '缺少 data' };
  if (!Array.isArray(data.atoms) || !Array.isArray(data.scenarios)) {
    return { ok: false, reason: 'data.atoms / data.scenarios 必须是数组' };
  }
  const expected = checksum(stableStringify(data));
  if (candidate.checksum !== expected) {
    return {
      ok: false,
      reason: '校验和不匹配（数据可能损坏或被改动）：记录 ' + String(candidate.checksum) + '，实算 ' + expected,
    };
  }
  return { ok: true, pkg: candidate };
}

/**
 * 把导入包与本地数据合并，产出「要写入的内容」和「合并报告」。
 *
 * 纯函数：不碰存储，便于测试，也让「合并」这件事只有一处实现。
 *
 * @param {object} local - 本地现状。
 * @param {object[]} local.atoms - 本地 L1。
 * @param {object[]} local.scenarios - 本地 L2。
 * @param {object | null} local.persona - 本地 L3。
 * @param {object} pkg - 已校验的导入包。
 * @param {string} [deviceTag] - 给外来证据打的来源标记。
 * @returns {{atoms: object[], scenarios: object[], persona: object | null, report: object}} 合并结果。
 */
export function mergePackage(local, pkg, deviceTag) {
  // 传空串是「明确表示这是本机数据，不要打外来标记」；不传才是「用包里自带的」。
  // 这两种情况必须区分开，否则本机导出的包导入回来时会被误标成外来。
  const explicitLocal = deviceTag === '';
  const tag = explicitLocal ? '' : String(deviceTag || pkg.device || 'unknown');
  const now = Date.now();

  /**
   * 给外来记录的证据打来源标记。
   *
   * 为什么必须打：evidence.session_id 指向**导出那台设备**的会话，
   * 在本机根本查不到。不打标记的话，以后 memory_trace 会给出一个
   * 看似可下钻、实则查无此物的 seq，比没有更糟。
   *
   * @param {object[]} evidence - 证据数组。
   * @returns {object[]} 打标后的证据。
   */
  const markEvidence = (evidence) =>
    (evidence || []).map((item) => {
      if (explicitLocal) return { ...item, origin: item.origin || '' };
      return {
        ...item,
        // 只在缺失时补，避免把本机证据误标成外来的
        origin: item.origin || tag,
      };
    });

  const report = {
    device: explicitLocal ? (pkg.device || '') : tag,
    exported_at: pkg.exported_at || 0,
    atoms: { added: 0, replaced: 0, kept: 0 },
    scenarios: { added: 0, replaced: 0, kept: 0 },
    persona: 'none',
  };

  // ---------------- L1 ----------------
  const atomMap = new Map(local.atoms.map((item) => [item.id, item]));
  for (const incomingRaw of pkg.data.atoms) {
    if (!incomingRaw || typeof incomingRaw.id !== 'string') continue;
    const incoming = { ...incomingRaw, evidence: markEvidence(incomingRaw.evidence) };
    const existing = atomMap.get(incoming.id);
    if (!existing) {
      atomMap.set(incoming.id, incoming);
      report.atoms.added++;
      continue;
    }
    if (completeness(incoming, existing) > 0) {
      atomMap.set(incoming.id, incoming);
      report.atoms.replaced++;
    } else {
      report.atoms.kept++;
    }
  }

  // ---------------- L2 ----------------
  const scenarioMap = new Map(local.scenarios.map((item) => [item.id, item]));
  for (const incomingRaw of pkg.data.scenarios) {
    if (!incomingRaw || typeof incomingRaw.id !== 'string') continue;
    const existing = scenarioMap.get(incomingRaw.id);
    if (!existing) {
      scenarioMap.set(incomingRaw.id, incomingRaw);
      report.scenarios.added++;
      continue;
    }
    if (completeness(incomingRaw, existing) > 0) {
      scenarioMap.set(incomingRaw.id, incomingRaw);
      report.scenarios.replaced++;
    } else {
      report.scenarios.kept++;
    }
  }

  // ---------------- L3 ----------------
  let persona = local.persona;
  const incomingPersona = pkg.data.persona;
  if (!persona && incomingPersona) {
    persona = incomingPersona;
    report.persona = 'adopted';
  } else if (persona && incomingPersona) {
    // 画像不做行级合并：两边的画像行可能是同一条偏好的不同措辞，
    // 简单拼接会产出重复且互相矛盾的条目。保持本机不变更安全，
    // 让本机按场景代次自己决定何时重建。
    report.persona = 'kept-local';
  }

  // 合并后可能超出本机容量，由调用方按 cfg 治理；这里只给出全量

  return {
    atoms: [...atomMap.values()],
    scenarios: [...scenarioMap.values()],
    persona,
    report: { ...report, merged_at: now },
  };
}

/**
 * 生成一个稳定的设备标识。
 *
 * 不取主机名/硬件 id（安卓上不可靠且涉及隐私），只从存储路径派生一个短哈希，
 * 够用来区分「这批记忆从哪来」即可。
 *
 * @param {string} seed - 任意稳定字符串，例如 DSH_HOME。
 * @returns {string} 8 字符设备标识。
 */
export function deviceId(seed) {
  const base = String(seed || 'unknown');
  return 'dev-' + checksum(base).slice(0, 8);
}
