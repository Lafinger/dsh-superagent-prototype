# 仓库规范与越界阻断：生成 README + scopes，Actions 阻断，机器人飞书告警

> 版本 v1.2 ｜ 状态：已实现（仓库侧 + 飞书告警）｜ 更新：2026-11-30

## Context

新建项目时，网关用 `auto_init: true` 建仓（`gateway.mjs:271`），因此新仓库只有：

- GitHub 自动生成的占位 `README.md`（**没有任何目录/角色约定**）；
- 网关写入的 `settings/team.yml`（approver、岗位、账号）。

目录约定只写在插件提示词里（`SKILL.md`：`materials/`、`analysis/`、`design/{product,ui}`、`app/{web,api}`、`docs/`），**需求方与新成员在仓库里看不到**。

更关键的是：**越界改动没有任何自动检测**。插件没有调用 `pulls/{n}/files`，仓库没有 Actions / CODEOWNERS / 分支保护。岗位把文件改到自己目录之外，只有人工 review 才能发现。

## Decision

1. **建仓即写规范**：网关在创建仓库、写入 `team.yml` 之后，再写入
   - `README.md`（目录/角色约定表 + 交付流程）；
   - `settings/scopes.yml`（角色可写路径、只读路径、禁写路径）。
2. **仓库内置 Actions 检查**：`.github/workflows/scope.yml` 在 PR 上比较改动文件与 `scopes.yml`，越界即 job 失败；该 check 设为 `main` 的 **required status check**，**越界直接阻断合并**。
3. **机器人飞书告警**：插件在收到 PR 推送（已有 `github-push` 触发器）时，取该 PR 的改动文件比对 `scopes.yml`；发现越界即由机器人**直发**飞书通知（不依赖模型判断），并列出越界文件。
4. **严格模式**：Actions 阻断 + 机器人告警双轨；机器人告警不代替阻断。

## 规范文件

### `README.md`（模板）

```markdown
# <项目名>

## 交付流程
需求（飞书）→ 计划 issue → 任务 issue → 结果 PR → 评审 → 合并收尾 → 工时表

## 目录约定
| 目录 | 内容 | 可写角色 |
|---|---|---|
| materials/ | 客户资料（只读） | 协调者 |
| analysis/ | 分析（只读） | 协调者 |
| design/product/ | 产品说明 | 设计岗 |
| design/ui/ | 视觉稿 | 设计岗 |
| app/web/ | 前端代码 | 实施岗 |
| docs/ | 项目文档 | 全员 |
| settings/ | 团队与范围配置 | 协调者 |

## 越界改动
PR 改动了上表之外的路径会被 `scope` 检查阻断，并在飞书话题里提醒。
```

### `settings/scopes.yml`（模板）

```yaml
# 由网关随项目生成；逗号分隔的 glob，避免 CI 与插件各自解析 YAML
roles:
  design: design/**, docs/**
  implement: app/**, docs/**
  approver:
users:                     # GitHub 账号 → 岗位 key；未知账号一律视为越界
  Lafinger: design
  zhengze736: implement
bypass: lafinger-agent     # 机器人（协调者）账号不受限
readonly: materials/**, analysis/**, settings/**, README.md
deny: .github/**
```

判定优先级：`deny`（一律违规）> `readonly`（一律违规，除非改动人是协调者/机器人）> `roles`（白名单）。

### 生成的文件与实现状态

建仓时网关写入 4 个文件（`writeRepoConventions`）：

| 文件 | 作用 |
|---|---|
| `README.md` | 目录表 + 交付流程 + 越界说明 |
| `settings/scopes.yml` | 角色/账号/只读/禁写/bypass |
| `.github/scripts/scope-check.mjs` | 检查脚本（解析 scopes.yml、对比 `git diff`）|
| `.github/workflows/scope.yml` | PR 触发，运行上面的脚本 |

已实测（临时 git 仓库）：设计岗改 `design/` 通过；实施岗改 `materials/` 或 `design/` 失败；`bypass` 名单内账号跳过。

分支保护通过 `PUT /repos/{repo}/branches/main/protection` 设置（要求 `scope` 检查、禁止直推）；私有仓库若因计划限制返回 403，则记入 `warnings` 由人工开启。

