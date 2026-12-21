export * as SessionSleep from "./sleep"

import { and, desc, eq, isNull, lte, ne, or, sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import type { Database } from "../database/database"
import { Identifier } from "../id/id"
import { statics } from "../schema"
import { MessageID } from "../v1/session"
import { SessionSchema } from "./schema"
import { SessionSleepTable, SessionTable } from "./sql"

type DatabaseService = Database.Interface["db"]

/** `refused` rows are audit-only arm-time refusals: never pending, never delivered. */
export type Status = "pending" | "fired" | "timed_out" | "failed" | "cancelled" | "refused"

/** Statuses whose wake message must still be delivered to the session. */
const UNDELIVERED: readonly Status[] = ["fired", "timed_out", "failed"]

/** Broken checks (bad exit code, timeout, command not found, silent exit 1) before a trigger disarms itself and reports. */
export const MAX_BROKEN_CHECKS = 5

/**
 * Narrows to a state trigger, whose check is `observe | predicate` with
 * `met_example` proven at arm time. Anything else is a legacy single-string
 * condition row.
 */
export const isStateTrigger = (
  trigger: Trigger,
): trigger is Trigger & { readonly observe: string; readonly predicate: string; readonly metExample: string } =>
  trigger.observe !== undefined && trigger.predicate !== undefined && trigger.metExample !== undefined

/** Delivery attempts before redelivery gives up and only logs. */
export const MAX_DELIVER_ATTEMPTS = 5

export const ID = Schema.String.pipe(
  Schema.brand("SessionSleep.ID"),
  statics((schema) => ({ ascending: () => schema.make(Identifier.ascending("sleep")) })),
)
export type ID = Schema.Schema.Type<typeof ID>

/** Deterministic wake message id per trigger, so redelivery cannot duplicate prompts. */
export const wakeMessageID = (row: { readonly id: ID }) => MessageID.make(`msg_sleep_${row.id}`)

export interface Trigger {
  readonly id: ID
  readonly sessionID: SessionSchema.ID
  /** Legacy single-string check. Empty for state triggers. */
  readonly condition: string
  /** State-trigger check (all three set together; undefined for legacy rows). */
  readonly observe?: string
  readonly predicate?: string
  readonly metExample?: string
  /** The agent-authored check, JSON-encoded (a SleepCheck variant). Undefined for rows armed before typed checks. */
  readonly variant?: string
  readonly description: string
  readonly intervalMs: number
  readonly checkTimeoutMs: number
  /** Epoch ms; the trigger wakes with a timeout notice after this point. */
  readonly deadline: number
  readonly cwd: string
  readonly shell?: string
  /** loop_forever arms: re-armed with the same check when a turn ends without a new sleep_until. */
  readonly loopForever: boolean
  readonly nextCheckAt: number
  /** Broken checks since arming — not consecutive, despite the legacy column name. At MAX_BROKEN_CHECKS the trigger disarms. */
  readonly consecutiveFailures: number
  readonly lastOutput?: string
  readonly status: Status
  readonly messageID?: string
  readonly deliveredAt?: number
  readonly deliverAttempts: number
  readonly timeCreated: number
  readonly timeFinished?: number
}

type Row = typeof SessionSleepTable.$inferSelect

const fromRow = (row: Row): Trigger => ({
  id: ID.make(row.id),
  sessionID: SessionSchema.ID.make(row.session_id),
  condition: row.condition,
  ...(row.observe === null || row.predicate === null || row.met_example === null
    ? {}
    : { observe: row.observe, predicate: row.predicate, metExample: row.met_example }),
  ...(row.variant === null ? {} : { variant: row.variant }),
  description: row.description,
  intervalMs: row.interval_ms,
  checkTimeoutMs: row.check_timeout_ms,
  deadline: row.deadline,
  cwd: row.cwd,
  ...(row.shell === null ? {} : { shell: row.shell }),
  loopForever: row.loop_forever,
  nextCheckAt: row.next_check_at,
  consecutiveFailures: row.consecutive_failures,
  ...(row.last_output === null ? {} : { lastOutput: row.last_output }),
  status: row.status,
  ...(row.message_id === null ? {} : { messageID: row.message_id }),
  ...(row.delivered_at === null ? {} : { deliveredAt: row.delivered_at }),
  deliverAttempts: row.deliver_attempts,
  timeCreated: row.time_created,
  ...(row.time_finished === null ? {} : { timeFinished: row.time_finished }),
})

/**
 * Arms a trigger. One armed trigger per session: any previous pending row is
 * cancelled so re-arming from the LLM always has replace semantics.
 */
export const arm = Effect.fn("SessionSleep.arm")(function* (
  db: DatabaseService,
  input: {
    readonly id: ID
    readonly sessionID: SessionSchema.ID
    /** Legacy single-string check; omitted for state triggers. */
    readonly condition?: string
    readonly observe?: string
    readonly predicate?: string
    readonly metExample?: string
    readonly variant?: string
    readonly description: string
    readonly intervalMs: number
    readonly checkTimeoutMs: number
    readonly deadline: number
    readonly cwd: string
    readonly shell?: string
    /** loop_forever arms: re-armed with the same check when a turn ends without a new sleep_until. */
    readonly loopForever?: boolean
    readonly nextCheckAt: number
  },
) {
  const now = Date.now()
  yield* db
    .update(SessionSleepTable)
    .set({ status: "cancelled", time_finished: now, time_updated: now })
    .where(and(eq(SessionSleepTable.session_id, input.sessionID), eq(SessionSleepTable.status, "pending")))
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionSleepTable)
    .values({
      id: input.id,
      session_id: input.sessionID,
      // Legacy rows carry the condition text; state rows leave it empty and
      // fill observe/predicate/met_example instead.
      condition: input.condition ?? "",
      ...(input.observe === undefined ? {} : { observe: input.observe }),
      ...(input.predicate === undefined ? {} : { predicate: input.predicate }),
      ...(input.metExample === undefined ? {} : { met_example: input.metExample }),
      ...(input.variant === undefined ? {} : { variant: input.variant }),
      description: input.description,
      interval_ms: input.intervalMs,
      check_timeout_ms: input.checkTimeoutMs,
      deadline: input.deadline,
      cwd: input.cwd,
      ...(input.shell === undefined ? {} : { shell: input.shell }),
      loop_forever: input.loopForever === true,
      next_check_at: input.nextCheckAt,
      status: "pending",
      time_created: now,
      time_updated: now,
    })
    .run()
    .pipe(Effect.orDie)
  const row = yield* db
    .select()
    .from(SessionSleepTable)
    .where(eq(SessionSleepTable.id, input.id))
    .get()
    .pipe(Effect.orDie)
  return fromRow(row!)
})

