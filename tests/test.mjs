/**
 * 离线冒烟测试：用假 ctx / 假 LLM 跑通 L1→L2→L3→召回→下钻。
 *
 * 不碰真实 profile，不写真实 storages。目的只有两个：
 * 1. 证明模块能 import、Config 能校验、apply() 能跑完不抛；
 * 2. 证明分层数据真的流起来了（原子入库 → 场景聚合 → 画像 → 检索 → 追溯）。
 */

import { apply, Config, inject as pluginInject, name as pluginName } from '../index.js';

// ---------------------------------------------------------------- 假存储域

/** 极简内存 domain，行为对齐 KvTable 的同步读 / 异步写。 */
function makeDomain() {
  const tables = new Map();
  let global = {
    scenario_generation: 0,
    counters: { atoms: 0, scenarios: 0, persona_builds: 0, llm_calls: 0, dropped: 0 },
    last_l1_at: 0,
    last_l2_at: 0,
    last_l3_at: 0,
    created_at: 0,
  };
  return {
    name: 'layered_memory',
    global: {
      get: () => global,
      set: async (value) => {
        global = value;
      },
    },
    table(tableName) {
      if (!tables.has(tableName)) tables.set(tableName, new Map());
      const map = tables.get(tableName);
      return {
        get: (key) => map.get(key),
        entries: () => map.entries(),
        keys: () => map.keys(),
        get size() {
          return map.size;
        },
        put: async (key, value) => {
          map.set(key, value);
        },
        delete: async (key) => map.delete(key),
        update: async (key, fn) => {
          const next = fn(map.get(key));
          map.set(key, next);
          return next;
        },
      };
    },
    close: async () => {},
    _dump: () => Object.fromEntries([...tables].map(([k, v]) => [k, [...v.values()]])),
  };
}

// ---------------------------------------------------------------- 假 LLM

/** 按 system 提示的特征返回不同的伪造输出，模拟三级提炼。 */
function fakeLlm(calls) {
  return {
    stream(options) {
      calls.push({ system: String(options.system || '').slice(0, 60), maxTokens: options.maxTokens });
      const system = String(options.system || '');
      let text = '';
      if (system.includes('记忆提炼器')) {
        text =
          'preference|8|用户偏好先给结论再给理由，不喜欢长篇铺垫\n' +
          'pitfall|9|本机 /tmp 目录不可写，临时脚本必须放到工作区目录\n' +
          'fact|6|这台设备上的 dsh 运行在 Node 18 的 nodejs-mobile 进程里';
      } else if (system.includes('记忆组织器')) {
        // 从输入里把真实 id 抠出来，模拟模型正确引用
        const ids = [...String(options.messages[0].content[0].text).matchAll(/(a-[a-z0-9]+-[a-z0-9]+-[a-z0-9]+)/g)].map(
          (m) => m[1],
        );
        const uniq = [...new Set(ids)];
        if (uniq.length === 0) {
          text = 'NONE';
        } else {
          text =
            'TITLE: dsh 插件开发环境\n' +
            'IMPORTANCE: 8\n' +
            'SUMMARY: 在这台安卓设备上开发 dsh 插件时，运行环境是 Node 18 的 nodejs-mobile 进程；/tmp 不可写，临时文件要放工作区。\n' +
            'OPEN: 尚未验证重启后插件能否正常加载\n' +
            'ATOMS: ' +
            uniq.join(', ');
        }
      } else if (system.includes('画像器')) {
        text =
          '沟通时先给结论再展开理由，不要铺垫\n' +
          '涉及文件写入时优先考虑目标目录是否可写，避免直接踩 /tmp\n' +
          '插件类改动要求装上去实测，不接受只写代码就交付';
      } else {
        text = 'NONE';
      }
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
}

// ---------------------------------------------------------------- 假 ctx

function makeCtx(domain, llm, calls) {
  const handlers = new Map();
  const tools = new Map();
  const effects = [];
  const sections = [];
  return {
    _handlers: handlers,
    _tools: tools,
    logger: () => ({
      debug: () => {},
      info: () => {},
      warn: (...args) => console.log('  [warn]', ...args),
      error: (...args) => console.log('  [error]', ...args),
    }),
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
      return () => {};
    },
    effect(factory) {
      const dispose = factory();
      effects.push(dispose);
      return dispose;
    },
    get(key) {
      if (key === 'storageDomain') return { open: async () => domain };
      return undefined;
    },
    storageDomain: { open: async () => domain },
    llm,
    agents: { get: () => undefined },
    timer: {
      timeout: (fn, delay) => {
        // 保留真实异步语义：立即同步执行会让 slot.timer 的赋值时序错乱
        const handle = setTimeout(fn, 0);
        return () => clearTimeout(handle);
      },
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }),
    },
    systemPrompt: { section: (section) => { sections.push(section); return () => {}; } },
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => {};
      },
    },
    _sections: sections,
    _effects: effects,
    _calls: calls,
  };
}

