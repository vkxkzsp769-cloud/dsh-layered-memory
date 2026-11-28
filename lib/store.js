/**
 * 分层记忆存储：dsh 自带 storage-domain（json 后端，per-record 布局）。
 *
 * 落盘位置 `$DSH_HOME/storages/layered_memory/<table>/<key>.json`。
 * 一条记录一个文件，删除即删文件。
 *
 * 分层模型（对齐 TencentDB Agent Memory 的 L0→L3 语义金字塔）：
 * - L0 Conversation：原始对话。**本插件不复制原文**——它已经在 dsh 的
 *   session log 里了。这里只存「指针」(session_id + seq 区间)，下钻时回原始
 *   session log 读。这是对参考实现的一处刻意偏离：那份实现自己再存一份 L0，
 *   在 dsh 里是纯冗余，且会让「可追溯」变成两份可能不一致的地面真相。
 * - L1 Atom：从对话里提炼的原子事实/偏好/约束/事件，带证据指针。
 * - L2 Scenario：围绕项目或场景聚合的知识块，引用若干 L1。
 * - L3 Persona：跨场景的长期画像，引用若干 L2。
 *
 * 关键不变量：上层只存结构，下层保存证据；每个 L1/L2/L3 都带 parent/parents
 * 指针，因此任意上层条目都能逐层下钻回 L0。
 *
 * @module lib/store
 */

import { z } from 'zod';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';

/** L1 原子记忆的类型。 */
export const ATOM_KINDS = ['fact', 'preference', 'constraint', 'decision', 'event', 'pitfall'];

/** 场景状态：active 表示还在累积，settled 表示有过一段时间没新增。 */
export const SCENARIO_STATUS = ['active', 'settled'];

/**
 * L0 指针：不存正文，只存「这条记忆从哪来」。
 * session_id + seq 足以在 session log 里定位；quote 留一句原文短引，
 * 便于人肉核对而无需立刻回读日志（长度由写入侧硬限制）。
 */
const evidence = z.object({
  session_id: z.string(),
  /** 该证据所在的 session event seq（0 表示无法定位到具体事件）。 */
  seq: z.number().default(0),
  /** 原文短引，≤ maxQuoteChars，纯为人类核对。 */
  quote: z.string().default(''),
  /** 采集时间。 */
  at: z.number(),
  /**
   * 证据来源设备标识。
   *
   * 从别的设备导入的记忆，session_id 指向**那台设备**的会话，在本机查不到。
   * 打上来源标记，memory_trace 才能说清「这条要去原设备才看得到」，
   * 而不是给出一个看似能下钻、其实查无此物的 seq。
   * 本机产生的证据留空串。
   */
  origin: z.string().default(''),
});

/** L1 原子事实。 */
const atomRecord = z.object({
  id: z.string(),
  kind: z.enum(ATOM_KINDS),
  /** 一句话事实本体，≤ maxAtomTokens。 */
  text: z.string(),
  /** 该事实所属的场景 key（写入时为 'unscoped'，L2 提炼时归并）。 */
  scope: z.string().default('unscoped'),
  /** 重要度 0~1，影响召回排序与合并优先级。 */
  importance: z.number().default(0.5),
  /** 置信度 0~1：被多次独立提及的事实会升高。 */
  confidence: z.number().default(0.6),
  /** 同一事实被再次观察到时递增，影响 confidence。 */
  hits: z.number().default(1),
  created_at: z.number(),
  last_seen_at: z.number(),
  /** 证据指针（可多条）。 */
  evidence: z.array(evidence).default([]),
  /** 归一化检索键，由 text 派生，用于本地近重复判定。 */
  key: z.string().default(''),
  /**
   * 同义说法：提炼时让模型顺手给出「用户可能怎么问才不会用到原词」。
   *
   * 这是对「没有向量检索」的补偿。纯字符匹配的天花板很低——「回答别绕弯子」
   * 对「偏好先给结论」得分是 0.0000，一个字都不重合。而这一层信息模型在
   * 提炼时几乎零成本就能给出（它刚读完那段对话，知道上下文）。
   * 检索时并进来一起算分，把换说法的召回补回来。
   */
  aliases: z.array(z.string()).default([]),
  /**
   * 机器可核对的触发条件，空格分隔的若干项，例如 `tool:bash has:EPERM`。
   *
   * 主要给 pitfall 用：光有一句「别再这样」不够，得知道**什么情况下会踩**。
   * 有了它，下次同一个工具报同类错误时能直接命中，而不是靠语义模糊匹配。
   * 非 pitfall 留空。
   */
  trigger: z.string().default(''),
  /** 是否已被某个 L2 场景吸收（仅作统计/可观测，不参与召回过滤）。 */
  absorbed_by: z.string().default(''),
});