/** Whether a revert is staged for the session. Undoing a message pauses the
 * session's autonomous triggers: a staged revert means the user discarded the
 * current branch, so firing a trigger (or delivering a pending wake) would
 * make the session work on that discarded branch invisibly. Paused triggers
 * resume once the next user prompt clears the revert. */
export const reverted = Effect.fn("SessionSleep.reverted")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select({ revert: SessionTable.revert })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  return row?.revert != null
})

/** Most recent trigger for a session, regardless of status. Ids are ascending
 * identifiers, so they break ties between arms created in the same millisecond.
 * Audit-only refused rows are skipped so they can never shadow the real trigger. */
export const get = Effect.fn("SessionSleep.get")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  const row = yield* db
    .select()
    .from(SessionSleepTable)
    .where(and(eq(SessionSleepTable.session_id, sessionID), ne(SessionSleepTable.status, "refused")))
    .orderBy(desc(SessionSleepTable.time_created), desc(SessionSleepTable.id))
    .get()
    .pipe(Effect.orDie)
  return row === undefined ? undefined : fromRow(row)
})

/**
 * Armed triggers across all directories. Status endpoints overlay these over
 * the in-memory status map so the sleeping badge survives restarts - the
 * armed state is durable, its visibility should be too. Unscoped on purpose:
 * status stores are sessionID-keyed and each directory view picks its own
 * sessions, so extra entries for other directories are harmless while a
 * missing entry leaves the badge dark.
 */
export const pendingAll = Effect.fn("SessionSleep.pendingAll")(function* (db: DatabaseService) {
  const rows = yield* db
    .select({
      sessionID: SessionSleepTable.session_id,
      description: SessionSleepTable.description,
      deadline: SessionSleepTable.deadline,
      next_check_at: SessionSleepTable.next_check_at,
      interval_ms: SessionSleepTable.interval_ms,
      loop_forever: SessionSleepTable.loop_forever,
      consecutive_failures: SessionSleepTable.consecutive_failures,
      variant: SessionSleepTable.variant,
    })
    .from(SessionSleepTable)
    .where(eq(SessionSleepTable.status, "pending"))
    .all()
    .pipe(Effect.orDie)
  return rows.map((row) => ({
    sessionID: SessionSchema.ID.make(row.sessionID),
    description: row.description,
    wakeAt: row.deadline,
    nextCheckAt: row.next_check_at,
    intervalMs: row.interval_ms,
    loopForever: row.loop_forever,
    brokenChecks: row.consecutive_failures,
    variant: row.variant ?? undefined,
  }))
})

