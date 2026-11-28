#!/usr/bin/env node
/**
 * 安装自检：在任何平台上装完先跑这个，能立刻看出问题在哪。
 *
 * 为什么需要它：dsh 插件用裸导入（`@deepseek-ai/*`）拿宿主能力，而这些包
 * **不随插件分发**，要靠 Node 的模块解析从插件所在位置向上找。不同平台、
 * 不同安装方式（Termux / Linux 全局 npm / Windows / pnpm workspace）的
 * 祖先链差别很大，失败时往往只报一句 `failed to import`，非常难查。
 *
 * 用法（在插件目录里）：
 *     node tools/verify-install.mjs
 * 或在任意位置：
 *     node <插件目录>/tools/verify-install.mjs
 *
 * 退出码：0 = 全部通过；1 = 有阻断性问题。
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');

/** 插件在运行时需要的宿主包。缺任何一个都无法激活。 */
const REQUIRED = [
  '@deepseek-ai/schemastery',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-storage-domain',
  'zod',
];

let failures = 0;
const fail = (msg) => {
  failures++;
  console.log('  ✗ ' + msg);
};
const ok = (msg) => console.log('  ✓ ' + msg);
const info = (msg) => console.log('    ' + msg);

console.log('=== 环境 ===');
console.log('  Node   : ' + process.version);
console.log('  平台   : ' + process.platform + ' / ' + process.arch);
console.log('  插件目录: ' + pluginDir);
console.log('  DSH_HOME: ' + (process.env.DSH_HOME || '(未设置)'));
console.log('  DSH_PROFILE: ' + (process.env.DSH_PROFILE || '(未设置)'));

console.log('\n=== 1. 插件入口可加载 ===');
try {
  const mod = await import(new URL('../index.js', import.meta.url).href);
  ok('index.js 导入成功（插件名 ' + mod.name + '）');
  if (typeof mod.apply !== 'function') fail('apply 不是函数');
  if (!mod.Config) fail('没有导出 Config');
  else {
    const cfg = new mod.Config({});
    if (typeof cfg.enabled !== 'boolean') fail('Config 实例化异常');
    else ok('Config 可实例化（enabled=' + cfg.enabled + '）');
  }
} catch (error) {
  fail('index.js 导入失败: ' + (error && error.message ? error.message : error));
  info('最常见原因：宿主包解析不到（见下一节）');
}

console.log('\n=== 2. 宿主包能否解析 ===');
const require = createRequire(path.join(pluginDir, 'index.js'));
for (const spec of REQUIRED) {
  try {
    const resolved = require.resolve(spec);
    ok(spec + '  →  ' + resolved);
  } catch (error) {
    fail(spec + ' 解析不到');
  }
}

console.log('\n=== 3. 祖先链上有哪些 node_modules ===');
let dir = pluginDir;
const seen = [];
for (let i = 0; i < 12; i++) {
  const nm = path.join(dir, 'node_modules');
  try {
    const fs = await import('node:fs');
    if (fs.existsSync(nm)) seen.push(nm);
  } catch {
    /* 忽略 */
  }
  const parent = path.dirname(dir);
  if (parent === dir) break;
  dir = parent;
}
if (seen.length === 0) fail('插件上层没有任何 node_modules —— 裸导入必然失败');
else for (const nm of seen) info(nm);

console.log('\n=== 4. 写入能力 ===');
try {
  const fs = await import('node:fs/promises');
  const probe = path.join(pluginDir, '.write-probe');
  await fs.writeFile(probe, 'ok', 'utf8');
  await fs.unlink(probe);
  ok('插件目录可写（memory_export 能落盘）');
} catch (error) {
  fail('插件目录不可写: ' + (error && error.message ? error.message : error));
}

console.log('\n=== 5. 路径跨平台自检 ===');
{
  // Windows 形状的绝对路径在 POSIX 上不该被当成绝对路径，反之亦然。
  // 只要 path.isAbsolute 用的是平台自己的规则就算对。
  const samples =
    process.platform === 'win32'
      ? ['C:\\Users\\x\\mem.json']
      : ['/home/x/mem.json'];
  if (samples.every((p) => path.isAbsolute(p))) ok('绝对路径判断与当前平台一致');
  else fail('绝对路径判断异常：' + samples.join(', '));
}

console.log('\n========================================');
if (failures === 0) {
  console.log('全部通过：这台机器的环境可以正常加载本插件。');
  console.log('若仍未激活，请检查 profile 的 cordis.patch.yml 是否包含 id: layered-memory');
} else {
  console.log(failures + ' 项阻断性问题。');
  console.log('');
  console.log('修复思路：');
  console.log('  · 用 tarball 安装（不要从 /sdcard 或网络盘目录 link 安装）');
  console.log('  · 确认 dsh 与插件在同一个依赖解析树里');
  console.log('  · 桌面端：~/.dsh/profiles/node_modules 应能找到 @deepseek-ai/*');
  console.log('  · 实在找不回：把插件装到 dsh 安装目录旁的 node_modules 里');
}
console.log('========================================\n');
process.exit(failures === 0 ? 0 : 1);
