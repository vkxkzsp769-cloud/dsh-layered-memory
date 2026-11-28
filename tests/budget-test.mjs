import { estimateTokens, renderBlock, pack, rank, rankScenarios } from '../lib/inject.js';
import { Config } from '../index.js';

// 构造大量候选，逼出超预算场景
const atoms = [];
for (let i = 0; i < 30; i++) {
  atoms.push({
    id: 'a-' + i, kind: 'fact',
    text: '这是一条用于压测预算的原子事实内容，编号 ' + i + '，故意写得长一点好让它占更多空间',
    importance: 0.8, confidence: 0.9, created_at: Date.now(), last_seen_at: Date.now(),
    aliases: [], atom_ids: [],
  });
}
const scenarios = [];
for (let i = 0; i < 5; i++) {
  scenarios.push({
    id: 's-' + i, title: '压测场景 ' + i,
    summary: '这是一个用于测试注入预算的场景摘要，内容故意写得比较长，好让它在预算里占掉可观的空间，编号 ' + i + '。',
    open_items: [],
    importance: 0.7, created_at: Date.now(), updated_at: Date.now(), last_touched_at: Date.now(),
    atom_ids: ['a-' + (i*2), 'a-' + (i*2+1)], status: 'active',
  });
}

const query = '压测预算 原子事实 场景摘要';

for (const budget of [120, 200, 280, 400]) {
  const cfg = new Config({ maxInjectTokens: budget });
  const atomRanked = rank(atoms, {
    query, now: Date.now(), textOfItem: (a) => a.text,
    weightOfItem: (a) => a.importance * a.confidence, minRelevance: 0,
  });
  const scoreMap = new Map(atomRanked.map(c => [c.item.id, c.rel]));
  const scRanked = rankScenarios(scenarios, scoreMap, { query, now: Date.now(), minRelevance: 0 });

  const scPack = pack(scRanked, {
    budget: Math.floor(budget * 0.55), topK: 2,
    render: (s) => '- [' + s.title + '] ' + s.summary, estimate: estimateTokens,
  });
  const atPack = pack(atomRanked, {
    budget: budget - scPack.tokens, topK: 6,
    render: (a) => '- (' + a.kind + ') ' + a.text, estimate: estimateTokens,
  });

  // 复刻 index.js 里的收缩逻辑
  let items = atPack.items;
  let block = renderBlock({ scenarios: scPack.items, atoms: items });
  while (items.length > 0 && estimateTokens(block) > budget) {
    items = items.slice(0, -1);
    block = renderBlock({ scenarios: scPack.items, atoms: items });
  }
  // 复刻「只剩场景还超 → 放弃注入」这一支
  const final = estimateTokens(block);
  const skipped = final > budget;
  const injected = skipped ? 0 : final;
  const ok = injected <= budget;
  console.log('  预算 ' + String(budget).padStart(4) + ' → ' +
              (skipped ? '跳过注入（块 ' + final + ' 装不下）' : '注入 ' + injected + ' tokens') +
              '  场景 ' + scPack.items.length + ' 原子 ' + items.length + '  ' + (ok ? '✓' : '✗ 超了'));
}

console.log('\n=== 极端：预算小到连一个场景都放不下 ===');
const cfgTiny = new Config({ maxInjectTokens: 60 });
const scRanked = rankScenarios(scenarios, new Map(), { query, now: Date.now(), minRelevance: 0 });
const scPack = pack(scRanked, { budget: 33, topK: 2, render: (s) => '- [' + s.title + '] ' + s.summary, estimate: estimateTokens });
const block = renderBlock({ scenarios: scPack.items, atoms: [] });
console.log('  场景包 ' + scPack.items.length + ' 条, 渲染后 ' + estimateTokens(block) + ' tokens');
console.log('  ' + (estimateTokens(block) === 0 ? '✓ 空块，不会注入' : '  块 ' + estimateTokens(block) + ' tokens'));
