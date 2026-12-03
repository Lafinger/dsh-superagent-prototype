# 飞书附件落盘：让协调者自己读文档

> 版本 v1.0 ｜ 状态：已实现（docx 实测通过）｜ 更新：2026-12-03

## Context

群成员会把需求、报价单、纪要当附件发到飞书群，并 @机器人 要求据此推进项目。
改造前：文件消息的 `content`（`{"file_key","file_name"}`）被当成一段 JSON 塞进触发器文本，
模型看不到正文；`read_image` 虽由 `dsh-tool-fs` 提供，但没有文件落在工作区也无处可读。

前提事实（2026-12 核实）：

- `lark-cli im +messages-resources-download` 可直接按 `message_id + file_key` 下载附件；
- worker 预设已含 `tool-fs`（提供 `read` / **`read_image`**）与 `shell`；
- 模型 `deepseek-v4.1-flash-1017` 已声明 `input: [text, image]`。

## Decision

宿主只做"把原件放进工作区 + 告诉协调者在哪"，**不在宿主解析正文**：

| 层 | 职责 |
|---|---|
| `feishu-trigger.ts` | 识别 `file_key` / `image_key`，文本渲染成「[附件] 合同.docx」，并把 `kind/fileKey/fileName/imageKey/parentId` 写进 `meta` |
| `feishu-inbox.ts` | 下载到工单工作区 `inbox/`（20 MB 上限、文件名安全化）；**回复消息**时先用 `im +messages-mget` 读回父消息再下载 |
| `runtime.receive` | 附件或带 `parentId` 的消息 → 入队 `attachment` effect（`retry: [2s,10s]`，`quiet`）|
| `attachment` effect | 落盘后向工单飞书话题回「附件已保存：inbox/…（xx KB）」；失败只提示，不阻断工单 |
| Worker | 图片用 `read_image`；`.docx/.xlsx/.pptx/文本 pdf` 先 `markitdown` 再 `read`；扫描件明确回"请提供可复制文字的版本" |
| 镜像 | `docker/Dockerfile` 增加 `python3-pip` + `markitdown[docx,xlsx,pptx,pdf]` |

## Considered Options

| 方案 | 未采用原因 |
|---|---|
| 宿主解析全文再塞进上下文（方案 A）| 大文件撑爆上下文；每加一种格式都要改宿主代码 |
| 只给路径、完全靠模型自觉（纯 B）| 实测模型会跳过；加"effect 落盘 + 群里回执"才可靠 |
| 引入 LibreOffice / `skill-office` | 体积 +1 GB、启动慢；我们要的是"读懂"，不是"转换/渲染 Office" |
| 建 OCR 管道 | 本期不做；扫描件先明确拒绝，留待 P2 用飞书 OCR |

## Consequences

- 触发方式：**必须 @机器人**（未被 @ 的文件不进管道，避免聊天噪声）；
- 附件进 `inbox/` 后，协调者能用 DSH 原生能力（`read_image` + `markitdown`）处理，宿主不再随格式增长；
- 实测：`数字人语音交互演示程序POC需求说明v1.0.docx` → `inbox/需求说明.md`（12,397 字符），草案内容与文档一致；
- 已知边界：**未实测** xlsx / pdf / 图片三类；扫描件不支持；`markitdown` 目前依赖镜像层（未重建镜像时是运行时安装，容器重建会丢）。

## 关联

- 研究与本表：`设计/飞书资料管道研究.md`（含 A–E 五方案对比与选型结论）；
- 设计来源：`设计/飞书文件附件处理.md`（v2 设计，已被本次实现取代部分结论）。
