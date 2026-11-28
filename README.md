# dsh-layered-memory

**给 DeepSeek Harness (dsh) 的分层长期记忆插件：L0 → L3 语义金字塔、可下钻追溯、从失败中自我提升、跨设备可移植。**

[English](#english) · [安装](#安装) · [原理](#原理) · [配置](#配置) · [限制](#已知限制)

---

## 它解决什么问题

每次开新会话，Agent 都从零开始：同一套项目背景要重讲一遍，同一个坑要重踩一遍，同一个偏好要重新强调一遍。

把所有历史都塞进上下文会烧光 token；压成不可逆的摘要，一旦压错就永久丢失。这个插件换了条路：

> **上层只存结构，下层保存证据；每条记忆都能追问到原始出处。**

## 和常见方案的区别

| | 全量历史 | 有损摘要 | 平铺向量库 | **本项目** |
|---|---|---|---|---|
| token 可控 | ❌ | ✅ | ✅ | ✅ |
| 能回原文核对 | ✅ | ❌ | ❌ | ✅ |
| 有宏观结构 | ❌ | △ | ❌ | ✅ |
| 出错可诊断 | ❌ | ❌ | ❌ | ✅ 沿链条下钻 |

## 原理

```
L0  session log（dsh 原生，不复制，只存指针 session_id + seq）
        │ 提炼
        ▼
L1  原子事实  fact / preference / constraint / decision / event / pitfall
        │ 聚合
        ▼
L2  场景      围绕项目或话题的知识块
        │ 提炼
        ▼
L3  画像      跨场景的长期模式
```

三条硬约束：

1. **每级只提炼，不复制** —— 不会出现两套可能不一致的「真相」
2. **每级必须能下钻** —— L3 带 `scenario_ids`，L2 带 `atom_ids`，L1 带 `(session_id, seq)`；任意上层条目都能走回原话
3. **提炼失败绝不降级成存原文** —— 宁可少记，不可污染

### 记忆怎么进上下文

| 位置 | 内容 | 用户可见 |
|---|---|---|
| **system 段（常驻）** | 教训 + 画像 + 场景索引，约 456 token | 不可见 |
| **工具** | `memory_search` / `memory_trace` 按需取细节 | 是工具调用 |
| **用户消息** | **不追加任何东西** | — |

常驻段按「修订指纹」缓存：内容没变就返回**逐字节相同**的字符串，provider 的前缀缓存照样命中；只有记忆真的更新时才重算。

> 这一点踩过坑：早期版本把召回块追加到用户消息末尾，结果界面把它当成**用户自己说的话**渲染出来。
> 记忆应该进 system prompt，不该改用户消息。

### 自我提升：从失败中学习

这是本项目的重点。**不是靠人提醒，是从自己的行为结果里学。**

| 来源 | 机制 |
|---|---|
| 工具调用失败 | 监听 `tools/result`，`isError` 时自动提炼成 pitfall |
| 返工 / 被纠正 / 判断失误 | 行为准则段提示模型主动 `memory_write` |
| 用户明说 | 「记住这个」→ `memory_write` |

四个关键设计：

- **教训写成动作，不是感慨**：反例「要小心权限问题」，正例「写文件前先确认目标目录可写，否则改用应用私有目录」
- **带触发条件**：每条 pitfall 有 `trigger`（如 `tool:write EPERM`），供机器精确匹配
- **模型挂了也要能记住**：失败提炼本身要调模型，如果挂的正是模型端点，就永远学不到这个坑。所以有确定性兜底 `fallbackLesson()`
- **pitfall 无条件注入**：不参与相关度筛选。踩坑往往发生在动手瞬间，等话题撞上关键词，代码已经写下去了

## 实测开销

| 项 | 数值 |
|---|---|
| 常驻 system 段 | 约 456 token（命中缓存后实际更低）|
| 用户消息增量 | **0** |
| 单次 L1 提炼 | 输入 ~600 / 输出上限 600 |
| 提炼触发频率 | 普通一轮问答 = **0 次额外调用**（防抖 5 秒 + 阈值触发）|

## 安装

```bash
# 1) 打包（注意：Termux 可能没有 gzip，用 tar -cf + Node zlib）
tar -cf pkg.tar --exclude=node_modules .
node -e "require('fs').writeFileSync('dsh-layered-memory-0.5.1.tgz', require('zlib').gzipSync(require('fs').readFileSync('pkg.tar')))"

# 2) 安装到 dsh profile
dsh plugin --profile web add /绝对路径/dsh-layered-memory-0.5.1.tgz
```

或让 Agent 用 `plugin_manager` 的 `install_bundle`。

> **不要用目录 `link:` 方式安装**：插件通过裸导入拿宿主能力，`link:` 会让 Node 按真实路径向上找
> `node_modules`，在很多布局下解析不到，激活即 `failed to import`。

### 装完先自检

```bash
node tools/verify-install.mjs
```

检查入口加载、五个宿主包解析、祖先链 `node_modules`、写入能力、路径判断。失败时直接告诉你卡在哪。

### 各平台

| 平台 | 注意 |
|---|---|
| **Termux / Android** | Node ≥ 18；`tar -czf` 可能因 gzip 缺依赖失败；不要从 `/sdcard` 安装 |
| **Linux / macOS** | 确认 `~/.dsh/profiles/node_modules` 能找到 `@deepseek-ai/*` |
| **Windows** | 用 tarball 安装（目录安装要建符号链接，普通用户无权限）；`C:\...` 路径可正常使用 |

## 配置

改 profile 的 `cordis.patch.yml` 里 `id: layered-memory` 那行的 `config`。
**匹配 id 的 override 会整段替换 config**，覆盖时把需要的字段写全。

最常调的几项：

| 字段 | 默认 | 说明 |
|---|---|---|
| `autoCapture` | `true` | 自动从对话提炼 |
| `captureFailures` | `true` | 自动从工具失败提炼教训 |
| `maxPitfallsInjected` | `3` | 每轮无条件注入几条教训 |
| `maxInjectTokens` | `280` | 召回预算 |
| `maxAtoms` / `maxScenarios` | `400` / `60` | 容量上限 |
| `injectAlwaysOn` | `true` | 常驻记忆进 system 段 |
| `autoInject` | `false` | 召回追加到用户消息（会显示成用户自己的话，默认关）|
| `summarizerProvider` / `summarizerModel` | 空 | 提炼模型；留空跟随会话当前模型 |

## 工具

| 工具 | 用途 |
|---|---|
| `memory_search` | 检索三层记忆，可按 `level` 只看某层 |
| `memory_trace` | 下钻到引用的下层条目 + 原始 `session_id`/`seq` |
| `memory_write` | 显式写入，自动归并近重复 |
| `memory_export` | 导出可移植包（自包含 + 校验和）|
| `memory_import` | 导入并合并，同 id 保留更完整的那份 |

## 数据在哪

```
$DSH_HOME/storages/layered_memory/
├── atoms/<id>.json         # L1，一条一个文件
├── scenarios/<id>.json     # L2
├── persona/persona.json    # L3
└── global.json             # 代次与计数
```

**纯 JSON，直接打开就能看** —— 这就是「白盒」的实际含义。

## 开发与测试

```bash
# 让依赖可解析：把 dsh 安装目录的 node_modules 链进来
ln -s /path/to/dsh/node_modules node_modules

node tests/test.mjs            # 主测试 61 项
node tests/selfimprove-test.mjs # 自我提升 21 项
node tests/portable-test.mjs    # 可移植 43 项
node tests/platform-test.mjs    # 跨平台 13 项
node tests/alias-test.mjs       # 同义召回
node tests/upgrade-test.mjs     # 旧数据兼容
node tests/budget-test.mjs      # 预算收紧
```

测试不需要真实 dsh 进程：用假 ctx / 假 LLM / 内存 domain 跑完整链路。

## 已知限制

**先说实话：这是个人项目，只在一种环境下实测过。**

| 限制 | 说明 |
|---|---|
| 测试环境 | 只在 **Android / Termux + dsh 0.2.0-rc.2** 上实测；Linux / Windows / macOS **未实测** |
| 无向量检索 | dsh 没有 embedding 接口。用字符 Dice + 同义说法（aliases）部分弥补，换说法仍可能召回不到 |
| 无可视化界面 | 见下方「反馈」|
| 未实现短期符号化压缩 | 即「Mermaid 任务画布 + node_id 回捞」，那是另一个独立方向 |
| 不支持的 JS 场景 | 提炼质量取决于所选模型；小模型抽得糙 |
| 实时迁移未做 | 只做了导出/导入；两台设备同时写自动合并没有做 |

## 反馈

**目前本项目没有可视化记忆界面，只有 AI 的自我提升（从失败中学习、记住教训、下次不再犯）。**

如果你需要：

- 记忆查看面板（浏览 L1/L2/L3、搜索、编辑）
- 记忆关系图 / 时间线
- 手动审核与删除入口
- 或者其它任何你认为缺失的能力

**欢迎提 Issue 告诉我们**，说明你的使用场景和期望，会认真看。

也欢迎直接提 PR。Bug 报告、文档修正、平台验证结果（尤其是 Windows / Linux 实测）都非常有价值。

## 参考与致谢

设计思路受 [TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory) 启发
（L0–L3 分层、渐进披露、拒绝不可逆压缩）。**本项目未复用其代码**，实现按 dsh 的实际约束重写：

- L0 只存指针，回读 dsh 原生 session log（不复制原始对话）
- 无 embedding 接口，改用字符级相关度 + 同义说法
- 进程内 Cordis 插件，无外部服务

## License

[MIT](./LICENSE)

---

<a id="english"></a>
## English

**Layered long-term memory for DeepSeek Harness (dsh).**

A dsh plugin that distills conversations into a four-level memory pyramid
(L0 conversation → L1 atoms → L2 scenarios → L3 persona), injects only the top
layer into the system prompt, and keeps every upper-level item traceable back to
the original session event.

Highlights:

- **Progressive disclosure** — top layers carry direction, lower layers keep evidence
- **Drill-down** — `memory_trace` walks Persona → Scenario → Atom → `session_id`/`seq`
- **Self-improvement** — tool failures are auto-distilled into `pitfall` memories with machine-checkable triggers; pitfalls are injected unconditionally so the same mistake is not repeated
- **No user-message mutation** — memory goes into the system prompt, never appended to what the user said
- **Portable** — self-contained export package with checksum; import merges by "keep the more complete one"
- **White-box** — plain JSON files under `$DSH_HOME/storages/layered_memory/`

Tested only on Android/Termux with dsh 0.2.0-rc.2. No embedding-based retrieval
(dsh exposes no embedding API), and no visualization UI yet — if you need one,
please open an issue.

MIT licensed.
