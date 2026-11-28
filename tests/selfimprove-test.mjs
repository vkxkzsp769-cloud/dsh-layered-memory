/**
 * 自我提升测试：从失败中学习。
 *
 * 验证四件事：
 * 1. 工具失败 → 自动生成 pitfall（带触发条件，可机器匹配）
 * 2. 模型不可用时走确定性兜底 —— 最该记住的「端点挂了」不能因为端点挂了而记不住
 * 3. 同类失败合并而不是刷库；单会话有条数上限
 * 4. 记忆工具自己的失败不被记录（否则自我循环）
 */

import { apply, Config } from '../index.js';
import { fallbackLesson } from '../lib/distill.js';
import { memorySpec } from '../lib/store.js';

let pass = 0;
let fail = 0;
function check(label, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + label); }
  else { fail++; console.log('  ✗ ' + label + (detail ? '  → ' + detail : '')); }
}

function makeDomain() {
  const tables = new Map();
  let global = {
    scenario_generation: 0,
    counters: { atoms: 0, scenarios: 0, persona_builds: 0, llm_calls: 0, dropped: 0 },
    last_l1_at: 0, last_l2_at: 0, last_l3_at: 0, created_at: 0,
  };
  return {
    global: { get: () => global, set: async (v) => { global = v; } },
    table(name) {
      if (!tables.has(name)) tables.set(name, new Map());
      const m = tables.get(name);
      return {
        get: (k) => m.get(k), entries: () => m.entries(), keys: () => m.keys(),
        get size() { return m.size; },
        put: async (k, v) => { m.set(k, v); },
        delete: async (k) => m.delete(k),
      };
    },
    close: async () => {},
    dump: () => Object.fromEntries([...tables].map(([k, v]) => [k, [...v.values()]])),
  };
}

