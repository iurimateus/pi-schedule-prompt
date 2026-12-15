import type { ExtensionAPI, ExtensionContext, UIPromptKind } from "@earendil-works/pi-coding-agent";
import { Cron } from "croner";
import { DEFAULT_COORDINATOR_DIR, isPidAlive, readSessionRecord } from "./coordinator.js";
import type { CronStorage } from "./storage.js";
import { runSubagentOnce, type SubagentResult } from "./subagent.js";
import type { CronChangeEvent, CronJob, CronJobType } from "./types.js";

/** Result of `CronScheduler.validateSchedule`. On success, `schedule` is the
 *  resolved form to persist (ISO for `once`, original for `cron`/`interval`). */
type ValidateScheduleResult =
  | { ok: true; schedule: string; intervalMs?: number }
  | { ok: false; error: string };

const SUBAGENT_OUTPUT_SNIPPET_LENGTH = 500;

/** Longest delay Node timers accept (2^31−1 ms, ~24.8 days). Node replaces a
 *  longer delay with 1 ms, so an interval above this would fire every
 *  millisecond. */
export const MAX_INTERVAL_MS = 2_147_483_647;

/** How often an overdue idle job re-checks while pi is busy without a run
 *  (e.g. compacting), since no agent_settled follows that. */
const IDLE_RETRY_MS = 5_000;

/** How long a wait prompt may stay in preflight without an `agent_start` before
 *  the delivery gate opens again. Matches the idle preflight window. */
const WAIT_DELIVERY_PREFLIGHT_MS = 5_000;

/** How soon after idle-time user input its run must start to count as the
 *  user's turn. Input another extension handles starts no run, and must not
 *  make a later scheduled run count as the user's. */
const USER_TURN_START_WINDOW_MS = 5_000;

/** Shortest idle time after a self-paused flow (the wizard) closes. An idle
 *  job with a shorter interval still waits this long: the user just finished
 *  typing into the wizard, so firing at once would interrupt them. */
export const FLOW_IDLE_GRACE_MS = 60_000;
const WAIT_SELF_GRACE_MS = 30_000;

/** How often a process scans shared storage for wait jobs it can deliver. */
const WAIT_POLL_IDLE_INTERVAL_MS = 5_000;
const WAIT_POLL_ACTIVE_INTERVAL_MS = 1000;

/**
 * Whether pi-subagents has a live or queued agent in this process. The global
 * registry is process-local and absent when pi-subagents is not loaded, in
 * which case nothing can be running here.
 */
function hasRunningSubagents(): boolean {
  const manager = (globalThis as { [key: symbol]: unknown })[Symbol.for("pi-subagents:manager")];
  if (!manager || typeof (manager as { hasRunning?: unknown }).hasRunning !== "function") {
    return false;
  }
  try {
    return (manager as { hasRunning: () => boolean }).hasRunning() === true;
  } catch {
    return false;
  }
}

/** Truncate `text` to `SUBAGENT_OUTPUT_SNIPPET_LENGTH`, appending an ellipsis if cut. */
function snippet(text: string): string {
  return text.length > SUBAGENT_OUTPUT_SNIPPET_LENGTH
    ? text.slice(0, SUBAGENT_OUTPUT_SNIPPET_LENGTH) + "…"
    : text;
}

/**
 * Manages cron job scheduling and execution
 */
export class CronScheduler {
  private jobs = new Map<string, Cron>();
  private intervals = new Map<string, NodeJS.Timeout>();
  /** Scheduled (enabled, loaded) `idle` jobs, with when each was scheduled.
   *  A job never fires sooner than its full duration after being scheduled. */
  private idleJobs = new Map<string, { job: CronJob; since: number }>();
  /** Armed idle timers and the time each is due. Empty while the agent is busy. */
  private idleTimers = new Map<string, { timer: NodeJS.Timeout; fireAt: number }>();
  /** Start of the user's current inactivity (ms epoch): session start, the
   *  user's last activity, or the settle of their last turn. Scheduled turns
   *  don't move it. A scheduler is built per session, so this counts from then. */
  private lastUserActivity = Date.now();
  /** Idle-time user input arrived; a run starting before this time is theirs. */
  private userTurnPendingUntil = 0;
  /** The current run is the user's (or absorbed their input); its settle
   *  restarts the idle clock. */
  private userRun = false;
  /** Between pi's `agent_start` and `agent_settled`. Starts false even if pi
   *  is compacting: no agent_settled would follow, and the fire-time
   *  isIdle() check retries until pi is idle. */
  private busy = false;
  /** Open question dialogs (select/confirm/input/editor) pi reported, counted
   *  so a nested dialog can't end the pause of the one enclosing it. */
  private dialogDepth = 0;
  /** Flows that paused themselves through {@link pauseForDialog} and have not
   *  resumed yet (e.g. the Jobs add flow, whose dialogs pi reports as part of
   *  the overlay). Kept apart from {@link dialogDepth}: a flow can start inside
   *  an open dialog, and a dialog can open inside a paused flow. Either nesting
   *  order unpauses only when its own count returns to zero. */
  private flowDepth = 0;
  /** Idle jobs may not fire before this time (ms epoch; 0 = no floor). Set
   *  when the last self-paused flow ends, cleared by real user activity, so
   *  ordinary dialogs outside a flow never see it. */
  private flowGraceUntil = 0;
  /** Local wait targets defer self-delivery briefly after a local dialog or flow closes. */
  private waitSelfGraceUntil = 0;
  /** When the gated prompt was sent (ms epoch; 0 = no delivery pending).
   *  pi reports idle while a prompt is still in preflight, so neither a second
   *  wait nor an inline idle job may send until this one's run starts and
   *  settles. */
  private deliveryPendingSince = 0;
  /** The gated prompt's run started (`agent_start`). Only its settle opens the
   *  gate; neither an unrelated settle nor the preflight timeout applies to a
   *  started run. */
  private deliveryStarted = false;
  /** Idle jobs that already fired in the current idle stretch. Cleared only by
   *  user input, so a job's own turn (or another job's) can't re-arm it. */
  private firedThisStretch = new Set<string>();
  /** When an inline idle job last sent its prompt (ms epoch; 0 = none yet).
   *  pi reports idle while a prompt is still in preflight, so a concurrent
   *  prompt would make pi reject one of the two. `onBusy` clears it, and
   *  {@link inlinePreflightPending} bounds it in case no run ever starts. */
  private inlineFireAt = 0;
  private activeSubagents = new Set<AbortController>();
  /** Settles when each in-flight subagent run (including its session teardown) finishes. */
  private inflightSubagents = new Set<Promise<void>>();
  private waitPoll?: NodeJS.Timeout;
  private stopped = false;
  private readonly storage: CronStorage;
  private readonly pi: ExtensionAPI;
  private readonly ctx: ExtensionContext;
  private readonly coordinatorDir: string;

