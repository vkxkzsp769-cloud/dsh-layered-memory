#!/usr/bin/env node
/**
 * 定时向 awesome-dsh-plugin 提交收录 PR。
 *
 * 为什么用 GitHub Actions 而不是手机上的 dsh 定时任务：
 * dsh 的 schedule 是 `deliveryMode: host`，**必须宿主进程在跑才投递**。
 * 手机被省电策略杀掉、或单纯没打开 dsh，就会错过时间点。这个任务对
 * 「准时」有硬要求（仓库必须创建满 24 小时才能投稿），所以放到云端。
 *
 * 幂等设计——重复运行、错过时间后补跑都安全：
 *   1. 仓库未满 24 小时        → 跳过（CI 会拒）
 *   2. 上游已有该条目           → 跳过（已收录）
 *   3. 已有同名开着的 PR        → 跳过
 *   4. 分支/文件已存在          → 复用，不重复提交
 *
 * 环境变量：
 *   CATALOG_TOKEN  有 repo 权限的 token（仓库 secret）
 *   GITHUB_REPOSITORY_OWNER  自动注入
 */

const TOKEN = process.env.CATALOG_TOKEN;
const OWNER = process.env.GITHUB_REPOSITORY_OWNER || 'vkxkzsp769-cloud';
const REPO = 'dsh-layered-memory';
const UPSTREAM_OWNER = 'awesome-dsh-plugin';
const UPSTREAM_REPO = 'awesome-dsh-plugin';
const BASE = 'main';
const BRANCH = `add/${OWNER}-${REPO}`;
const ENTRY_PATH = `data/plugins/${OWNER}__${REPO}.yml`;
const MIN_AGE_MS = 24 * 3600 * 1000;

if (!TOKEN) {
  console.error('缺少 CATALOG_TOKEN');
  process.exit(1);
}

const API = 'https://api.github.com';
const headers = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'User-Agent': 'dsh-layered-memory-submit',
  'X-GitHub-Api-Version': '2022-11-28',
  'Content-Type': 'application/json',
};

/** GitHub API 调用；404 由调用方判断。 */
async function api(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON 响应 */
  }
  return { status: res.status, json, text };
}

const log = (...args) => console.log('[submit]', ...args);

/** 条目内容。描述里有冒号，按上游要求必须加引号。 */
const ENTRY = [
  `url: https://github.com/${OWNER}/${REPO}`,
  `name: ${OWNER}/${REPO}`,
  'category: memory',
  'description:',
  `  en: 'Layered long-term memory for dsh: L0-L3 pyramid with drill-down traceability, self-improvement from tool failures, and portable export/import.'`,
  `  zh: '给 dsh 的分层长期记忆：L0-L3 金字塔、可下钻追溯、从工具失败中自我提升、跨设备导出导入。'`,
  '',
].join('\n');

