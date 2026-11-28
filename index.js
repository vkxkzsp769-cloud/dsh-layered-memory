/**
 * dsh 分层记忆插件（Host 半，纯 JS，无构建步骤）。
 *
 * 设计来源：TencentDB Agent Memory 的「分层而非平铺 + 可下钻 + 白盒」主张。
 * 但落地方式按 dsh 的实际约束重做了一遍，三处刻意偏离值得说明：
 *
 * 1. **不自己存 L0**。参考实现把原始对话也存一份当作 L0，因为它要服务多个
 *    异构 Agent。dsh 的 session log 本身就是不可变的durable ground truth，
 *    再存一份只会出现「两份真相可能不一致」。所以本插件 L0 层是**指针**
 *    （session_id + seq），下钻直接回 session log 读。
 * 2. **不引入向量**。dsh 没有 embedding 接口，本地现算向量在短中文句上区分度
 *    不如字符二元组重叠。用可解释的相关度打分，而不是假精确的黑盒。
 * 3. **不追求每轮都注入**。固定 system 段逐字节不变（命中前缀缓存），动态部分
 *    只放本轮真正相关的少量条目，其余一律靠工具按需取。
 *
 * 分层：
 *   L0 session log（dsh 原生） → L1 atom → L2 scenario → L3 persona
 *   上层只存结构，下层保存证据；每层都带下钻指针。
 *
 * 只使用已验证的 dsh 接口：ctx.tools / ctx.llm / ctx.storageDomain / ctx.agents /
 * ctx.timer / ctx.agentDefaultModel / ctx.systemPrompt / agent/pre-step /
 * agent/inbox/inserted / session/event / agent/created。
 *
 * @module @dsh-local/dsh-memory-layered
 */

import z from '@deepseek-ai/schemastery';
import path from 'node:path';
import { homedir } from 'node:os';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { freezeMessage } from '@deepseek-ai/dsh-llm';
import { ATOM_KINDS, LayeredStore, openMemoryDomain, fitText } from './lib/store.js';
import { createDistiller, fallbackLesson } from './lib/distill.js';
import { buildPackage, validatePackage, mergePackage, deviceId } from './lib/portable.js';
import {
  BLOCK_OPEN,
  estimateTokens,
  pack,
  rank,
  rankScenarios,
  renderBlock,
  renderAlwaysOn,
  memoryRevision,
  renderSection,
  stripInjected,
  textOf,
} from './lib/inject.js';

/** Cordis 插件名。 */
export const name = 'layered-memory';

/** 可选服务：缺任一依赖时插件不激活，而不是抛错。 */
export const inject = ['tools', 'llm', 'storageDomain', 'agents', 'timer', 'agentDefaultModel', 'systemPrompt'];

/**
 * 插件配置。全部可在 profile 的 cordis.patch.yml 里按 id 覆盖，升级不丢。
 */
export const Config = z.object({
  /** 总开关。 */
  enabled: z.boolean().default(true),

  // —— 预算 ——
  /** 单条 L1 原子的 token 上限。 */
  maxAtomTokens: z.number().min(8).max(200).default(40),
  /** 单个 L2 场景摘要的 token 上限。 */
  maxScenarioTokens: z.number().min(30).max(600).default(120),
  /** L3 画像行数上限。 */
  maxPersonaLines: z.number().min(3).max(30).default(10),
  /** 单次动态注入的 token 预算。 */
  maxInjectTokens: z.number().min(60).max(2000).default(280),
  /** 动态注入里 L2 场景的条数上限。 */
  injectScenarioTopK: z.number().min(0).max(5).default(2),
  /** 动态注入里 L1 原子的条数上限。 */
  injectAtomTopK: z.number().min(0).max(10).default(5),
  /** 动态注入的相关度下限。 */
  injectMinRelevance: z.number().min(0).max(1).default(0.12),

  // —— 容量 ——
  /** L1 原子总条数上限，超限按重要度×新鲜度淘汰。 */
  maxAtoms: z.number().min(20).max(5000).default(400),
  /** L2 场景总条数上限。 */
  maxScenarios: z.number().min(5).max(500).default(60),
  /** 单个场景最多挂多少个 L1 原子。 */
  maxAtomsPerScenario: z.number().min(5).max(200).default(40),

  // —— L1 提炼 ——
  /** 是否自动从对话提炼。关掉后只有 memory_write 会写。 */
  autoCapture: z.boolean().default(true),
  /** turn/end 后合并提炼的防抖毫秒。 */
  captureDebounceMs: z.number().min(0).max(600000).default(5000),
  /** 短于此长度的用户消息直接跳过（寒暄）。 */
  captureMinChars: z.number().min(1).max(200).default(16),
  /** 送模型前每条原文的截断长度。 */
  extractMaxChars: z.number().min(100).max(8000).default(1600),
  /** 单次 L1 提炼最多产几条原子。 */
  atomsPerPass: z.number().min(1).max(12).default(5),
  /** 提炼调用的输出 token 上限。 */
  extractMaxTokens: z.number().min(80).max(2000).default(600),
  /** 一次提炼最多攒几条原文。 */
  captureQueueMax: z.number().min(1).max(100).default(16),
  /** 单会话每轮最多攒几条，防止一次刷爆。 */
  captureMaxTurns: z.number().min(1).max(20).default(8),
  /** 证据短引的长度上限（token）。 */
  maxQuoteTokens: z.number().min(5).max(100).default(20),
  /**
   * 每条记忆最多存几条同义说法。
   * 这些是提炼时让模型顺手给出的「用户将来可能怎么问」的短语，
   * 用来弥补没有向量检索时的同义召回缺口。设 0 等于关掉这个补偿。
   */
  maxAliases: z.number().min(0).max(10).default(5),

  // —— 可移植（跨设备导出/导入）——
  /** 导入时是否允许替换本地记录（保留更完整的那份）。关掉则只补新增，不动已有。 */
  portableAllowReplace: z.boolean().default(true),

  // —— L2 组织 ——
  /** 待组织原子攒够多少条才触发 L2。 */
  organizeEveryNAtoms: z.number().min(2).max(100).default(6),
  /** 两次 L2 之间的最小间隔毫秒。 */
  organizeMinIntervalMs: z.number().min(0).max(3600000).default(600000),
  /** 场景多少天没有新增就标记为 settled。 */
  scenarioSettleDays: z.number().min(1).max(365).default(14),

  // —— L3 画像 ——
  /** 场景代次涨多少才重建画像。 */
  personaRebuildEvery: z.number().min(1).max(100).default(4),
  /** 至少有几个场景才允许首次构建画像。 */
  personaMinScenarios: z.number().min(1).max(20).default(2),

  // —— 模型 ——
  /** 提炼用的 provider；留空跟随会话当前模型。 */
  summarizerProvider: z.string().default(''),
  /** 提炼用的 model；留空跟随会话当前模型。 */
  summarizerModel: z.string().default(''),

  // —— 注入开关 ——
  /**
   * @deprecated 画像已并入常驻段（injectAlwaysOn），此项保留只为兼容旧配置，不再生效。
   */
  injectPersonaSection: z.boolean().default(true),
  /**
   * 是否把「本轮相关召回」追加到用户消息末尾。
   *
   * 默认关闭：追加会改变用户消息正文，界面会把它当成用户自己说的话显示，
   * 既难看又容易误解。常驻记忆走 system 段（injectAlwaysOn），不碰消息。
   * 只有明确想要「按本轮话题精准召回」时才打开。
   */
  autoInject: z.boolean().default(false),
  /**
   * 是否把常驻记忆注入 system 段（教训 + 画像 + 场景索引）。
   * 这是默认路径：进 system，不进用户消息，界面上看不到。
   */
  injectAlwaysOn: z.boolean().default(true),
  /** 常驻段里场景索引最多列几个。 */
  maxScenarioIndex: z.number().min(0).max(20).default(3),

  // —— 自我提升：从失败中学习 ——
  /**
   * 是否自动把工具调用失败提炼成 pitfall。
   * 这是「错了下次不会再犯」的来源：不是靠人提醒，是从自己的行为结果里学。
   */
  captureFailures: z.boolean().default(true),
  /** 一次失败后等多久再提炼（毫秒）。合并连续重试，避免同一个错刷一堆教训。 */
  failureDebounceMs: z.number().min(0).max(120000).default(4000),
  /** 单会话最多自动记几条教训，防止某个工具持续报错把库刷满。 */
  failurePerSessionCap: z.number().min(1).max(20).default(3),
  /** 单次提炼最多攒几条失败样本。 */
  failureQueueMax: z.number().min(1).max(20).default(5),
  /**
   * 每轮无条件注入几条 pitfall。
   * pitfall 不能靠「与本轮相关」召回——踩坑往往发生在动手的瞬间，
   * 等话题撞上关键词已经晚了。所以固定给几条最该记住的。
   */
  maxPitfallsInjected: z.number().min(0).max(8).default(3),
  /** pitfall 注入的 token 预算。 */
  pitfallInjectTokens: z.number().min(0).max(600).default(150),
  /** 是否注册「自我提升」行为准则段（告诉模型怎么用这套记忆）。 */
  injectSelfImprovePrompt: z.boolean().default(true),
  /** 失败记忆的默认重要度（比普通记忆高，因为它有行动约束力）。 */
  pitfallImportance: z.number().min(0).max(1).default(0.85),
});