  constructor(
    storage: CronStorage,
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    coordinatorDir: string = DEFAULT_COORDINATOR_DIR,
  ) {
    this.storage = storage;
    this.pi = pi;
    this.ctx = ctx;
    this.coordinatorDir = coordinatorDir;
  }

  /**
   * Schedule all enabled jobs loaded for this session — see `isLoadedFor`.
   * Foreign-session jobs are skipped so two pis in the same cwd don't double-fire.
   *
   * Also clears stale `lastStatus: "running"` from an interrupted prior run of
   * *this* session (process kill, abort) — otherwise the widget sticks on `⟳`
   * until the cron next fires. Other sessions' flags are theirs to manage.
   */
  start(): void {
    this.stopped = false;
    const mySessionId = this.ctx.sessionManager.getSessionId();
    for (const job of this.storage.getAllJobs()) {
      if (!CronScheduler.isLoadedFor(job, mySessionId)) continue;
      if (job.lastStatus === "running") {
        this.storage.updateJob(job.id, { lastStatus: undefined });
      }
      if (job.enabled) {
        this.scheduleJob(job);
      }
    }
    this.scheduleWaitPoll(this.hasDueLocalWaitJob());
  }

  /** Unbound jobs (no `session` field) load for everyone. Wait jobs also load
   *  for their owner so it can run the exit fallback and manage the job. An
   *  owner-delivery wait job exists only for the creating session: the waited-on
   *  session never takes its prompt, so it must not list or manage it. */
  static isLoadedFor(job: CronJob, sessionId: string | undefined): boolean {
    if (job.ownerSession !== undefined && job.ownerSession === sessionId) return true;
    if (job.type === "wait" && job.deliverTo === "owner") return false;
    return !job.session || job.session === sessionId;
  }

  /** Whether a wait job's `notBefore` floor allows delivery now. An absent or
   *  unparseable value fails open; a future timestamp defers delivery. */
  private static waitJobDue(job: CronJob): boolean {
    if (job.notBefore === undefined) return true;
    const notBefore = Date.parse(job.notBefore);
    if (Number.isNaN(notBefore)) return true;
    return notBefore <= Date.now();
  }

  /** True when an enabled wait job loaded for this session is due now. */
  private hasDueLocalWaitJob(): boolean {
    const mySessionId = this.ctx.sessionManager.getSessionId();
    return this.storage.getAllJobs().some(
      (job) =>
        job.type === "wait" &&
        job.enabled &&
        CronScheduler.isLoadedFor(job, mySessionId) &&
        CronScheduler.waitJobDue(job),
    );
  }

  /**
   * Stop all scheduled jobs and abort in-flight subagent runs.
   *
   * Timers are cleared synchronously. The returned promise settles once every
   * aborted subagent run has finished tearing its session down (extension
   * `session_shutdown` handlers included; each teardown step is time-bounded).
   * Await it on pi shutdown: pi exits the process right after `session_shutdown`
   * handlers resolve, which would otherwise orphan subagent extensions' child
   * processes.
   */
  stop(): Promise<void> {
    this.stopped = true;
    // A stopped scheduler holds nothing: release any pending delivery gate.
    this.releaseDeliveryGate();

    if (this.waitPoll) {
      clearTimeout(this.waitPoll);
      this.waitPoll = undefined;
    }

    // Stop all cron jobs
    for (const cron of this.jobs.values()) {
      cron.stop();
    }
    this.jobs.clear();

    // Clear all intervals
    for (const interval of this.intervals.values()) {
      clearInterval(interval);
    }
    this.intervals.clear();

    this.clearIdleTimers();
    this.idleJobs.clear();

    // Abort any in-flight subagent runs so they don't keep streaming or post
    // markers against a stale pi reference after session shutdown.
    for (const controller of this.activeSubagents) {
      controller.abort();
    }
    this.activeSubagents.clear();

    return Promise.allSettled([...this.inflightSubagents]).then(() => {});
  }

  /**
   * Add and schedule a new job
   */
  addJob(job: CronJob): void {
    if (job.enabled) {
      this.scheduleJob(job);
    }
    this.startWaitPolling();
    this.emitChange({ type: "add", job });
  }

  /**
   * Remove and unschedule a job
   */
  removeJob(id: string): void {
    this.unscheduleJob(id);
    this.firedThisStretch.delete(id);
    this.emitChange({ type: "remove", jobId: id });
  }

  /**
   * Update a job (reschedule if needed)
   */
  updateJob(id: string, updated: CronJob): void {
    // Re-enabling a disabled idle job lets it fire again in this stretch and
    // waits its full duration. Editing an enabled one (even from its own turn)
    // keeps both its fired flag and its original start, so it neither re-arms
    // nor gets pushed back.
    const previous = this.idleJobs.get(id);
    if (!previous) this.firedThisStretch.delete(id);
    this.unscheduleJob(id);
    if (updated.enabled) {
      this.scheduleJob(updated, previous?.since);
    }
    this.startWaitPolling();
    this.emitChange({ type: "update", job: updated });
  }

