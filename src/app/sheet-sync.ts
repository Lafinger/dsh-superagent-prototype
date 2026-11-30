/**
 * Materialized timesheet snapshots: compute a plan once, serve reads from KV, and refresh on domain events
 * or by a reconciliation pass. Reads never touch GitHub, so a slow or unreachable repository cannot fail them.
 */
import { KV } from '../kv.ts'
import type { PlanTimesheet } from '../sources/timesheet.ts'
import { planReference } from './result-routing.ts'
import type { Store } from './store.ts'
import { collectAllPlans, collectPlan, type TimesheetSource } from './timesheet-data.ts'

/** How often the whole repository is re-read to correct events that never arrived. */
export const RECONCILE_MS = 10 * 60_000
/** Refreshes of the same plan within this window collapse into one. */
const DEBOUNCE_MS = 2_000

/** Snapshots of one plan, or of every indexed plan; undefined when none is complete yet. */
export function cachedPlans(store: Store, plan?: number): PlanTimesheet[] | undefined {
  if (plan !== undefined) {
    const one = store.get(KV.timesheet.plan(plan))
    return one ? [one] : undefined
  }
  const index = store.get(KV.timesheet.index)
  if (!index?.plans.length) return undefined
  const plans = index.plans.map(number => store.get(KV.timesheet.plan(number))).filter((item): item is PlanTimesheet => !!item)
  return plans.length === index.plans.length ? plans : undefined
}

/** When the served snapshots were computed, for the response's `cached_at`. */
export function snapshotAt(store: Store): string | undefined { return store.get(KV.timesheet.index)?.at }

/** Whether the last refresh failed, so a read can report its snapshot as stale. */
export function sheetStale(store: Store): boolean { return !!store.get(KV.timesheet.status)?.error }

/** Records a failed refresh without discarding the snapshots reads still serve. */
export function noteSheetError(store: Store, error: unknown): void {
  store.set(KV.timesheet.status, { at: new Date().toISOString(), error: String(error) })
}

/** Recomputes one plan, or every plan, and stores the snapshots; returns what it computed. */
export function refreshPlans(store: Store, source: TimesheetSource, plan?: number): PlanTimesheet[] {
  const computed = plan === undefined
    ? collectAllPlans(source)
    : [collectPlan(source, plan)].filter((item): item is PlanTimesheet => !!item)
  if (!computed.length) return []
  const at = new Date().toISOString()
  store.atomic(() => {
    for (const snapshot of computed) store.set(KV.timesheet.plan(snapshot.number), snapshot)
    const carried = plan === undefined ? [] : (store.get(KV.timesheet.index)?.plans ?? []).filter(number => number !== plan)
    const plans = [...new Set([...carried, ...computed.map(snapshot => snapshot.number)])].sort((a, b) => a - b)
    store.set(KV.timesheet.index, { at, plans })
    store.set(KV.timesheet.status, { at })
  })
  return computed
}

/**
 * Collapses bursts of events into one refresh per plan. Refreshes run on a timer, so the GitHub read
 * never blocks the domain transaction that emitted the event.
 */
export function sheetScheduler(store: Store, source: () => TimesheetSource | undefined): (plans: readonly number[]) => void {
  const pending = new Map<number, NodeJS.Timeout>()
  return plans => {
    for (const plan of plans) {
      if (pending.has(plan)) continue
      const timer = setTimeout(() => {
        pending.delete(plan)
        const resolved = source()
        if (!resolved) return
        try { refreshPlans(store, resolved, plan) } catch (error) { noteSheetError(store, error) }
      }, DEBOUNCE_MS)
      timer.unref?.()
      pending.set(plan, timer)
    }
  }
}

/** Plans a domain event touches: its ticket's plan link, or the plan its trigger text names. */
export function plansOfEvent(store: Store, event: { type: string; data: Record<string, unknown> }): number[] {
  const planOfTicket = (ticketId: string): number[] => ticketId
    ? store.keys(KV.planLink)
      .map(key => Number(key.slice(KV.planLink.prefix.length)))
      .filter(plan => store.get(KV.planLink(plan))?.ticketId === ticketId)
    : []
  switch (event.type) {
    case 'ticket.created':
    case 'ticket.resumed':
    case 'ticket.ended':
    case 'assignment.ended':
      return planOfTicket(String(event.data.ticketId ?? ''))
    case 'trigger.received': {
      const trigger = store.triggers.get(String(event.data.triggerId ?? ''))
      const plan = trigger ? planReference(trigger.text ?? '') : undefined
      return plan === undefined ? [] : [plan]
    }
    default: return []
  }
}