/** 假 LLM：lesson 提示返回一条教训；其它返回 NONE。 */
function fakeLlm(mode = 'ok', sink = []) {
  return {
    stream(options) {
      const system = String(options.system || '');
      let text = 'NONE';
      if (system.includes('从一次失败中提炼可复用的教训')) {
        if (mode === 'fail') {
          return (async function* () {
            yield { type: 'finish', reason: { kind: 'error', failure: { message: 'endpoint down', code: 'NO_ADAPTER' } } };
          })();
        }
        text = '写文件前先确认目标目录可写，否则改用应用私有目录|tool:write EPERM';
      }
      sink.push(system.slice(0, 20));
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
}

function makeCtx(domain, llm) {
  const handlers = new Map();
  const tools = new Map();
  return {
    _handlers: handlers,
    _tools: tools,
    logger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
      return () => {};
    },
    effect(factory) { factory(); return () => {}; },
    get(key) { return key === 'storageDomain' ? { open: async () => domain } : undefined; },
    storageDomain: { open: async () => domain },
    llm,
    agents: { get: () => undefined },
    timer: { timeout: (fn) => { const h = setTimeout(fn, 0); return () => clearTimeout(h); } },
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    systemPrompt: { section: () => () => {} },
    tools: { register(d) { tools.set(d.name, d); return () => {}; } },
  };
}

const fakeAgent = {
  id: 'session-fail-1',
  options: { provider: 'test', model: 'test-model' },
  session: { seq: 100, requestHeader: () => undefined },
  ctx: { effect: (fn) => fn(), systemPrompt: { section: () => () => {} } },
};

/** 投递一次工具失败。 */
function fireFailure(ctx, { tool = 'write', message = 'EPERM: operation not permitted', code = 'EPERM', args = { path: '/sdcard/x' } } = {}) {
  const handler = ctx._handlers.get('tools/result')[0];
  handler(
    { name: tool, arguments: args, agent: fakeAgent, callId: 'call-1' },
    { isError: true, error: { message, info: { name: 'Error', code } } },
  );
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 测试

console.log('=== 1. domain 升到 v3 且兼容旧版 ===');
check('version 为 3', memorySpec.version === 3, String(memorySpec.version));
check('兼容 v1/v2', memorySpec.compatibleVersions.includes(1) && memorySpec.compatibleVersions.includes(2),
  JSON.stringify(memorySpec.compatibleVersions));

console.log('\n=== 2. 工具失败 → 自动生成 pitfall ===');
{
  const domain = makeDomain();
  const ctx = makeCtx(domain, fakeLlm('ok'));
  await apply(ctx, new Config({}));
  check('注册了 tools/result 监听', (ctx._handlers.get('tools/result') || []).length === 1);

  fireFailure(ctx);
  await wait(60);

  const atoms = (domain.dump().atoms || []).filter((a) => a.kind === 'pitfall');
  check('生成了 1 条 pitfall', atoms.length === 1, '实际 ' + atoms.length);
  if (atoms.length > 0) {
    const p = atoms[0];
    check('教训写成可执行动作', p.text.includes('先确认') || p.text.includes('改用'), p.text);
    check('带触发条件 tool:write', p.trigger.includes('tool:write'), p.trigger);
    check('重要度更高（默认 0.85）', p.importance >= 0.8, String(p.importance));
    check('带证据指针', p.evidence.length > 0 && p.evidence[0].session_id === 'session-fail-1');
  }
}

console.log('\n=== 3. 模型不可用 → 确定性兜底仍然记住 ===');
{
  const domain = makeDomain();
  const ctx = makeCtx(domain, fakeLlm('fail'));
  await apply(ctx, new Config({}));
  fireFailure(ctx, { tool: 'bash', message: 'connect ETIMEDOUT', code: 'ETIMEDOUT' });
  await wait(60);

  const atoms = (domain.dump().atoms || []).filter((a) => a.kind === 'pitfall');
  check('模型挂了也生成了 pitfall', atoms.length === 1, '实际 ' + atoms.length);
  if (atoms.length > 0) {
    check('兜底内容含工具名', atoms[0].text.includes('bash'), atoms[0].text);
    check('兜底触发条件含工具', atoms[0].trigger.includes('tool:bash'), atoms[0].trigger);
  }
}

console.log('\n=== 4. fallbackLesson 纯函数行为 ===');
{
  const l1 = fallbackLesson({ tool: 'write', error: 'EPERM: operation not permitted', args: '' });
  check('抽出错误码到 trigger', l1.trigger.includes('EPERM'), l1.trigger);
  check('文本非空且是建议', l1.text.length > 8, l1.text);

  const l2 = fallbackLesson({ tool: 'bash', error: 'something odd happened', args: '' });
  check('无错误码也能给建议', l2.text.includes('bash'), l2.text);
  check('无错误码时 trigger 只有工具', l2.trigger === 'tool:bash', l2.trigger);
}

console.log('\n=== 5. 同类失败合并，不刷库 ===');
{
  const domain = makeDomain();
  const ctx = makeCtx(domain, fakeLlm('ok'));
  await apply(ctx, new Config({}));
  // 同一会话连续两次同类失败（隔开防抖窗口）
  fireFailure(ctx);
  await wait(60);
  fireFailure(ctx);
  await wait(60);

  const atoms = (domain.dump().atoms || []).filter((a) => a.kind === 'pitfall');
  check('同类失败合并成 1 条', atoms.length === 1, '实际 ' + atoms.length);
  if (atoms.length > 0) check('hits 累加', atoms[0].hits >= 1, String(atoms[0].hits));
}

console.log('\n=== 6. 单会话教训条数有上限 ===');
{
  const domain = makeDomain();
  const ctx = makeCtx(domain, fakeLlm('ok'));
  await apply(ctx, new Config({ failurePerSessionCap: 2 }));

  // 用不同错误码制造「不同教训」
  const codes = ['EPERM', 'ENOENT', 'ETIMEDOUT', 'ECONNREFUSED'];
  for (const code of codes) {
    fireFailure(ctx, { message: code + ': boom', code });
    await wait(40);
  }
  const atoms = (domain.dump().atoms || []).filter((a) => a.kind === 'pitfall');
  check('不超过上限 2 条', atoms.length <= 2, '实际 ' + atoms.length);
}

console.log('\n=== 7. 记忆工具自己的失败不记录 ===');
{
  const domain = makeDomain();
  const ctx = makeCtx(domain, fakeLlm('ok'));
  await apply(ctx, new Config({}));
  fireFailure(ctx, { tool: 'memory_write', message: 'boom', code: 'X' });
  fireFailure(ctx, { tool: 'memory_search', message: 'boom', code: 'X' });
  await wait(60);
  const atoms = (domain.dump().atoms || []).filter((a) => a.kind === 'pitfall');
  check('自工具失败不入库（防自我循环）', atoms.length === 0, '实际 ' + atoms.length);
}

console.log('\n=== 8. 成功调用不产生教训 ===');
{
  const domain = makeDomain();
  const ctx = makeCtx(domain, fakeLlm('ok'));
  await apply(ctx, new Config({}));
  const handler = ctx._handlers.get('tools/result')[0];
  handler({ name: 'write', arguments: {}, agent: fakeAgent }, { isError: false, value: 1 });
  await wait(40);
  const atoms = (domain.dump().atoms || []).filter((a) => a.kind === 'pitfall');
  check('成功不记录', atoms.length === 0);
}

console.log('\n=== 9. 关闭开关后不捕获 ===');
{
  const domain = makeDomain();
  const ctx = makeCtx(domain, fakeLlm('ok'));
  await apply(ctx, new Config({ captureFailures: false }));
  fireFailure(ctx);
  await wait(60);
  const atoms = (domain.dump().atoms || []).filter((a) => a.kind === 'pitfall');
  check('captureFailures=false 时不入库', atoms.length === 0);
}

console.log('\n========================================');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
console.log('========================================\n');
process.exit(fail === 0 ? 0 : 1);