  /**
   * Get next run time for a job
   */
  getNextRun(jobId: string): Date | null {
    const idle = this.idleTimers.get(jobId);
    // Clamped: an overdue job waiting for pi to go idle is due "now", not in the past.
    if (idle) return new Date(Math.max(idle.fireAt, Date.now()));
    const cron = this.jobs.get(jobId);
    if (cron) {
      const next = cron.nextRun();
      return next || null;
    }
    return null;
  }

  /**
   * The agent finished all work (pi's `agent_settled`). Restarts the idle clock
   * if this settle ends a user turn or an abort (the user is present); a turn
   * started by a scheduled job leaves it running. Then arms every idle job that
   * hasn't fired in this stretch; an overdue one fires right away.
   */
  onSettled(aborted = false): void {
    this.busy = false;
    // Only the settle of the gated prompt's own run opens the gate, and only that
    // run's `agent_start` marks it as ours. A settle that no start preceded (an
    // abort of a run this scheduler never saw start) says nothing about the
    // pending prompt, which may still sit in preflight: releasing on it would send
    // the next wait over the first one. `deliveryGateOpen` bounds the wait when no
    // run ever starts.
    if (this.deliveryStarted) this.releaseDeliveryGate();
    if (this.userRun || aborted) {
      this.lastUserActivity = Date.now();
      this.waitSelfGraceUntil = 0;
    }
    this.userRun = false;
    this.rearmIdleJobs();
  }

  /** The agent started a run: pause the idle timers until it settles. */
  onBusy(): void {
    this.busy = true;
    this.inlineFireAt = 0;
    // A pending wait prompt's run is the one starting now: the gate stays closed
    // until it settles, even if its preflight window has passed.
    if (this.deliveryPendingSince !== 0) this.deliveryStarted = true;
    if (Date.now() <= this.userTurnPendingUntil) this.userRun = true;
    this.userTurnPendingUntil = 0;
    this.disarmIdleJobs();
  }

  /**
   * The user sent input. Like {@link onUserActivity}; in addition the run
   * carrying it (the current one when steering or queueing, else the next one
   * to start) is the user's, so the clock restarts again when it settles.
   */
  onUserInput(): void {
    if (this.busy) this.userRun = true;
    else this.userTurnPendingUntil = Date.now() + USER_TURN_START_WINDOW_MS;
    this.onUserActivity();
  }

  /** The user did something (e.g. ran a `!` command): restart the idle clock
   *  and start a new idle stretch. */
  onUserActivity(): void {
    this.firedThisStretch.clear();
    this.flowGraceUntil = 0;
    this.waitSelfGraceUntil = 0;
    this.restartIdleClock();
  }

  private restartIdleClock(): void {
    this.lastUserActivity = Date.now();
    this.rearmIdleJobs();
  }

  /**
   * A blocking dialog opened. A question dialog (select/confirm/input/editor)
   * means the user is at the keyboard, so pause. A `custom` overlay doesn't
   * pause: it can stay open indefinitely (another extension's panel) and would
   * otherwise freeze idle jobs. pi reports dialogs nested in an overlay as
   * part of the overlay, so overlays that open dialogs report them with
   * {@link pauseForDialog} themselves.
   */
  onPromptStart(kind: UIPromptKind): void {
    if (kind === "custom") return;
    this.dialogDepth++;
    this.disarmIdleJobs();
  }

  /** A flow pauses itself: no idle job fires until its matching
   *  {@link resumeAfterDialog}. Pauses stack, and only the last one unpauses. */
  pauseForDialog(): void {
    this.flowDepth++;
    this.disarmIdleJobs();
  }
  /** The flow that owns the pause ended: release its pause and, unless another
   *  pause still holds (a dialog left open over it, or an enclosing flow),
   *  restart the idle clock. A resume with no flow paused is ignored: it must
   *  neither grant nor extend the grace a closing flow earns. */
  resumeAfterDialog(): void {
    if (this.flowDepth === 0) return;
    this.flowDepth--;
    if (this.flowDepth === 0) {
      this.flowGraceUntil = Date.now() + FLOW_IDLE_GRACE_MS;
      this.waitSelfGraceUntil = Date.now() + WAIT_SELF_GRACE_MS;
    }
    this.releasePause();
  }

  /** The flow moved to its next step: the user answered a dialog, so restart
   *  the idle clock. Fired flags stay, so a step can't re-arm a job that fired
   *  in this stretch (a flow can run inside that job's own turn). */
  onFlowStep(): void {
    this.restartIdleClock();
  }

  /** The dialog pi reported closed. Restarts the clock but does not start a new
   *  stretch: pi can't tell an answer from a timeout or abort, and a dialog
   *  opened by an idle job's own turn must not let that job fire again. */
  onPromptEnd(kind?: UIPromptKind): void {
    if (kind === "custom") return;
    if (this.dialogDepth > 0) {
      this.dialogDepth--;
      this.waitSelfGraceUntil = Date.now() + WAIT_SELF_GRACE_MS;
    }
    this.releasePause();
  }

  /** True while a dialog or a self-paused flow must keep idle jobs disarmed. */
  private get paused(): boolean {
    return this.dialogDepth > 0 || this.flowDepth > 0;
  }

  /** Restart the clock only once every pause is gone. */
  private releasePause(): void {
    if (this.paused) return;
    this.restartIdleClock();
  }

  private rearmIdleJobs(): void {
    const before = this.idleTimerSnapshot();
    for (const { job, since } of this.idleJobs.values()) this.armIdleJob(job, since);
    if (this.idleTimerSnapshot() !== before) this.emitChange({ type: "update" });
  }

  private disarmIdleJobs(): void {
    if (this.idleTimers.size === 0) return;
    this.clearIdleTimers();
    this.emitChange({ type: "update" });
  }

  /** Armed jobs and due times, to emit `cron:change` only when they change. */
  private idleTimerSnapshot(): string {
    return [...this.idleTimers].map(([id, { fireAt }]) => `${id}@${fireAt}`).join(",");
  }

  /** `ctx.isIdle()`, treating a context without it (tests, older hosts) as idle. */
  private agentIdle(): boolean {
    return this.ctx.isIdle?.() ?? true;
  }

