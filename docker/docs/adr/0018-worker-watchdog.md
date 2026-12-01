# 看门狗：投递后未开跑的工单自动重启回合

> 版本 v1.0 ｜ 状态：已实现 ｜ 更新：2026-12-01

## Context

2026-12-01 18:00 前后出现过一次真实故障：需求方在飞书说"都审核了，可以关闭计划"，
消息确实被投递给了协调者（`undelivered` 为空、Input 已进会话），但那个回合在 18:03 停止推进，
**既没有回帖、也没有任何输出**，assignment 一直停在 `running`。人工重启实例（`executor.resume()`）后
它才继续把收尾做完，晚了 13 分钟。

当时的日志满是 GitHub 的 TLS 超时；也就是说，"回合静默中断"本身没有信号，只能靠人发现。

## Decision

在 `DshExecutor` 里加一个看门狗，每分钟检查一次：

| 条件 | 处置 |
|---|---|
| 工单有 `running` assignment，且 **Input 已投递**（记录了投递时间）| 关注 |
| 该工单的 worker 会话状态是 `running` | 说明它正在干活，清除标记，不管 |
| 会话不是 `running`，且距投递已超过 **8 分钟** | 视为卡住：打断这个工单的回合并让引擎重新派发 |

打断动作复用 `resume()` 的**单工单**版本：

```ts
agents.get(workerSessionId(ticket.id))?.cancel({ kind: 'user' }, { keepInbox: true })
stopWork(ticket.id, 'the watchdog found no progress', true)
engine.assignmentInterrupted(ticket.id, assignment.id)
```

`keepInbox: true` 保证输入不丢，引擎重新派发后 Worker 仍会读到它。

stall 窗口可用环境变量 `SUPERAGENT_WATCHDOG_STALL_MS` 调整（默认 8 分钟）；定时器 `unref()`，
回调整体包 try/catch，失败只记日志、不影响主流程。

## Considered Options

| 方案 | 未采用原因 |
|---|---|
| 直接周期性调用 `executor.resume()` | 它是**全局**的：会把所有正在干活的工单一起打断 |
| 用"会话事件流是否增长"判断 | 空闲等人都不会产生事件，会把正常的等待误判为卡住 |
| 用"会话文件 mtime"判断 | 依赖 DSH 的落盘实现，换个版本就失效 |
| 断开长时间无响应的会话（超时上限）| 与业务时长耦合，长任务（构建、长 PR 审查）会被误杀 |

最终选"**已投递 + 会话未 running + 超过窗口**"这一组条件：只处理"消息递到手却没开跑"，不碰正在干活或正常等人的工单。

## Consequences

- 这类故障从"必须有人发现并重启"变成"最多 8 分钟后自动恢复"；
- 误报代价低：打断只影响该工单，输入保留在收件箱，重新派发后继续；
- 每次触发都会在日志留下 `[watchdog] ticket …` 一行，便于统计频率；
- 已知边界：Worker 正在 `running` 但**内部卡死**（例如死循环等待）不在覆盖范围——那种情况需要人工介入；
- 如果频繁触发，说明上游（模型或 GitHub 连接）不稳，应查根因而不是调小窗口。
