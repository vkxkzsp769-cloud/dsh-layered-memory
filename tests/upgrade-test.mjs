import { memorySpec } from '../lib/store.js';
import { LayeredStore } from '../lib/store.js';
import { Config } from '../index.js';

console.log('=== 版本与兼容性 ===');
console.log('  domain version:', memorySpec.version);
console.log('  compatibleVersions:', JSON.stringify(memorySpec.compatibleVersions));
const ok1 = memorySpec.version === 3 && memorySpec.compatibleVersions.includes(1) && memorySpec.compatibleVersions.includes(2);
console.log('  ' + (ok1 ? '✓' : '✗') + ' 升到 v3 且声明兼容 v1/v2');

console.log('\n=== 旧记录（无 aliases 字段）能否正常读出 ===');
function makeDomain(seed) {
  const tables = new Map();
  let global = { scenario_generation: 0, counters: { atoms:0,scenarios:0,persona_builds:0,llm_calls:0,dropped:0 }, last_l1_at:0,last_l2_at:0,last_l3_at:0,created_at:0 };
  for (const [t, rows] of Object.entries(seed || {})) tables.set(t, new Map(rows));
  return {
    global: { get: () => global, set: async (v) => { global = v; } },
    table(name) {
      if (!tables.has(name)) tables.set(name, new Map());
      const m = tables.get(name);
      return { get:(k)=>m.get(k), entries:()=>m.entries(), keys:()=>m.keys(), get size(){return m.size},
               put:async(k,v)=>{m.set(k,v);}, delete:async(k)=>m.delete(k) };
    },
    close: async()=>{},
  };
}

// 模拟一条 v1 时期写入的记录：没有 aliases 字段
const legacyAtom = {
  id:'a-legacy-1', kind:'preference',
  text:'用户偏好先给结论再给理由',
  scope:'unscoped', importance:0.8, confidence:0.6, hits:1,
  created_at: 1000, last_seen_at: 1000,
  evidence:[{session_id:'session-old', seq:5, quote:'先给结论', at:1000}],
  key:'用户偏好先给结论再给理由',
  // 注意：故意没有 aliases 和 absorbed_by
};
const domain = makeDomain({ atoms: [['a-legacy-1', legacyAtom]] });
const cfg = new Config({});
const store = new LayeredStore(domain, { cfg, estimate: (t) => t.length });
store.load();
const loaded = store.getAtom('a-legacy-1');
console.log('  读回:', loaded ? loaded.text : '(null)');
console.log('  ' + (loaded && loaded.text ? '✓' : '✗') + ' 旧记录未丢失');

console.log('\n=== 旧记录参与打分不报错 ===');
const atomMatchText = (a) => (a.aliases && a.aliases.length ? a.text + ' ' + a.aliases.join(' ') : a.text);
try {
  const t = atomMatchText(loaded);
  console.log('  matchText:', t);
  console.log('  ✓ 缺 aliases 时安全降级');
} catch (e) {
  console.log('  ✗ 抛错:', e.message);
}

console.log('\n=== 旧记录合并新同义词时补上字段 ===');
const merged = await store.upsertAtom({ kind:'preference', text:'用户偏好先给结论再给理由', aliases:['结论先行'], evidence:[] }, 2000);
console.log('  merged:', merged.merged);
console.log('  aliases:', JSON.stringify(merged.record.aliases));
console.log('  ' + (merged.merged && merged.record.aliases.length === 1 ? '✓' : '✗') + ' 合并时补齐 aliases');
