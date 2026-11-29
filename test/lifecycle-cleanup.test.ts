import { beforeEach, describe, expect, it, vi } from "vitest";

// Covers the automatic disabled-job sweep in src/index.ts. It runs on
// session_shutdown and on a non-startup session_start. A failed delivery that
// opted in to `deleteAfterDelivery` is kept for inspection; every other
// disabled job is still removed.

const { state, storageInstances } = vi.hoisted(() => ({
  state: { jobs: [] as any[] },
  storageInstances: [] as any[],
}));

vi.mock("../src/scheduler.js", () => ({
  CronScheduler: class {
    static isLoadedFor = () => true;
    start = vi.fn();
    stop = vi.fn(async () => {});
    addJob = vi.fn();
    removeJob = vi.fn();
    pauseForDialog = vi.fn();
    resumeAfterDialog = vi.fn();
  },
}));

vi.mock("../src/storage.js", () => ({
  CronStorage: class {
    migrateLegacy = vi.fn(() => "none");
    getAllJobs = () => state.jobs;
    removeJob = (id: string) => {
      const index = state.jobs.findIndex((job) => job.id === id);
      if (index < 0) return false;
      state.jobs.splice(index, 1);
      return true;
    };
    constructor() {
      storageInstances.push(this);
    }
  },
}));

vi.mock("../src/settings.js", () => ({
  loadSettings: vi.fn(() => ({})),
  saveSettings: vi.fn(() => true),
}));

vi.mock("../src/tool.js", () => ({
  createCronTool: vi.fn(() => ({ name: "schedule_prompt" })),
}));

vi.mock("../src/ui/cron-widget.js", () => ({
  CronWidget: class {
    show = vi.fn();
    hide = vi.fn();
    destroy = vi.fn();
  },
}));

vi.mock("../src/ui/jobs-flow.js", () => ({ runJobsFlow: vi.fn() }));
vi.mock("../src/ui/add-flow.js", () => ({ runAddFlow: vi.fn() }));

import extension from "../src/index.js";

type Handler = (event: any, ctx: any) => Promise<void>;

beforeEach(() => {
  state.jobs = [];
  storageInstances.length = 0;
});

function makeBus() {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  return {
    emit(channel: string, data: unknown) {
      for (const handler of [...(listeners.get(channel) ?? [])]) handler(data);
    },
    on(channel: string, handler: (data: unknown) => void) {
      const set = listeners.get(channel) ?? new Set();
      set.add(handler);
      listeners.set(channel, set);
      return () => set.delete(handler);
    },
  };
}

function makeCtx(sessionId = "session-a") {
  return {
    cwd: "/tmp/pi-schedule-prompt-lifecycle-test",
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => sessionId },
    ui: { notify: vi.fn(), select: vi.fn(async () => undefined) },
  } as any;
}

/** Load the extension and expose the lifecycle handlers pi would invoke. */
async function startHarness() {
  const handlers = new Map<string, Handler>();
  const pi = {
    events: makeBus(),
    registerMessageRenderer: vi.fn(),
    registerTool: vi.fn(),
    registerCommand: vi.fn(),
    on: vi.fn((event: string, cb: Handler) => {
      handlers.set(event, cb);
    }),
  };
  await extension(pi as any);
  return { handlers, pi };
}

function job(overrides: Record<string, unknown> = {}) {
  return {
    id: "job-1",
    name: "demo",
    schedule: "wait",
    prompt: "resume",
    enabled: false,
    type: "wait",
    createdAt: new Date().toISOString(),
    runCount: 0,
    session: "session-a",
    ownerSession: "session-a",
    ...overrides,
  };
}

describe("automatic disabled-job cleanup", () => {
  it("keeps an opted-in failed delivery on session_shutdown", async () => {
    const { handlers } = await startHarness();
    await handlers.get("session_start")!({ reason: "startup" }, makeCtx());
    state.jobs = [job({ deleteAfterDelivery: true, lastStatus: "error" })];

    await handlers.get("session_shutdown")!({}, makeCtx());

    expect(state.jobs.map((j) => j.id)).toEqual(["job-1"]);
  });

  it("keeps an opted-in failed delivery on a non-startup session_start", async () => {
    const { handlers } = await startHarness();
    await handlers.get("session_start")!({ reason: "startup" }, makeCtx());
    state.jobs = [job({ deleteAfterDelivery: true, lastStatus: "error" })];

    await handlers.get("session_start")!({ reason: "resume" }, makeCtx());

    expect(state.jobs.map((j) => j.id)).toEqual(["job-1"]);
  });

  it("removes every other disabled job and keeps enabled jobs", async () => {
    const { handlers } = await startHarness();
    await handlers.get("session_start")!({ reason: "startup" }, makeCtx());
    state.jobs = [
      job({ id: "keep-failed", deleteAfterDelivery: true, lastStatus: "error" }),
      job({ id: "drop-success", deleteAfterDelivery: true, lastStatus: "success" }),
      job({ id: "drop-error", lastStatus: "error" }),
      job({ id: "drop-plain" }),
      job({ id: "keep-enabled", enabled: true }),
    ];

    await handlers.get("session_shutdown")!({}, makeCtx());

    expect(state.jobs.map((j) => j.id)).toEqual(["keep-failed", "keep-enabled"]);
  });
});