/** L2 场景块。 */
const scenarioRecord = z.object({
  id: z.string(),
  /** 场景名，短，例如「dsh 移动端插件调试」。 */
  title: z.string(),
  /** 场景摘要，若干行，≤ maxScenarioTokens。 */
  summary: z.string(),
  status: z.enum(SCENARIO_STATUS).default('active'),
  /** 引用到的 L1 atom id。 */
  atom_ids: z.array(z.string()).default([]),
  /** 该场景下仍未解决/待办的事项。 */
  open_items: z.array(z.string()).default([]),
  importance: z.number().default(0.5),
  created_at: z.number(),
  updated_at: z.number(),
  /** 该场景最后一次新增原子的时间，用于 settled 判定。 */
  last_touched_at: z.number(),
});

/** L3 人格画像。 */
const personaRecord = z.object({
  id: z.string(),
  /** 画像条目，每条一行。 */
  lines: z.array(z.string()).default([]),
  /** 引用到的 L2 scenario id，保证可下钻。 */
  scenario_ids: z.array(z.string()).default([]),
  updated_at: z.number(),
  /** 生成时的场景代次，场景变化到一定量才重新生成，避免每次都烧调用。 */
  built_from_scenarios: z.number().default(0),
});

/** 全局槽：代次、计数、最后一次各层提炼时间。 */
const globalValue = z.object({
  /** 场景集合代次：新增/更新一个场景 +1，用于判断 L3 是否需要重建。 */
  scenario_generation: z.number().default(0),
  counters: z.object({
    atoms: z.number().default(0),
    scenarios: z.number().default(0),
    persona_builds: z.number().default(0),
    llm_calls: z.number().default(0),
    dropped: z.number().default(0),
  }),
  last_l1_at: z.number().default(0),
  last_l2_at: z.number().default(0),
  last_l3_at: z.number().default(0),
  created_at: z.number().default(0),
});

const EMPTY_COUNTERS = {
  atoms: 0,
  scenarios: 0,
  persona_builds: 0,
  llm_calls: 0,
  dropped: 0,
};

/**
 * 域声明。name 必须匹配 dsh 的 UNIT_NAME_RE（`^[a-z][a-z0-9_]*$`）。
 * layout=per-record 让每条记忆独立成文件，删除与部分更新都不重写整库。
 * invalidRecords=backup-and-skip：记忆是派生数据，单条损坏不该让整库打不开
 * （这点和参考实现的「不可逆压缩」理念一致——坏了就备份跳过，不静默丢）。
 */
export const memorySpec = defineDomain({
  name: 'layered_memory',
  // v2: atom 加 aliases（同义说法）。
  // v3: atom 加 trigger（机器可核对的触发条件），供 pitfall 精确命中。
  // 旧记录缺新字段时由 zod default 补齐，per-record 布局逐条放行，不迁移不丢弃。
  version: 3,
  compatibleVersions: [1, 2],
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  global: {
    schema: globalValue,
    initial: {
      scenario_generation: 0,
      counters: EMPTY_COUNTERS,
      last_l1_at: 0,
      last_l2_at: 0,
      last_l3_at: 0,
      created_at: 0,
    },
  },
  tables: {
    atoms: domainTable(atomRecord),
    scenarios: domainTable(scenarioRecord),
    persona: domainTable(personaRecord),
  },
});

/** 打开域，并把 close 挂进 ctx 的 effect（插件卸载即释放）。 */
export async function openMemoryDomain(ctx) {
  const domain = await ctx.storageDomain.open(memorySpec);
  ctx.effect(() => () => domain.close(), 'layered-memory.domainClose');
  return domain;
}