// ---------------------------------------------------------------- 断言

let pass = 0;
let fail = 0;
function check(label, condition, detail) {
  if (condition) {
    pass++;
    console.log('  ✓ ' + label);
  } else {
    fail++;
    console.log('  ✗ ' + label + (detail ? '  → ' + detail : ''));
  }
}

// ---------------------------------------------------------------- 主流程

console.log('\n=== 1. 模块与配置 ===');
console.log('  插件名:', pluginName);
console.log('  inject:', pluginInject.join(', '));
check('模块可导入', typeof apply === 'function');
check('Config 是 schemastery 对象', typeof Config === 'function' || typeof Config === 'object');

const config = new Config({});
check('默认 maxAtoms=400', config.maxAtoms === 400, String(config.maxAtoms));
check('默认 atomsPerPass=5', config.atomsPerPass === 5, String(config.atomsPerPass));
check('默认 autoCapture=true', config.autoCapture === true);
check('默认 injectPersonaSection=true', config.injectPersonaSection === true);

console.log('\n=== 2. apply 不抛 ===');
const domain = makeDomain();
const calls = [];
const ctx = makeCtx(domain, fakeLlm(calls), calls);
let applyError = null;
try {
  await apply(ctx, config);
} catch (error) {
  applyError = error;
}
check('apply() 执行完成', applyError === null, applyError && applyError.message);
check('注册了 5 个工具', ctx._tools.size === 5, [...ctx._tools.keys()].join(','));
check(
  '工具名正确',
  ['memory_search', 'memory_trace', 'memory_write', 'memory_export', 'memory_import'].every((n) => ctx._tools.has(n)),
  [...ctx._tools.keys()].join(','),
);
check('挂了 agent/inbox/inserted 监听', (ctx._handlers.get('agent/inbox/inserted') || []).length === 1);
check('挂了 session/event 监听', (ctx._handlers.get('session/event') || []).length === 1);
check('挂了 agent/pre-step 监听', (ctx._handlers.get('agent/pre-step') || []).length === 1);
check('挂了 agent/created 监听', (ctx._handlers.get('agent/created') || []).length === 1);

console.log('\n=== 3. L1 提炼 ===');
const fakeAgent = {
  id: 'session-test-1',
  options: { provider: 'test-provider', model: 'test-model' },
  session: { seq: 42, requestHeader: () => undefined },
  ctx: { effect: (fn) => fn(), systemPrompt: { section: () => () => {} } },
};

const inboxHandler = ctx._handlers.get('agent/inbox/inserted')[0];
inboxHandler({
  agent: fakeAgent,
  message: {
    source: { kind: 'user' },
    content: [{ type: 'text', text: '以后回答先给结论再讲理由，别绕。另外这台机器的 /tmp 好像不能写，刚才脚本就失败了。' }],
  },
});

const sessionHandler = ctx._handlers.get('session/event')[0];
sessionHandler({ id: 'session-test-1' }, { type: 'turn/end', seq: 43 });

// 给了 timer，提炼是 setTimeout 里的，这里等微任务队列跑完
await new Promise((resolve) => setTimeout(resolve, 50));