**飞书告警**尚未实现（插件侧），见下方「机器人侧告警」。

`.github/workflows/scope.yml`：

```yaml
name: scope
on: pull_request
permissions: { contents: read, pull-requests: read }
jobs:
  scope:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - name: Check changed files against settings/scopes.yml
        run: |
          base="origin/${{ github.base_ref }}"
          git fetch origin "${{ github.base_ref }}" --depth=1
          files=$(git diff --name-only "$base"...HEAD)
          # 用 python 解析 scopes.yml，按 deny > readonly > roles 判定；越界打印并 exit 1
```

配合分支保护：`main` 要求 `scope` 通过（required check），并禁止直接推送。

## 机器人侧告警

| 项 | 说明 |
|---|---|
| 触发 | 已有 `github-push` 触发器（PR head 变化）|
| 数据 | `GET /repos/{repo}/pulls/{n}/files`（一次，仅取 `filename`）|
| 判定 | 与 Actions 相同规则（同一份 `scopes.yml`），保证两处结论一致 |
| 通知 | 机器人向该计划的飞书话题发一条：`PR #14 越界改动（实施岗）：app/web/counter.js 以外的文件 design/product/x.md 不允许修改，已阻断合并` |
| 幂等 | 同一 `(PR, sha)` 只通知一次 |
| 非阻断 | 告警只是提醒；阻断由 Actions + 分支保护负责 |

## 与既有能力的关系

| 组件 | 关系 |
|---|---|
| `createProject`（网关）| 新增写入 README 与 scopes.yml（复用 `writeTeamFile` 的 sha 处理）|
| `github-push` 触发器 | 告警触发源（已有）|
| `outbox` | 发送告警（机器人直发，不经模型）|
| `team.yml` | 岗位 key 与 `scopes.yml` 的 roles 一一对应 |

## 验收标准

1. 新建项目后，仓库里立即存在 `README.md`（含目录表）与 `settings/scopes.yml`；
2. 岗位在允许目录内改动 → `scope` 检查通过，可合并；
3. 岗位改动 `materials/` 或 `design/`（当其为实施岗）→ `scope` 失败，**PR 无法合并**；
4. 同一越界 PR 推送后，计划话题出现一条飞书告警，列出越界文件；
5. 同一提交重复检测不重复告警；
6. 管理岗（approver）不写任何文件；协调者/机器人可写 `settings/`、`materials/`；
7. 越界修复后（还原文件或移入正确目录），`scope` 重新通过，可合并。

## 风险与对策

| 风险 | 对策 |
|---|---|
| 私有仓 Actions 分钟数消耗 | 检查仅跑 PR，单次 < 30 秒 |
| Actions 未启用 / 被禁用 | 机器人告警仍在；分支保护可临时只依赖人工评审 |
| 管理员直推 `main` 绕过 | 分支保护设置"禁止直推"，必要时加 ruleset |
| glob 误判（如 `app/**` 与 `app/web/**`）| 统一用 `picomatch` 语义并在 README 写清示例 |
| 两处规则不一致 | Actions 与机器人都读同一份 `settings/scopes.yml` |

## 实施清单（约 1 天）

| # | 内容 | 估时 |
|---|---|---|
| 1 | 网关：README + scopes.yml 模板与写入（建仓后、team.yml 之后）| 3h |
| 2 | 仓库模板文件：`.github/workflows/scope.yml`（随项目生成）| 2h |
| 3 | 分支保护：创建项目时调用 API 设 required check + 禁止直推 | 1h |
| 4 | 插件：PR 推送时读 `pulls/{n}/files`、按 scopes 判定、飞书告警（幂等）| 2h |
| 5 | 文档：本 ADR + README 模板说明 + 项目创建接口文档补充 | 1h |



## 实测与限制（2026-11-30）

端到端验证（临时仓库 `dsh-scope-demo`，验证后已删除）：

| 用例 | 结果 |
|---|---|
| 建仓自动生成 README / scopes.yml / 检查脚本 / workflow | ✅ |
| 实施岗账号改 `design/product/a.md` | ✅ `scope` 失败（阻断）|
| 同一账号改 `app/web/b.md` | ✅ `scope` 通过 |

