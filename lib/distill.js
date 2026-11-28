/**
 * 三级提炼：L1 原子事实 → L2 场景 → L3 画像。
 *
 * 这是对参考实现「分层而非平铺」主张的落地。三条硬约束：
 *
 * 1. **每级都只提炼，不复制**。L1 从对话里抽一句话事实；L2 从 L1 里抽出场景
 *    结构；L3 从 L2 里抽出长期模式。任何一级都不会把原文再存一份。
 * 2. **每级都必须能被下钻**。L1 带 (session_id, seq) 证据指针；L2 带 atom_ids；
 *    L3 带 scenario_ids。少了任何一环，「可追溯」就是空话。
 * 3. **提炼失败绝不降级成存原文**。失败就当这批不记 —— 宁可少记，不可污染。
 *    这和参考实现「拒绝不可逆的有损摘要」是同一个取向：不确定就不写。
 *
 * 模型调用只走已验证的接口：`ctx.llm.stream({provider, model, system, messages,
 * maxTokens, temperature})` + `BlockAssembler`。
 *
 * @module lib/distill
 */

import { BlockAssembler } from '@deepseek-ai/dsh-llm';
import { ATOM_KINDS, fitText, quoteOf } from './store.js';
import { estimateTokens } from './inject.js';

/** L1 提炼的 system 提示。刻意要求「宁缺勿滥」+ 严格行格式，解析才可靠。 */
const L1_SYSTEM = `你是记忆提炼器。从对话片段里抽取**值得跨会话记住**的原子事实。

只抽取这几类（kind 必须是其中之一）：
- fact：关于项目、环境、代码库、外部系统的客观事实
- preference：用户的偏好、习惯、口味、工作方式
- constraint：硬性约束、禁止事项、必须遵守的规则
- decision：已做出的决定及其理由
- event：发生过的重要事件（一次性但值得记）
- pitfall：踩过的坑、失败过的做法、环境的硬限制

严格输出规则：
1. 每行一条，格式严格为：<kind>|<重要度1-10>|<一句话>|<同义说法>
2. 一句话必须是**自包含**的陈述句，脱离上下文也能看懂。不要代词，不要"上面的"这类指代。
3. 第 4 段「同义说法」：列出用户将来**可能怎么问**才会用到这条信息，用顿号分隔，2~4 个短语。
   目的是让换一种说法也能检索到——所以要用**日常口语的不同表达**，不要复述原句。
4. 不要抽取：寒暄、过程性闲聊、临时性指令、可从代码直接看出的信息、本次任务的中间步骤。
5. 没有值得记的内容就只输出：NONE
6. 最多输出 {{MAX}} 行。宁可少，不要凑。

示例输出：
preference|7|用户偏好先给结论再给理由，不喜欢长篇铺垫|结论先行、别绕弯子、直说要紧的
pitfall|9|本机 /tmp 目录不可写，临时脚本要放到工作区目录下|临时文件放哪、脚本写不进去、权限错误`;

/** L2 提炼的 system 提示。 */
const L2_SYSTEM = `你是一个记忆组织器。把零散的事实按「场景」聚合，形成结构化的知识块。

输入是若干条原子事实（带 id）。你要判断它们各自属于哪个场景，并输出场景块。

场景是一个**围绕具体项目/工作方向/长期话题**的知识块，例如：
- "dsh 移动端插件开发"
- "某个具体产品的设计规范"
- "某个代码库的架构约定"

严格输出规则（按段输出，段之间用单独一行 --- 分隔）：
TITLE: <场景名，≤20字，具体不要泛泛>
IMPORTANCE: <1-10>
SUMMARY: <2-4句话概括该场景的当前状态与关键结论>
OPEN: <未解决的事项，一行一条，没有就写 NONE>
ATOMS: <属于该场景的原子事实 id，逗号分隔>

如果输入的事实无法归入任何有意义的场景，只输出：NONE
不要把不相关的事实硬塞进一个场景。一个事实只属于一个场景。`;

