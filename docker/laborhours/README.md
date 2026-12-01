# LaborHours 工时工作台（容器化运行）

与 `../gateway` 同样的思路：**镜像只提供运行时，应用代码从宿主挂载并在容器启动时构建**，
因此 LaborHours 仓库更新后只需重启容器，**不需要重建镜像**。

## 组成

| 文件 | 作用 |
|---|---|
| `docker-compose.yml` | `node:22-alpine` + 挂载源码 + 端口 9014 + 健康检查 |
| `entrypoint.sh` | 依赖按 lock 安装 → `umi build` → `node serve.cjs` |
| `.env`（可选）| 覆盖源码路径、端口绑定、pnpm 版本等 |

## 启动 / 停止

```powershell
cd docker\laborhours
docker compose up -d          # 启动（首次会装依赖 + 构建，约 3–5 分钟）
docker compose logs -f        # 看构建与启动日志
docker compose stop           # 停止
```

访问：`http://192.168.2.170:9014/`

## 仓库更新后的更新流程（不重建镜像）

```powershell
cd C:\Users\cjh13\Desktop\项目管理工作台\LaborHours
git pull
cd ..\dsh-superagent\dsh-superagent-prototype\docker\laborhours
docker compose up -d --force-recreate
```

容器重启时会：

1. 比较 `pnpm-lock.yaml` 的校验和 → 只在**变化或首次**时 `pnpm install`（依赖装在命名卷里）；
2. 每次都对 `workbench/` 重新 `umi build`（产物写回宿主仓库的 `workbench/dist`）；
3. `node serve.cjs` 起服务。

实测：依赖已就绪时，`--force-recreate` 到健康约 **4 秒**（umi 构建走缓存）。

## 目录与卷

| 宿主 | 容器 | 说明 |
|---|---|---|
| `../../../../LaborHours`（默认）| `/app` | 源码，`LABORHOURS_SRC` 可覆盖 |
| 命名卷 `laborhours-modules` | `/app/node_modules` | 依赖，仓库目录保持干净 |
| 命名卷 `laborhours-store` | `/pnpm-store` | pnpm 全局 store（放 Windows 挂载会 EIO）|

> `workbench/dist` 由构建生成、写回宿主源码目录；它已被仓库 `.gitignore` 忽略。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `LABORHOURS_SRC` | `../../../../LaborHours` | 源码目录 |
| `LABORHOURS_BIND` | `0.0.0.0` | 宿主监听地址；只给本机用可设 `127.0.0.1` |
| `PNPM_VERSION` | `10.21.0` | 容器内安装的 pnpm 版本 |
| `NPM_REGISTRY` | `https://registry.npmmirror.com` | 依赖源 |
| `GSXT_GATEWAY_ORIGIN` | `http://192.168.2.170:3090` | 工作台调用的网关地址 |

## 与旧部署的差异

| 项 | 旧（`docker/Dockerfile`）| 现 |
|---|---|---|
| 构建时机 | 镜像构建时 `umi build` | **容器启动时** |
| 仓库更新 | 重新 `docker build`（数分钟）| `docker compose up -d --force-recreate`（秒级）|
| 镜像 | 专用镜像 `laborhours/workbench:local` | 通用 `node:22-alpine`，**不再产生专用镜像** |

> 旧容器 `laborhours-workbench` 与旧镜像 `laborhours/workbench:local` 已删除。