// ---------------------------------------------------------------- id 生成

let idSeq = 0;

/**
 * 路径安全 id（SAFE_KEY_RE 允许字母数字/下划线/连字符）。
 * @param {string} prefix - 'a' atom / 's' scenario / 'p' persona。
 * @param {number} now - 毫秒时间戳。
 * @returns {string} 记录 key。
 */
export function newId(prefix, now) {
  idSeq = (idSeq + 1) % 1296;
  const rand = Math.floor(Math.random() * 1679616).toString(36).padStart(4, '0');
  return prefix + '-' + now.toString(36) + '-' + rand + '-' + idSeq.toString(36);
}

// ---------------------------------------------------------------- 文本归一

/** 归一化：折叠空白、去标点、小写 —— 只用于本地近重复判定，不用于展示。 */
export function normalizeKey(text) {
  return String(text == null ? '' : text)
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[。，、；：！？,.;:!?"'`~()\[\]{}<>《》「」『』]/g, '');
}

/**
 * 把文本压进 token 预算：优先在句读处断开。
 * @param {string} raw - 原文。
 * @param {number} maxTokens - 预算。
 * @param {(t: string) => number} estimate - 估算器。
 * @returns {string} 预算内文本；压不下时为空串。
 */
export function fitText(raw, maxTokens, estimate) {
  let text = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (text.length === 0) return '';
  if (estimate(text) <= maxTokens) return text;

  // 先在句读处断开，读起来自然一些
  for (const stop of ['。', '；', '，', ';', ',', ' ']) {
    const cut = text.lastIndexOf(stop, Math.floor(text.length * 0.92));
    if (cut > 6) {
      const head = text.slice(0, cut).trim();
      if (estimate(head) <= maxTokens) return head;
    }
  }

  // 硬截：以前只按估算比例切一次，估算偏差时直接返回空串 —— 这会让
  // 证据短引（quote）变成空值，而下钻就靠它给人核对。改成二分收缩，
  // 保证只要 maxTokens ≥ 1 就一定能返回一段非空前缀。
  let lo = 1;
  let hi = text.length;
  let best = '';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = text.slice(0, mid).trim();
    if (candidate.length > 0 && estimate(candidate) <= maxTokens) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best) return best;

  // 连一个字都超预算（maxTokens 极小）：吐出一个字符，总比空串有用
  return text.slice(0, 1);
}

/**
 * 取一段「给人核对用」的原文短引。
 *
 * 和 {@link fitText} 的区别在于目的：fitText 是压预算、内容截断无所谓；
 * 这里截出来的东西要放进证据条目给人看，所以**不能截在词中间** ——
 * 一个 ``/storage/emul`` 比空串更糟，因为它是错的却看起来像真的。
 *
 * @param {string} raw - 原文。
 * @param {number} maxTokens - 预算。
 * @param {(t: string) => number} estimate - 估算器。
 * @returns {string} 一份在词/短语边界收口的短引。
 */
export function quoteOf(raw, maxTokens, estimate) {
  const text = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (text.length === 0) return '';
  if (estimate(text) <= maxTokens) return text;

  // 候选断点：中文标点、空白、以及斜杠（路径断在目录边界更可读）
  const boundaries = [];
  for (let i = 2; i < text.length; i++) {
    const ch = text[i - 1];
    if ('。；，、！？;:,.!? '.includes(ch) || ch === '/') boundaries.push(i);
  }
  // 从后往前找第一个装得下的断点，尽量给得多又不断词
  for (let i = boundaries.length - 1; i >= 0; i--) {
    const head = text.slice(0, boundaries[i]).trim().replace(/\/$/, '');
    if (head.length > 0 && estimate(head) <= maxTokens) return head;
  }
  // 没有可用断点：退回按预算硬切（至少不是空）
  return fitText(text, maxTokens, estimate);
}

/**
 * 分层记忆存储的读写外观。
 *
 * 刻意保持「读」是同步的（内存里有一份从 domain 载入的 Map），因为召回发生在
 * agent/pre-step 这条热路径上，不该 await 磁盘。写是异步的（domain.put 落盘）。
 */