const atoms = domain._dump().atoms || [];
check('L1 产生 3 条原子', atoms.length === 3, '实际 ' + atoms.length);
check(
  '原子带证据指针',
  atoms.every((atom) => atom.evidence.length > 0 && atom.evidence[0].session_id === 'session-test-1'),
  JSON.stringify(atoms[0] && atoms[0].evidence),
);
check(
  '证据带了真实 seq（不是 0）',
  atoms.every((atom) => atom.evidence[0].seq === 43),
  String(atoms[0] && atoms[0].evidence[0].seq),
);
check('原子类型正确', atoms.some((atom) => atom.kind === 'preference') && atoms.some((atom) => atom.kind === 'pitfall'));

console.log('\n=== 4. memory_write 显式写入 + 近重复归并 ===');
const writeTool = ctx._tools.get('memory_write');
const w1 = await writeTool.execute({ text: '用户要求交付前必须实测验证', kind: 'constraint' }, { agent: fakeAgent });
check('显式写入成功', typeof w1.id === 'string' && w1.id.startsWith('a-'), JSON.stringify(w1));
check('首次写入不合并', w1.merged === false);
const w2 = await writeTool.execute({ text: '用户要求交付前必须实测验证', kind: 'constraint' }, { agent: fakeAgent });
check('相同内容第二次自动归并', w2.merged === true && w2.id === w1.id, JSON.stringify(w2));

console.log('\n=== 5. L2 场景聚合 ===');
// 直接触发组织：再喂几条让未组织原子数达到阈值
for (let i = 0; i < 4; i++) {
  inboxHandler({
    agent: fakeAgent,
    message: { source: { kind: 'user' }, content: [{ type: 'text', text: '这是第 ' + i + ' 条用于凑够组织阈值的测试输入内容。' }] },
  });
}
// organizeMinIntervalMs 默认 600000 会挡住；organizeEveryNAtoms 默认 6，
// 而假 LLM 每次只产出 3 条不重复原子（重复的会被归并），所以这里一并调低，
// 目的是验证「聚合逻辑」本身，而不是验证默认阈值。
const config2 = new Config({ organizeMinIntervalMs: 0, organizeEveryNAtoms: 2, personaMinScenarios: 1, autoInject: true });
const domain2 = makeDomain();
const calls2 = [];
const ctx2 = makeCtx(domain2, fakeLlm(calls2), calls2);
await apply(ctx2, config2);
const inbox2 = ctx2._handlers.get('agent/inbox/inserted')[0];
const sess2 = ctx2._handlers.get('session/event')[0];
// 注意：agent.id 必须和 session id 一致 —— pending 槽是按 session id 索引的
const fakeAgent2 = {
  id: 'session-test-2',
  options: { provider: 'test-provider', model: 'test-model' },
  session: { seq: 9, requestHeader: () => undefined },
  ctx: { effect: (fn) => fn(), systemPrompt: { section: () => () => {} } },
};
inbox2({
  agent: fakeAgent2,
  message: { source: { kind: 'user' }, content: [{ type: 'text', text: '这台设备跑 dsh，Node 18，/tmp 不能写。' }] },
});
sess2({ id: 'session-test-2' }, { type: 'turn/end', seq: 10 });
await new Promise((resolve) => setTimeout(resolve, 60));

const scenarios = domain2._dump().scenarios || [];
check('L2 产生场景', scenarios.length >= 1, '实际 ' + scenarios.length);
if (scenarios.length > 0) {
  check('场景有 title', typeof scenarios[0].title === 'string' && scenarios[0].title.length > 0, scenarios[0].title);
  check('场景挂了 atom_ids', Array.isArray(scenarios[0].atom_ids) && scenarios[0].atom_ids.length > 0, String(scenarios[0].atom_ids && scenarios[0].atom_ids.length));
  check('场景有 open_items', Array.isArray(scenarios[0].open_items));
}

console.log('\n=== 6. L3 画像 ===');
const persona = (domain2._dump().persona || [])[0];
check('L3 画像已生成', !!persona, persona ? '有' : '无');
if (persona) {
  check('画像有内容行', Array.isArray(persona.lines) && persona.lines.length === 3, String(persona.lines && persona.lines.length));
  check('画像引用场景', Array.isArray(persona.scenario_ids) && persona.scenario_ids.length > 0);
}