**限制：分支保护不可用。** 私有仓库 + GitHub Free 下 `PUT /branches/main/protection` 返回 403（需 Pro 或公开仓库）。因此 `scope` 只做到"检查失败"，不构成强制阻断。

补救（方案 A，待实现）：在协调者**收尾合并前**校验 `pulls/{n}/check-runs`，`scope` 非 success 就拒绝合并并回帖说明——本系统里合并只由协调者执行，卡住这一处等同于卡住合并。

## 飞书告警（已实现）

`src/app/scope-guard.ts` + `Runtime.receive`：push 触发器挂到工单后，独立 try/catch 调 `checkScope`，命中越界即 `outbox.send` 一条通知（消息 ID 含 `(工单, PR, sha)`，天然幂等；`bypass` 账号跳过；老仓库无 scopes.yml 时静默跳过）。

## 合并闸门（方案 A，已实现）

分支保护在私有仓 + Free 计划下不可用，因此把"合并"从模型手里收回：

| 项 | 内容 |
|---|---|
| 工具 | `orchestrator_merge(ticket_id, pull, method?, allow_missing_check?)` |
| 校验 | PR 必须 open；`commits/<head>/check-runs` 中 `scope` 必须为 `completed/success`；缺失时默认拒绝（可用 `allow_missing_check` 放行无 CI 的项目）|
| 合并 | 通过后由插件调用合并 API（`PUT /pulls/{n}/merge`）并返回 `{ merged, sha }` |
| 拒绝 | 返回 `{ merged:false, reason }`，协调者按既有规则报 blocked |
| 提示词 | `prompts/team/delivery.md` 与 `SKILL.md` 已改为"必须用 `orchestrator_merge`，不得直接 `gh pr merge`" |

**兜底**：`Runtime` 在工单结束（`completed`/`merged`）时，对工单跟随的每个 PR 复查 `scope`；若未通过即发飞书告警「PR #N 在 scope 检查未通过的情况下被合并」，消息 ID 含 `(工单, PR)`，每 PR 一条。

**已知边界**：模型仍可能绕过工具直接 `gh pr merge`——此时无法阻止合并，但兜底会立刻发现并留痕；要彻底阻断仍需 GitHub Pro 的分支保护。

## 项目进度落盘（docs/，已实现）

建仓时 README 里声明 `docs/` 的用途，模板同时把 `docs/**` 设为**岗位只读**（写在 `scopes.yml` 的 `readonly`，机器人靠 `bypass` 写入）。

| 文件 | 内容 | 维护者 |
|---|---|---|
| `docs/progress.md` | 台账：按计划分节，任务 / 岗位 / PR / 四个时刻 | 机器人（每次对账与计划关闭时重建）|
| `docs/events.ndjson` | 事件流水，每行一条 JSON：`ts, type, plan, task, pr, sha, actor` | 机器人（事件即时追加）|

事件类型：`pr_pushed`、`plan_closed`（已接）；`plan_created`、`task_created`、`pr_opened`、`pr_merged` 预留。

实现要点：

- 写入串行化（`Runtime.projectLog` 队列），避免同一文件并发写；
- 写入经 contents API（GET 取 sha → PUT），失败只记 `[project-log]` 日志，不影响主流程；
- `docs/` 是派生视图，事实仍以 GitHub 为准，对账时自动校正。

## 修订（2026-12-01）：目录按"写入者"而非岗位

- README 的目录表不再写"可写岗位"，改为**按写入者**（机器人 / 对应岗位 / 只读），因为每个项目的岗位可以完全不同；
- README 增加"怎么读"的索引顺序、任务执行流程（读 task issue → 读 plan 与上游产出 → 只改自己目录 → 提 PR → 回链飞书）、
  以及"不要改什么"（`docs/`、`settings/`、`.github/`、别人目录）；
- 岗位目录字段从自由文本改为**下拉选择**：`design`、`design/product/`、`design/ui/`、`app`、`app/web/`、`app/api/`，
  网关侧同步做白名单校验（非法值返回 400）。

**补充决定（2026-12-01）**：目录下拉严格六选一，不提供"其它/手填"，避免岗位写到任意路径导致 `scopes.yml` 失效；出现新目录需求时再扩选项。`metahuman` 项目的仓库沿用现状，不按新模板重写。