/**
 * Deadline sweep: finalizes every pending trigger whose deadline has passed,
 * regardless of the scheduler loop's health. This is what makes limbo waiting
 * impossible by construction — even a dead or wedged loop cannot hold a
 * session past its own timeout once anything (tick, status poll, delivery
 * scan) touches the table. Row-level claims in `finish` keep concurrent
 * callers safe.
 */
export const sweepOverdue = Effect.fn("SessionSleep.sweepOverdue")(function* (db: DatabaseService, now: number) {
  const rows = yield* db
    .select()
    .from(SessionSleepTable)
    .where(and(eq(SessionSleepTable.status, "pending"), lte(SessionSleepTable.deadline, now)))
    .limit(64)
    .all()
    .pipe(Effect.orDie)
  let swept = 0
  for (const raw of rows) {
    const row = fromRow(raw)
    const claimed = yield* finish(db, row.id, "timed_out", wakeMessageID(row))
    if (claimed) swept += 1
  }
  return swept
})

/** Most recent triggers for a session, newest first — used by the re-arm budget. Includes audit-only refused rows. */
export const history = Effect.fn("SessionSleep.history")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  limit = 64,
) {
  const rows = yield* db
    .select()
    .from(SessionSleepTable)
    .where(eq(SessionSleepTable.session_id, sessionID))
    .orderBy(desc(SessionSleepTable.time_created), desc(SessionSleepTable.id))
    .limit(limit)
    .all()
    .pipe(Effect.orDie)
  return rows.map(fromRow)
})

export const cancel = Effect.fn("SessionSleep.cancel")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  const now = Date.now()
  const claimed = yield* db
    .update(SessionSleepTable)
    .set({ status: "cancelled", time_finished: now, time_updated: now })
    .where(
      and(
        eq(SessionSleepTable.session_id, sessionID),
        eq(SessionSleepTable.status, "pending"),
        isNull(SessionSleepTable.delivered_at),
      ),
    )
    .returning({ id: SessionSleepTable.id })
    .get()
    .pipe(Effect.orDie)
  return claimed !== undefined
})

/**
 * Breaks a loop_forever chain: clears the flag on the session's most recent
 * fired/timed_out trigger so the end-of-turn auto re-arm stops. sleep_cancel
 * uses this when no pending trigger exists — during a wake turn the agent's
 * explicit "stop watching" must not be undone by the next settleIdle.
 * Arming any new trigger without loop_forever breaks the chain the same way.
 */
export const stopLoop = Effect.fn("SessionSleep.stopLoop")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const latest = yield* get(db, sessionID)
  if (!latest?.loopForever) return false
  if (latest.status !== "fired" && latest.status !== "timed_out") return false
  const now = Date.now()
  yield* db
    .update(SessionSleepTable)
    .set({ loop_forever: false, time_updated: now })
    .where(eq(SessionSleepTable.id, latest.id))
    .run()
    .pipe(Effect.orDie)
  return true
})

/** Pending triggers whose check is due at or before `now`. */
export const due = Effect.fn("SessionSleep.due")(function* (db: DatabaseService, now: number, limit = 64) {
  const rows = yield* db
    .select()
    .from(SessionSleepTable)
    .where(and(eq(SessionSleepTable.status, "pending"), lte(SessionSleepTable.next_check_at, now)))
    .orderBy(SessionSleepTable.next_check_at)
    .limit(limit)
    .all()
    .pipe(Effect.orDie)
  return rows.map(fromRow)
})

/**
 * Atomically claims a due check by advancing `next_check_at`. Whichever
 * scheduler wins the claim runs the check and the losers skip. Row-level
 * claims are what make multiple schedulers — duplicated layer copies, TUI
 * plus server processes, future clustered placement — safe against double
 * polling, rather than any single-instance assumption.
 */
export const claimCheck = Effect.fn("SessionSleep.claimCheck")(function* (db: DatabaseService, id: ID, now: number) {
  const claimed = yield* db
    .update(SessionSleepTable)
    .set({ next_check_at: sql`${now} + ${SessionSleepTable.interval_ms}`, time_updated: now })
    .where(
      and(
        eq(SessionSleepTable.id, id),
        eq(SessionSleepTable.status, "pending"),
        lte(SessionSleepTable.next_check_at, now),
      ),
    )
    .returning({ id: SessionSleepTable.id })
    .get()
    .pipe(Effect.orDie)
  return claimed !== undefined
})

