import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler } from "../src/scheduler.js";
import { scheduleSelfWait } from "../src/self-wait.js";
import { CronStorage } from "../src/storage.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

let originalManager: unknown;
let liveSchedulers: CronScheduler[] = [];

beforeEach(() => {
  originalManager = (globalThis as any)[MANAGER_KEY];
});

afterEach(() => {
  for (const scheduler of liveSchedulers) scheduler.stop();
  liveSchedulers = [];
  if (originalManager === undefined) delete (globalThis as any)[MANAGER_KEY];
  else (globalThis as any)[MANAGER_KEY] = originalManager;
});

function track(scheduler: CronScheduler): CronScheduler {
  liveSchedulers.push(scheduler);
  return scheduler;
}

function tempCwd(): string {
  return mkdtempSync(join(tmpdir(), "self-wait-"));
}

/** Write one coordinator record file per entry into a temp state dir. */
function makeCoordinatorDir(
  records: Array<{ sessionId: string; status: string; pid?: number }>,
): string {
  const dir = mkdtempSync(join(tmpdir(), "self-wait-coordinator-"));
  for (const record of records) {
    writeFileSync(
      join(dir, `${encodeURIComponent(record.sessionId)}.json`),
      JSON.stringify({
        sessionId: record.sessionId,
        cwd: "/tmp",
        pid: record.pid ?? process.pid,
        status: record.status,
      }),
    );
  }
  return dir;
}

function setSubagentManager(manager: unknown): void {
  (globalThis as any)[MANAGER_KEY] = manager;
}

function makePi() {
  return {
    sendMessage: vi.fn(),
    sendUserMessage: vi.fn(),
    events: { emit: vi.fn(), on: vi.fn() },
  } as any;
}

function makeCtx(sessionId: string, cwd = "/tmp") {
  return {
    cwd,
    modelRegistry: { find: () => undefined, getAvailable: () => [] },
    sessionManager: { getSessionId: () => sessionId },
  } as any;
}

function makeFakeScheduler() {
  return { addJob: vi.fn() };
}

