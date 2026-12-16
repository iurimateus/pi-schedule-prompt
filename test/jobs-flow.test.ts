import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { CronScheduler } from "../src/scheduler.js";
import type { CronStorage } from "../src/storage.js";
import type { CronJob } from "../src/types.js";
import { runJobsFlow } from "../src/ui/jobs-flow.js";

const job: CronJob = {
  id: "job-1",
  name: "daily-report",
  type: "cron",
  schedule: "0 0 9 * * *",
  prompt: "write report",
  enabled: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  runCount: 0,
  session: "session-a",
};
const otherJob: CronJob = { ...job, id: "job-2", name: "other-report", session: "session-b" };

function makeHarness(
  choices: (string | undefined)[],
  confirmations: boolean[] = [true],
  jobs = [job],
  inputs: (string | undefined)[] = [],
  nextRun: Date | null = null,
  editors: (string | undefined)[] = [],
) {
  jobs = jobs.map((item) => ({ ...item }));
  const queue = [...choices];
  const confirmationQueue = [...confirmations];
  const inputQueue = [...inputs];
  const editorQueue = [...editors];
  const select = vi.fn(async (title: string, options: string[]) => {
    const choice = queue.shift();
    if (choice !== undefined && !options.includes(choice)) throw new Error(`Unexpected choice for ${title}: ${choice}`);
    return choice;
  });
  const input = vi.fn(async () => inputQueue.shift());
  const confirm = vi.fn(async () => confirmationQueue.shift() ?? false);
  const editor = vi.fn(async () => editorQueue.shift());
  const notify = vi.fn();
  const ui = { select, input, confirm, editor, notify };
  const storage = {
    getAllJobs: vi.fn(() => jobs),
    updateJob: vi.fn((id: string, update: Partial<CronJob>) => {
      const existing = jobs.find((item) => item.id === id);
      if (existing) Object.assign(existing, update);
    }),
    removeJob: vi.fn((id: string) => {
      const index = jobs.findIndex((item) => item.id === id);
      if (index !== -1) jobs.splice(index, 1);
    }),
  } as unknown as CronStorage;
  const scheduler = {
    updateJob: vi.fn(),
    removeJob: vi.fn(),
    getNextRun: vi.fn((): Date | null => nextRun),
  } as unknown as CronScheduler;
  return { ctx: { ui } as unknown as ExtensionCommandContext, ui, storage, scheduler, jobs };
}

const entry = "daily-report — 0 0 9 * * * · enabled · session-only";
const disabledEntry = "daily-report — 0 0 9 * * * · disabled · session-only";
const sharedEntry = "daily-report — 0 0 9 * * * · enabled · shared";
const foreignEntry = "other-report — 0 0 9 * * * · enabled · other session (read-only)";
const quit = "Quit";
const back = "Back";

const waitJob: CronJob = { ...job, id: "wait-1", name: "wait-c60d1", type: "wait", schedule: "wait" };