  /** Arm an idle job's timer, due its duration after the later of the user's
   *  last activity and when the job was scheduled, but never before the grace
   *  a closing wizard granted. No-op while busy, while a dialog is open, or
   *  once it fired in this stretch. An armed timer with the same due time is
   *  left alone. */
  private armIdleJob(job: CronJob, since: number): void {
    if (this.busy || this.paused || !job.intervalMs) return;
    if (this.firedThisStretch.has(job.id)) return;
    const dueAt = Math.max(this.lastUserActivity, since) + job.intervalMs;
    const fireAt = Math.max(dueAt, this.flowGraceUntil);
    if (this.idleTimers.get(job.id)?.fireAt === fireAt) return;
    this.clearIdleTimer(job.id);
    this.setIdleTimer(job, fireAt, fireAt - Date.now());
  }

  private setIdleTimer(job: CronJob, fireAt: number, delay: number): void {
    const timer = setTimeout(() => {
      this.idleTimers.delete(job.id);
      // pi can be busy without an agent_start (e.g. a manual /compact) and
      // then never emits agent_settled; poll until it is idle again.
      // An earlier inline prompt or a wait delivery may still be in preflight:
      // pi reports idle until that prompt's run starts, so firing now would race
      // it and pi would drop one of the two prompts. Both holds are bounded.
      const promptPending =
        !job.model && (this.inlinePreflightPending() || !this.deliveryGateOpen());
      if (!this.agentIdle() || this.ctx.hasPendingMessages?.() || promptPending) {
        this.setIdleTimer(job, fireAt, IDLE_RETRY_MS);
        return;
      }
      // Mark fired only if executeJob will run it (it re-checks the same).
      const fresh = this.storage.getJob(job.id);
      if (!fresh?.enabled) return;
      if (!CronScheduler.isLoadedFor(fresh, this.ctx.sessionManager.getSessionId())) return;
      this.firedThisStretch.add(job.id);
      if (!job.model) this.inlineFireAt = Date.now();
      void this.executeJob(job);
    }, Math.max(0, delay));
    this.idleTimers.set(job.id, { timer, fireAt });
  }

  private clearIdleTimer(id: string): void {
    const idle = this.idleTimers.get(id);
    if (idle) {
      clearTimeout(idle.timer);
      this.idleTimers.delete(id);
    }
  }