describe("scheduleSelfWait — delivery", () => {
  it("creates a random-id self-wait and delivers it once when the session is idle", () => {
    const cwd = tempCwd();
    const coordinatorDir = makeCoordinatorDir([{ sessionId: "s1", status: "settled" }]);
    setSubagentManager({ hasRunning: () => false });
    const storage = new CronStorage(cwd);
    const pi = makePi();
    const scheduler = track(
      new CronScheduler(storage, pi, makeCtx("s1", cwd), coordinatorDir),
    );

    const result = scheduleSelfWait(
      { storage, scheduler, sessionId: "s1" },
      { prompt: "resume", dedupeKey: "resume-check" },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.created).toBe(true);
    expect(result.job.id).toMatch(/^[A-Za-z0-9_-]{10}$/);
    expect(result.job).toMatchObject({
      type: "wait",
      schedule: "wait",
      prompt: "resume",
      enabled: true,
      session: "s1",
      ownerSession: "s1",
      deliverTo: "target",
      dedupeKey: "resume-check",
      runCount: 0,
    });
    expect(storage.getJob(result.job.id)).toBeDefined();

    (scheduler as any).evaluateWaitJobs();

    expect(pi.sendMessage.mock.calls[0][0].details.mode).toBe("wait_delivery");
    expect(pi.sendUserMessage).toHaveBeenCalledWith("resume", { deliverAs: "followUp" });
    const delivered = storage.getJob(result.job.id)!;
    expect(delivered.enabled).toBe(false);
    expect(delivered.lastStatus).toBe("success");
    expect(delivered.runCount).toBe(1);
    expect(delivered.lastRun).toBeDefined();
  });

  it("stays pending while the session is working", () => {
    const cwd = tempCwd();
    const coordinatorDir = makeCoordinatorDir([{ sessionId: "s1", status: "working" }]);
    setSubagentManager({ hasRunning: () => false });
    const storage = new CronStorage(cwd);
    const pi = makePi();
    const scheduler = track(
      new CronScheduler(storage, pi, makeCtx("s1", cwd), coordinatorDir),
    );

    const result = scheduleSelfWait({ storage, scheduler, sessionId: "s1" }, { prompt: "resume" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    (scheduler as any).evaluateWaitJobs();

    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(storage.getJob(result.job.id)!.enabled).toBe(true);
  });

  it("stays pending while pi-subagents has a running agent", () => {
    const cwd = tempCwd();
    const coordinatorDir = makeCoordinatorDir([{ sessionId: "s1", status: "settled" }]);
    setSubagentManager({ hasRunning: () => true });
    const storage = new CronStorage(cwd);
    const pi = makePi();
    const scheduler = track(
      new CronScheduler(storage, pi, makeCtx("s1", cwd), coordinatorDir),
    );

    const result = scheduleSelfWait({ storage, scheduler, sessionId: "s1" }, { prompt: "resume" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    (scheduler as any).evaluateWaitJobs();

    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(storage.getJob(result.job.id)!.enabled).toBe(true);
  });
});

describe("scheduleSelfWait — notBefore", () => {
  function setup(notBefore: string) {
    const cwd = tempCwd();
    const coordinatorDir = makeCoordinatorDir([{ sessionId: "s1", status: "settled" }]);
    setSubagentManager({ hasRunning: () => false });
    const storage = new CronStorage(cwd);
    const pi = makePi();
    const scheduler = track(
      new CronScheduler(storage, pi, makeCtx("s1", cwd), coordinatorDir),
    );
    const result = scheduleSelfWait(
      { storage, scheduler, sessionId: "s1" },
      { prompt: "resume", notBefore },
    );
    if (!result.ok) throw new Error(result.error);
    return { storage, pi, scheduler, jobId: result.job.id };
  }

  it("persists notBefore on the created job", () => {
    const notBefore = new Date(Date.now() + 60_000).toISOString();
    const storage = new CronStorage(tempCwd());
    const result = scheduleSelfWait(
      { storage, scheduler: makeFakeScheduler(), sessionId: "s1" },
      { prompt: "resume", notBefore },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job.notBefore).toBe(notBefore);
    expect(storage.getJob(result.job.id)!.notBefore).toBe(notBefore);
  });

  it("does not deliver while notBefore is in the future", () => {
    const notBefore = new Date(Date.now() + 60_000).toISOString();
    const { storage, pi, scheduler, jobId } = setup(notBefore);

    (scheduler as any).evaluateWaitJobs();

    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    const pending = storage.getJob(jobId)!;
    expect(pending.enabled).toBe(true);
    expect(pending.notBefore).toBe(notBefore);
  });

  it("delivers normally once notBefore is in the past", () => {
    const notBefore = new Date(Date.now() - 60_000).toISOString();
    const { storage, pi, scheduler, jobId } = setup(notBefore);

    (scheduler as any).evaluateWaitJobs();

    expect(pi.sendUserMessage).toHaveBeenCalledWith("resume", { deliverAs: "followUp" });
    const delivered = storage.getJob(jobId)!;
    expect(delivered.enabled).toBe(false);
    expect(delivered.lastStatus).toBe("success");
    expect(delivered.runCount).toBe(1);
  });
});

describe("scheduleSelfWait — deleteAfterDelivery", () => {
  it("persists the opt-in and removes the job after a successful delivery", () => {
    const cwd = tempCwd();
    const coordinatorDir = makeCoordinatorDir([{ sessionId: "s1", status: "settled" }]);
    setSubagentManager({ hasRunning: () => false });
    const storage = new CronStorage(cwd);
    const pi = makePi();
    const scheduler = track(
      new CronScheduler(storage, pi, makeCtx("s1", cwd), coordinatorDir),
    );

    const result = scheduleSelfWait(
      { storage, scheduler, sessionId: "s1" },
      { prompt: "resume", deleteAfterDelivery: true },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job.deleteAfterDelivery).toBe(true);

    (scheduler as any).evaluateWaitJobs();

    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(storage.getJob(result.job.id)).toBeUndefined();
    expect(storage.getAllJobs()).toHaveLength(0);
    expect(
      pi.events.emit.mock.calls.some(
        ([channel, event]: [string, any]) => channel === "cron:change" && event.type === "fire",
      ),
    ).toBe(true);
  });

  it("keeps the disabled job after delivery when the flag is absent", () => {
    const cwd = tempCwd();
    const coordinatorDir = makeCoordinatorDir([{ sessionId: "s1", status: "settled" }]);
    setSubagentManager({ hasRunning: () => false });
    const storage = new CronStorage(cwd);
    const pi = makePi();
    const scheduler = track(
      new CronScheduler(storage, pi, makeCtx("s1", cwd), coordinatorDir),
    );

    const result = scheduleSelfWait({ storage, scheduler, sessionId: "s1" }, { prompt: "resume" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job.deleteAfterDelivery).toBeUndefined();

    (scheduler as any).evaluateWaitJobs();

    const delivered = storage.getJob(result.job.id);
    expect(delivered).toBeDefined();
    expect(delivered!.enabled).toBe(false);
    expect(delivered!.lastStatus).toBe("success");
  });

  it("keeps a failed delivery for inspection even when opted in", () => {
    const cwd = tempCwd();
    const coordinatorDir = makeCoordinatorDir([{ sessionId: "s1", status: "settled" }]);
    setSubagentManager({ hasRunning: () => false });
    const storage = new CronStorage(cwd);
    const pi = makePi();
    pi.sendUserMessage = vi.fn(() => {
      throw new Error("pi is stale (simulated teardown)");
    });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const scheduler = track(
      new CronScheduler(storage, pi, makeCtx("s1", cwd), coordinatorDir),
    );

    const result = scheduleSelfWait(
      { storage, scheduler, sessionId: "s1" },
      { prompt: "resume", deleteAfterDelivery: true },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    try {
      (scheduler as any).evaluateWaitJobs();
    } finally {
      consoleSpy.mockRestore();
    }

    const failed = storage.getJob(result.job.id);
    expect(failed).toBeDefined();
    expect(failed!.enabled).toBe(false);
    expect(failed!.lastStatus).toBe("error");
    expect(failed!.runCount).toBe(0);
  });

  it("reports a successful delivery when only the removal fails", () => {
    const cwd = tempCwd();
    const coordinatorDir = makeCoordinatorDir([{ sessionId: "s1", status: "settled" }]);
    setSubagentManager({ hasRunning: () => false });
    const storage = new CronStorage(cwd);
    const pi = makePi();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const scheduler = track(
      new CronScheduler(storage, pi, makeCtx("s1", cwd), coordinatorDir),
    );

    const result = scheduleSelfWait(
      { storage, scheduler, sessionId: "s1" },
      { prompt: "resume", deleteAfterDelivery: true },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    vi.spyOn(storage, "removeJob").mockImplementation(() => {
      throw new Error("disk is read-only (simulated)");
    });

    try {
      (scheduler as any).evaluateWaitJobs();
    } finally {
      consoleSpy.mockRestore();
    }

    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    const delivered = storage.getJob(result.job.id);
    expect(delivered).toBeDefined();
    expect(delivered!.enabled).toBe(false);
    expect(delivered!.lastStatus).toBe("success");
    expect(delivered!.runCount).toBe(1);
    expect(
      pi.events.emit.mock.calls.some(
        ([channel, event]: [string, any]) => channel === "cron:change" && event.type === "error",
      ),
    ).toBe(false);
  });
});

describe("scheduleSelfWait — deleteAfterDelivery removal notification", () => {
  function setup() {
    const cwd = tempCwd();
    const coordinatorDir = makeCoordinatorDir([{ sessionId: "s1", status: "settled" }]);
    setSubagentManager({ hasRunning: () => false });
    const storage = new CronStorage(cwd);
    const pi = makePi();
    const scheduler = track(
      new CronScheduler(storage, pi, makeCtx("s1", cwd), coordinatorDir),
    );
    const result = scheduleSelfWait(
      { storage, scheduler, sessionId: "s1" },
      { prompt: "resume", deleteAfterDelivery: true },
    );
    if (!result.ok) throw new Error(result.error);
    return { storage, pi, scheduler, jobId: result.job.id };
  }

  it("emits the removal change after the job is gone from storage", () => {
    const { storage, pi, scheduler, jobId } = setup();
    const seen: Array<{ type: string; present: boolean }> = [];
    pi.events.emit = vi.fn((_channel: string, event: any) => {
      if (event?.type === "fire" || event?.type === "remove") {
        seen.push({ type: event.type, present: storage.getJob(jobId) !== undefined });
      }
    });

    (scheduler as any).evaluateWaitJobs();

    expect(seen).toEqual([
      { type: "fire", present: true },
      { type: "remove", present: false },
    ]);
  });

  it("keeps the delivery successful when the removal notification throws", () => {
    const { storage, pi, scheduler, jobId } = setup();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const emitted: string[] = [];
    pi.events.emit = vi.fn((_channel: string, event: any) => {
      emitted.push(event?.type);
      if (event?.type === "remove") throw new Error("listener failed (simulated)");
    });

    try {
      (scheduler as any).evaluateWaitJobs();
    } finally {
      consoleSpy.mockRestore();
    }

    expect(storage.getJob(jobId)).toBeUndefined();
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(emitted).toEqual(["fire", "remove"]);
    expect(emitted).not.toContain("error");
  });
});

describe("scheduleSelfWait — deduplication", () => {
  it("reuses an enabled job with the same session-scoped key", () => {
    const cwd = tempCwd();
    const storage = new CronStorage(cwd);
    const scheduler = makeFakeScheduler();

    const first = scheduleSelfWait(
      { storage, scheduler, sessionId: "s1" },
      { prompt: "first", dedupeKey: "k" },
    );
    const second = scheduleSelfWait(
      { storage, scheduler, sessionId: "s1" },
      { prompt: "second", dedupeKey: "k" },
    );

    expect(first.ok && first.created).toBe(true);
    expect(second.ok && second.created).toBe(false);
    if (!first.ok || !second.ok) return;
    expect(second.job.id).toBe(first.job.id);
    expect(second.job.prompt).toBe("first");
    expect(storage.getAllJobs()).toHaveLength(1);
    expect(scheduler.addJob).toHaveBeenCalledTimes(1);
  });

  it("treats the key as session-scoped: another session gets its own job", () => {
    const cwd = tempCwd();
    const storage = new CronStorage(cwd);
    const scheduler = makeFakeScheduler();

    const a = scheduleSelfWait(
      { storage, scheduler, sessionId: "s1" },
      { prompt: "p", dedupeKey: "k" },
    );
    const b = scheduleSelfWait(
      { storage, scheduler, sessionId: "s2" },
      { prompt: "p", dedupeKey: "k" },
    );

    expect(a.ok && a.created).toBe(true);
    expect(b.ok && b.created).toBe(true);
    expect(storage.getAllJobs()).toHaveLength(2);
    expect(scheduler.addJob).toHaveBeenCalledTimes(2);
  });

  it("creates one job for concurrent same-key requests in one process", () => {
    // Scope: both calls run on the one JS thread, and the lookup plus append in
    // CronStorage.addJobDeduped share a single synchronous load/save. The store
    // has no interprocess lock, so this guarantee stops at the process boundary.
    const cwd = tempCwd();
    const firstStorage = new CronStorage(cwd);
    const secondStorage = new CronStorage(cwd);
    const scheduler = makeFakeScheduler();

    const first = scheduleSelfWait(
      { storage: firstStorage, scheduler, sessionId: "s1" },
      { prompt: "p", dedupeKey: "k" },
    );
    const second = scheduleSelfWait(
      { storage: secondStorage, scheduler, sessionId: "s1" },
      { prompt: "p", dedupeKey: "k" },
    );

    expect(first.ok && first.created).toBe(true);
    expect(second.ok && second.created).toBe(false);
    if (!first.ok || !second.ok) return;
    expect(second.job.id).toBe(first.job.id);
    expect(new CronStorage(cwd).getAllJobs()).toHaveLength(1);
    expect(scheduler.addJob).toHaveBeenCalledTimes(1);
  });

  it("does not deduplicate without a key", () => {
    const cwd = tempCwd();
    const storage = new CronStorage(cwd);
    const scheduler = makeFakeScheduler();

    const first = scheduleSelfWait({ storage, scheduler, sessionId: "s1" }, { prompt: "p" });
    const second = scheduleSelfWait({ storage, scheduler, sessionId: "s1" }, { prompt: "p" });

    expect(first.ok && first.created).toBe(true);
    expect(second.ok && second.created).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.job.id).not.toBe(first.job.id);
    expect(storage.getAllJobs()).toHaveLength(2);
  });
});

describe("scheduleSelfWait — cancellation and lifecycle", () => {
  it("delivers nothing after the job is disabled before idle", () => {
    const cwd = tempCwd();
    const coordinatorDir = makeCoordinatorDir([{ sessionId: "s1", status: "settled" }]);
    setSubagentManager({ hasRunning: () => false });
    const storage = new CronStorage(cwd);
    const pi = makePi();
    const scheduler = track(
      new CronScheduler(storage, pi, makeCtx("s1", cwd), coordinatorDir),
    );

    const result = scheduleSelfWait({ storage, scheduler, sessionId: "s1" }, { prompt: "resume" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    storage.updateJob(result.job.id, { enabled: false });

    (scheduler as any).evaluateWaitJobs();

    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(storage.getJob(result.job.id)!.enabled).toBe(false);
  });

  it("delivers nothing after the job is removed before idle", () => {
    const cwd = tempCwd();
    const coordinatorDir = makeCoordinatorDir([{ sessionId: "s1", status: "settled" }]);
    setSubagentManager({ hasRunning: () => false });
    const storage = new CronStorage(cwd);
    const pi = makePi();
    const scheduler = track(
      new CronScheduler(storage, pi, makeCtx("s1", cwd), coordinatorDir),
    );

    const result = scheduleSelfWait({ storage, scheduler, sessionId: "s1" }, { prompt: "resume" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    storage.removeJob(result.job.id);

    (scheduler as any).evaluateWaitJobs();

    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(storage.getJob(result.job.id)).toBeUndefined();
  });

  it("disables a delivered job, then the same key creates a fresh job", () => {
    const cwd = tempCwd();
    const coordinatorDir = makeCoordinatorDir([{ sessionId: "s1", status: "settled" }]);
    setSubagentManager({ hasRunning: () => false });
    const storage = new CronStorage(cwd);
    const pi = makePi();
    const scheduler = track(
      new CronScheduler(storage, pi, makeCtx("s1", cwd), coordinatorDir),
    );

    const first = scheduleSelfWait(
      { storage, scheduler, sessionId: "s1" },
      { prompt: "resume", dedupeKey: "k" },
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    (scheduler as any).evaluateWaitJobs();
    expect(storage.getJob(first.job.id)!.enabled).toBe(false);

    const second = scheduleSelfWait(
      { storage, scheduler, sessionId: "s1" },
      { prompt: "resume", dedupeKey: "k" },
    );
    expect(second.ok && second.created).toBe(true);
    if (!second.ok) return;
    expect(second.job.id).not.toBe(first.job.id);
    expect(storage.getAllJobs()).toHaveLength(2);

    // The first prompt is still in preflight, so the second one must wait.
    // Then the first prompt's run starts and settles.
    (scheduler as any).evaluateWaitJobs();
    expect(storage.getJob(first.job.id)!.enabled).toBe(false);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);

    scheduler.onBusy();
    scheduler.onSettled();

    (scheduler as any).evaluateWaitJobs();

    expect(pi.sendUserMessage).toHaveBeenCalledTimes(2);
    expect(storage.getJob(first.job.id)!.runCount).toBe(1);
    expect(storage.getJob(second.job.id)!.runCount).toBe(1);
  });
});

describe("scheduleSelfWait — errors", () => {
  it("rejects an empty prompt", () => {
    const storage = new CronStorage(tempCwd());
    const result = scheduleSelfWait(
      { storage, scheduler: makeFakeScheduler(), sessionId: "s1" },
      { prompt: "" },
    );
    expect(result).toEqual({ ok: false, error: "A self-wait needs a non-empty prompt." });
    expect(storage.getAllJobs()).toHaveLength(0);
  });

  it("rejects an empty dedupe key", () => {
    const storage = new CronStorage(tempCwd());
    const result = scheduleSelfWait(
      { storage, scheduler: makeFakeScheduler(), sessionId: "s1" },
      { prompt: "p", dedupeKey: "  " },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("'dedupeKey' must be a non-empty string");
    expect(storage.getAllJobs()).toHaveLength(0);
  });

  it("rejects invalid and empty notBefore values", () => {
    for (const notBefore of ["", "not-a-date", "2026-02-30T25:61:00.000Z"]) {
      const storage = new CronStorage(tempCwd());
      const result = scheduleSelfWait(
        { storage, scheduler: makeFakeScheduler(), sessionId: "s1" },
        { prompt: "p", notBefore },
      );
      expect(result).toEqual({
        ok: false,
        error: "'notBefore' must be a valid ISO timestamp when provided.",
      });
      expect(storage.getAllJobs()).toHaveLength(0);
    }
  });

  it("rejects a missing session id", () => {
    const storage = new CronStorage(tempCwd());
    const result = scheduleSelfWait(
      { storage, scheduler: makeFakeScheduler(), sessionId: "" },
      { prompt: "p" },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("session id");
  });

  it("rejects an unknown delivery target", () => {
    const storage = new CronStorage(tempCwd());
    const result = scheduleSelfWait(
      { storage, scheduler: makeFakeScheduler(), sessionId: "s1" },
      { prompt: "p", deliverTo: "elsewhere" as any },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("deliverTo");
  });

  it("rejects a duplicate name when no dedupe hit exists", () => {
    const cwd = tempCwd();
    const storage = new CronStorage(cwd);
    const scheduler = makeFakeScheduler();

    const first = scheduleSelfWait(
      { storage, scheduler, sessionId: "s1" },
      { prompt: "p", name: "same-name" },
    );
    expect(first.ok).toBe(true);

    const second = scheduleSelfWait(
      { storage, scheduler, sessionId: "s1" },
      { prompt: "p", name: "same-name" },
    );
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error).toContain('A job named "same-name" already exists');
    expect(storage.getAllJobs()).toHaveLength(1);
  });

  it("returns the existing job before applying the duplicate-name check", () => {
    const cwd = tempCwd();
    const storage = new CronStorage(cwd);
    const scheduler = makeFakeScheduler();

    const first = scheduleSelfWait(
      { storage, scheduler, sessionId: "s1" },
      { prompt: "p", name: "same-name", dedupeKey: "k" },
    );
    expect(first.ok).toBe(true);

    const second = scheduleSelfWait(
      { storage, scheduler, sessionId: "s1" },
      { prompt: "p", name: "same-name", dedupeKey: "k" },
    );
    expect(second.ok && second.created).toBe(false);
  });
});