async function main() {
  // 1) 仓库年龄
  const repo = await api('GET', `/repos/${OWNER}/${REPO}`);
  if (repo.status !== 200) {
    log(`读取仓库信息失败 HTTP ${repo.status}`);
    process.exit(1);
  }
  const ageMs = Date.now() - new Date(repo.json.created_at).getTime();
  if (ageMs < MIN_AGE_MS) {
    const left = ((MIN_AGE_MS - ageMs) / 3600000).toFixed(1);
    log(`仓库创建不足 24 小时（还差 ${left} 小时），本次跳过。`);
    return;
  }
  log(`仓库已满 24 小时（创建于 ${repo.json.created_at}）`);

  // 2) 上游是否已收录
  const existing = await api('GET', `/repos/${UPSTREAM_OWNER}/${UPSTREAM_REPO}/contents/${ENTRY_PATH}`);
  if (existing.status === 200) {
    log('上游已有该条目，无需重复提交。');
    return;
  }
  log('上游尚无该条目，继续。');

  // 3) 是否已有开着的 PR
  const prs = await api(
    'GET',
    `/repos/${UPSTREAM_OWNER}/${UPSTREAM_REPO}/pulls?state=open&head=${OWNER}:${BRANCH}`,
  );
  if (prs.status === 200 && Array.isArray(prs.json) && prs.json.length > 0) {
    log(`已有开着的 PR #${prs.json[0].number}，跳过。`);
    return;
  }

  // 4) 确保 fork 存在
  const fork = await api('GET', `/repos/${OWNER}/${UPSTREAM_REPO}`);
  if (fork.status === 404) {
    log('创建 fork…');
    const created = await api('POST', `/repos/${UPSTREAM_OWNER}/${UPSTREAM_REPO}/forks`);
    if (created.status !== 202 && created.status !== 201) {
      log(`创建 fork 失败 HTTP ${created.status}: ${created.text.slice(0, 200)}`);
      process.exit(1);
    }
    // fork 是异步的，等它出现在自己名下
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const probe = await api('GET', `/repos/${OWNER}/${UPSTREAM_REPO}`);
      if (probe.status === 200) break;
    }
  }

  // 5) 取 fork 的 base 分支 sha
  const ref = await api('GET', `/repos/${OWNER}/${UPSTREAM_REPO}/git/ref/heads/${BASE}`);
  if (ref.status !== 200) {
    log(`读取 fork ${BASE} 失败 HTTP ${ref.status}`);
    process.exit(1);
  }
  const baseSha = ref.json.object.sha;

  // 6) 建分支（已存在则复用其 sha）
  let branchSha = baseSha;
  const branchRef = await api('GET', `/repos/${OWNER}/${UPSTREAM_REPO}/git/ref/heads/${BRANCH}`);
  if (branchRef.status === 200) {
    branchSha = branchRef.json.object.sha;
    log('分支已存在，复用。');
  } else {
    const made = await api('POST', `/repos/${OWNER}/${UPSTREAM_REPO}/git/refs`, {
      ref: `refs/heads/${BRANCH}`,
      sha: baseSha,
    });
    if (made.status !== 201) {
      log(`建分支失败 HTTP ${made.status}: ${made.text.slice(0, 200)}`);
      process.exit(1);
    }
    log('已创建分支');
  }

  // 7) 写条目文件（已存在则跳过）
  const fileNow = await api(
    'GET',
    `/repos/${OWNER}/${UPSTREAM_REPO}/contents/${ENTRY_PATH}?ref=${encodeURIComponent(BRANCH)}`,
  );
  if (fileNow.status !== 200) {
    const put = await api('PUT', `/repos/${OWNER}/${UPSTREAM_REPO}/contents/${ENTRY_PATH}`, {
      message: `Add ${OWNER}/${REPO} to the list`,
      content: Buffer.from(ENTRY, 'utf8').toString('base64'),
      branch: BRANCH,
    });
    if (put.status !== 201 && put.status !== 200) {
      log(`提交文件失败 HTTP ${put.status}: ${put.text.slice(0, 200)}`);
      process.exit(1);
    }
    log('已提交条目文件');
  } else {
    log('条目文件已存在，跳过提交');
  }

  // 8) 开 PR
  const pr = await api('POST', `/repos/${UPSTREAM_OWNER}/${UPSTREAM_REPO}/pulls`, {
    title: `Add ${OWNER}/${REPO} to the list`,
    head: `${OWNER}:${BRANCH}`,
    base: BASE,
    body: [
      `Adds [${OWNER}/${REPO}](https://github.com/${OWNER}/${REPO}) to \`memory\`.`,
      '',
      '- Declares `dsh.bundle` with `cordis.patch.yml`',
      '- Repository topic `dsh-plugin` added',
      '- Repo is older than 24h at submission time',
    ].join('\n'),
  });
  if (pr.status === 201) {
    log(`PR 已创建：${pr.json.html_url}`);
  } else if (pr.status === 422 && String(pr.text).includes('already exists')) {
    log('PR 已存在（422），视为完成。');
  } else {
    log(`开 PR 失败 HTTP ${pr.status}: ${pr.text.slice(0, 300)}`);
    process.exit(1);
  }
  void branchSha;
}

main().catch((error) => {
  console.error('[submit] 未预期错误：', error);
  process.exit(1);
});
