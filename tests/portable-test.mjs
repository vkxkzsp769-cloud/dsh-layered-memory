/**
 * 可移植记忆测试：导出 → 导入 → 合并 的完整链路。
 *
 * 重点验证四件事：
 * 1. 往返无损：导出的东西导入回来，内容一字不差。
 * 2. 合并策略：同 id 保留更完整的那份，不用烂数据覆盖好数据。
 * 3. 损坏拒收：校验和被改/JSON 坏了要拒绝，不能读进来一半。
 * 4. 外来证据：session 来自别的设备，必须标出来源，不能假装本机能查。
 */

import {
  buildPackage,
  validatePackage,
  mergePackage,
  checksum,
  stableStringify,
  completeness,
  deviceId,
  PORTABLE_FORMAT,
  PORTABLE_VERSION,
} from '../lib/portable.js';

let pass = 0;
let fail = 0;
function check(label, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + label); }
  else { fail++; console.log('  ✗ ' + label + (detail ? '  → ' + detail : '')); }
}

// ---------------------------------------------------------------- 夹具

const atomA = {
  id: 'a-1', kind: 'preference', text: '用户偏好先给结论再给理由',
  scope: 'unscoped', importance: 0.8, confidence: 0.6, hits: 1,
  created_at: 1000, last_seen_at: 1000,
  evidence: [{ session_id: 'sess-A', seq: 10, quote: '先给结论', at: 1000, origin: '' }],
  key: 'k1', aliases: ['结论先行'], absorbed_by: '',
};
const atomB = {
  id: 'a-2', kind: 'pitfall', text: '本机 /tmp 不可写',
  scope: 'unscoped', importance: 0.9, confidence: 0.6, hits: 1,
  created_at: 2000, last_seen_at: 2000,
  evidence: [{ session_id: 'sess-A', seq: 20, quote: '/tmp 不能写', at: 2000, origin: '' }],
  key: 'k2', aliases: [], absorbed_by: '',
};
const scenarioA = {
  id: 's-1', title: 'dsh 插件开发', summary: '在这台安卓设备上开发 dsh 插件。',
  status: 'active', atom_ids: ['a-1', 'a-2'], open_items: ['还没验证重启'],
  importance: 0.8, created_at: 1000, updated_at: 3000, last_touched_at: 3000,
};
const personaA = {
  id: 'persona', lines: ['先给结论再展开'], scenario_ids: ['s-1'],
  updated_at: 3000, built_from_scenarios: 1,
};

console.log('=== 1. 稳定序列化与校验和 ===');
const x = { b: 1, a: [2, { d: 4, c: 3 }] };
const y = { a: [2, { c: 3, d: 4 }], b: 1 };
check('键顺序不同，稳定序列化结果相同', stableStringify(x) === stableStringify(y), stableStringify(x));
check('校验和只取决于内容', checksum(stableStringify(x)) === checksum(stableStringify(y)));
check('内容不同则校验和不同', checksum(stableStringify(x)) !== checksum(stableStringify({ a: 1 })));

console.log('\n=== 2. 导出包结构 ===');
const pkg = buildPackage({ atoms: [atomA, atomB], scenarios: [scenarioA], persona: personaA, device: 'dev-AAAA' });
check('format 正确', pkg.format === PORTABLE_FORMAT);
check('version 正确', pkg.version === PORTABLE_VERSION);
check('带导出时间', typeof pkg.exported_at === 'number');
check('带设备标识', pkg.device === 'dev-AAAA');
check('counts 正确', pkg.counts.atoms === 2 && pkg.counts.scenarios === 1 && pkg.counts.persona === 1, JSON.stringify(pkg.counts));
check('带校验和', typeof pkg.checksum === 'string' && pkg.checksum.length === 16);
check('atoms 按 id 排序（导出字节稳定）', pkg.data.atoms[0].id === 'a-1' && pkg.data.atoms[1].id === 'a-2');

console.log('\n=== 3. 同样内容导两次，校验和一致（可用来判重）===');
const pkg2 = buildPackage({ atoms: [atomB, atomA], scenarios: [scenarioA], persona: personaA, device: 'dev-BBBB' });
check('输入顺序不同，校验和相同', pkg.checksum === pkg2.checksum, pkg.checksum + ' vs ' + pkg2.checksum);
check('设备不同不影响校验和', pkg.checksum === pkg2.checksum);

console.log('\n=== 4. 校验：合格包通过 ===');
const v1 = validatePackage(JSON.parse(JSON.stringify(pkg)));
check('往返后仍通过校验', v1.ok === true, v1.reason);

console.log('\n=== 5. 校验：坏包被拒绝 ===');
const tampered = JSON.parse(JSON.stringify(pkg));
tampered.data.atoms[0].text = '偷偷改成别的内容';
const v2 = validatePackage(tampered);
check('内容被改 → 拒绝', v2.ok === false && v2.reason.includes('校验和'), v2.reason);

const v3 = validatePackage({ ...pkg, version: 99 });
check('版本不兼容 → 拒绝', v3.ok === false && v3.reason.includes('版本'), v3.reason);

const v4 = validatePackage({ ...pkg, format: 'something-else' });
check('格式不对 → 拒绝', v4.ok === false && v4.reason.includes('格式'), v4.reason);

check('null → 拒绝', validatePackage(null).ok === false);
check('空对象 → 拒绝', validatePackage({}).ok === false);
check('data 缺失 → 拒绝', validatePackage({ format: PORTABLE_FORMAT, version: PORTABLE_VERSION }).ok === false);

