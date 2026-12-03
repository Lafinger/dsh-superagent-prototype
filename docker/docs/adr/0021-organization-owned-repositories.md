# 仓库归属组织（AIRTMETA）与新建项目的建仓路径

> 版本 v1.0 ｜ 状态：生效中 ｜ 更新：2026-12-03

## Context

项目仓库原先在个人账号 `lafinger-agent` 下，私有仓库只对协作者可见。
需要让**非项目协作者**也能读到工时网页里链接的 issue / PR 内容。方案 C（工作台自渲染内容）已实现，
但仍有"要进 GitHub 看代码/评审批注"的角色，因此采用方案 B：把仓库放到组织 `AIRTMETA` 下统一管理。

现状（2026-12-03）：组织 `AIRTMETA` 已有 5 名成员——`Lafinger`(Owner)、`wutoon`(Owner)、
`lafinger-agent`(Member)、`zhengze736`(Member)、`thx1970s`(Member)；计划为 **Free**。

## Decision

1. **新建项目继续由机器人建仓**，只需把创建面板的「仓库 owner」填组织名（如 `AIRTMETA`）。
   网关 `ensureRepository()` 已支持组织：owner ≠ 令牌账号时自动走 `POST /orgs/{owner}/repos`，**无需改代码**。
2. 组织侧必须满足两条（`GET /orgs/AIRTMETA` 可核对）：
   - `members_can_create_private_repositories = true`（当前已为 true）；
   - 机器人账号是组织成员（当前为 Member，满足）。
3. 建仓后机器人是仓库创建者，拥有 admin，可继续推 PR、写 `settings/team.yml`、配协作者（`ensureCollaborators`）。
4. 可见性用**团队**控制，而不是组织级"基础权限"：
   - 组织 `Member privileges → Base permissions` 设为 **None**；
   - 建 `viewers` 团队授予 **Read**，按项目把需要的人加进去。
   理由：基础权限 Read 会让全体成员看到**所有**组织仓库（含未来客户项目），粒度过粗。
5. 实例侧无需手工配置：`GITHUB_REPOSITORY` 与 `PROJECT_ID` 由网关在建项目时写成 `<org>/<repo>`。
6. 分支保护在 Free 组织的私有仓库仍返回 403，维持现状（靠 `orchestrator_merge` + 越界告警兜底）。

## 迁移既有仓库（可选，按需执行）

1. GitHub：`Settings → Transfer ownership → AIRTMETA`（由仓库 owner 操作）；
2. 改实例 `.env`：`GITHUB_REPOSITORY=AIRTMETA/<repo>`、`PROJECT_ID=AIRTMETA/<repo>`；
3. 重启实例，确认 `setup: none`；
4. 旧 URL 由 GitHub 301 跳转，历史链接不断；仓库 `created_at` 不因转移而变化（工时面板的「项目创建时间」保持稳定）；
5. 工时快照下一轮同步后 `project.id` 变为 `AIRTMETA/<repo>`。

> 迁移不是必须的：个人账号与组织可以混用，`projects.json` 里的 `id` 是项目名，与仓库 owner 无关。

## Consequences

- 新建组织仓库：面板 owner 填组织名即可，无需改代码或改令牌权限；
- 可见性从"逐个加协作者"变成"团队授权"，新增成员只需入团队；
- 若换用 fine-grained token，需授予该组织的 **Administration: read/write** 与 **Contents: read/write**，
  否则建仓或推送会 403；
- 组织 Free 计划的限制（无分支保护、Actions 额度）对私有仓库依旧生效。


## 执行记录（2026-12-03）

- 创建面板**移除「仓库 owner」字段**：仓库一律建在 `GATEWAY_OWNER` 指定的组织下（默认 `AIRTMETA`），API 仍接受 `owner` 覆盖；
- **三个既有仓库已迁移**：`lafinger-agent/{web-test,metahuman,web-test2}` → `AIRTMETA/{…}`（GitHub 保留旧地址 301）；
- 三个实例的 `GITHUB_REPOSITORY` 与 `PROJECT_ID` 已改为 `AIRTMETA/<repo>`，**必须 `--force-recreate`** 才生效（`restart` 不会重新读取 `.env`）；
- 迁移后验证：三实例 `setup: none`、`/timesheet` 的 `project.id` 均为 `AIRTMETA/<repo>`、计划数不变（4/3/1）；
- 仓库 `created_at` 迁移前后一致（11-16 / 11-24 / 12-02），印证"转移不改变创建时间"；
- 「GitHub 账号（协作者）」字段保留：它决定**写权限**（推 PR）与 `team.yml` 的岗位账号，组织/团队只解决读权限。
