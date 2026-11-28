/**
 * 跨平台行为测试：路径与文件名在两个平台上都得成立。
 *
 * 这里不能真的切到 Windows 跑，所以测的是「代码用的是平台自己的路径规则」：
 * 用 path.join 造一个**当前平台原生**的绝对路径，走一遍导出/导入；
 * 再用相对路径确认被拒。
 */

import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { apply, Config } from '../index.js';

let pass = 0;
let fail = 0;
const check = (label, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + label); }
  else { fail++; console.log('  ✗ ' + label + (detail ? '  → ' + detail : '')); }
};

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

const fakeLlm = {
  stream() {
    const text = 'NONE';
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })();
  },
};

function makeCtx(domain) {
  const handlers = new Map();
  const tools = new Map();
  return {
    _handlers: handlers, _tools: tools,
    logger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
    on(e, h) { if (!handlers.has(e)) handlers.set(e, []); handlers.get(e).push(h); return () => {}; },
    effect(fn) { fn(); return () => {}; },
    get(k) { return k === 'storageDomain' ? { open: async () => domain } : undefined; },
    storageDomain: { open: async () => domain },
    llm: fakeLlm,
    agents: { get: () => undefined },
    timer: { timeout: (fn) => { const h = setTimeout(fn, 0); return () => clearTimeout(h); } },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    systemPrompt: { section: () => () => {} },
    tools: { register(d) { tools.set(d.name, d); return () => {}; } },
  };
}

const fakeAgent = {
  id: 'session-platform',
  options: { provider: 'p', model: 'm' },
  session: { seq: 1, requestHeader: () => undefined },
  ctx: { effect: (fn) => fn(), systemPrompt: { section: () => () => {} } },
};

console.log('平台: ' + process.platform + ' / ' + process.arch);
const tmpDir = path.join(os.tmpdir(), 'lxmem-platform-test-' + process.pid);
await fs.mkdir(tmpDir, { recursive: true });
const nativeAbs = path.join(tmpDir, 'mem.json');

console.log('\n=== 1. 平台原生绝对路径判定 ===');
check('path.isAbsolute(原生绝对路径) 为真', path.isAbsolute(nativeAbs), nativeAbs);
check('相对路径判定为假', !path.isAbsolute('mem.json'));
if (process.platform === 'win32') {
  check('Windows: C:\\... 判为绝对', path.isAbsolute('C:\\Users\\x\\mem.json'));
  check('Windows: \\\\server\\share 判为绝对', path.isAbsolute('\\\\server\\share\\mem.json'));
} else {
  check('POSIX: /x/y 判为绝对', path.isAbsolute('/x/y'));
  check('POSIX: C:\\... 不是绝对（符合平台规则）', !path.isAbsolute('C:\\Users\\x\\mem.json'));
}

console.log('\n=== 2. 用原生绝对路径导出 ===');
const domain = makeDomain();
const ctx = makeCtx(domain);
await apply(ctx, new Config({}));
await ctx._tools.get('memory_write').execute({ text: '这是一条跨平台测试记忆', kind: 'fact' }, { agent: fakeAgent });

const exportTool = ctx._tools.get('memory_export');
const exported = await exportTool.execute({ path: nativeAbs }, { agent: fakeAgent });
check('导出成功', typeof exported.written === 'string' && exported.written.length > 0, JSON.stringify(exported.written));
check('文件确实存在', await fs.stat(nativeAbs).then(() => true).catch(() => false));
check('导出条目数正确', exported.atoms >= 1, String(exported.atoms));
check('返回校验和', /^[0-9a-f]{16}$/.test(exported.checksum), exported.checksum);

console.log('\n=== 3. 相对路径应被拒绝 ===');
let rejected = false;
try {
  await exportTool.execute({ path: 'relative/mem.json' }, { agent: fakeAgent });
} catch (error) {
  rejected = /绝对路径/.test(String(error && error.message));
}
check('导出拒绝相对路径', rejected);

const importTool = ctx._tools.get('memory_import');
let importRejected = false;
try {
  await importTool.execute({ path: 'relative/mem.json' }, { agent: fakeAgent });
} catch (error) {
  importRejected = /绝对路径/.test(String(error && error.message));
}
check('导入拒绝相对路径', importRejected);

console.log('\n=== 4. 用原生绝对路径导入 ===');
const domain2 = makeDomain();
const ctx2 = makeCtx(domain2);
await apply(ctx2, new Config({}));
const imported = await ctx2._tools.get('memory_import').execute({ path: nativeAbs }, { agent: fakeAgent });
check('导入成功', imported.ok === true, imported.reason);
check('导入了原子', imported.atoms_added >= 1, String(imported.atoms_added));

console.log('\n=== 5. 文件名不含平台保留字符 ===');
{
  const atoms = domain.dump().atoms || [];
  const ids = atoms.map((a) => a.id);
  const badChars = /[<>:"/\\|?*\x00-\x1f]/;
  check('记录 id 可安全用作文件名', ids.every((id) => !badChars.test(id)), ids.join(','));
}

await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});

console.log('\n========================================');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
console.log('========================================\n');
process.exit(fail === 0 ? 0 : 1);