/**
 * 「自我提升」行为准则段。
 *
 * 为什么需要它：pitfall 自动捕获只覆盖「工具报错」，但真正的教训还包括
 * 返工、被用户纠正、判断失误——这些没有错误码，只能靠模型自己意识到并且
 * 主动写下来。所以除了自动机制，还要明确告诉它这套记忆该怎么用。
 *
 * 这段是静态文本（同一 session 内逐字节不变），放 system 段命中前缀缓存。
 */
const SELF_IMPROVE_TEXT = [
  '长期记忆用法（自用，不必向用户复述）：',
  '1. 动手前先看上面「已知教训」，沾边的照做，别把同一个坑再踩一遍。',
  '2. 自己犯错（工具报错、返工、被纠正、判断有误）就 memory_write 记一条 kind=pitfall，',
  '   text 写成「下次该怎么做」的动作，aliases 写明什么情况下用得上。',
  '3. 只记会复发的；网络抖动、5xx、笔误不记。已记过的别重复；旧记忆错了就写更正版并注明「更正」。',
].join('\n');

/**
 * 判断一条用户消息是否值得花一次模型调用去提炼。
 * @param {string} text - 消息文本。
 * @param {number} minChars - 长度下限。
 * @returns {boolean} 是否值得。
 */
function worthCapturing(text, minChars) {
  const trimmed = text.trim();
  if (trimmed.length < minChars) return false;
  // 斜杠命令、纯标点、纯表情
  if (/^\/[a-z-]+/i.test(trimmed)) return false;
  if (!/[\p{L}\p{N}]/u.test(trimmed)) return false;
  // 纯确认/寒暄
  if (/^(好的?|ok|okay|嗯+|收到|谢谢|thanks?|yes|no|继续|go on)[。.!！~]*$/i.test(trimmed)) return false;
  return true;
}

/**
 * 插件入口。
 * @param {object} ctx - Cordis 上下文。
 * @param {object} cfg - 已校验的 Config。
 */
