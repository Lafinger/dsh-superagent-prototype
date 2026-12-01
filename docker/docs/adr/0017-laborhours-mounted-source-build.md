# 工时工作台改为挂载源码、启动时构建（不重建镜像）

> 版本 v1.0 ｜ 状态：已实现 ｜ 更新：2026-12-01

## Context

LaborHours 工作台原先由它自己仓库里的 `docker/Dockerfile` 两阶段构建：构建阶段 `pnpm install` + `umi build`，
运行镜像只带 `dist/`、`serve.cjs` 与少量 `.mjs`。带来的问题：

- 仓库每次更新都要 `docker build`（下载依赖 + umi 构建，数分钟）；
- 同一台机器上出现第二套部署方式（本项目 `docker/` 目录统一管理其它容器），排查时要记两套命令；
- 专用镜像 `laborhours/workbench:local` 只能靠重建保持最新，容易忘记更新。

## Decision

把工作台纳入本仓库 `docker/laborhours/` 统一管理，**镜像只提供运行时**：

| 项 | 做法 |
|---|---|
| 镜像 | 通用 `node:22-alpine`，**不再产出专用镜像** |
| 源码 | 宿主 `LaborHours` 仓库挂载到 `/app`（`LABORHOURS_SRC` 可覆盖）|
| 依赖 | `pnpm install` 在**容器启动时**执行，仅在 `pnpm-lock.yaml` 校验和变化或首次运行时安装；装在命名卷 `laborhours-modules` |
| store | `--store-dir /pnpm-store`（命名卷）；放到 Windows 挂载目录会 `ERR_PNPM_EIO` |
| 构建 | 每次启动都 `umi setup && umi build`，产物 `workbench/dist` 写回宿主仓库（已被 `.gitignore` 忽略）|
| 运行 | `node serve.cjs`，监听 `9014`，健康检查 `wget --spider` |

更新流程因此变成 `git pull` + `docker compose up -d --force-recreate`，**不涉及镜像构建**。

## Considered Options

| 方案 | 未采用原因 |
|---|---|
| 保留 Dockerfile 构建 | 与"仓库更新不重建镜像"直接冲突 |
| 宿主构建后容器只服务 | 要求宿主装 Node 22 + pnpm，且构建命令散落在宿主；容器启动时构建更自洽 |
| 镜像内只装依赖、挂载 dist | 仍需宿主构建，且 dist 与源码可能不一致 |

## Consequences

- 仓库更新到生效：`--force-recreate` 约 4 秒（依赖已就绪时），比重新构建镜像快一个数量级；
- 启动时构建使容器启动变慢（首次 3–5 分钟），健康检查 `start_period` 设为 300 秒；
- 依赖与 store 都在命名卷里，宿主仓库只多出被忽略的 `dist/`；
- 与 `docker/gateway` 采用同一模式，`docker/` 目录下所有组件职责一致；
- 回滚方式：把 `LABORHOURS_SRC` 指向旧检出，或 `git checkout` 旧提交后重启容器。
