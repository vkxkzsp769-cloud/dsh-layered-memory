import { relevance } from '../lib/inject.js';
import { parseL1 } from '../lib/distill.js';

console.log('=== 1. parseL1 能解析同义说法 ===');
const raw = 'preference|7|用户偏好先给结论再给理由|结论先行、别绕弯子、直说要紧的\n' +
            'pitfall|9|本机 /tmp 不可写，临时脚本放工作区|临时文件放哪、脚本写不进去、权限错误';
const parsed = parseL1(raw, 5);
console.log('  解析出', parsed.length, '条');
for (const it of parsed) console.log('   ', it.kind, '|', it.text, '| aliases:', JSON.stringify(it.aliases));
const ok1 = parsed.length === 2 && parsed[0].aliases.length === 3;
console.log('  ' + (ok1 ? '✓' : '✗') + ' 同义说法解析正确');

console.log('\n=== 2. 正文含竖线时不误切 ===');
const raw2 = 'fact|6|路径是 a|b 这种带竖线的写法|别名一、别名二';
const p2 = parseL1(raw2, 5);
console.log('  text =', JSON.stringify(p2[0].text));
console.log('  aliases =', JSON.stringify(p2[0].aliases));
const ok2 = p2[0].text.includes('a|b') && p2[0].aliases.length === 2;
console.log('  ' + (ok2 ? '✓' : '✗') + ' 竖线归正文、别名仍正确');

console.log('\n=== 3. 同义说法能否把召回救回来 ===');
const atom = parsed[0];
const atomMatchText = (a) => (a.aliases && a.aliases.length ? a.text + ' ' + a.aliases.join(' ') : a.text);
const queries = ['回答别绕弯子', '结论先行', '我说话喜欢直给'];
for (const q of queries) {
  const before = relevance(q, atom.text);
  const after = relevance(q, atomMatchText(atom));
  const mark = after >= 0.12 ? '✓' : '✗';
  console.log('  ' + mark + ' ' + q + '  原:' + before.toFixed(4) + '  → 加别名后:' + after.toFixed(4));
}

console.log('\n=== 4. 噪声控制：无关查询不该被别名误召回 ===');
for (const q of ['今天天气怎么样', '帮我写个爬虫']) {
  const s = relevance(q, atomMatchText(atom));
  console.log('  ' + (s < 0.12 ? '✓' : '✗') + ' ' + q + ' 得分 ' + s.toFixed(4));
}

console.log('\n=== 5. 无别名时行为不变（向后兼容旧数据）===');
const legacy = { text: atom.text, aliases: [] };
console.log('  ' + (relevance('结论先行', atomMatchText(legacy)) === relevance('结论先行', atom.text) ? '✓' : '✗') + ' 旧记录走原路径');
const legacy2 = { text: atom.text };
console.log('  ' + (relevance('结论先行', atomMatchText(legacy2)) === relevance('结论先行', atom.text) ? '✓' : '✗') + ' 缺字段也安全');