export async function apply(ctx, cfg) {
  if (!cfg.enabled) return;

  const log = (ctx.logger && ctx.logger('layered-memory')) || console;
  const estimate = estimateTokens;

  const domain = await openMemoryDomain(ctx);
  const store = new LayeredStore(domain, { cfg, estimate });
  store.load();

  /**
   * 设备标识的种子。
   *
   * 优先 DSH_HOME；缺失时回落到用户主目录 —— 否则所有没设该环境变量的
   * 安装都会算成同一个 'unknown'，两台设备导入时会被误判成「同设备」，
   * 外来证据不打来源标记，trace 会指向不存在的本机会话。
   *
   * @returns {string} 稳定种子。
   */
  function deviceSeed() {
    if (process.env.DSH_HOME) return process.env.DSH_HOME;
    try {
      // 延迟 require，避免在不需要时加载
      return homedir();
    } catch (error) {
      return 'unknown';
    }
  }

  /** 解析模型路由：显式配置 > agent 自身路由 > 默认模型。 */
  const resolveTarget = (source) => {
    const pair = (provider, model) =>
      provider && model ? { provider: String(provider), model: String(model) } : undefined;
    const configured = pair(cfg.summarizerProvider, cfg.summarizerModel);
    if (configured) return configured;
    const agent = typeof source === 'string' ? ctx.agents.get(source) : source;
    if (agent) {
      const fromOptions = pair(agent.options && agent.options.provider, agent.options && agent.options.model);
      if (fromOptions) return fromOptions;
      try {
        const header = agent.session && agent.session.requestHeader && agent.session.requestHeader();
        const routed = header && header.config ? pair(header.config.provider, header.config.model) : undefined;
        if (routed) return routed;
      } catch (error) {
        log.debug('layered-memory: 读取会话模型路由失败', error);
      }
    }
    try {
      const selection = ctx.agentDefaultModel.currentSelection();
      const fallback = pair(selection && selection.provider, selection && selection.model);
      if (fallback) return fallback;
    } catch (error) {
      log.debug('layered-memory: 读取默认模型失败', error);
    }
    return undefined;
  };

  /**
   * 原子用于相关度比对的文本：正文 + 同义说法。
   *
   * 把 aliases 并进来而不是改造打分函数，是因为「改说法也能召回」本质上
   * 就是「让候选拥有更多可命中的措辞」。Dice 只看两侧二元组交集，
   * 直接扩充候选侧文本即可，不需要额外权重逻辑。
   */
  const atomMatchText = (atom) =>
    atom.aliases && atom.aliases.length > 0 ? atom.text + ' ' + atom.aliases.join(' ') : atom.text;

  const distiller = createDistiller({
    ctx,
    cfg,
    resolveTarget,
    onCall: (count) => {
      void store.bump('llm_calls', count).catch((error) => log.debug('layered-memory: 计数写入失败', error));
    },
    log,
  });

  // ============================================================
  // 写入侧状态
  // ============================================================

  /** 每会话待提炼的对话片段（只在内存，永不落盘）。 */
  const pending = new Map();
  /** 每会话正在跑提炼，防重入。 */
  const distilling = new Set();
  /** 上次 L2 组织时间。 */
  let lastOrganizeAt = 0;
  /** 插件是否已卸载。 */
  let disposed = false;

  /** 取某会话的待提炼槽。 */
  function slotFor(sessionId) {
    let slot = pending.get(sessionId);
    if (!slot) {
      slot = { turns: [], timer: null, agent: null };
      pending.set(sessionId, slot);
    }
    return slot;
  }

  // ============================================================
  // L1：从对话提炼原子事实
  // ============================================================

  /**
   * 把某会话攒下的对话片段提炼成 L1 原子。
   * @param {string} sessionId - 会话 id。
   */
  async function distillL1(sessionId) {
    if (disposed) return;
    const slot = pending.get(sessionId);
    if (!slot || slot.turns.length === 0) return;
    if (distilling.has(sessionId)) return;

    const turns = slot.turns.slice(-cfg.captureMaxTurns);
    slot.turns = [];
    distilling.add(sessionId);
    try {
      const drafts = await distiller.atomize(turns, slot.agent || sessionId, undefined);
      let stored = 0;
      for (const draft of drafts) {
        const result = await store.upsertAtom(draft, Date.now());
        if (result.record) stored++;
      }
      if (stored > 0) {
        await store.saveGlobal({ last_l1_at: Date.now() });
        log.debug('layered-memory: L1 提炼入库 ' + stored + ' 条（会话 ' + sessionId + '）');
      }
    } catch (error) {
      // 提炼失败就整批丢弃 —— 绝不把原文写进存储。
      log.warn('layered-memory: L1 提炼失败，本批按不入库处理：' + (error && error.message ? error.message : String(error)));
      await store.bump('dropped').catch(() => {});
    } finally {
      distilling.delete(sessionId);
    }
  }

  // ============================================================
  // L2：把零散原子组织成场景
  // ============================================================

  /**
   * 若有足够多的未组织原子，触发一次 L2 场景聚类。
   * @param {object} [agent] - 目标 agent（决定模型路由）。
   */
  async function organizeL2(agent) {
    if (disposed) return;
    const now = Date.now();
    if (now - lastOrganizeAt < cfg.organizeMinIntervalMs) return;

    // 还没被任何场景吸收的原子
    const unorganized = store.listAtoms().filter((atom) => !atom.absorbed_by);
    if (unorganized.length < cfg.organizeEveryNAtoms) return;
    lastOrganizeAt = now;

    try {
      const existing = store.listScenarios();
      const drafts = await distiller.organize(unorganized, existing, agent);
      if (drafts.length === 0) return;

      for (const draft of drafts) {
        // 同名场景复用而不是新建：这就是「场景累积」而不是「每次重新聚类」
        const existingScenario = store
          .listScenarios()
          .find((scenario) => scenario.title === draft.title);
        const scenario = await store.putScenario(
          {
            id: existingScenario ? existingScenario.id : undefined,
            title: draft.title,
            summary: draft.summary,
            importance: draft.importance,
            atom_ids: draft.atom_ids,
            open_items: draft.open_items,
          },
          Date.now(),
        );
        // 回写原子的归属，避免下次重复组织
        const touched = [];
        for (const atomId of draft.atom_ids) {
          const atom = store.getAtom(atomId);
          if (!atom) continue;
          touched.push({ ...atom, scope: scenario.id, absorbed_by: scenario.id });
        }
        await store.putAtoms(touched);
      }

      await store.saveGlobal({ last_l2_at: Date.now() });
      // 容量治理
      while (store.listScenarios().length > cfg.maxScenarios) {
        const evicted = await store.evictScenario(Date.now());
        if (!evicted) break;
      }
      await store.settleStale(Date.now());
      log.debug('layered-memory: L2 组织完成，场景 ' + drafts.length + ' 个');
    } catch (error) {
      log.warn('layered-memory: L2 组织失败：' + (error && error.message ? error.message : String(error)));
    }
  }

  // ============================================================
  // L3：从场景提炼长期画像
  // ============================================================

  /**
   * 若场景代次涨够了，重建 L3 画像。
   * @param {object} [agent] - 目标 agent。
   */
  async function rebuildL3(agent) {
    if (disposed) return;
    if (!store.personaStale()) return;
    const scenarios = store.listScenarios();
    if (scenarios.length < cfg.personaMinScenarios) return;
    try {
      const lines = await distiller.portray(scenarios, agent);
      if (lines.length === 0) return;
      await store.putPersona(
        { lines, scenario_ids: scenarios.map((scenario) => scenario.id) },
        Date.now(),
      );
      log.debug('layered-memory: L3 画像重建，' + lines.length + ' 行');
    } catch (error) {
      log.warn('layered-memory: L3 画像构建失败：' + (error && error.message ? error.message : String(error)));
    }
  }

  /** 后台串一次完整流水线：L1 → L2 → L3。 */
  async function runPipeline(sessionId, agent) {
    await distillL1(sessionId);
    await organizeL2(agent);
    await rebuildL3(agent);
  }

  // ============================================================
  // 自我提升：从自己的失败里学
  // ============================================================

  /** 每会话待提炼的失败样本。 */
  const failures = new Map();
  /** 每会话已自动记录的教训条数（防刷库）。 */
  const lessonCounts = new Map();
  /** 正在提炼失败的会话，防重入。 */
  const lessonizing = new Set();

  /** 不记录这些工具自己的失败——否则记忆工具报错会变成「教训」自我循环。 */
  const SELF_TOOLS = new Set(['memory_write', 'memory_search', 'memory_trace', 'memory_export', 'memory_import']);

  /**
   * 从一次工具失败里提炼教训并入库。
   * @param {string} sessionId - 会话 id。
   */
  async function distillFailure(sessionId) {
    if (disposed) return;
    const state = failures.get(sessionId);
    if (!state || state.items.length === 0) return;
    if (lessonizing.has(sessionId)) return;

    const cap = cfg.failurePerSessionCap;
    const used = lessonCounts.get(sessionId) || 0;
    if (used >= cap) {
      state.items.length = 0;
      return;
    }

    const items = state.items.slice(-cfg.failureQueueMax);
    state.items.length = 0;
    const first = items[0];
    lessonizing.add(sessionId);
    try {
      let lesson = null;
      try {
        lesson = await distiller.lessonize(
          { tool: first.tool, error: first.error, args: first.args },
          first.agent || sessionId,
          undefined,
        );
      } catch (error) {
        // 模型不可用（很可能就是失败原因本身）→ 走确定性兜底，
        // 否则「端点挂了」这类最该记住的坑反而永远学不到。
        log.debug('layered-memory: 教训提炼模型失败，改用兜底：' + (error && error.message ? error.message : error));
      }
      if (!lesson) lesson = fallbackLesson(first);
      if (!lesson || !lesson.text) return;

      const now = Date.now();
      const result = await store.upsertAtom(
        {
          kind: 'pitfall',
          text: lesson.text,
          importance: cfg.pitfallImportance,
          trigger: lesson.trigger,
          aliases: lesson.aliases || [],
          evidence: items.map((item) => ({
            session_id: sessionId,
            seq: item.seq || 0,
            quote: fitText(item.error, cfg.maxQuoteTokens, estimate),
            origin: '',
            at: item.at,
          })),
        },
        now,
      );
      if (result.record) {
        lessonCounts.set(sessionId, used + 1);
        log.debug('layered-memory: 已从失败中学到一条教训（' + first.tool + '）：' + lesson.text);
      }
    } catch (error) {
      log.warn('layered-memory: 教训入库失败：' + (error && error.message ? error.message : String(error)));
    } finally {
      lessonizing.delete(sessionId);
    }
  }

  // ============================================================
  // 事件接线
  // ============================================================

  // 真人输入进 inbox 时先攒原文（早于注入，拿到的是未污染的用户输入）
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!cfg.autoCapture || disposed || !agent || !message) return;
    if (message.source && message.source.kind !== 'user') return;
    const raw = stripInjected(textOf(message.content));
    if (!worthCapturing(raw, cfg.captureMinChars)) return;
    const slot = slotFor(agent.id);
    slot.agent = agent;
    // 事件里拿不到 seq（消息尚未提交），先记 0，落盘时补
    slot.turns.push({
      role: 'user',
      text: fitText(raw, cfg.extractMaxChars, estimate),
      session_id: agent.id,
      seq: 0,
    });
    if (slot.turns.length > cfg.captureQueueMax) slot.turns = slot.turns.slice(-cfg.captureQueueMax);
  });

  // turn/end 是本轮已提交的 durable 事实 —— 在这里取真实 seq 并防抖合并
  ctx.on('session/event', (session, event) => {
    if (!cfg.autoCapture || disposed || !session || !event) return;
    if (event.type !== 'turn/end') return;
    const slot = pending.get(session.id);
    if (!slot || slot.turns.length === 0) return;
    // 补上本轮的真实事件 seq：这是下钻回 L0 的锚点，不能是 0
    for (const turn of slot.turns) {
      if (turn.seq === 0) turn.seq = event.seq;
    }
    if (slot.timer) return; // 已在防抖窗口内
    slot.timer = ctx.timer.timeout(() => {
      slot.timer = null;
      void runPipeline(session.id, slot.agent);
    }, cfg.captureDebounceMs);
  });

  // 工具失败 → 记成教训。这是「错了下次不会再犯」的入口。
  ctx.on('tools/result', (exec, result) => {
    if (!cfg.captureFailures || disposed || !exec || !result) return;
    if (!result.isError) return;
    const tool = String(exec.name || 'unknown');
    if (SELF_TOOLS.has(tool)) return;

    const agent = exec.agent;
    const sessionId = agent && agent.id ? String(agent.id) : '';
    if (!sessionId) return;

    const failure = result.error || {};
    const info = failure.info || {};
    const message = String(failure.message || '');
    const code = String(info.code || '');
    const reason = String(info.reason || '');
    // 错误文本合并：主消息 + 码 + 原因，都是后面提炼的原料
    const errorText = [message, code, reason].filter(Boolean).join(' | ');
    if (errorText.trim().length === 0) return;

    // 参数摘要只留一小段：判断「当时在干什么」够用，又不至于把大 payload 存进去
    let argsSummary = '';
    try {
      argsSummary = fitText(
        typeof exec.arguments === 'string' ? exec.arguments : JSON.stringify(exec.arguments ?? ''),
        240,
        estimate,
      );
    } catch (error) {
      argsSummary = '';
    }

    let state = failures.get(sessionId);
    if (!state) {
      state = { items: [], timer: null, agent };
      failures.set(sessionId, state);
    }
    state.agent = agent;
    state.items.push({
      tool,
      error: errorText,
      args: argsSummary,
      at: Date.now(),
      // 用当前 session 位置当证据锚点；工具失败时没有独立事件序号
      seq: agent.session && agent.session.seq ? Number(agent.session.seq) : 0,
    });
    if (state.items.length > cfg.failureQueueMax) state.items = state.items.slice(-cfg.failureQueueMax);

    // 防抖：连续重试同一个失败只记一条
    if (state.timer) return;
    state.timer = ctx.timer.timeout(() => {
      state.timer = null;
      void distillFailure(sessionId);
    }, cfg.failureDebounceMs);
  });

  // agent 创建时注册「固定 system 段」：同一 session 内逐字节不变，命中前缀缓存
  /** 每个 agent 注册过的段 disposer 列表（常驻段 + 自我提升准则段）。 */
  const sectionDisposers = new Map();
  /**
   * 常驻段的渲染缓存：指纹 + 文本。
   * 全 agent 共用一份 —— 记忆内容是全局的，不同 agent 渲染结果相同。
   */
  const alwaysOnCache = { revision: null, text: '' };
  ctx.on('agent/created', ({ agent }) => {
    if (disposed || !agent) return;
    const slot = slotFor(agent.id);
    slot.agent = agent;
    if (!cfg.injectAlwaysOn && !cfg.injectSelfImprovePrompt) return;

    // 同一 agent 重复触发会注册同名段而抛错（registry 拒绝重名），先清掉旧的
    const previous = sectionDisposers.get(agent.id);
    if (previous) {
      for (const dispose of previous) {
        try {
          dispose();
        } catch (error) {
          log.debug('layered-memory: 旧段注销失败', error);
        }
      }
      sectionDisposers.delete(agent.id);
    }

    const disposers = [];

    // ① 自我提升行为准则：静态文本，教模型怎么用这套记忆
    if (cfg.injectSelfImprovePrompt) {
      disposers.push(
        agent.ctx.effect(() => {
          const off = agent.ctx.systemPrompt.section({
            name: 'layered-memory.self-improve',
            // 放在工具说明之前（工具槽位从 1000 起），紧邻画像段
            order: 110,
            text: SELF_IMPROVE_TEXT,
            interpolate: false,
          });
          return () => off();
        }, 'layered-memory.selfImproveSection'),
      );
    }

    // ② 常驻记忆段：教训 + 画像 + 场景索引，进 system prompt。
    //
    //    为什么不在 pre-step 追加到用户消息：那样界面会把记忆当成用户自己
    //    说的话显示出来。改成 system 段之后，界面上完全看不到，模型照样读得到。
    //
    //    稳定性：内容按「修订指纹」缓存。指纹没变就返回同一个字符串，
    //    provider 的前缀缓存才能命中；指纹变了才重算（教训/画像/场景有更新时）。
    if (cfg.injectAlwaysOn) {
      disposers.push(
        agent.ctx.effect(() => {
          const off = agent.ctx.systemPrompt.section({
            name: 'layered-memory.always-on',
            // 放在 persona 前缀（0）之后、plan/team 策略（500/600）之前。
            // 不能用 1100~3100：那是工具描述各自占用的槽位。
            order: 100,
            text: () => {
              try {
                const now = Date.now();
                const pitfalls = store.listPitfalls(now).slice(0, cfg.maxPitfallsInjected);
                const persona = store.getPersona();
                const scenarios = store.listScenarios();
                const revision = memoryRevision(pitfalls, persona, scenarios);
                if (alwaysOnCache.revision === revision) return alwaysOnCache.text;
                const text = renderAlwaysOn(
                  { persona, pitfalls, scenarios },
                  cfg.maxPersonaLines,
                  cfg.maxPitfallsInjected,
                  cfg.maxScenarioIndex,
                );
                alwaysOnCache.revision = revision;
                alwaysOnCache.text = text;
                return text;
              } catch (error) {
                log.debug('layered-memory: 常驻段渲染失败', error);
                return '';
              }
            },
            // 内容里有路径、命令这类字面量，不做变量插值
            interpolate: false,
          });
          return () => off();
        }, 'layered-memory.alwaysOnSection'),
      );
    }

    if (disposers.length > 0) sectionDisposers.set(agent.id, disposers);
  });

  ctx.on('agent/disposed', ({ agent }) => {
    if (!agent) return;
    const disposers = sectionDisposers.get(agent.id);
    if (disposers) {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch (error) {
          log.debug('layered-memory: 段注销失败', error);
        }
      }
      sectionDisposers.delete(agent.id);
    }
    const slot = pending.get(agent.id);
    if (slot && slot.timer) {
      slot.timer();
      slot.timer = null;
    }
    pending.delete(agent.id);

    const failureState = failures.get(agent.id);
    if (failureState && failureState.timer) {
      failureState.timer();
      failureState.timer = null;
    }
    failures.delete(agent.id);
    lessonCounts.delete(agent.id);
  });

  // ============================================================
  // 动态注入：按本轮用户输入召回 L2 + L1，附在当前 user 消息末尾
  // ============================================================

  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const decision = await next();
      if (disposed || !cfg.autoInject) return decision;
      if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision;
      if (decision.messages.length === 0) return decision;

      const agent = payload && payload.agent;
      if (!agent) return decision;

      // 只改「带 user 消息的那一步」：一轮里后续 step 不重复注入
      const last = decision.messages[decision.messages.length - 1];
      if (!last || !last.source || last.source.kind !== 'user') return decision;

      const rawText = textOf(last.content);
      // 必须先判「原始文本里有没有块」，再剥离用于检索。
      // 顺序反了会导致防护永远失效：stripInjected 之后 query 里当然找不到标记，
      // 于是每一轮都往里再贴一个块，多轮下来上下文被记忆块撑爆。
      if (rawText.includes(BLOCK_OPEN)) return decision;
      const query = stripInjected(rawText);
      if (query.length === 0) return decision;

      try {
        const now = Date.now();

        // pitfall 先算、且不吃相关度阈值：它是行动约束，不是背景知识。
        // 单独给它一份预算，剩下多少再留给普通召回。
        const pitfallBudget = cfg.pitfallInjectTokens;
        const pitfallPack = pack(
          store.listPitfalls(now).map((item) => ({ item })),
          {
            budget: pitfallBudget,
            topK: cfg.maxPitfallsInjected,
            render: (pitfall) => '- ' + pitfall.text,
            estimate,
          },
        );
        const recallBudget = Math.max(60, cfg.maxInjectTokens - pitfallPack.tokens);

        const atomRanked = rank(store.listAtoms().filter((atom) => atom.kind !== 'pitfall'), {
          query,
          now,
          textOfItem: atomMatchText,
          weightOfItem: (atom) => atom.importance * atom.confidence,
          minRelevance: cfg.injectMinRelevance,
        });
        // 场景由命中原子传导得分（见 rankScenarios 注释）：用户问的是偏好，
        // 字面上撞不到「dsh 插件开发环境」这个标题，但那个场景里挂着偏好原子。
        const atomScoreMap = new Map(atomRanked.map((cand) => [cand.item.id, cand.rel]));
        const scenarioRanked = rankScenarios(store.listScenarios(), atomScoreMap, {
          query,
          now,
          minRelevance: cfg.injectMinRelevance,
        });

        const scenarioPack = pack(scenarioRanked, {
          budget: Math.floor(recallBudget * 0.55),
          topK: cfg.injectScenarioTopK,
          render: (scenario) =>
            '- [' + scenario.title + '] ' + scenario.summary.replace(/\n+/g, ' ') +
            ((scenario.open_items || []).length ? ' 未决：' + scenario.open_items.join('；') : ''),
          estimate,
        });

        // 已被选中的场景里挂的原子优先（它们在本轮话题上更相关）
        const scenarioAtomIds = new Set();
        for (const scenario of scenarioPack.items) {
          for (const atomId of scenario.atom_ids) scenarioAtomIds.add(atomId);
        }
        const prioritized = [
          ...atomRanked.filter((cand) => scenarioAtomIds.has(cand.item.id)),
          ...atomRanked.filter((cand) => !scenarioAtomIds.has(cand.item.id)),
        ];

        const atomPack = pack(prioritized, {
          budget: recallBudget - scenarioPack.tokens,
          topK: cfg.injectAtomTopK + scenarioAtomIds.size,
          render: (atom) => '- (' + atom.kind + ') ' + atom.text,
          estimate,
        });

        if (pitfallPack.items.length === 0 && scenarioPack.items.length === 0 && atomPack.items.length === 0) {
          return decision;
        }

        // 预算收紧：pack() 只按各自条目的正文配预算，renderBlock 还会加
        // 标题、「非指令」声明、包装标签这些固定开销，加起来可能超。
        // 靠一个宽容度（原来的 +80）放行等于预算参数失效，所以这里真收缩：
        // 超了就按排名从低到高丢原子，直到放得下；场景比原子更有价值，留着不动。
        let atomItems = atomPack.items;
        let scenarioItems = scenarioPack.items;
        const render = () =>
          renderBlock({ pitfalls: pitfallPack.items, scenarios: scenarioItems, atoms: atomItems });
        let block = render();
        // 收缩顺序：先丢原子，再丢场景，pitfall 最后才动 ——
        // 原子是「补充信息」，场景是「背景」，pitfall 是「别踩」，越靠后越该保。
        while (atomItems.length > 0 && estimate(block) > cfg.maxInjectTokens) {
          atomItems = atomItems.slice(0, -1);
          block = render();
        }
        while (scenarioItems.length > 0 && estimate(block) > cfg.maxInjectTokens) {
          scenarioItems = scenarioItems.slice(0, -1);
          block = render();
        }
        // 只剩场景还超：说明场景本身太长，放弃本次注入而不是硬塞
        if (!block || estimate(block) > cfg.maxInjectTokens) {
          log.debug('layered-memory: 注入块超出预算，本次跳过（' + estimate(block) + ' > ' + cfg.maxInjectTokens + '）');
          return decision;
        }

        const merged = freezeMessage({
          ...last,
          content: [...last.content, { type: 'text', text: '\n\n' + block }],
        });
        return { ...decision, messages: [...decision.messages.slice(0, -1), merged] };
      } catch (error) {
        log.debug('layered-memory: 注入失败，保持原消息', error);
        return decision;
      }
    },
  );

  // ============================================================
  // 工具：检索与下钻
  // ============================================================

  ctx.tools.register(
    defineTool({
      name: 'memory_search',
      description:
        '检索跨会话沉淀的长期记忆（L1 原子事实 / L2 场景 / L3 画像）。当用户提到「之前说过」「上次的做法」「按老规矩」或需要项目背景时用它，而不是凭印象猜。返回条目带 id，可用 memory_trace 下钻到原始会话。',
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: '检索关键词或自然语言描述，用中文即可。',
        },
        level: {
          type: 'string',
          enum: ['all', 'atom', 'scenario', 'persona'],
          description: '只看某一层；默认 all。',
        },
        limit: {
          type: 'integer',
          description: '最多返回几条，默认 6，上限 20。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            persona: {
              type: 'array',
              required: true,
              items: { type: 'string' },
            },
            scenarios: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  title: { type: 'string', required: true },
                  summary: { type: 'string', required: true },
                  open_items: { type: 'array', required: true, items: { type: 'string' } },
                },
              },
            },
            atoms: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  kind: { type: 'string', required: true },
                  text: { type: 'string', required: true },
                },
              },
            },
            total: { type: 'integer', required: true },
          },
        },
        render: (_args, value) => {
          const lines = [];
          if (value.persona.length > 0) {
            lines.push('长期画像：');
            for (const line of value.persona) lines.push('  - ' + line);
          }
          if (value.scenarios.length > 0) {
            lines.push('相关场景：');
            for (const scenario of value.scenarios) {
              lines.push('  [' + scenario.id + '] ' + scenario.title + '：' + scenario.summary);
              if (scenario.open_items.length > 0) lines.push('    未决：' + scenario.open_items.join('；'));
            }
          }
          if (value.atoms.length > 0) {
            lines.push('相关事实：');
            for (const atom of value.atoms) lines.push('  [' + atom.id + '] (' + atom.kind + ') ' + atom.text);
          }
          if (lines.length === 0) return [{ type: 'text', text: '没有检索到相关记忆。' }];
          return [{ type: 'text', text: lines.join('\n') }];
        },
      },
      execute(args) {
        const query = String(args.query || '').trim();
        const level = args.level || 'all';
        const limit = Math.min(20, Math.max(1, Number(args.limit) || 6));
        const now = Date.now();

        let persona = [];
        if (level === 'all' || level === 'persona') {
          const current = store.getPersona();
          if (current && current.lines) persona = current.lines.slice(0, cfg.maxPersonaLines);
        }

        let scenarios = [];
        let atomScores = new Map();
        if (level === 'all' || level === 'scenario' || level === 'atom') {
          atomScores = new Map(
            rank(store.listAtoms(), {
              query,
              now,
              textOfItem: atomMatchText,
              weightOfItem: (atom) => atom.importance * atom.confidence,
              minRelevance: 0,
            }).map((cand) => [cand.item.id, cand.rel]),
          );
        }
        if (level === 'all' || level === 'scenario') {
          // 场景的相关度由它管辖的原子传导上来（见 rankScenarios 的说明），
          // 而不是让场景摘要自己去和 query 做字面匹配。
          scenarios = rankScenarios(store.listScenarios(), atomScores, {
            query,
            now,
            minRelevance: 0.05,
          })
            .slice(0, limit)
            .map((cand) => ({
              id: cand.item.id,
              title: cand.item.title,
              summary: cand.item.summary,
              open_items: cand.item.open_items || [],
            }));
        }

        let atoms = [];
        if (level === 'all' || level === 'atom') {
          atoms = rank(store.listAtoms(), {
            query,
            now,
            textOfItem: atomMatchText,
            weightOfItem: (atom) => atom.importance * atom.confidence,
            minRelevance: 0.05,
          })
            .slice(0, limit)
            .map((cand) => ({ id: cand.item.id, kind: cand.item.kind, text: cand.item.text }));
        }

        return Promise.resolve({
          persona,
          scenarios,
          atoms,
          total: persona.length + scenarios.length + atoms.length,
        });
      },
      presentCall: (args) => ({
        card: 'generic',
        title: '检索长期记忆',
        kind: 'other',
        rawInput: args.query,
      }),
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'memory_trace',
      description:
        '把一条记忆（L2 场景或 L1 原子）下钻到它的证据来源：引用了哪些下层条目、来自哪个会话的哪个事件。当记忆内容与当前事实冲突、或需要核对原文时用它，不要直接相信记忆摘要。',
      parameters: {
        level: {
          type: 'string',
          required: true,
          enum: ['atom', 'scenario'],
          description: '要追溯的条目层级。',
        },
        id: {
          type: 'string',
          required: true,
          description: '条目 id（memory_search 返回的那个）。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            found: { type: 'boolean', required: true },
            level: { type: 'string', required: true },
            title: { type: 'string', required: true },
            text: { type: 'string', required: true },
            atoms: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  kind: { type: 'string', required: true },
                  text: { type: 'string', required: true },
                },
              },
            },
            evidence: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  session_id: { type: 'string', required: true },
                  seq: { type: 'integer', required: true },
                  quote: { type: 'string', required: true },
                  origin: { type: 'string', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) => {
          if (!value.found) return [{ type: 'text', text: '没有这条记忆（可能已被淘汰）。' }];
          const lines = [value.level === 'scenario' ? '场景：' + value.title : '事实：' + value.title];
          if (value.text) lines.push(value.text);
          if (value.atoms.length > 0) {
            lines.push('引用的原子事实：');
            for (const atom of value.atoms) lines.push('  [' + atom.id + '] (' + atom.kind + ') ' + atom.text);
          }
          if (value.evidence.length > 0) {
            lines.push('原始证据（session / event seq）：');
            for (const item of value.evidence) {
              // 外来证据：session 在别的设备上，本机查不到，必须说清楚
              const foreign = item.origin ? '  [来自设备 ' + item.origin + '，本机无此会话]' : '';
              lines.push('  ' + item.session_id + ' @seq ' + item.seq +
                (item.quote ? '  原文片段：' + item.quote : '') + foreign);
            }
          } else {
            lines.push('（这条记忆没有可追溯的原始证据）');
          }
          return [{ type: 'text', text: lines.join('\n') }];
        },
      },
      execute(args) {
        const level = args.level;
        const id = String(args.id || '').trim();
        const result = store.trace(level, id);
        if (!result.found) {
          return Promise.resolve({ found: false, level, title: '', text: '', atoms: [], evidence: [] });
        }
        if (level === 'atom') {
          return Promise.resolve({
            found: true,
            level,
            title: result.atom.text,
            text: '类型 ' + result.atom.kind + '；置信度 ' + result.atom.confidence.toFixed(2) + '；被观察到 ' + result.atom.hits + ' 次',
            atoms: [],
            evidence: (result.evidence || []).map((item) => ({
              session_id: item.session_id,
              seq: item.seq,
              quote: item.quote,
              origin: item.origin || '',
            })),
          });
        }
        return Promise.resolve({
          found: true,
          level,
          title: result.scenario.title,
          text: result.scenario.summary,
          atoms: result.atoms.map((atom) => ({ id: atom.id, kind: atom.kind, text: atom.text })),
          evidence: result.evidence.map((item) => ({
            session_id: item.session_id,
            seq: item.seq,
            quote: item.quote,
            origin: item.origin || '',
          })),
        });
      },
      presentCall: (args) => ({
        card: 'generic',
        title: '追溯记忆来源',
        kind: 'other',
        rawInput: args.id,
      }),
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'memory_write',
      description:
        '显式写入一条长期记忆。当用户明确说「记住这个」「以后都这样做」时用它，而不是等自动提炼。会自动归并近重复条目。',
      parameters: {
        text: {
          type: 'string',
          required: true,
          description: '要记住的内容，一句话说清，脱离上下文也能看懂。',
        },
        kind: {
          type: 'string',
          enum: ['fact', 'preference', 'constraint', 'decision', 'event', 'pitfall'],
          description: '记忆类型，默认 fact。',
        },
        importance: {
          type: 'number',
          description: '重要度 0~1，默认 0.7。',
        },
        aliases: {
          type: 'array',
          description:
            '可选：用户将来可能怎么问才会用到这条记忆，2~4 个短语。填了能显著提升换说法时的召回率。',
          items: { type: 'string' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            text: { type: 'string', required: true },
            merged: { type: 'boolean', required: true },
          },
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: (value.merged ? '已合并到既有记忆：' : '已记入长期记忆：') + value.text,
          },
        ],
      },
      async execute(args, exec) {
        const kind = args.kind || 'fact';
        const text = String(args.text || '').trim();
        if (text.length < 3) throw new Error('memory_write: text 太短，没有可记录的内容');
        const agent = exec.agent;
        const now = Date.now();
        const evidence = agent
          ? [
              {
                session_id: agent.id,
                seq: agent.session && agent.session.seq ? Number(agent.session.seq) : 0,
                // 显式写入时「证据」就是这条记忆本身，它已经在 text 里了。
                // 再截一段塞进 quote 不增加任何信息，还会被截成 ``/storage/emul``
                // 这种半截路径，核对时反而误导。留空，读取时回落到 text。
                quote: '',
                at: now,
              },
            ]
          : [];
        const result = await store.upsertAtom(
          {
            kind: ATOM_KINDS.includes(kind) ? kind : 'fact',
            text,
            importance: typeof args.importance === 'number' ? Math.min(1, Math.max(0.1, args.importance)) : 0.7,
            aliases: Array.isArray(args.aliases) ? args.aliases.filter((s) => typeof s === 'string') : [],
            evidence,
          },
          now,
        );
        if (!result.record) throw new Error('memory_write: 内容超出单条记忆预算，无法记录');
        return { id: result.record.id, text: result.record.text, merged: result.merged };
      },
      presentCall: (args) => ({
        card: 'generic',
        title: '写入长期记忆',
        kind: 'other',
        rawInput: args.text,
      }),
    }),
  );

  // ============================================================
  // 可移植：跨设备导出 / 导入
  // ============================================================

  ctx.tools.register(
    defineTool({
      name: 'memory_export',
      description:
        '把全部长期记忆（L1 原子 / L2 场景 / L3 画像）导出成一个自包含的可移植包，用于迁到另一台设备或备份。返回的 JSON 可直接存成文件带走。',
      parameters: {
        path: {
          type: 'string',
          description: '可选：直接写到这个绝对路径（如 /storage/emulated/0/Download/mem.json）。不填则只返回内容。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            written: { type: 'string', required: true },
            bytes: { type: 'integer', required: true },
            atoms: { type: 'integer', required: true },
            scenarios: { type: 'integer', required: true },
            has_persona: { type: 'boolean', required: true },
            checksum: { type: 'string', required: true },
            json: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [
          {
            type: 'text',
            text:
              '已导出：L1 ' + value.atoms + ' 条 / L2 ' + value.scenarios + ' 条 / L3 ' +
              (value.has_persona ? '有' : '无') + '，共 ' + value.bytes + ' 字节，校验和 ' + value.checksum +
              (value.written ? '\n已写入：' + value.written : ''),
          },
        ],
      },
      async execute(args) {
        const pkg = buildPackage({
          atoms: store.listAtoms(),
          scenarios: store.listScenarios(),
          persona: store.getPersona(),
          device: deviceId(deviceSeed()),
        });
        const json = JSON.stringify(pkg, null, 2);
        const bytes = Buffer.byteLength(json, 'utf8');
        let written = '';
        const target = typeof args.path === 'string' ? args.path.trim() : '';
        if (target) {
          if (!path.isAbsolute(target)) throw new Error('memory_export: path 必须是绝对路径（Windows 传 C:\\... 也可以）');
          const fs = await import('node:fs/promises');
          await fs.mkdir(path.dirname(target), { recursive: true }).catch(() => {});
          await fs.writeFile(target, json, 'utf8');
          written = target;
        }
        return {
          written,
          bytes,
          atoms: pkg.counts.atoms,
          scenarios: pkg.counts.scenarios,
          has_persona: pkg.counts.persona > 0,
          checksum: pkg.checksum,
          json,
        };
      },
      presentCall: () => ({ card: 'generic', title: '导出长期记忆', kind: 'other' }),
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'memory_import',
      description:
        '从可移植包导入长期记忆并合并到本地。默认策略是「同一 id 保留更完整的那份」，不会用不完整的数据覆盖本地。导入外来记忆的证据会标注来源设备（原设备的会话在本机查不到）。',
      parameters: {
        path: {
          type: 'string',
          description: '可选：从这个绝对路径读取包文件。与 json 二选一。',
        },
        json: {
          type: 'string',
          description: '可选：直接给包内容。与 path 二选一。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            reason: { type: 'string', required: true },
            device: { type: 'string', required: true },
            atoms_added: { type: 'integer', required: true },
            atoms_replaced: { type: 'integer', required: true },
            atoms_kept: { type: 'integer', required: true },
            scenarios_added: { type: 'integer', required: true },
            scenarios_replaced: { type: 'integer', required: true },
            scenarios_kept: { type: 'integer', required: true },
            persona: { type: 'string', required: true },
          },
        },
        render: (_args, value) => {
          if (!value.ok) return [{ type: 'text', text: '导入被拒绝：' + value.reason }];
          const lines = [
            '导入完成（来源设备 ' + value.device + '）：',
            '  L1 原子：新增 ' + value.atoms_added + ' / 替换 ' + value.atoms_replaced + ' / 保留本地 ' + value.atoms_kept,
            '  L2 场景：新增 ' + value.scenarios_added + ' / 替换 ' + value.scenarios_replaced + ' / 保留本地 ' + value.scenarios_kept,
            '  L3 画像：' + value.persona,
          ];
          return [{ type: 'text', text: lines.join('\n') }];
        },
      },
      async execute(args) {
        const fromPath = typeof args.path === 'string' ? args.path.trim() : '';
        const inlineJson = typeof args.json === 'string' ? args.json : '';
        if (!fromPath && !inlineJson) throw new Error('memory_import: 需要 path 或 json 之一');

        let raw = inlineJson;
        if (fromPath) {
          if (!path.isAbsolute(fromPath)) throw new Error('memory_import: path 必须是绝对路径（Windows 传 C:\\... 也可以）');
          const fs = await import('node:fs/promises');
          raw = await fs.readFile(fromPath, 'utf8');
        }

        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (error) {
          return {
            ok: false,
            reason: 'JSON 解析失败：' + (error && error.message ? error.message : String(error)),
            device: '', atoms_added: 0, atoms_replaced: 0, atoms_kept: 0,
            scenarios_added: 0, scenarios_replaced: 0, scenarios_kept: 0, persona: 'none',
          };
        }

        const check = validatePackage(parsed);
        if (!check.ok) {
          return {
            ok: false,
            reason: check.reason,
            device: '', atoms_added: 0, atoms_replaced: 0, atoms_kept: 0,
            scenarios_added: 0, scenarios_replaced: 0, scenarios_kept: 0, persona: 'none',
          };
        }

        // 来源设备就是本机时，不打「外来」标记 —— 那些 session 本来就在本机，
        // 标成外来会让 memory_trace 谎报「本机无此会话」。
        const selfDevice = deviceId(deviceSeed());
        const sameDevice = check.pkg.device === selfDevice;

        const merged = mergePackage(
          {
            atoms: store.listAtoms(),
            scenarios: store.listScenarios(),
            persona: store.getPersona(),
          },
          check.pkg,
          sameDevice ? '' : check.pkg.device,
        );

        // 写入：只落库有变化的记录，避免把上千条没动的记录重写一遍
        const changedAtoms = merged.atoms.filter((record) => {
          const local = store.getAtom(record.id);
          if (!local) return true;
          return JSON.stringify(local) !== JSON.stringify(record);
        });
        if (cfg.portableAllowReplace) {
          await store.putAtoms(changedAtoms);
        } else {
          // 只补新增，不动已有
          await store.putAtoms(changedAtoms.filter((record) => !store.getAtom(record.id)));
        }

        for (const scenario of merged.scenarios) {
          const local = store.getScenario(scenario.id);
          if (local && !cfg.portableAllowReplace) continue;
          if (local && JSON.stringify(local) === JSON.stringify(scenario)) continue;
          await store.putScenario({ ...scenario }, Date.now());
        }

        if (merged.report.persona === 'adopted' && merged.persona) {
          await store.putPersona(
            { lines: merged.persona.lines || [], scenario_ids: merged.persona.scenario_ids || [] },
            Date.now(),
          );
        }

        const report = merged.report;
        return {
          ok: true,
          reason: '',
          device: report.device,
          atoms_added: report.atoms.added,
          atoms_replaced: report.atoms.replaced,
          atoms_kept: report.atoms.kept,
          scenarios_added: report.scenarios.added,
          scenarios_replaced: report.scenarios.replaced,
          scenarios_kept: report.scenarios.kept,
          persona: report.persona,
        };
      },
      presentCall: () => ({ card: 'generic', title: '导入长期记忆', kind: 'other' }),
    }),
  );

  // ============================================================
  // 卸载清理
  // ============================================================

  ctx.effect(() => {
    return () => {
      disposed = true;
      for (const slot of pending.values()) {
        if (slot.timer) slot.timer();
      }
      pending.clear();
      for (const state of failures.values()) {
        if (state.timer) state.timer();
      }
      failures.clear();
      lessonCounts.clear();
      for (const dispose of sectionDisposers.values()) {
        try {
          dispose();
        } catch (error) {
          log.debug('layered-memory: 段注销失败', error);
        }
      }
      sectionDisposers.clear();
    };
  }, 'layered-memory.dispose');
}