/** L3 提炼的 system 提示。 */
const L3_SYSTEM = `你是用户画像器。从若干场景摘要里提炼**跨场景的稳定模式**。

只提炼满足以下条件的内容：
- 在多个场景里都体现出来的倾向
- 关于这个人/这个团队长期不变的工作方式、判断标准、价值取向
- 技术上长期的环境约束

严格输出规则：
1. 每行一条画像，格式：<一句话>
2. 每条必须能指导未来行为，不要写"用户是个程序员"这种没有行动价值的话
3. 不要重复具体场景细节，只写跨场景的模式
4. 最多 {{MAX}} 行
5. 没有足够依据就只输出：NONE

示例：
涉及文件改动时先读再改，从不凭记忆直接覆盖
偏好单文件内聚的改法，不喜欢为了"分层"拆出一堆小文件
交付前会要求实际验证，不接受"应该可以"`;

/**
 * 从失败里提炼教训的 system 提示。
 *
 * 和 L1 的区别：L1 是从对话里抽「说了什么」，这里是从**行为的结果**里抽
 * 「下次该怎么做」。前者是知识，后者是技能——技能必须可执行，写成
 * 「注意一点」这种没有用，要写成「做什么/不做什么」。
 */
const LESSON_SYSTEM = `你在从一次失败中提炼可复用的教训。

输入是一次工具调用的失败信息（工具名、错误、参数摘要）。

输出格式严格为一行：
<一句话教训>|<触发条件>

要求：
1. 教训必须写成**可执行的动作**，不是感慨。反例：「要小心权限问题」。
   正例：「写文件前先确认目标目录可写，别直接写 /sdcard 根」。
2. 触发条件写「什么情况下这条会适用」，用空格分隔的短语，例如：
   tool:write 或 tool:bash EPERM 或 路径:/sdcard
3. 如果这次失败是**一次性的偶发**（网络抖动、服务端 500），没有可复用价值，
   就只输出：NONE
4. 不要复述错误原文，要给出**下次的做法**。

示例输出：
写文件到 /storage 前先确认挂载可写，否则改用应用私有目录|tool:write EPERM`;

/** 从模型输出里剥掉常见的 markdown 包装。 */
function stripFence(text) {
  return String(text == null ? '' : text)
    .replace(/^\s*```[a-zA-Z]*\s*/m, '')
    .replace(/```\s*$/m, '')
    .trim();
}

/**
 * 解析 L1 输出。
 * @param {string} raw - 模型原始输出。
 * @param {number} limit - 最多几行。
 * @returns {Array<{kind: string, importance: number, text: string, aliases: string[]}>} 解析结果。
 */
export function parseL1(raw, limit) {
  const body = stripFence(raw);
  if (/^NONE\b/i.test(body.trim())) return [];
  const items = [];
  for (const line of body.split('\n')) {
    const trimmed = line.trim().replace(/^[-*\d.]+\s*/, '');
    if (!trimmed) continue;
    const parts = trimmed.split('|');
    if (parts.length < 3) continue;
    const kind = parts[0].trim().toLowerCase();
    if (!ATOM_KINDS.includes(kind)) continue;
    const importanceRaw = Number.parseFloat(parts[1].trim());
    // 第 3 段是正文，第 4 段（若有）是同义说法。
    // 正文里可能本来就含 `|`，所以除最后一段外都归正文，除非确实有 4 段以上。
    const hasAliases = parts.length >= 4;
    const text = (hasAliases ? parts.slice(2, -1) : parts.slice(2)).join('|').trim();
    const aliasRaw = hasAliases ? parts[parts.length - 1].trim() : '';
    if (!text || text.length < 4) continue;
    const importance = Number.isFinite(importanceRaw) ? Math.min(1, Math.max(0.1, importanceRaw / 10)) : 0.5;
    const aliases = aliasRaw
      .split(/[、,，;；]/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2 && s.length <= 24 && !/^NONE$/i.test(s))
      .slice(0, 5);
    items.push({ kind, importance, text, aliases });
    if (items.length >= limit) break;
  }
  return items;
}