export class LayeredStore {
  /**
   * @param {object} domain - 已打开的 domain。
   * @param {{cfg: object, estimate: (t: string) => number}} deps - 依赖。
   */
  constructor(domain, deps) {
    this.domain = domain;
    this.cfg = deps.cfg;
    this.estimate = deps.estimate;
    /** @type {Map<string, object>} */
    this.atoms = new Map();
    /** @type {Map<string, object>} */
    this.scenarios = new Map();
    /** @type {object | null} 单例画像 */
    this.persona = null;
    /** @type {object} */
    this.global = { ...domain.global.get() };
    this.loaded = false;
  }

  /** 从 domain 载入全量到内存。 */
  load() {
    if (this.loaded) return;
    for (const [key, value] of this.domain.table('atoms').entries()) this.atoms.set(key, value);
    for (const [key, value] of this.domain.table('scenarios').entries()) this.scenarios.set(key, value);
    for (const [key, value] of this.domain.table('persona').entries()) this.persona = value;
    this.global = { ...this.domain.global.get() };
    this.loaded = true;
  }

  /** 落盘 global（合并计数）。 */
  async saveGlobal(patch) {
    this.global = { ...this.global, ...patch };
    await this.domain.global.set(this.global);
  }

  /** 计数自增。 */
  async bump(name, delta = 1) {
    const counters = { ...this.global.counters };
    counters[name] = (counters[name] || 0) + delta;
    await this.saveGlobal({ counters });
  }

  // ------------------------------------------------------------ L1 原子

  /** 全部原子（数组快照）。 */
  listAtoms() {
    return [...this.atoms.values()];
  }

  /** 按 id 取原子。 */
  getAtom(id) {
    return this.atoms.get(id);
  }

