/**
 * 把飞书消息里的附件（文件或图片）保存进工单工作区，让协调者自己用 DSH 的能力读取：
 * 图片用 `read_image`，文档用 shell 调 `markitdown`。宿主只负责"把原件放到工作区 + 说明在哪"，
 * 不做正文解析，避免格式一多就要改宿主代码。
 *
 * 附件可能直接在本条消息上（文件消息），也可能在**父消息**上（"回复文件 + @"的常见用法）：
 * 后者先用 `im +messages-mget` 读回父消息内容，再按父消息的 message_id + file_key 下载。
 */
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Ticket, Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'

/** 超过这个大小的附件不落盘（宿主侧的安全边界，与设计文档的 20 MB 对齐）。 */
const MAX_BYTES = 20 * 1024 * 1024

export interface SavedAttachment {
  kind: 'file' | 'image'
  /** 相对工单工作区的路径，写进给协调者的提示里。 */
  relative: string
  name: string
  bytes: number
}

interface AttachmentMeta {
  kind?: string
  fileKey?: string
  imageKey?: string
  fileName?: string
  messageId?: string
  parentId?: string
}

/** 文件名只保留安全字符，避免路径穿越与非法字符。 */
function safeName(name: string): string {
  const base = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim()
  return (base || 'attachment').slice(-120)
}

/** 从父消息的 `messages-mget` 结果里取出附件；形状以字符串匹配为准，避免依赖具体字段层级。 */
function attachmentIn(raw: string): { kind: 'file' | 'image'; key: string; name?: string } | undefined {
  const fileKey = /"file_key"\s*:\s*"(file_[^"]+)"/.exec(raw)?.[1]
  const imageKey = /"image_key"\s*:\s*"(img_[^"]+)"/.exec(raw)?.[1]
  if (fileKey) return { kind: 'file', key: fileKey, name: /"file_name"\s*:\s*"([^"]+)"/.exec(raw)?.[1] }
  if (imageKey) return { kind: 'image', key: imageKey }
  return undefined
}

/**
 * 保存本条消息携带的附件（直接附件或父消息的附件），返回落盘清单；不是附件消息时返回空数组。
 * 失败只返回空数组：附件缺失不该阻止工单继续，协调者会在提示里看到"没有附件"。
 */
export async function saveFeishuAttachments(commands: Commands, ticket: Ticket, trigger: Trigger): Promise<SavedAttachment[]> {
  const meta = trigger.meta as AttachmentMeta
  const directory = ticket.execution?.directory
  if (trigger.source !== 'feishu' || !directory || !meta.messageId) return []

  let kind: 'file' | 'image' | undefined = meta.kind === 'image' ? 'image' : meta.kind === 'file' ? 'file' : undefined
  let key = kind === 'image' ? meta.imageKey : meta.fileKey
  let name = meta.fileName
  let messageId = meta.messageId

  // 回复一条附件消息：附件挂在父消息上，先读回父消息再决定下载目标。
  if (!key && meta.parentId) {
    const fetched = await commands
      .lark(['im', '+messages-mget', '--message-ids', meta.parentId, '--no-reactions', '--json'], directory)
      .catch(() => undefined)
    const found = fetched === undefined ? undefined : attachmentIn(JSON.stringify(fetched))
    if (found) {
      kind = found.kind
      key = found.key
      name = found.name ?? name
      messageId = meta.parentId
    }
  }
  if (!kind || !key || !messageId) return []

  const inbox = join(directory, 'inbox')
  await mkdir(inbox, { recursive: true })
  const fileName = kind === 'image' ? `${safeName(key)}.png` : safeName(name ?? key)
  const target = join(inbox, fileName)
  try {
    await commands.lark([
      'im', '+messages-resources-download', '--message-id', messageId, '--file-key', key,
      '--type', kind, '--output', target, '--as', 'bot',
    ], directory)
    const info = await stat(target)
    if (!info.isFile()) return []
    if (info.size > MAX_BYTES) return []
    return [{ kind, relative: `inbox/${fileName}`, name: fileName, bytes: info.size }]
  } catch {
    return []
  }
}