/**
 * 解析 L2 输出。
 * @param {string} raw - 模型原始输出。
 * @param {(id: string) => boolean} knownAtom - 该 id 是否真实存在。
 * @returns {Array<object>} 场景草案。
 */
export function parseL2(raw, knownAtom) {
  const body = stripFence(raw);
  if (/^NONE\b/i.test(body.trim())) return [];
  const scenarios = [];
  for (const chunk of body.split(/\n\s*---+\s*\n/)) {
    const block = chunk.trim();
    if (!block) continue;
    const title = /^TITLE:\s*(.+)$/im.exec(block);
    const summary = /^SUMMARY:\s*([\s\S]*?)(?=\n(?:OPEN|ATOMS|IMPORTANCE):|$)/im.exec(block);
    const importance = /^IMPORTANCE:\s*([\d.]+)$/im.exec(block);
    const openBlock = /^OPEN:\s*([\s\S]*?)(?=\n(?:ATOMS|SUMMARY|IMPORTANCE):|$)/im.exec(block);
    const atoms = /^ATOMS:\s*(.*)$/im.exec(block);
    if (!title || !summary) continue;

    const atomIds = (atoms ? atoms[1] : '')
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      // 模型偶尔会把 id 写成 `a-xxx`、`a-xxx。` 或加引号——都归一掉
      .map((s) => s.replace(/^["'`[\s]+|["'`\]。.,，\s]+$/g, ''))
      .filter((s) => s.length > 0 && knownAtom(s));

    if (atomIds.length === 0) continue; // 没挂上任何真实原子的场景是幻觉，丢弃

    const openItems = (openBlock ? openBlock[1] : '')
      .split('\n')
      .map((s) => s.trim().replace(/^[-*\d.]+\s*/, ''))
      .filter((s) => s.length > 2 && !/^NONE$/i.test(s))
      .slice(0, 6);

    const importanceRaw = importance ? Number.parseFloat(importance[1]) : NaN;
    scenarios.push({
      title: title[1].trim(),
      summary: summary[1].trim(),
      importance: Number.isFinite(importanceRaw) ? Math.min(1, Math.max(0.1, importanceRaw / 10)) : 0.5,
      open_items: openItems,
      atom_ids: [...new Set(atomIds)],
    });
  }
  return scenarios;
}

/**
 * 解析 L3 输出。
 * @param {string} raw - 模型原始输出。
 * @param {number} limit - 最多几行。
 * @returns {string[]} 画像行。
 */
export function parseL3(raw, limit) {
  const body = stripFence(raw);
  if (/^NONE\b/i.test(body.trim())) return [];
  const lines = [];
  for (const line of body.split('\n')) {
    const trimmed = line.trim().replace(/^[-*\d.]+\s*/, '');
    if (!trimmed || trimmed.length < 6) continue;
    if (/^NONE$/i.test(trimmed)) continue;
    lines.push(trimmed);
    if (lines.length >= limit) break;
  }
  return lines;
}

/**
 * 不调模型也能生成一条教训（兜底）。
 *
 * 为什么需要：如果失败提炼依赖 LLM，而失败的原因恰好是「模型端点不可用」，
 * 那这次失败就永远学不到——最该记住的坑反而记不住。所以给一条确定性路径，
 * 用错误码/错误文本拼一条规则出来。质量不如模型，但胜在不依赖外部。
 *
 * @param {{tool: string, error: string, args: string}} failure - 失败信息。
 * @returns {{text: string, trigger: string, aliases: string[]}} 教训。
 */
export function fallbackLesson(failure) {
  const tool = String(failure.tool || 'unknown');
  const error = String(failure.error || '').replace(/\s+/g, ' ').trim();
  // 抽出错误码这类稳定特征（EPERM / ENOENT / 401 / timeout ...）
  const code = (/\b([A-Z]{4,}|\d{3})\b/.exec(error) || [])[1] || '';
  const head = fitText(error, 60, (t) => t.length);
  const advice = code
    ? '用 ' + tool + ' 遇到 ' + code + ' 时先检查前置条件，别直接重试'
    : '用 ' + tool + ' 失败时先看错误信息再决定下一步，别盲目重试';
  return {
    text: fitText(advice + (head ? '（上次错误：' + head + '）' : ''), 90, (t) => t.length),
    trigger: ['tool:' + tool, code].filter(Boolean).join(' '),
    aliases: [],
  };
}

/**
 * 建一个提炼器：所有模型调用都经由它，方便统一计数与失败降级。
 *
 * @param {object} deps - 依赖。
 * @param {object} deps.ctx - Cordis 上下文（用 ctx.llm）。
 * @param {object} deps.cfg - 插件 Config。
 * @param {(source: object | string) => ({provider: string, model: string} | undefined)} deps.resolveTarget - 模型路由解析。
 * @param {(n: number) => void} deps.onCall - 计数回调。
 * @param {object} deps.log - 日志器。
 * @returns {object} 提炼器。
 */
export function createDistiller({ ctx, cfg, resolveTarget, onCall, log }) {
  /**
   * 一次纯文本补全。
   * @param {string} system - 系统提示。
   * @param {string} user - 用户内容。
   * @param {number} maxTokens - 输出上限。
   * @param {object} target - 模型路由。
   * @param {AbortSignal} [signal] - 取消信号。
   * @returns {Promise<string>} 输出文本；空输出按失败抛出。
   */
  async function complete(system, user, maxTokens, target, signal) {
    const assembler = new BlockAssembler();
    const options = {
      provider: target.provider,
      model: target.model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      maxTokens,
      // 提炼要的是稳定复现，不是创造性
      temperature: 0,
    };
    if (signal) options.signal = signal;
    onCall(1);
    for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk);
    const finish = assembler.finish && assembler.finish.kind;
    if (finish === 'aborted' || finish === 'error') {
      const failure = assembler.finish.failure;
      throw new Error('layered-memory: 提炼调用失败（' + (failure && failure.code ? failure.code : finish) + '）');
    }
    const text = assembler
      .blocks()
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim();
    // 空输出是基础设施失败（端点返空 / reasoning 吃掉输出 / 被 maxTokens 截断），
    // 不是「模型判断没东西可记」。两者必须分开，否则会把故障说成结论。
    if (text.length === 0) {
      throw new Error(
        'layered-memory: 模型返回空内容（' +
          target.provider +
          '/' +
          target.model +
          '，finish=' +
          (assembler.finish && assembler.finish.kind) +
          '）',
      );
    }
    return text;
  }

  /** 取可用模型路由，没有就抛。 */
  function needTarget(source) {
    const target = resolveTarget(source);
    if (!target) {
      throw new Error('layered-memory: 没有可用模型（配置 summarizerProvider/summarizerModel，或让会话已有模型路由）');
    }
    return target;
  }

  return {
    /**
     * L1：把若干条对话片段提炼成原子事实。
     * @param {Array<{role: string, text: string, session_id: string, seq: number}>} turns - 对话片段。
     * @param {object} agent - 目标 agent（用于解析模型路由）。
     * @param {AbortSignal} [signal] - 取消信号。
     * @returns {Promise<Array<object>>} 带证据指针的原子草案。
     */
    async atomize(turns, agent, signal) {
      if (turns.length === 0) return [];
      const target = needTarget(agent);
      const body = turns
        // extractMaxChars 是**字符**预算，这里用长度当估算器是有意的
        .map((turn) => '[' + turn.role + '] ' + fitText(turn.text, cfg.extractMaxChars, (t) => t.length))
        .join('\n');
      const raw = await complete(
        L1_SYSTEM.replace('{{MAX}}', String(cfg.atomsPerPass)),
        '对话片段：\n\n' + body,
        cfg.extractMaxTokens,
        target,
        signal,
      );
      const parsed = parseL1(raw, cfg.atomsPerPass);
      // 证据指针：把每条新事实挂到本批最后一次用户发言所在的事件上。
      // 这是「可下钻」的最底层——没有它，上层全是无法核对的断言。
      const anchor = turns[turns.length - 1];
      return parsed.map((item) => ({
        ...item,
        evidence: [
          {
            session_id: anchor.session_id,
            seq: anchor.seq,
            quote: quoteOf(anchor.text, cfg.maxQuoteTokens, estimateTokens),
            at: Date.now(),
          },
        ],
      }));
    },

    /**
     * L2：把一批 L1 原子聚合成场景。
     * @param {Array<object>} atoms - 尚未被组织过的原子。
     * @param {Array<object>} existingScenarios - 已有场景（让模型能复用而不是新建）。
     * @param {object} agent - 目标 agent。
     * @param {AbortSignal} [signal] - 取消信号。
     * @returns {Promise<Array<object>>} 场景草案。
     */
    async organize(atoms, existingScenarios, agent, signal) {
      if (atoms.length === 0) return [];
      const target = needTarget(agent);
      const lines = atoms.map(
        (atom) => atom.id + ' | ' + atom.kind + ' | ' + fitText(atom.text, cfg.maxAtomTokens, estimateTokens),
      );
      const existing = existingScenarios.length
        ? '\n\n已有场景（若新事实属于其中之一，请用完全相同的 TITLE 复用）：\n' +
          existingScenarios.map((s) => '- ' + s.title + '：' + fitText(s.summary, 40, estimateTokens)).join('\n')
        : '';
      const raw = await complete(
        L2_SYSTEM,
        '原子事实（format: id | kind | text）：\n\n' + lines.join('\n') + existing,
        cfg.extractMaxTokens,
        target,
        signal,
      );
      const known = new Set(atoms.map((atom) => atom.id));
      return parseL2(raw, (id) => known.has(id));
    },

    /**
     * L3：把场景摘要提炼成长期画像。
     * @param {Array<object>} scenarios - 场景列表。
     * @param {object} agent - 目标 agent。
     * @param {AbortSignal} [signal] - 取消信号。
     * @returns {Promise<string[]>} 画像行。
     */
    async portray(scenarios, agent, signal) {
      if (scenarios.length === 0) return [];
      const target = needTarget(agent);
      const body = scenarios
        .map((s) => '【' + s.title + '】\n' + fitText(s.summary, cfg.maxScenarioTokens, estimateTokens))
        .join('\n\n');
      const raw = await complete(
        L3_SYSTEM.replace('{{MAX}}', String(cfg.maxPersonaLines)),
        '场景摘要：\n\n' + body,
        cfg.extractMaxTokens,
        target,
        signal,
      );
      return parseL3(raw, cfg.maxPersonaLines);
    },

    /**
     * 从一次失败提炼一条 pitfall。
     *
     * @param {{tool: string, error: string, args: string}} failure - 失败信息。
     * @param {object} agent - 目标 agent（解析模型路由）。
     * @param {AbortSignal} [signal] - 取消信号。
     * @returns {Promise<{text: string, trigger: string, aliases: string[]} | null>} 教训；null 表示不值得记。
     */
    async lessonize(failure, agent, signal) {
      const target = needTarget(agent);
      const body =
        '工具：' + failure.tool + '\n' +
        '错误：' + fitText(failure.error, 200, (t) => t.length) + '\n' +
        '参数摘要：' + fitText(failure.args, 300, (t) => t.length);
      const raw = await complete(LESSON_SYSTEM, body, 260, target, signal);
      const stripped = stripFence(raw).trim();
      if (/^NONE\b/i.test(stripped)) return null;
      const line = stripped.split('\n').find((l) => l.trim().length > 0) || '';
      const parts = line.split('|');
      const text = (parts[0] || '').trim();
      if (text.length < 6) return null;
      const trigger = (parts[1] || '').trim();
      return {
        text,
        // 无论如何都带上工具名：这是最可靠的匹配维度
        trigger: ['tool:' + failure.tool, trigger].filter(Boolean).join(' '),
        aliases: [],
      };
    },

    complete,
    needTarget,
  };
}