  /**
   * 取全部 pitfall 类记忆，按「重要度 × 命中次数 × 新鲜度」排序。
   *
   * pitfall 和普通记忆的注入策略不同：普通记忆靠「与本轮话题相关」召回，
   * pitfall 必须**无条件**出现在上下文里 —— 踩过的坑不该等你想起来才提醒，
   * 因为它往往表现为「你一动手就错」，那时代码已经写下去了。
   *
   * @param {number} now - 当前时间。
   * @returns {object[]} 排好序的 pitfall 列表。
   */
  listPitfalls(now) {
    const scored = [];
    for (const atom of this.atoms.values()) {
      if (atom.kind !== 'pitfall') continue;
      const ageDays = Math.max(0, (now - (atom.last_seen_at || atom.created_at || now)) / 86400000);
      const freshness = Math.pow(0.5, ageDays / 60);
      // 被反复踩到的坑权重更高；但衰减要慢，老坑依然是坑
      const score = atom.importance * 1.4 + Math.min(2, atom.hits) * 0.35 + atom.confidence * 0.3 + freshness * 0.2;
      scored.push({ item: atom, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.map((entry) => entry.item);
  }

  /**
   * 写入一条原子；若已存在语义近重复则合并（hits+1、confidence 上调、补证据）。
   * @param {{kind: string, text: string, importance?: number, evidence?: object[], scope?: string}} input - 待写入。
   * @param {number} now - 当前时间。
   * @returns {Promise<{record: object, merged: boolean}>} 结果。
   */
  async upsertAtom(input, now) {
    const text = fitText(input.text, this.cfg.maxAtomTokens, this.estimate);
    if (!text) return { record: null, merged: false };
    const key = normalizeKey(text);

    // 近重复判定：同 kind + 归一化文本相等，或同 kind 且 key 互相包含且长度接近。
    let existing = null;
    for (const atom of this.atoms.values()) {
      if (atom.kind !== input.kind) continue;
      if (atom.key === key) {
        existing = atom;
        break;
      }
      const shorter = atom.key.length <= key.length ? atom.key : key;
      const longer = atom.key.length <= key.length ? key : atom.key;
      if (shorter.length >= 8 && longer.includes(shorter) && shorter.length / longer.length >= 0.72) {
        existing = atom;
        break;
      }
    }

    if (existing) {
      const evidenceList = [...existing.evidence];
      for (const item of input.evidence || []) {
        const dup = evidenceList.some((e) => e.session_id === item.session_id && e.seq === item.seq);
        if (!dup) evidenceList.push(item);
      }
      // 同义说法取并集：不同轮次给出的别名往往互相补充，丢掉就少一条召回路径
      const aliasList = [...new Set([...(existing.aliases || []), ...(input.aliases || [])])].slice(
        0,
        this.cfg.maxAliases,
      );
      // 触发条件同理取并集：同一个坑可能从不同工具/不同错误码都被踩到
      const triggerList = [
        ...new Set(
          ((existing.trigger || '') + ' ' + (input.trigger || ''))
            .split(/\s+/)
            .map((t) => t.trim())
            .filter(Boolean),
        ),
      ].slice(0, 8);
      const hits = existing.hits + 1;
      const next = {
        ...existing,
        hits,
        // 反复被观察到的事实置信度趋近 1
        confidence: Math.min(1, 0.6 + 0.15 * (hits - 1)),
        importance: Math.max(existing.importance, input.importance == null ? 0.5 : input.importance),
        last_seen_at: now,
        evidence: evidenceList.slice(-6),
        aliases: aliasList,
        trigger: triggerList.join(' '),
      };
      await this.domain.table('atoms').put(next.id, next);
      this.atoms.set(next.id, next);
      return { record: next, merged: true };
    }

    // 容量治理：超限按 importance×hotness 淘汰最弱的一条
    if (this.atoms.size >= this.cfg.maxAtoms) await this.evictAtom(now);

    const record = {
      id: newId('a', now),
      kind: input.kind,
      text,
      scope: input.scope || 'unscoped',
      importance: input.importance == null ? 0.5 : input.importance,
      confidence: 0.6,
      hits: 1,
      created_at: now,
      last_seen_at: now,
      evidence: (input.evidence || []).slice(0, 6),
      key,
      aliases: [...new Set(input.aliases || [])].slice(0, this.cfg.maxAliases),
      trigger: String(input.trigger || '')
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 8)
        .join(' '),
      absorbed_by: '',
    };
    await this.domain.table('atoms').put(record.id, record);
    this.atoms.set(record.id, record);
    await this.bump('atoms');
    return { record, merged: false };
  }

  /** 淘汰一条最弱的原子（importance 低、久未命中优先）。 */
  async evictAtom(now) {
    let weakest = null;
    let weakestScore = Infinity;
    for (const atom of this.atoms.values()) {
      const ageDays = (now - atom.last_seen_at) / 86400000;
      // 低重要度 + 长时间没被再看到 = 先走
      const score = atom.importance * 2 + atom.confidence - ageDays * 0.05;
      if (score < weakestScore) {
        weakestScore = score;
        weakest = atom;
      }
    }
    if (!weakest) return;
    await this.domain.table('atoms').delete(weakest.id);
    this.atoms.delete(weakest.id);
    await this.bump('dropped');
  }

  /** 批量更新原子（L2 提炼时回写 scope / absorbed_by）。 */
  async putAtoms(records) {
    for (const record of records) {
      await this.domain.table('atoms').put(record.id, record);
      this.atoms.set(record.id, record);
    }
  }

  // ------------------------------------------------------------ L2 场景

  /** 全部场景。 */
  listScenarios() {
    return [...this.scenarios.values()];
  }

  /** 按 id 取场景。 */
  getScenario(id) {
    return this.scenarios.get(id);
  }

  /**
   * 新建或更新一个场景。
   * @param {{id?: string, title: string, summary: string, atom_ids?: string[], open_items?: string[], importance?: number}} input - 场景内容。
   * @param {number} now - 当前时间。
   * @returns {Promise<object>} 落盘后的场景。
   */
  async putScenario(input, now) {
    const existing = input.id ? this.scenarios.get(input.id) : undefined;
    const record = {
      id: existing ? existing.id : newId('s', now),
      title: fitText(input.title, 20, this.estimate) || '未命名场景',
      summary: fitText(input.summary, this.cfg.maxScenarioTokens, this.estimate),
      status: 'active',
      atom_ids: [...new Set([...(existing ? existing.atom_ids : []), ...(input.atom_ids || [])])].slice(
        -this.cfg.maxAtomsPerScenario,
      ),
      open_items: (input.open_items || []).slice(0, 6),
      importance: input.importance == null ? (existing ? existing.importance : 0.5) : input.importance,
      created_at: existing ? existing.created_at : now,
      updated_at: now,
      last_touched_at: now,
    };
    await this.domain.table('scenarios').put(record.id, record);
    this.scenarios.set(record.id, record);
    await this.saveGlobal({ scenario_generation: this.global.scenario_generation + 1 });
    if (!existing) await this.bump('scenarios');
    return record;
  }

  /** 容量治理：场景超限时淘汰最弱且已 settled 的。 */
  async evictScenario(now) {
    let weakest = null;
    let weakestScore = Infinity;
    for (const scenario of this.scenarios.values()) {
      if (scenario.status !== 'settled') continue;
      const ageDays = (now - scenario.last_touched_at) / 86400000;
      const score = scenario.importance * 2 - ageDays * 0.05;
      if (score < weakestScore) {
        weakestScore = score;
        weakest = scenario;
      }
    }
    if (!weakest) return false;
    await this.domain.table('scenarios').delete(weakest.id);
    this.scenarios.delete(weakest.id);
    await this.bump('dropped');
    return true;
  }

  /** 把久未新增的场景标记为 settled（只降召回频度，不删除）。 */
  async settleStale(now) {
    const changed = [];
    for (const scenario of this.scenarios.values()) {
      if (scenario.status !== 'active') continue;
      const idleDays = (now - scenario.last_touched_at) / 86400000;
      if (idleDays >= this.cfg.scenarioSettleDays) {
        const next = { ...scenario, status: 'settled' };
        await this.domain.table('scenarios').put(next.id, next);
        this.scenarios.set(next.id, next);
        changed.push(next);
      }
    }
    return changed;
  }

  // ------------------------------------------------------------ L3 画像

  /** 当前画像。 */
  getPersona() {
    return this.persona;
  }

  /**
   * 写入画像。
   * @param {{lines: string[], scenario_ids: string[]}} input - 画像内容。
   * @param {number} now - 当前时间。
   * @returns {Promise<object>} 落盘后的画像。
   */
  async putPersona(input, now) {
    const record = {
      id: 'persona',
      lines: input.lines.slice(0, this.cfg.maxPersonaLines),
      scenario_ids: input.scenario_ids.slice(0, 40),
      updated_at: now,
      built_from_scenarios: this.global.scenario_generation,
    };
    await this.domain.table('persona').put(record.id, record);
    this.persona = record;
    await this.saveGlobal({ last_l3_at: now });
    await this.bump('persona_builds');
    return record;
  }

  /** L3 是否需要重建：场景代次自上次构建后涨够阈值。 */
  personaStale() {
    if (!this.persona) return this.scenarios.size >= this.cfg.personaMinScenarios;
    const drift = this.global.scenario_generation - this.persona.built_from_scenarios;
    return drift >= this.cfg.personaRebuildEvery;
  }

  // ------------------------------------------------------------ 下钻

  /**
   * 追溯一条上层记录到 L0 证据。
   * 这是对参考实现「可追溯、不可逆压缩」要求的回答：任何 L2/L3 都能回到
   * L1，再到 session_id + seq。
   *
   * @param {'scenario' | 'atom'} level - 起点层。
   * @param {string} id - 记录 id。
   * @returns {object} 追溯结果。
   */
  trace(level, id) {
    if (level === 'atom') {
      const atom = this.atoms.get(id);
      if (!atom) return { found: false };
      return { found: true, atom, evidence: atom.evidence };
    }
    const scenario = this.scenarios.get(id);
    if (!scenario) return { found: false };
    const atoms = scenario.atom_ids.map((atomId) => this.atoms.get(atomId)).filter(Boolean);
    const evidence = [];
    for (const atom of atoms) {
      for (const item of atom.evidence) evidence.push({ ...item, atom_id: atom.id, atom_text: atom.text });
    }
    return { found: true, scenario, atoms, evidence };
  }
}
