# 端口映射与 WSL 重启（Windows + Docker Desktop）

> 适用：本机所有 `ports:` 发布出来的端口（当前是网关 `3090`、工时工作台 `9014`）
> 配套脚本：`docker/check-ports.ps1`

## 一、先说结论

`ports:` 的端口映射**不是容器自己做的**。Windows 上由 Docker Desktop 的后台进程 `com.docker.backend`
在宿主监听端口，再通过 WSL2 虚拟机的通道转发进容器：

```
浏览器 / Invoke-WebRequest
        │  TCP 192.168.2.170:3090
        ▼
com.docker.backend（Windows 进程，真正的 LISTENING 者）
        │  WSL2 通道
        ▼
docker-desktop 发行版（Docker 引擎在这里）
        │  docker 网络
        ▼
容器 :3090
```

验证方式：`netstat -ano | findstr :3090` 里的 PID，对应的进程是 `com.docker.backend`。

## 二、`wsl --shutdown` 后为什么可能失效

1. `wsl --shutdown` 终止**所有** WSL 发行版，包括引擎所在的 `docker-desktop`；
2. 引擎被强杀 → 容器、网络命名空间、WSL2 通道全部消失；
3. Docker Desktop 重新拉起引擎后，**宿主侧的监听偶尔处于"已绑定但无后端"的僵死状态**：

| 现象 | 表现 |
|---|---|
| `docker port <容器>` | 仍显示 `3090/tcp -> 192.168.2.170:3090` |
| `docker ps` | 容器 `Up`、`healthy` |
| 容器内 `wget 127.0.0.1:3090/healthz` | 正常 |
| 宿主 / 局域网访问 | **连接被接受后重置，或直接超时** |
| 容器 → 宿主 IP（hairpin）| 同样失败（走同一条通道）|

## 三、为什么内部通信不受影响

| 通信方式 | 经过宿主转发层 | 受 `wsl --shutdown` 影响 |
|---|---|---|
| 容器 ←→ 容器（网络别名，如 `web-test:3080`）| 否，全在 VM 内的 bridge 网络 | 否 |
| 宿主 / 局域网 → 容器（`ports:`）| **是** | **是** |

所以典型症状是：**只有发布出来的端口不通，容器之间的调用链是好的**。
（本项目的 web-test / metahuman 不发布宿主端口，因此完全不受影响。）

## 四、检查

```powershell
pwsh -File docker/check-ports.ps1
```

脚本按四层判断，并给出对应修复：

| 检查层 | 手段 |
|---|---|
| 容器在跑？ | `docker ps --filter name=…` |
| 端口发布了吗？ | `docker port` |
| **宿主真能拿到响应？** | **真实 HTTP 请求**（`Invoke-WebRequest -NoProxy`），打印状态码与耗时 |
| 容器内应用起来了吗？ | `docker exec … wget 127.0.0.1:<port>` |

> 早先版本只用 `Test-NetConnection` 判断"宿主可达"，会漏掉本文描述的这种**半坏状态**：
> TCP 能建立、请求发得出去、响应回不来。现在以 HTTP 实测为准。

判定逻辑：

- 容器自检 `ok` + 宿主不可达 → **转发层坏了**；
- 容器自检失败 → 应用没起来，看 `docker logs`；
- `docker port` 为空 → compose 的 `ports` 段有问题。

手工快速判断：

```powershell
Test-NetConnection 192.168.2.170 -Port 3090     # TcpTestSucceeded 为 False → 转发层
docker exec dsh-timesheet-gateway-gateway-1 wget -qO- http://127.0.0.1:3090/healthz   # 正常 → 佐证
```

## 五、恢复

| 手段 | 命令 | 代价 |
|---|---|---|
| **重建容器（首选）** | `docker compose -f docker/docker-compose.gateway.yml up -d --force-recreate` | 秒级，仅重启该容器 |
| 重启 Docker Desktop 服务 | `Restart-Service com.docker.service`（管理员）| 所有容器重启 |
| 退出并重开 Docker Desktop | 托盘菜单 Quit → 启动 | 所有容器重启 |

> 重建只影响**有 `ports:` 的容器**；web-test / metahuman 不需要动。

## 六、预防

1. 有对外端口在跑时**尽量不要 `wsl --shutdown`**；确需关闭，先 `docker compose down`，再起时 `up -d`；
2. 每次 WSL 重启后，对发布端口各跑一次 `docker compose up -d --force-recreate`；
3. 定期（或怀疑时）跑一次 `docker/check-ports.ps1`；
4. 记住这条经验：**容器健康 ≠ 端口可用**，要看宿主侧。

