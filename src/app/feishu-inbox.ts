/**
 * 把飞书消息里的附件（文件或图片）保存进工单工作区，让协调者自己用 DSH 的能力读取：
 * 图片用 `read_image`，文档用 shell 调 `markitdown`。宿主只负责"把原件放到工作区 + 说明在哪"，
 * 不做正文解析，避免格式一多就要改宿主代码。
 */
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Ticket, Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'

/** 单条消息最多保存的附件数，与飞书一条消息的附件数量上限一致。 */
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
}

/** 文件名只保留安全字符，避免路径穿越与非法字符。 */
function safeName(name: string): string {
  const base = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim()
  return (base || 'attachment').slice(-120)
}

/**
 * 保存本条消息携带的附件，返回落盘清单；不是附件消息时返回空数组。
 * 失败只返回空数组：附件缺失不该阻止工单继续，协调者会在提示里看到"没有附件"。
 */
export async function saveFeishuAttachments(commands: Commands, ticket: Ticket, trigger: Trigger): Promise<SavedAttachment[]> {
  const meta = trigger.meta as AttachmentMeta
  const directory = ticket.execution?.directory
  if (trigger.source !== 'feishu' || !directory || !meta.messageId) return []
  const kind = meta.kind === 'image' ? 'image' : meta.kind === 'file' ? 'file' : undefined
  const key = kind === 'image' ? meta.imageKey : meta.fileKey
  if (!kind || !key) return []
  const inbox = join(directory, 'inbox')
  await mkdir(inbox, { recursive: true })
  const name = kind === 'image' ? `${safeName(key)}.png` : safeName(meta.fileName ?? key)
  const target = join(inbox, name)
  try {
    await commands.lark([
      'im', '+messages-resources-download', '--message-id', meta.messageId, '--file-key', key,
      '--type', kind, '--output', target, '--as', 'bot',
    ], directory)
    const info = await stat(target)
    if (!info.isFile()) return []
    if (info.size > MAX_BYTES) return []
    return [{ kind, relative: `inbox/${name}`, name, bytes: info.size }]
  } catch {
    return []
  }
}