/**
 * Records a healthy unmet check. Deliberately leaves `consecutive_failures`
 * alone: broken checks accumulate for the trigger's whole life, so a flaky
 * condition cannot reset its own evidence by interleaving unmet results.
 * Only a met verdict ends the trigger; the breaker disarms at MAX_BROKEN_CHECKS.
 */
export const recordNotMet = Effect.fn("SessionSleep.recordNotMet")(function* (
  db: DatabaseService,
  id: ID,
  lastOutput: string,
) {
  const now = Date.now()
  yield* db
    .update(SessionSleepTable)
    .set({ last_output: lastOutput, time_updated: now })
    .where(eq(SessionSleepTable.id, id))
    .run()
    .pipe(Effect.orDie)
})

/** Counts a broken check; returns the new broken count since arming. */
export const recordFailure = Effect.fn("SessionSleep.recordFailure")(function* (
  db: DatabaseService,
  id: ID,
  lastOutput: string,
) {
  const now = Date.now()
  const row = yield* db
    .update(SessionSleepTable)
    .set({
      consecutive_failures: sql`${SessionSleepTable.consecutive_failures} + 1`,
      last_output: lastOutput,
      time_updated: now,
    })
    .where(and(eq(SessionSleepTable.id, id), eq(SessionSleepTable.status, "pending")))
    .returning({ failures: SessionSleepTable.consecutive_failures })
    .get()
    .pipe(Effect.orDie)
  return row?.failures
})

/**
 * Records an arm-time refusal as an audit row. Refused rows are terminal and
 * never cancel an armed trigger: they exist only so `history` can show what was
 * refused and why. Persistence failures are logged and swallowed — the arm was
 * already refused, so failing to write the audit row must not change the reply.
 */
export const recordRefusal = Effect.fn("SessionSleep.recordRefusal")(function* (
  db: DatabaseService,
  input: {
    readonly id: ID
    readonly sessionID: SessionSchema.ID
    readonly condition?: string
    readonly observe?: string
    readonly predicate?: string
    readonly metExample?: string
    readonly variant?: string
    readonly description: string
    readonly intervalMs: number
    readonly checkTimeoutMs: number
    readonly deadline: number
    readonly cwd: string
    readonly shell?: string
    readonly loopForever?: boolean
    readonly reason: string
  },
) {
  const now = Date.now()
  yield* db
    .insert(SessionSleepTable)
    .values({
      id: input.id,
      session_id: input.sessionID,
      condition: input.condition ?? "",
      ...(input.observe === undefined ? {} : { observe: input.observe }),
      ...(input.predicate === undefined ? {} : { predicate: input.predicate }),
      ...(input.metExample === undefined ? {} : { met_example: input.metExample }),
      ...(input.variant === undefined ? {} : { variant: input.variant }),
      description: input.description,
      interval_ms: input.intervalMs,
      check_timeout_ms: input.checkTimeoutMs,
      deadline: input.deadline,
      cwd: input.cwd,
      ...(input.shell === undefined ? {} : { shell: input.shell }),
      loop_forever: input.loopForever === true,
      next_check_at: now,
      last_output: input.reason,
      status: "refused",
      time_created: now,
      time_updated: now,
      time_finished: now,
    })
    .run()
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("sleep refusal audit row failed", { cause, "session.id": input.sessionID }),
      ),
    )
})

export interface WatchProgress {
  /** Consecutive timed-out cycles of this check ending at the trigger. */
  readonly consecutiveTimeouts: number
  /** Start (epoch ms) of the current watcher chain, used for elapsed watch time. */
  readonly watchStartedAt: number
}

const checkKey = (row: Pick<Trigger, "observe" | "predicate" | "condition">) =>
  row.observe !== undefined && row.predicate !== undefined
    ? `state\0${row.observe}\0${row.predicate}`
    : `condition\0${row.condition}`

/**
 * Derives a watcher's progress from trigger history (rows are the ledger; no
 * per-row counters to drift on re-arm). Refused and pending rows are skipped;
 * a different check, a failed/cancelled row, or a non-loop row ends the chain.
 */
export const watchProgressOf = (rows: readonly Trigger[], trigger: Trigger): WatchProgress => {
  const own = checkKey(trigger)
  let consecutiveTimeouts = trigger.status === "timed_out" ? 1 : 0
  let counting = trigger.status === "timed_out" || trigger.status === "pending"
  let chained = trigger.loopForever
  let watchStartedAt = trigger.timeCreated
  const at = rows.findIndex((row) => row.id === trigger.id)
  const older =
    at === -1 ? rows.filter((row) => row.timeCreated < trigger.timeCreated) : rows.slice(at + 1)
  for (const row of older) {
    if (row.status === "refused" || row.status === "pending") continue
    if (checkKey(row) !== own) break
    if (counting) {
      if (row.status === "timed_out") consecutiveTimeouts += 1
      else counting = false
    }
    if (!chained) continue
    if (!row.loopForever || (row.status !== "timed_out" && row.status !== "fired")) {
      chained = false
      continue
    }
    watchStartedAt = row.timeCreated
  }
  return { consecutiveTimeouts, watchStartedAt }
}