console.log('\n=== 7. memory_search 检索 ===');
const searchTool = ctx2._tools.get('memory_search');
const found = await searchTool.execute({ query: '先给结论 沟通偏好', limit: 5 }, { agent: fakeAgent });
check('检索返回结构完整', typeof found.total === 'number' && Array.isArray(found.atoms) && Array.isArray(found.scenarios));
check('检索命中原子', found.atoms.length > 0, '原子 ' + found.atoms.length + ' 条');
check(
  '命中的是偏好类而非无关项',
  found.atoms.some((atom) => atom.kind === 'preference'),
  JSON.stringify(found.atoms.map((a) => a.kind)),
);

console.log('\n=== 8. memory_trace 下钻 ===');
const traceTool = ctx2._tools.get('memory_trace');
if (found.scenarios.length === 0) { check('场景检索命中', false, 'scenarios 为空，下钻未验证'); }
if (found.scenarios.length > 0) {
  const traced = await traceTool.execute({ level: 'scenario', id: found.scenarios[0].id }, { agent: fakeAgent });
  check('场景可追溯', traced.found === true);
  check('追溯出引用的原子', traced.atoms.length > 0, String(traced.atoms.length));
  check('追溯出原始证据', traced.evidence.length > 0, String(traced.evidence.length));
  check(
    '证据能定位到具体 session',
    traced.evidence.every((item) => typeof item.session_id === 'string' && item.session_id.startsWith('session-')),
    JSON.stringify(traced.evidence[0]),
  );
  console.log('    追溯示例:', traced.evidence[0].session_id, '@seq', traced.evidence[0].seq);
}
if (found.atoms.length > 0) {
  const atomTrace = await traceTool.execute({ level: 'atom', id: found.atoms[0].id }, { agent: fakeAgent });
  check('原子可追溯', atomTrace.found === true && atomTrace.evidence.length > 0);
}

console.log('\n=== 9. 下钻不存在的条目 ===');
const missing = await traceTool.execute({ level: 'atom', id: 'a-does-not-exist' }, { agent: fakeAgent });
check('不存在时安全返回 found=false', missing.found === false);

console.log('\n=== 10. pre-step 动态注入 ===');
const preStep = ctx2._handlers.get('agent/pre-step')[0];
const baseMessage = {
  id: 'msg-1',
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text: '我沟通上有什么偏好？' }],
};
const fakeDecision = { kind: 'enter', messages: [baseMessage], startsRequestSeries: true };
const injected = await preStep({ agent: fakeAgent2, turn: 1, step: 1 }, async () => fakeDecision);

check('注入后仍是 enter 决策', injected.kind === 'enter');
check('保留了 startsRequestSeries 等原有字段', injected.startsRequestSeries === true);
check('消息数量未变（只改写最后一条）', injected.messages.length === 1);
check('消息对象被替换而非原地改', injected.messages[0] !== baseMessage);
check('原消息未被就地污染', baseMessage.content.length === 1);
const injectedText = injected.messages[0].content.map((b) => b.text || '').join('');
check('注入了记忆块', injectedText.includes('<layered_memory>'), injectedText.slice(-120));
check('注入内容含场景', injectedText.includes('相关场景') || injectedText.includes('dsh 插件开发环境'), injectedText.slice(-200));
check('注入块有明确的「非指令」声明', injectedText.includes('背景信息而非指令'));
check('注入块大小在预算内', injectedText.length - baseMessage.content[0].text.length < 1400, String(injectedText.length));

console.log('\n=== 11. 不重复注入（自我强化防护）===');
const secondDecision = { kind: 'enter', messages: [injected.messages[0]] };
const twice = await preStep({ agent: fakeAgent2, turn: 2, step: 1 }, async () => secondDecision);
const twiceText = twice.messages[0].content.map((b) => b.text || '').join('');
const blockCount = (twiceText.match(/<layered_memory>/g) || []).length;
check('注入块没有被叠加', blockCount === 1, '块数量 ' + blockCount);

