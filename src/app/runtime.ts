/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { z } from 'zod'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, reasonText, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { planReference } from './result-routing.ts'
import { pullsOf } from '../sources/github-pull.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { cachedPlans, noteSheetError, plansOfEvent, RECONCILE_MS, refreshPlans } from './sheet-sync.ts'
import { appendEvent, writeProgress, type ProjectEvent } from './project-log.ts'
import { saveFeishuAttachments } from './feishu-inbox.ts'
import { bypassed, prFiles, readScopes, scopeConclusion, scopeViolations } from './scope-guard.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { stopEndNotices } from '../sources/stop-notices.ts'
import { collectPlan, findPlanForEnd, postTimesheet, timesheetMarkdown } from './timesheet-data.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  /** Serializes writes to docs/ so two events never race on the same file. */
  private projectLog: Promise<void> = Promise.resolve()
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
    effects.handle('attachment', payload => this.saveAttachment(payload), { retry: [2_000, 10_000], quiet: true })
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        lifetime: this.lifetime,
        closing: () => this.closing(), environment,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused() })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      // Timesheet snapshots use the same source the HTTP route builds, so cached numbers equal computed ones.
      const sheetSource = () => setup.configured() ? {
        cli: setup.deployment.github.cli, repository: setup.deployment.repository, tickets: store.tickets.list(),
        triggerOf: (triggerId: string) => store.triggers.get(triggerId),
        planLinkOf: (plan: number) => store.get(KV.planLink(plan)),
      } : undefined
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
            // Notify the ticket's conversations when a person stopped it, since the main Session ends it without a worker turn.
            for (const message of stopEndNotices(ended, request)) outbox.send(message)
            // A completed plan gets its four-timestamp lead time on the plan issue; reporting only, never changes the outcome.
            if (ended.ended?.outcome === 'completed') publishTimesheet(store, setup.deployment, ended)
            // A merge the gate never saw must not pass silently.
            if (ended.ended?.outcome === 'completed' || ended.ended?.outcome === 'merged') {
              void runtime.checkMergedScopes(ended).catch(error => console.error('[scope-guard] merged check failed: ' + String(error)))
            }
            for (const planNumber of plansOfEvent(store, event)) runtime.logProject({ type: 'plan_closed', plan: planNumber })
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => runtime.receive(trigger) }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources, commands,
        get deployment() { return setup.deployment },
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
      // Warm the snapshots shortly after start, then re-read the repository on a slow cycle to correct missed events.
      const warmSheets = setTimeout(() => {
        const source = sheetSource()
        let plans = cachedPlans(store) ?? []
        if (source) { try { plans = refreshPlans(store, source) } catch (error) { noteSheetError(store, error) } }
        void writeProgress(this.commands.withSignal(this.lifetime), plans)
          .catch(error => console.error('[project-log] progress failed: ' + String(error)))
      }, 15_000)
      warmSheets.unref?.()
      const reconcileSheets = setInterval(() => {
        const source = sheetSource()
        let plans = cachedPlans(store) ?? []
        if (source) { try { plans = refreshPlans(store, source) } catch (error) { noteSheetError(store, error) } }
        void writeProgress(this.commands.withSignal(this.lifetime), plans)
          .catch(error => console.error('[project-log] progress failed: ' + String(error)))
      }, RECONCILE_MS)
      reconcileSheets.unref?.()
      this.disposers.push(() => { clearTimeout(warmSheets); clearInterval(reconcileSheets) })
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult {
    const plan = trigger.source === 'github' ? planReference(trigger.text ?? '') : undefined
    const result = this.passes.receive(trigger)
    if (plan === undefined || result !== 'stored') return result
    const link = this.store.get(KV.planLink(plan))
    if (!link) return result
    const ticket = this.store.tickets.get(link.ticketId)
    if (!ticket || ticket.ended) return result
    // Feishu notices must not depend on the attach: a push reaches the thread either way.
    const pushed = trigger.meta as { kind?: string; number?: number; sha?: string; prAuthor?: string }
    if (pushed.kind === 'push') {
      try { this.notifyPush(ticket, trigger) } catch (error) { console.error('[push-notice] ' + String(error)) }
      void this.checkScope(ticket, trigger).catch(error => console.error('[scope-guard] failed: ' + String(error)))
      this.logProject({ type: 'pr_pushed', plan, ...(pushed.number ? { pr: pushed.number } : {}), ...(pushed.sha ? { sha: pushed.sha } : {}), ...(pushed.prAuthor ? { actor: pushed.prAuthor } : {}) })
    }
    // 附件入队落盘（effect 带重试）；坐标交给协调者自己读。
    if (pushed.kind === 'file' || pushed.kind === 'image' || typeof (pushed as { parentId?: string }).parentId === 'string') {
      try { this.effects.enqueue('attachment', trigger.id, { ticketId: ticket.id, triggerId: trigger.id }) }
      catch (error) { console.error('[attachment] ' + String(error)) }
    }
    try {
      const note = pushed.kind === 'push'
        ? `PR #${pushed.number ?? '?'} 推送了新提交（返工版本）：请在飞书话题里回帖说明已收到并 @ 需要重看或继续的人；PR 上也可以留一句。`
        : `Pull request for plan #${plan}: the role's submitted result`
      this.engine.attach(link.ticketId, trigger.id, note)
    } catch (error) {
      // The assessment result stands when the attach is refused, but the notices above already went out.
      console.error('[receive] attach failed: ' + String(error))
      return result
    }
    return 'stored'
  }

  /** 把飞书附件保存进工单工作区，并把结果告诉工单的飞书话题；失败只提示，不阻断工单。 */
  private async saveAttachment({ ticketId, triggerId }: { ticketId: string; triggerId: string }): Promise<void> {
    const ticket = this.store.tickets.get(ticketId)
    const trigger = this.store.triggers.get(triggerId)
    if (!ticket || !trigger) return
    const saved = await saveFeishuAttachments(this.commands.withSignal(this.lifetime), ticket, trigger)
    const channel = ticket.channels.find(item => item.source === 'feishu')
    if (!channel) return
    const detail = saved.length
      ? '附件已保存：' + saved.map(item => item.relative + '（' + Math.max(1, Math.round(item.bytes / 1024)) + ' KB）').join('、')
      : '附件保存失败：请重新发送，或确认机器人能下载该文件。'
    this.outbox.send({ id: key('attachment', ticket.id, trigger.id), kind: 'notice', channel, ticketId: ticket.id, text: detail })
  }

  /** Reports a pull request that changes files outside its role's scope; never blocks the attach. */
  private async checkScope(ticket: Ticket, trigger: Trigger): Promise<void> {
    if (!this.setup.configured()) return
    const meta = trigger.meta as { number?: number; sha?: string; prAuthor?: string }
    const channel = ticket.channels.find(item => item.source === 'feishu')
    if (!channel || !meta.number || !meta.sha || !meta.prAuthor) return
    const commands = this.commands.withSignal(this.lifetime)
    const scopes = await readScopes(commands, this.store)
    if (!scopes) {
      console.error('[scope-guard] settings/scopes.yml unavailable; skipped')
      return
    }
    if (bypassed(scopes, meta.prAuthor)) return
    const files = await prFiles(commands, meta.number)
    const bad = scopeViolations(scopes, meta.prAuthor, files)
    console.error(`[scope-guard] PR #${meta.number} by ${meta.prAuthor}: ${files.length} files, ${bad.length} violations`)
    if (!bad.length) return
    const role = scopes.users[meta.prAuthor] ?? '未登记账号'
    this.outbox.send({
      id: key('scope-alert', ticket.id, String(meta.number), meta.sha),
      kind: 'notice', channel, ticketId: ticket.id,
      text: [`PR #${meta.number} 越界改动（${role} ${meta.prAuthor}）：`, ...bad.map(file => `- ${file}`),
        '不在该岗位的允许范围内，scope 检查会阻断合并。'].join('\n'),
    })
  }
  /** Posts a push notice to the ticket's Feishu thread, so a push reaches Feishu even when the PR alone is commented. */
  private notifyPush(ticket: Ticket, trigger: Trigger): void {
    const meta = trigger.meta as { number?: number; sha?: string }
    const channel = ticket.channels.find(item => item.source === 'feishu')
    if (!channel || !meta.number || !meta.sha) return
    this.outbox.send({
      id: key('push-notice', ticket.id, String(meta.number), meta.sha),
      kind: 'notice', channel, ticketId: ticket.id,
      text: `PR #${meta.number} 有新提交（${meta.sha.slice(0, 7)}），返工版本已记录。`,
    })
  }
  /** Appends one project event to `docs/events.ndjson`, serialized so writes never race. */
  private logProject(event: ProjectEvent): void {
    if (!this.setup.configured()) return
    const commands = this.commands.withSignal(this.lifetime)
    this.projectLog = this.projectLog
      .then(() => appendEvent(commands, event))
      .catch(error => console.error('[project-log] failed: ' + String(error)))
  }
  idle(): Promise<void> { return this.passes.idle() }

  /** Flags a pull request merged while its scope check was not successful, so a bypass is never silent. */
  private async checkMergedScopes(ticket: Ticket): Promise<void> {
    if (!this.setup.configured()) return
    const channel = ticket.channels.find(item => item.source === 'feishu')
    if (!channel) return
    const commands = this.commands.withSignal(this.lifetime)
    for (const pull of pullsOf(ticket)) {
      const info = await commands.api(z.looseObject({ state: z.string(), head: z.looseObject({ sha: z.string() }) }), `pulls/${pull}`)
      if (info.state !== 'closed') continue
      const scope = await scopeConclusion(commands, info.head.sha)
      if (scope.ok) continue
      this.outbox.send({
        id: key('scope-bypass', ticket.id, String(pull)),
        kind: 'notice', channel, ticketId: ticket.id,
        text: `PR #${pull} 在 scope 检查未通过的情况下被合并（${scope.detail}），请人工复核。`,
      })
    }
  }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.assessor.stop()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
/**
 * Posts the four-timestamp lead time to the plan issue a completed ticket just closed.
 * Reporting only: a missing plan, an empty table or a failed GitHub call never changes the ticket's outcome.
 */
function publishTimesheet(store: Store, deployment: Deployment, ticket: Ticket): void {
  const endedAt = ticket.ended?.at
  if (!endedAt) return
  setImmediate(() => {
    try {
      const source = { cli: deployment.github.cli, repository: deployment.repository, tickets: store.tickets.list(),
        triggerOf: (triggerId: string) => store.triggers.get(triggerId),
        planLinkOf: (plan: number) => store.get(KV.planLink(plan)) }
      const plan = findPlanForEnd(source, endedAt)
      if (plan === undefined) return
      const collected = collectPlan(source, plan)
      if (collected && collected.roles.some(role => role.tasks.length)) postTimesheet(source, plan, timesheetMarkdown(collected))
    } catch (error) {
      void error
    }
  })
}



