  private clearIdleTimers(): void {
    for (const { timer } of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
  }

  /**
   * Schedule a single job
   */
  private scheduleJob(job: CronJob, idleSince?: number): void {
    // Wait jobs have no clock time: they are delivered by the shared poller
    // (see `scheduleWaitPoll`), not armed on a timer here.
    if (job.type === "wait") return;
    try {
      if ((job.type === "interval" || job.type === "idle") && job.intervalMs) {
        // validateSchedule rejects these, but a store written by an older
        // version or edited by hand can still hold one. Node fires an
        // over-limit timer after 1 ms, so disable the job instead.
        if (job.intervalMs > MAX_INTERVAL_MS) {
          const error = `Duration ${job.schedule} exceeds the ~24-day timer limit; use a cron expression instead`;
          console.warn(`Job ${job.id} (${job.name}): ${error}`);
          this.storage.updateJob(job.id, { enabled: false, lastStatus: "error" });
          this.emitChange({ type: "error", jobId: job.id, error });
          return;
        }
      }
      if (job.type === "idle" && job.intervalMs) {
        const since = idleSince ?? Date.now();
        this.idleJobs.set(job.id, { job, since });
        // Armed now only if the agent is idle; otherwise on the next settle.
        this.armIdleJob(job, since);
      } else if (job.type === "interval" && job.intervalMs) {
        // Interval-based scheduling
        const interval = setInterval(() => {
          this.executeJob(job);
        }, job.intervalMs);
        this.intervals.set(job.id, interval);
      } else if (job.type === "once") {
        // One-shot execution at a specific time
        // Uses Cron with a Date instead of setTimeout to avoid the 32-bit
        // integer overflow (~24.855 days max) that causes far-future jobs
        // to fire immediately.
        const targetDate = new Date(job.schedule);
        if (targetDate.getTime() > Date.now()) {
          const cron = new Cron(targetDate, () => {
            this.executeJob(job);
            // Auto-disable one-shot jobs after execution
            this.storage.updateJob(job.id, { enabled: false });
            this.emitChange({ type: "update", job: { ...job, enabled: false } });
          });
          this.jobs.set(job.id, cron);
        } else {
          // Job is in the past - disable it and log warning
          console.warn(`Job ${job.id} (${job.name}) scheduled for past time: ${job.schedule}`);
          this.storage.updateJob(job.id, { 
            enabled: false,
            lastStatus: "error" 
          });
          this.emitChange({ 
            type: "error", 
            jobId: job.id, 
            error: `Scheduled time ${job.schedule} is in the past` 
          });
        }
      } else {
        // Standard cron expression
        const cron = new Cron(job.schedule, () => {
          this.executeJob(job);
        });
        this.jobs.set(job.id, cron);
      }
    } catch (error) {
      console.error(`Failed to schedule job ${job.id}:`, error);
      this.emitChange({
        type: "error",
        jobId: job.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Unschedule a job
   */
  private unscheduleJob(id: string): void {
    const cron = this.jobs.get(id);
    if (cron) {
      cron.stop();
      this.jobs.delete(id);
    }

    const interval = this.intervals.get(id);
    if (interval) {
      clearInterval(interval);
      this.intervals.delete(id);
    }

    this.clearIdleTimer(id);
    this.idleJobs.delete(id);
  }

  /**
   * Arm the shared wait-job poller. Every session polls from start: a wait job
   * is normally created by another process after this one is already running,
   * so local storage at start is not a reliable signal that no wait job will
   * ever target this session. Each tick re-reads shared storage and delivers
   * only jobs this session targets or owns; `stop()` clears the timer.
   */
  private startWaitPolling(): void {
    if (this.stopped) return;
    if (this.waitPoll) clearTimeout(this.waitPoll);
    this.waitPoll = undefined;
    this.scheduleWaitPoll(this.hasDueLocalWaitJob());
  }


  /** Creation order; equal (or unparseable) timestamps keep storage order.
   *  `Array.prototype.sort` is stable, so no index tiebreaker is needed. */
  private static byCreationOrder(a: CronJob, b: CronJob): number {
    const aTime = Date.parse(a.createdAt);
    const bTime = Date.parse(b.createdAt);
    if (Number.isNaN(aTime)) return Number.isNaN(bTime) ? 0 : 1;
    if (Number.isNaN(bTime)) return -1;
    return aTime - bTime;
  }

  private evaluateWaitJobs(): boolean {
    const mySessionId = this.ctx.sessionManager.getSessionId();
    const relevantJobs = this.storage.getAllJobs().filter(
      (job) =>
        job.type === "wait" &&
        job.enabled &&
        CronScheduler.isLoadedFor(job, mySessionId) &&
        CronScheduler.waitJobDue(job),
    );
    if (!this.receiverIdle()) return relevantJobs.length > 0;

    for (const job of [...relevantJobs].sort(CronScheduler.byCreationOrder)) {
      if (this.stopped) break;
      const mode = this.waitDeliveryMode(job, mySessionId);
      if (!mode) continue;
      this.deliverWaitJob(job, mode);
      // One prompt per idle receiver: the gate holds the next wait until this
      // delivery's run settles.
      break;
    }
    return relevantJobs.length > 0;
  }

  /** This session can take a wait prompt now: pi is idle, no run is active, no
   *  message waits in preflight, and no earlier wait delivery or inline idle
   *  prompt is still in preflight. */
  private receiverIdle(): boolean {
    return (
      this.deliveryGateOpen() &&
      !this.inlinePreflightPending() &&
      !this.busy &&
      this.agentIdle() &&
      !(this.ctx.hasPendingMessages?.() ?? false)
    );
  }

  /** A pending wait delivery holds the gate until its `agent_start` and then its
   *  `agent_settled`. If no run starts at all, the gate opens after the preflight
   *  window; a delayed start can then still overlap a later delivery, which is
   *  the bound the runtime API allows us to observe. */
  private deliveryGateOpen(): boolean {
    if (this.deliveryPendingSince === 0) return true;
    if (this.deliveryStarted) return false;
    if (Date.now() - this.deliveryPendingSince < WAIT_DELIVERY_PREFLIGHT_MS) return false;
    this.releaseDeliveryGate();
    return true;
  }

  /** An inline idle job's prompt from an earlier tick may still be in
   *  preflight; bounded by the idle retry window in case no run ever starts. */
  private inlinePreflightPending(): boolean {
    return Date.now() - this.inlineFireAt < IDLE_RETRY_MS;
  }

  private releaseDeliveryGate(): void {
    this.deliveryPendingSince = 0;
    this.deliveryStarted = false;
  }

  private scheduleWaitPoll(hasLocalWaitJobs: boolean): void {
    if (this.stopped || this.waitPoll) return;
    this.waitPoll = setTimeout(() => {
      this.waitPoll = undefined;
      let nextPollHasLocalWaitJobs = hasLocalWaitJobs;
      try {
        nextPollHasLocalWaitJobs = this.evaluateWaitJobs();
      } catch (error) {
        console.error("Failed to evaluate wait jobs:", error);
      } finally {
        if (!this.stopped) this.scheduleWaitPoll(nextPollHasLocalWaitJobs);
      }
    }, hasLocalWaitJobs ? WAIT_POLL_ACTIVE_INTERVAL_MS : WAIT_POLL_IDLE_INTERVAL_MS);
  }



  private waitDeliveryMode(
    job: CronJob,
    mySessionId: string | undefined,
  ): "wait_delivery" | "wait_fallback" | null {
    const deliversToOwner = job.deliverTo === "owner";
    const selfGrace =
      this.paused || (this.waitSelfGraceUntil !== 0 && Date.now() < this.waitSelfGraceUntil);

    // Target path: the waited-on session takes the prompt itself. It wins when
    // this session is both target and owner (self-wait). Owner delivery skips
    // it - the prompt belongs in the creating chat, not here.
    if (!deliversToOwner && job.session !== undefined && job.session === mySessionId) {
      const selfWait = job.ownerSession === mySessionId;
      return (!selfWait || !selfGrace) && this.targetIdle(job.session, mySessionId)
        ? "wait_delivery"
        : null;
    }

    // Owner path: the requested owner delivery, or the target-delivery exit
    // fallback when the target can no longer take the prompt.
    if (job.ownerSession === undefined || job.ownerSession !== mySessionId) return null;
    if (this.targetExited(job.session)) {
      if (job.session === mySessionId && selfGrace) return null;
      return "wait_fallback";
    }
    if (
      deliversToOwner &&
      (job.session !== mySessionId || !selfGrace) &&
      this.targetIdle(job.session, mySessionId)
    ) {
      return "wait_delivery";
    }
    return null;
  }

  /**
   * True when the target is idle: a settled record with a live pid and, when
   * this very process is the target, no running pi-subagents. Another process's
   * subagent state is not observable, so a foreign target counts as idle on its
   * settled status alone.
   */
  private targetIdle(target: string | undefined, mySessionId: string | undefined): boolean {
    if (!target) return false;
    const record = readSessionRecord(this.coordinatorDir, target);
    if (record?.status !== "settled" || !isPidAlive(record.pid)) return false;
    return target !== mySessionId || !hasRunningSubagents();
  }

  /** True only when a tracked target is marked exited or its process has died. */
  private targetExited(target: string | undefined): boolean {
    if (!target) return false;
    const record = readSessionRecord(this.coordinatorDir, target);
    if (!record) return false;
    return record.status === "exited" || !isPidAlive(record.pid);
  }

  /**
   * Deliver a wait job into this chat exactly once. Disabling first claims the
   * job so a later poll tick (or the other process) cannot re-deliver it; a
   * failed delivery stays disabled with an error, per the no-re-fire contract.
   */
  private deliverWaitJob(job: CronJob, mode: "wait_delivery" | "wait_fallback"): void {
    const fresh = this.storage.getJob(job.id);
    if (!fresh?.enabled) return;
    this.storage.updateJob(job.id, { enabled: false });

    // Claim the receiver before the first send: pi reports idle while the prompt
    // is still in preflight, so this must be set synchronously, not on a tick.
    this.deliveryPendingSince = Date.now();
    this.deliveryStarted = false;

    try {
      // Same empty-content marker as the inline path: no delivery options, so
      // the marker never injects the prompt a second time.
      this.pi.sendMessage({
        customType: "scheduled_prompt",
        content: [],
        display: true,
        details: { jobId: job.id, jobName: job.name, prompt: fresh.prompt, mode },
      });
      this.pi.sendUserMessage(fresh.prompt, { deliverAs: "followUp" });
    } catch (error) {
      // A synchronous send failure starts no run, so it must not hold the gate.
      this.releaseDeliveryGate();
      console.error(`Failed to deliver wait job ${job.id}:`, error);
      this.storage.updateJob(job.id, {
        lastRun: new Date().toISOString(),
        lastStatus: "error",
      });
      this.emitChange({
        type: "error",
        jobId: job.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    // The prompt is delivered. Bookkeeping and the optional removal run after
    // the send, so a storage failure here cannot be reported as a failed
    // delivery. A removal failure leaves the delivered job disabled.
    try {
      this.storage.updateJob(job.id, {
        lastRun: new Date().toISOString(),
        lastStatus: "success",
        runCount: fresh.runCount + 1,
      });
    } catch (error) {
      console.error(`Failed to record wait job ${job.id} delivery:`, error);
    }
    this.emitChange({ type: "fire", job: { ...fresh, enabled: false } });

    if (fresh.deleteAfterDelivery !== true) return;
    let removed = false;
    try {
      removed = this.storage.removeJob(job.id);
    } catch (error) {
      console.error(`Failed to remove delivered wait job ${job.id}:`, error);
    }
    if (!removed) return;
    try {
      // Announce the removal only after the store no longer holds the job: a
      // listener re-reads storage on this event, and a collapsed widget has
      // no tick of its own to notice the deletion.
      this.removeJob(job.id);
    } catch (error) {
      console.error(`Failed to announce removal of wait job ${job.id}:`, error);
    }
  }

  /**
   * Execute a job's prompt
   */
  private async executeJob(job: CronJob): Promise<void> {
    // Re-read before firing — closure-captured `job` is stale if storage was
    // edited mid-tick (removed, disabled, or `session` rebound by hand-edit).
    const fresh = this.storage.getJob(job.id);
    if (!fresh?.enabled) return;
    if (!CronScheduler.isLoadedFor(fresh, this.ctx.sessionManager.getSessionId())) return;

    console.log(`Executing scheduled prompt: ${job.name} (${job.id})`);

    if (job.model) {
      this.executeJobInSubagent(job);
      return;
    }

    try {
      // Update status to running
      this.storage.updateJob(job.id, {
        lastStatus: "running",
      });
      this.emitChange({ type: "fire", job });

      // Visible-only marker. The renderer reads from `details`, so `content`
      // is intentionally empty — putting the prompt text in `content` would
      // inject it into the LLM context a second time alongside the
      // `sendUserMessage` delivery below, producing duplicate turns /
      // "PROMPT\n\nPROMPT" rendering when the agent was streaming at fire
      // time. No options means: idle → silent append + emit (marker shows
      // before the user message in the chat), streaming → `agent.steer` with
      // empty content (no LLM context change, no extra turn triggered).
      this.pi.sendMessage({
        customType: "scheduled_prompt",
        content: [],
        display: true,
        details: { jobId: job.id, jobName: job.name, prompt: job.prompt },
      });

      // Then send the actual prompt to the agent — this is the single LLM-visible delivery.
      this.pi.sendUserMessage(job.prompt, { deliverAs: "followUp" });

      // Update job execution stats.
      //
      // `job` here is captured by the croner closure in `scheduleJob` and is
      // therefore frozen at the value it had when the scheduler was created —
      // reading `job.runCount` yields a stale count, so incrementing it writes
      // the same value to storage on every fire and the counter never advances.
      // Re-read from storage to get the latest known count.
      const nextRun = this.getNextRun(job.id);
      const latest = this.storage.getJob(job.id);
      const currentRunCount = latest?.runCount ?? job.runCount;
      this.storage.updateJob(job.id, {
        lastRun: new Date().toISOString(),
        lastStatus: "success",
        runCount: currentRunCount + 1,
        nextRun: nextRun?.toISOString(),
      });

      this.emitChange({ type: "fire", job });
    } catch (error) {
      console.error(`Failed to execute job ${job.id}:`, error);
      this.storage.updateJob(job.id, {
        lastRun: new Date().toISOString(),
        lastStatus: "error",
      });
      this.emitChange({
        type: "error",
        jobId: job.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Run a job's prompt in a fresh in-process AgentSession with the chosen model.
   * Fire-and-forget: the cron tick returns immediately so other jobs keep firing.
   */
  private executeJobInSubagent(job: CronJob): void {
    const model = job.model!;
    const notify = job.notify === true;
    this.storage.updateJob(job.id, { lastStatus: "running" });
    this.emitChange({ type: "fire", job });

    // Start marker needs non-empty content to prevent session poisoning.
    // Pi-ai's openai-completions provider filters out user messages with
    // empty content — if the marker lands right after an assistant message,
    // the conversation ends on assistant and Anthropic 400s.
    this.pi.sendMessage({
      customType: "scheduled_prompt",
      content: [{ type: "text", text: `🕐 Scheduled (subagent: ${model}): ${job.name}` }],
      display: true,
      details: {
        jobId: job.id,
        jobName: job.name,
        prompt: job.prompt,
        mode: "subagent_start",
        model,
      },
    });

    const controller = new AbortController();
    this.activeSubagents.add(controller);

    const run = (async () => {
      try {
        let result: SubagentResult;
        try {
          result = await runSubagentOnce(this.ctx, job.prompt, model, controller.signal, { extensions: job.extensions, skills: job.skills });
        } finally {
          this.activeSubagents.delete(controller);
        }

        // Scheduler was stopped (session shutdown / switch / fork) while we were
        // running. Don't touch storage or post markers — pi may be invalidated.
        if (controller.signal.aborted) return;

        const nextRun = this.getNextRun(job.id);

        // Always advance the storage state to a terminal status BEFORE attempting
        // to post the marker. The marker is best-effort (pi may be invalidated
        // during teardown) and must never leave the job stuck in "running".
        if (result.ok) {
          const outputSnippet = snippet(result.text.trim()) || "(subagent produced no text output)";
          // Re-read runCount from storage; `job` here is the closure-captured
          // snapshot from scheduleJob and would yield a stale count.
          const latest = this.storage.getJob(job.id);
          const currentRunCount = latest?.runCount ?? job.runCount;
          this.storage.updateJob(job.id, {
            lastRun: new Date().toISOString(),
            lastStatus: "success",
            runCount: currentRunCount + 1,
            nextRun: nextRun?.toISOString(),
          });
          this.emitChange({ type: "fire", job });
          try {
            // notify=true: snippet in `content` + followUp/triggerTurn wakes
            // the parent — it sees the result and reacts.
            // notify=false: content is still non-empty (guarded by #10 fallback)
            // to prevent session poisoning — pi-ai filters empty user messages,
            // leaving the conversation ending on assistant which Anthropic 400s.
            // No delivery options means the marker is silent (parent not woken).
            this.pi.sendMessage(
              {
                customType: "scheduled_prompt",
                content: [{ type: "text", text: outputSnippet }],
                display: true,
                details: {
                  jobId: job.id,
                  jobName: job.name,
                  prompt: job.prompt,
                  mode: "subagent_done",
                  model,
                  output: outputSnippet,
                },
              },
              notify ? { deliverAs: "followUp", triggerTurn: true } : undefined,
            );
          } catch (markerErr) {
            console.error(`Failed to post subagent_done marker for job ${job.id}:`, markerErr);
          }
        } else {
          // Truncate the error the same way as the success snippet — verbose
          // API errors / stack traces would otherwise overflow the chat row.
          const errorSnippet = snippet(result.error.trim()) || "(subagent failed with empty error)";
          this.storage.updateJob(job.id, {
            lastRun: new Date().toISOString(),
            lastStatus: "error",
            nextRun: nextRun?.toISOString(),
          });
          this.emitChange({ type: "error", jobId: job.id, error: errorSnippet });
          try {
            // Same notify-gated wake-up as the done marker — see comment above.
            this.pi.sendMessage(
              {
                customType: "scheduled_prompt",
                content: [{ type: "text", text: errorSnippet }],
                display: true,
                details: {
                  jobId: job.id,
                  jobName: job.name,
                  prompt: job.prompt,
                  mode: "subagent_error",
                  model,
                  error: errorSnippet,
                },
              },
              notify ? { deliverAs: "followUp", triggerTurn: true } : undefined,
            );
          } catch (markerErr) {
            console.error(`Failed to post subagent_error marker for job ${job.id}:`, markerErr);
          }
        }
      } catch (error) {
        // Outer backstop: anything else (e.g. storage write failure) shouldn't
        // escape the IIFE as an unhandled rejection.
        console.error(`Subagent completion handler failed for job ${job.id}:`, error);
      }
    })();
    this.inflightSubagents.add(run);
    void run.finally(() => this.inflightSubagents.delete(run));
  }

  /**
   * Emit a change event via pi.events
   */
  private emitChange(event: CronChangeEvent): void {
    this.pi.events.emit("cron:change", event);
  }

  /**
   * Validate a cron expression (must be 6-field format with seconds)
   */
  static validateCronExpression(expression: string): { valid: boolean; error?: string } {
    // Count fields - must be 6 (second minute hour dom month dow)
    const fields = expression.trim().split(/\s+/);
    if (fields.length !== 6) {
      return {
        valid: false,
        error: `Cron expression must have 6 fields (second minute hour dom month dow), got ${fields.length}. Example: "0 * * * * *" for every minute`,
      };
    }

    try {
      // Try parsing as cron expression
      new Cron(expression, () => {});
      return { valid: true };
    } catch (error) {
      return {
        valid: false,
        error: error instanceof Error ? error.message : "Invalid cron expression",
      };
    }
  }

  /**
   * Parse relative time delta (e.g., "+10s", "+5m", "+1h")
   * Returns ISO timestamp if valid, null otherwise
   */
  static parseRelativeTime(delta: string): string | null {
    const match = delta.match(/^\+(\d+)(s|m|h|d)$/);
    if (!match) return null;

    const value = parseInt(match[1], 10);
    const unit = match[2];
    
    const msMap: Record<string, number> = {
      s: 1000,
      m: 60 * 1000,
      h: 60 * 60 * 1000,
      d: 24 * 60 * 60 * 1000,
    };

    const ms = value * msMap[unit];
    const futureTime = new Date(Date.now() + ms);
    return futureTime.toISOString();
  }

  /**
   * Parse interval string to milliseconds
   */
  static parseInterval(interval: string): number | null {
    const match = interval.match(/^(\d+)(s|m|h|d)$/);
    if (!match) return null;

    const value = parseInt(match[1], 10);
    const unit = match[2];

    const multipliers: Record<string, number> = {
      s: 1000,
      m: 60 * 1000,
      h: 60 * 60 * 1000,
      d: 24 * 60 * 60 * 1000,
    };

    return value * multipliers[unit];
  }

  /**
   * Validate and resolve a schedule string for the given type.
   * Single source of truth shared by tool `add`/`update` and the UI command.
   *
   * - `cron`: validates the 6-field expression
   * - `once`: accepts ISO timestamps and relative time (`+10s`); rejects past
   *   timestamps and ones <5s away (the agent should use relative time instead)
   * - `interval`: accepts duration strings (`5m`, `1h`, `30s`) up to 24 days
   *   (`MAX_INTERVAL_MS`)
   * - `idle`: same duration format and limit; the time the agent must be idle
   */
  static validateSchedule(type: CronJobType, schedule: string): ValidateScheduleResult {
    if (type === "interval" || type === "idle") {
      const label = type === "idle" ? "Idle duration" : "Interval";
      const intervalMs = CronScheduler.parseInterval(schedule);
      if (!intervalMs) {
        return {
          ok: false,
          error: `Invalid ${label.toLowerCase()} format: ${schedule}. Use format like '5m', '1h', '30s'`,
        };
      }
      if (intervalMs > MAX_INTERVAL_MS) {
        const hint =
          type === "interval"
            ? " For longer or calendar-based repeats, use a cron expression (e.g. '0 0 9 1 * *' = 9am on the 1st of each month)."
            : "";
        return {
          ok: false,
          error: `${label} ${schedule} is too long: limited to 24 days (24d).${hint}`,
        };
      }
      return { ok: true, schedule, intervalMs };
    }

    if (type === "once") {
      const relative = CronScheduler.parseRelativeTime(schedule);
      if (relative) return { ok: true, schedule: relative };

      const date = new Date(schedule);
      if (Number.isNaN(date.getTime())) {
        return {
          ok: false,
          error: `Invalid timestamp: ${schedule}. Use ISO format or relative time like '+10s', '+5m'`,
        };
      }
      const delay = date.getTime() - Date.now();
      if (delay < 0) {
        return {
          ok: false,
          error: `Timestamp is in the past: ${formatLocal(date)}. Current time: ${formatLocal(new Date())}`,
        };
      }
      if (delay < 5000) {
        return {
          ok: false,
          error: `Timestamp is too soon (${Math.round(delay / 1000)}s). For delays under 5s, use relative time like '+${Math.ceil(delay / 1000)}s' instead, or schedule at least 5s in the future.`,
        };
      }
      return { ok: true, schedule: date.toISOString() };
    }

    // cron
    const validation = CronScheduler.validateCronExpression(schedule);
    if (!validation.valid) {
      return { ok: false, error: `Invalid cron expression: ${validation.error}` };
    }
    return { ok: true, schedule };
  }

  /**
   * Render a resolved schedule as a short human-readable phrase.
   * Used for confirm dialogs and the widget. `schedule` is the resolved form
   * returned by `validateSchedule` (ISO for `once`).
   */
  static describeSchedule(type: CronJobType, schedule: string): string {
    if (type === "wait") return "waits for target session";
    if (type === "interval") return `every ${schedule}`;
    if (type === "idle") return `after ${schedule} idle`;
    if (type === "once") {
      const date = new Date(schedule);
      return Number.isNaN(date.getTime()) ? schedule : formatISOShort(date);
    }
    return humanizeCron(schedule);
  }
}

const HUMANIZED_CRON: Record<string, string> = {
  "* * * * * *": "every second",
  "0 * * * * *": "every minute",
  "0 */5 * * * *": "every 5 min",
  "0 */10 * * * *": "every 10 min",
  "0 */15 * * * *": "every 15 min",
  "0 */30 * * * *": "every 30 min",
  "0 0 * * * *": "every hour",
  "0 0 */2 * * *": "every 2 hours",
  "0 0 */3 * * *": "every 3 hours",
  "0 0 */6 * * *": "every 6 hours",
  "0 0 0 * * *": "daily",
  "0 0 0 * * 0": "weekly",
  "0 0 0 1 * *": "monthly",
  "0 0 9 * * 1-5": "9am weekdays",
  "0 0 0 * * 1-5": "weekdays",
  "0 0 0 * * 0,6": "weekends",
};

/** Human-readable form of a 6-field cron expression for common patterns.
 *  Falls back to the raw expression for anything not recognized — never
 *  guesses a wrong description. Callers truncate for column-width displays. */
export function humanizeCron(expression: string): string {
  const normalized = expression.trim();
  if (HUMANIZED_CRON[normalized]) return HUMANIZED_CRON[normalized];

  const minMatch = normalized.match(/^0 \*\/(\d+) \* \* \* \*$/);
  if (minMatch) return `every ${minMatch[1]} min`;

  const hourMatch = normalized.match(/^0 0 \*\/(\d+) \* \* \*$/);
  if (hourMatch) return `every ${hourMatch[1]}h`;

  const timeMatch = normalized.match(/^0 0 (\d+) \* \* \*$/);
  if (timeMatch) return `daily at ${parseInt(timeMatch[1], 10)}:00`;

  return normalized;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Compact ISO timestamp render: "Feb 13 15:30". Returns the input unchanged
 *  if it doesn't parse as a date. */
export function formatISOShort(input: Date | string): string {
  const date = typeof input === "string" ? new Date(input) : input;
  if (Number.isNaN(date.getTime())) return String(input);
  const month = MONTHS[date.getMonth()];
  const day = date.getDate();
  const hours = date.getHours().toString().padStart(2, "0");
  const minutes = date.getMinutes().toString().padStart(2, "0");
  return `${month} ${day} ${hours}:${minutes}`;
}

/** Local wall-clock time with its UTC offset: "2026-11-16 10:30:00 -03:00".
 *  Used wherever a time is shown to the user or the model, so it matches the
 *  time the user means ("at 5pm") while the offset keeps it unambiguous.
 *  Stored values stay UTC ISO. Returns the input unchanged if it doesn't
 *  parse as a date. */
export function formatLocal(input: Date | string): string {
  const date = typeof input === "string" ? new Date(input) : input;
  if (Number.isNaN(date.getTime())) return String(input);
  const pad = (n: number) => n.toString().padStart(2, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const offset = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${offset}`
  );
}

/** A job's schedule as shown to the user or the model: one-shot ISO
 *  timestamps in local time, cron and interval strings unchanged. */
export function displaySchedule(job: Pick<CronJob, "type" | "schedule">): string {
  return job.type === "once" ? formatLocal(job.schedule) : job.schedule;
}