export const watchProgress = Effect.fn("SessionSleep.watchProgress")(function* (
  db: DatabaseService,
  trigger: Trigger,
  limit = 64,
) {
  const rows = yield* history(db, trigger.sessionID, limit)
  return watchProgressOf(rows, trigger)
})

/**
 * Terminal transition claim: exactly one caller wins per trigger, and the
 * winner owns wake delivery. `messageID` makes the eventual prompt admission
 * idempotent across crash-recovery redelivery.
 */
export const finish = Effect.fn("SessionSleep.finish")(function* (
  db: DatabaseService,
  id: ID,
  status: Exclude<Status, "pending" | "cancelled" | "refused">,
  messageID: MessageID,
  lastOutput?: string,
) {
  const now = Date.now()
  const claimed = yield* db
    .update(SessionSleepTable)
    .set({
      status,
      message_id: messageID,
      ...(lastOutput === undefined ? {} : { last_output: lastOutput }),
      time_finished: now,
      time_updated: now,
    })
    .where(and(eq(SessionSleepTable.id, id), eq(SessionSleepTable.status, "pending")))
    .returning({ id: SessionSleepTable.id })
    .get()
    .pipe(Effect.orDie)
  return claimed !== undefined
})

export const byID = Effect.fn("SessionSleep.byID")(function* (db: DatabaseService, id: ID) {
  const row = yield* db.select().from(SessionSleepTable).where(eq(SessionSleepTable.id, id)).get().pipe(Effect.orDie)
  return row === undefined ? undefined : fromRow(row)
})

/**
 * Terminal triggers whose wake message was not confirmed delivered. The
 * scheduler rescans these every tick, so a crash between firing and delivery
 * self-heals with at-least-once semantics (the session-side admission is
 * idempotent per message ID).
 */
export const deliverable = Effect.fn("SessionSleep.deliverable")(function* (db: DatabaseService) {
  const rows = yield* db
    .select()
    .from(SessionSleepTable)
    .where(
      and(
        isNull(SessionSleepTable.delivered_at),
        lte(SessionSleepTable.deliver_attempts, MAX_DELIVER_ATTEMPTS),
        or(...UNDELIVERED.map((status) => eq(SessionSleepTable.status, status))),
      ),
    )
    .orderBy(SessionSleepTable.time_finished)
    .limit(64)
    .all()
    .pipe(Effect.orDie)
  return rows.map(fromRow)
})

/** Claims a delivery attempt; undefined means another scheduler is on it. */
export const claimDelivery = Effect.fn("SessionSleep.claimDelivery")(function* (db: DatabaseService, id: ID) {
  const now = Date.now()
  const claimed = yield* db
    .update(SessionSleepTable)
    .set({ delivered_at: now, deliver_attempts: sql`${SessionSleepTable.deliver_attempts} + 1` })
    .where(
      and(
        eq(SessionSleepTable.id, id),
        isNull(SessionSleepTable.delivered_at),
        lte(SessionSleepTable.deliver_attempts, MAX_DELIVER_ATTEMPTS),
      ),
    )
    .returning({ attempts: SessionSleepTable.deliver_attempts })
    .get()
    .pipe(Effect.orDie)
  return claimed !== undefined ? claimed.attempts : undefined
})

/** Frees a failed delivery claim so the next tick retries. */
export const releaseDelivery = Effect.fn("SessionSleep.releaseDelivery")(function* (db: DatabaseService, id: ID) {
  const now = Date.now()
  yield* db
    .update(SessionSleepTable)
    .set({ delivered_at: null, time_updated: now })
    .where(eq(SessionSleepTable.id, id))
    .run()
    .pipe(Effect.orDie)
})

/** Marks a wake as observed by the session so repair passes stop retrying. */
export const confirmDelivery = Effect.fn("SessionSleep.confirmDelivery")(function* (db: DatabaseService, id: ID) {
  const now = Date.now()
  yield* db
    .update(SessionSleepTable)
    .set({ delivered_at: now, time_updated: now })
    .where(eq(SessionSleepTable.id, id))
    .run()
    .pipe(Effect.orDie)
})