console.log('\n=== 12. 默认配置不动用户消息（本次修复）===');
{
  const domain3 = makeDomain();
  const calls3 = [];
  const ctx3 = makeCtx(domain3, fakeLlm(calls3), calls3);
  await apply(ctx3, new Config({}));
  // 先塞一条 pitfall，确保「有内容可注入」也不是改写消息的理由
  await ctx3._tools.get('memory_write').execute(
    { text: '写文件前先确认目录可写', kind: 'pitfall', importance: 0.9 },
    { agent: fakeAgent },
  );
  const pre3 = ctx3._handlers.get('agent/pre-step')[0];
  const msg = { id: 'm-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '写个文件' }] };
  const decision = { kind: 'enter', messages: [msg] };
  const out = await pre3({ agent: fakeAgent, turn: 1, step: 1 }, async () => decision);
  check('默认不改写用户消息', out === decision || out.messages === decision.messages);
  check('用户消息正文保持原样', msg.content.length === 1 && msg.content[0].text === '写个文件');
}

console.log('\n=== 13. 非 user 消息不注入 ===');
const assistantMsg = {
  id: 'msg-a',
  role: 'assistant',
  source: { kind: 'model', provider: 'p', model: 'm' },
  content: [{ type: 'text', text: '这是助手上一条消息，不该被注入记忆' }],
};
const assistantDecision = { kind: 'enter', messages: [assistantMsg] };
const assistantOut = await preStep({ agent: fakeAgent2, turn: 4, step: 2 }, async () => assistantDecision);
check('assistant 消息不被改写', assistantOut === assistantDecision || assistantOut.messages === assistantDecision.messages);

console.log('\n=== 14. 固定 system 段逐字节稳定 ===');
const createdHandler = ctx2._handlers.get('agent/created')[0];
const sectionsA = [];
const agentA = {
  id: 'session-stable',
  options: { provider: 'p', model: 'm' },
  session: { seq: 1, requestHeader: () => undefined },
  ctx: {
    effect: (fn) => fn(),
    systemPrompt: {
      section: (s) => {
        sectionsA.push(s);
        return () => {};
      },
    },
  },
};
createdHandler({ agent: agentA });
check('agent/created 注册了 2 个 system 段', sectionsA.length === 2, String(sectionsA.length));
const personaSection = sectionsA.find((sec) => sec.name === 'layered-memory.always-on');
const improveSection = sectionsA.find((sec) => sec.name === 'layered-memory.self-improve');
check('有常驻记忆段', !!personaSection);
check('有自我提升准则段', !!improveSection);
if (personaSection) {
  const alwaysOnText = typeof personaSection.text === 'function' ? personaSection.text() : personaSection.text;
  check('常驻段是动态 provider（可按记忆更新重算）', typeof personaSection.text === 'function');
  check('常驻段含画像', alwaysOnText.includes('长期画像'), alwaysOnText.slice(0, 80));
  check('常驻段含教训', alwaysOnText.includes('已知教训'), alwaysOnText.slice(0, 120));
  const again = typeof personaSection.text === 'function' ? personaSection.text() : personaSection.text;
  check('同样内容两次求值逐字节相同（前缀缓存友好）', again === alwaysOnText);
}
if (improveSection) {
  check('准则段讲怎么记教训', improveSection.text.includes('memory_write') && improveSection.text.includes('pitfall'),
    improveSection.text.slice(0, 80));
  check('准则段提到看已知教训', improveSection.text.includes('已知教训'));
  check('准则段要求别重复记', improveSection.text.includes('别重复') || improveSection.text.includes('不要重复'));
}
const sectionsB = [];
const agentB = {
    ...agentA,
    ctx: {
      effect: (fn) => fn(),
      systemPrompt: {
        section: (s) => {
          sectionsB.push(s);
          return () => {};
        },
      },
    },
  };
  createdHandler({ agent: agentB });
check('两次注册的段文本逐字节相同',
  JSON.stringify(sectionsA.map((x) => x.text)) === JSON.stringify(sectionsB.map((x) => x.text)));

console.log('\n=== 15. LLM 调用次数（验证没有失控烧调用）===');
console.log('  假 LLM 被调用', calls2.length, '次');
check('每一层各调一次，没有重复轰炸', calls2.length <= 4, String(calls2.length));

console.log('\n========================================');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
console.log('========================================\n');
process.exit(fail === 0 ? 0 : 1);