describe("runJobsFlow", () => {
  it("offers selectable job actions and toggles the chosen job", async () => {
    const h = makeHarness([entry, "Disable job", undefined]);

    await runJobsFlow(h.ctx, h.storage, h.scheduler, "session-a", vi.fn());

    expect(h.ui.select).toHaveBeenNthCalledWith(1, "Jobs", ["Add job", entry, "Clean up disabled jobs (0)", quit]);
    expect(h.ui.select).toHaveBeenNthCalledWith(2, "daily-report", [
      "Disable job",
      "Make shared",
      "Edit schedule",
      "View prompt",
      "Edit prompt",
      "Remove job",
      back,
    ]);
    expect(h.storage.updateJob).toHaveBeenCalledWith(job.id, { enabled: false });
    expect(h.scheduler.updateJob).toHaveBeenCalledWith(job.id, { ...job, enabled: false });
  });

  it("edits a clock job schedule after validation and confirmation", async () => {
    const h = makeHarness([entry, "Edit schedule", quit], [true], [job], ["not a cron", "0 30 10 * * *"]);
    await runJobsFlow(h.ctx, h.storage, h.scheduler, "session-a", vi.fn());
    expect(h.ui.input).toHaveBeenCalledTimes(2);
    expect(h.storage.updateJob).toHaveBeenCalledWith(job.id, { schedule: "0 30 10 * * *", intervalMs: undefined });
    expect(h.scheduler.updateJob).toHaveBeenCalledWith(job.id, { ...job, schedule: "0 30 10 * * *", intervalMs: undefined });
  });

  it("offers a read-only prompt view for foreign-session jobs", async () => {
    const h = makeHarness([foreignEntry, "View prompt", back, quit], [true], [job, otherJob]);
    await runJobsFlow(h.ctx, h.storage, h.scheduler, "session-a", vi.fn());
    expect(h.ui.select).toHaveBeenNthCalledWith(2, "other-report (read-only)", ["View prompt", back]);
    expect(h.ui.editor.mock.calls[0]).toEqual(["Prompt (read-only)", otherJob.prompt]);
    expect(h.storage.updateJob).not.toHaveBeenCalled();
  });

  it("edits a prompt only after the user changes it and confirms", async () => {
    const h = makeHarness([entry, "Edit prompt", quit], [true], [job], [], null, ["new prompt text"]);
    await runJobsFlow(h.ctx, h.storage, h.scheduler, "session-a", vi.fn());
    expect(h.ui.editor.mock.calls[0]).toEqual(["Prompt", job.prompt]);
    expect(h.ui.confirm).toHaveBeenCalledWith("Confirm prompt", 'Update the prompt of "daily-report"?');
    expect(h.storage.updateJob).toHaveBeenCalledWith(job.id, { prompt: "new prompt text" });
    expect(h.scheduler.updateJob).toHaveBeenCalledWith(job.id, { ...job, prompt: "new prompt text" });
  });

  it("keeps the prompt when the editor is dismissed, unchanged, or not confirmed", async () => {
    const dismissed = makeHarness([entry, "Edit prompt", quit], [true], [job], [], null, [undefined]);
    await runJobsFlow(dismissed.ctx, dismissed.storage, dismissed.scheduler, "session-a", vi.fn());
    const unchanged = makeHarness([entry, "Edit prompt", quit], [true], [job], [], null, [job.prompt]);
    await runJobsFlow(unchanged.ctx, unchanged.storage, unchanged.scheduler, "session-a", vi.fn());
    const rejected = makeHarness([entry, "Edit prompt", quit], [false], [job], [], null, ["better text"]);
    await runJobsFlow(rejected.ctx, rejected.storage, rejected.scheduler, "session-a", vi.fn());
    for (const h of [dismissed, unchanged, rejected]) {
      expect(h.storage.updateJob).not.toHaveBeenCalled();
      expect(h.scheduler.updateJob).not.toHaveBeenCalled();
    }
  });

  it("enables a disabled job", async () => {
    const disabled = { ...job, enabled: false };
    const h = makeHarness([disabledEntry, "Enable job", quit], [true], [disabled]);
    await runJobsFlow(h.ctx, h.storage, h.scheduler, "session-a", vi.fn());
    expect(h.storage.updateJob).toHaveBeenCalledWith(job.id, { enabled: true });
  });

  it("changes scope in either direction", async () => {
    const h = makeHarness([entry, "Make shared", quit]);
    await runJobsFlow(h.ctx, h.storage, h.scheduler, "session-a", vi.fn());
    expect(h.storage.updateJob).toHaveBeenCalledWith(job.id, { session: undefined });
    expect(h.scheduler.updateJob).toHaveBeenCalledWith(job.id, { ...job, session: undefined });

    const shared = { ...job, session: undefined };
    const second = makeHarness([sharedEntry, "Make session-only", quit], [true], [shared]);
    await runJobsFlow(second.ctx, second.storage, second.scheduler, "session-a", vi.fn());
    expect(second.storage.updateJob).toHaveBeenCalledWith(job.id, { session: "session-a" });
  });

  it("removes one job only after confirmation", async () => {
    const h = makeHarness([entry, "Remove job", quit], [true]);
    await runJobsFlow(h.ctx, h.storage, h.scheduler, "session-a", vi.fn());
    expect(h.ui.confirm).toHaveBeenCalledWith("Remove job", 'Remove "daily-report"?');
    expect(h.storage.removeJob).toHaveBeenCalledExactlyOnceWith(job.id);
    expect(h.scheduler.removeJob).toHaveBeenCalledExactlyOnceWith(job.id);

    const canceled = makeHarness([entry, "Remove job", quit], [false]);
    await runJobsFlow(canceled.ctx, canceled.storage, canceled.scheduler, "session-a", vi.fn());
    expect(canceled.storage.removeJob).not.toHaveBeenCalled();
    expect(canceled.scheduler.removeJob).not.toHaveBeenCalled();
  });

  it("cleans up only disabled jobs available to this session after confirmation", async () => {
    const disabledMine = { ...job, enabled: false };
    const disabledForeign = { ...otherJob, enabled: false };
    const h = makeHarness(["Clean up disabled jobs (1)", quit], [true], [job, disabledMine, disabledForeign]);
    await runJobsFlow(h.ctx, h.storage, h.scheduler, "session-a", vi.fn());
    expect(h.ui.confirm).toHaveBeenCalledWith("Clean up disabled jobs", "Remove 1 disabled job(s) belonging to this session?");
    expect(h.storage.removeJob).toHaveBeenCalledExactlyOnceWith(disabledMine.id);
    expect(h.scheduler.removeJob).toHaveBeenCalledExactlyOnceWith(disabledMine.id);

    const canceled = makeHarness(["Clean up disabled jobs (1)", quit], [false], [disabledMine]);
    await runJobsFlow(canceled.ctx, canceled.storage, canceled.scheduler, "session-a", vi.fn());
    expect(canceled.storage.removeJob).not.toHaveBeenCalled();
  });

  it("delegates Add job and returns to the menu", async () => {
    const add = vi.fn(async () => {});
    const h = makeHarness(["Add job", quit]);
    await runJobsFlow(h.ctx, h.storage, h.scheduler, "session-a", add);
    expect(add).toHaveBeenCalledOnce();
    expect(h.ui.select).toHaveBeenCalledTimes(2);
  });

  it("exits only through the explicit Quit choice and safely cancels dismissal", async () => {
    const h = makeHarness([quit]);
    await runJobsFlow(h.ctx, h.storage, h.scheduler, "session-a", vi.fn());
    expect(h.ui.select).toHaveBeenCalledOnce();
    const dismissed = makeHarness([undefined]);
    await runJobsFlow(dismissed.ctx, dismissed.storage, dismissed.scheduler, "session-a", vi.fn());
    expect(dismissed.storage.updateJob).not.toHaveBeenCalled();
  });

  it("shows foreign-session jobs read-only without offering mutations", async () => {
    const foreignLabel = foreignEntry;
    const h = makeHarness([foreignLabel, back, quit], [true], [job, otherJob]);
    await runJobsFlow(h.ctx, h.storage, h.scheduler, "session-a", vi.fn());
    expect(h.ui.select).toHaveBeenNthCalledWith(1, "Jobs", ["Add job", entry, foreignLabel, "Clean up disabled jobs (0)", quit]);
    expect(h.ui.select).toHaveBeenNthCalledWith(2, "other-report (read-only)", ["View prompt", back]);
    expect(h.storage.updateJob).not.toHaveBeenCalled();
    expect(h.storage.removeJob).not.toHaveBeenCalled();
    expect(h.scheduler.updateJob).not.toHaveBeenCalled();
    expect(h.scheduler.removeJob).not.toHaveBeenCalled();
  });

  it("shows the schedule with the next and last run in local time", async () => {
    const nextRun = new Date(2026, 0, 2, 9, 0);
    const lastRun = new Date(2026, 0, 1, 9, 0).toISOString();
    const h = makeHarness([quit], [true], [{ ...job, lastRun }], [], nextRun);

    await runJobsFlow(h.ctx, h.storage, h.scheduler, "session-a", vi.fn());

    expect(h.ui.select).toHaveBeenNthCalledWith(1, "Jobs", [
      "Add job",
      "daily-report — 0 0 9 * * * · next Jan 2 09:00 · last Jan 1 09:00 · enabled · session-only",
      "Clean up disabled jobs (0)",
      quit,
    ]);
  });

  it("shows a wait job without a floor as plain wait", async () => {
    const h = makeHarness([quit], [true], [waitJob], [], null);

    await runJobsFlow(h.ctx, h.storage, h.scheduler, "session-a", vi.fn());

    expect(h.ui.select).toHaveBeenNthCalledWith(1, "Jobs", [
      "Add job",
      "wait-c60d1 — wait · enabled · session-only",
      "Clean up disabled jobs (0)",
      quit,
    ]);
  });

  it("shows a wait job's not-before floor in local time instead of a next run", async () => {
    const notBefore = new Date(2026, 0, 2, 9, 0).toISOString();
    const h = makeHarness([quit], [true], [{ ...waitJob, notBefore }], [], new Date(2026, 0, 2, 8, 0));

    await runJobsFlow(h.ctx, h.storage, h.scheduler, "session-a", vi.fn());

    expect(h.ui.select).toHaveBeenNthCalledWith(1, "Jobs", [
      "Add job",
      "wait-c60d1 — wait · not before Jan 2 09:00 · enabled · session-only",
      "Clean up disabled jobs (0)",
      quit,
    ]);
  });
});