console.log('\n=== 6. completeness：谁更完整 ===');
const rich = { ...atomA, hits: 3, evidence: [1,2,3].map(i => ({ session_id: 's', seq: i, quote: '', at: i })) };
const poor = { ...atomA, hits: 1, evidence: [{ session_id: 's', seq: 1, quote: '', at: 1 }] };
check('证据多 + hits 多 的更完整', completeness(rich, poor) > 0);
check('反向比较为负', completeness(poor, rich) < 0);

const newerButPoor = { ...poor, last_seen_at: 999999 };
check('时间更新但证据少 → 仍判信息少的那方弱', completeness(rich, newerButPoor) > 0,
  '这是有意的：按时间取会丢证据');

console.log('\n=== 7. 合并：本地为空，全量接收 ===');
const m1 = mergePackage({ atoms: [], scenarios: [], persona: null }, pkg, 'dev-AAAA');
check('L1 全部新增', m1.report.atoms.added === 2, JSON.stringify(m1.report.atoms));
check('L2 全部新增', m1.report.scenarios.added === 1);
check('L3 采纳', m1.report.persona === 'adopted');
check('合并后原子数正确', m1.atoms.length === 2);
check('证据被打上来源设备', m1.atoms[0].evidence[0].origin === 'dev-AAAA', JSON.stringify(m1.atoms[0].evidence[0]));

console.log('\n=== 8. 合并：本地更完整 → 保留本地 ===');
const localRich = [{ ...atomA, hits: 5, evidence: [1,2,3,4].map(i => ({ session_id: 'local', seq: i, quote: '', at: i, origin: '' })) }];
const m2 = mergePackage({ atoms: localRich, scenarios: [], persona: null }, pkg, 'dev-AAAA');
check('本地更完整时保留本地', m2.report.atoms.kept >= 1, JSON.stringify(m2.report.atoms));
const keptAtom = m2.atoms.find(a => a.id === 'a-1');
check('保留的是本地那条（证据 4 条）', keptAtom.evidence.length === 4, String(keptAtom.evidence.length));
check('本地证据没被误标来源', keptAtom.evidence[0].origin === '', JSON.stringify(keptAtom.evidence[0]));

console.log('\n=== 9. 合并：外来更完整 → 替换 ===');
const pkgRich = buildPackage({
  atoms: [{ ...atomA, hits: 9, evidence: [1,2,3,4,5].map(i => ({ session_id: 'other', seq: i, quote: '', at: i })) }],
  scenarios: [], persona: null, device: 'dev-BBBB',
});
const localPoor = [{ ...atomA, hits: 1, evidence: [{ session_id: 'local', seq: 1, quote: '', at: 1, origin: '' }] }];
const m3 = mergePackage({ atoms: localPoor, scenarios: [], persona: null }, pkgRich, 'dev-BBBB');
check('外来更完整 → 替换', m3.report.atoms.replaced === 1, JSON.stringify(m3.report.atoms));
check('替换后证据来自外来', m3.atoms[0].evidence[0].session_id === 'other');

console.log('\n=== 10. 合并：两边各有独有条目，互不覆盖 ===');
const localOnly = { ...atomB, id: 'a-local-only', text: '只有本机有的事实' };
const pkgOther = buildPackage({ atoms: [{ ...atomA, id: 'a-remote-only', text: '只有对方有的事实' }], scenarios: [], persona: null, device: 'dev-CCCC' });
const m4 = mergePackage({ atoms: [localOnly], scenarios: [], persona: null }, pkgOther, 'dev-CCCC');
check('两边独有条目都在', m4.atoms.length === 2, String(m4.atoms.length));
check('本机的还在', m4.atoms.some(a => a.id === 'a-local-only'));
check('对方的进来了', m4.atoms.some(a => a.id === 'a-remote-only'));

console.log('\n=== 11. 合并：画像不被外来覆盖 ===');
const m5 = mergePackage({ atoms: [], scenarios: [], persona: personaA }, pkg, 'dev-AAAA');
check('本地已有画像时保持不动', m5.report.persona === 'kept-local', m5.report.persona);
check('画像内容没变', m5.persona.lines[0] === '先给结论再展开');

console.log('\n=== 12. 幂等：同一包导两次，结果一致 ===');
const first = mergePackage({ atoms: [], scenarios: [], persona: null }, pkg, 'dev-AAAA');
const second = mergePackage({ atoms: first.atoms, scenarios: first.scenarios, persona: first.persona }, pkg, 'dev-AAAA');
check('第二次全部保留，无新增', second.report.atoms.added === 0 && second.report.atoms.kept === 2,
  JSON.stringify(second.report.atoms));
check('原子总数不变', second.atoms.length === first.atoms.length);

console.log('\n=== 13. 设备标识稳定 ===');
check('同样种子得同样标识', deviceId('/data/dsh-home') === deviceId('/data/dsh-home'));
check('不同种子得不同标识', deviceId('/a') !== deviceId('/b'));
check('格式正确', /^dev-[0-9a-f]{8}$/.test(deviceId('/x')), deviceId('/x'));


console.log('=== 14. 同设备导入：不打外来标记 ===');
const m6 = mergePackage({ atoms: [], scenarios: [], persona: null }, pkg, '');
check('同设备导回，origin 保持空', m6.atoms[0].evidence[0].origin === '', JSON.stringify(m6.atoms[0].evidence[0]));
console.log('\n（补充测试结束）');

console.log('\n========================================');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
console.log('========================================\n');
process.exit(fail === 0 ? 0 : 1);