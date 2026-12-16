import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { CronScheduler, displaySchedule, formatISOShort } from "../scheduler.js";
import type { CronStorage } from "../storage.js";
import type { CronJob } from "../types.js";

const BACK = "Back";
const QUIT = "Quit";
const ADD = "Add job";
const CLEANUP = "Clean up disabled jobs";
const VIEW_PROMPT = "View prompt";
/** The editor is the only dialog that shows multi-line text; its title says the text is read-only. */
const VIEW_PROMPT_TITLE = "Prompt (read-only)";

export async function runJobsFlow(
  ctx: ExtensionCommandContext,
  storage: CronStorage,
  scheduler: CronScheduler,
  mySessionId: string | undefined,
  runAdd: () => Promise<void>,
): Promise<void> {
  while (true) {
    const jobs = storage.getAllJobs();
    const mine = jobs.filter((job) => CronScheduler.isLoadedFor(job, mySessionId));
    const foreign = jobs.filter((job) => !CronScheduler.isLoadedFor(job, mySessionId));
    const labels = new Map<string, CronJob>();
    for (const job of [...mine, ...foreign]) {
      const isForeign = foreign.includes(job);
      const label = jobLabel(job, isForeign, scheduler);
      labels.set(label, job);
    }
    const cleanupLabel = `${CLEANUP} (${mine.filter((job) => !job.enabled).length})`;
    const choice = await ctx.ui.select("Jobs", [ADD, ...labels.keys(), cleanupLabel, QUIT]);
    if (!choice || choice === QUIT) return;
    if (choice === ADD) {
      await runAdd();
      continue;
    }
    if (choice === cleanupLabel) {
      const disabled = mine.filter((job) => !job.enabled);
      if (disabled.length === 0) continue;
      if (await ctx.ui.confirm("Clean up disabled jobs", `Remove ${disabled.length} disabled job(s) belonging to this session?`)) {
        for (const job of disabled) {
          storage.removeJob(job.id);
          scheduler.removeJob(job.id);
        }
      }
      continue;
    }

    const job = labels.get(choice);
    if (!job) continue;
    const isForeign = foreign.includes(job);
    if (isForeign) {
      // Another session owns the job: show its prompt, change nothing.
      while ((await ctx.ui.select(`${job.name} (read-only)`, [VIEW_PROMPT, BACK])) === VIEW_PROMPT) {
        await ctx.ui.editor(VIEW_PROMPT_TITLE, job.prompt);
      }
      continue;
    }

    const actions = [
      job.enabled ? "Disable job" : "Enable job",
      job.session ? "Make shared" : "Make session-only",
      ...(job.type === "wait" ? [] : ["Edit schedule"]),
      VIEW_PROMPT,
      "Edit prompt",

      "Remove job",
      BACK,
    ];
    const action = await ctx.ui.select(job.name, actions);
    if (!action || action === BACK) continue;
    if (action === "Disable job" || action === "Enable job") {
      const enabled = action === "Enable job";
      storage.updateJob(job.id, { enabled });
      scheduler.updateJob(job.id, { ...job, enabled });
    } else if (action === "Make shared" || action === "Make session-only") {
      const session = action === "Make shared" ? undefined : mySessionId;
      storage.updateJob(job.id, { session });
      scheduler.updateJob(job.id, { ...job, session });
    } else if (action === VIEW_PROMPT) {
      await ctx.ui.editor(VIEW_PROMPT_TITLE, job.prompt);
    } else if (action === "Edit prompt") {
      // The editor has no read-only mode, so an unchanged or dismissed text
      // never reaches the confirm and the job keeps its prompt.
      const prompt = await ctx.ui.editor("Prompt", job.prompt);
      if (!prompt || prompt === job.prompt) continue;
      if (await ctx.ui.confirm("Confirm prompt", `Update the prompt of "${job.name}"?`)) {
        storage.updateJob(job.id, { prompt });
        scheduler.updateJob(job.id, { ...job, prompt });
      }

    } else if (action === "Edit schedule") {
      let schedule: string | undefined;
      let intervalMs: number | undefined;
      while (true) {
        const raw = await ctx.ui.input("Schedule", job.schedule);
        if (!raw) break;
        const result = CronScheduler.validateSchedule(job.type, raw.trim());
        if (!result.ok) {
          ctx.ui.notify(result.error, "error");
          continue;
        }
        schedule = result.schedule;
        intervalMs = result.intervalMs;
        break;
      }
      if (schedule && await ctx.ui.confirm("Confirm schedule", `Change "${job.name}" to ${CronScheduler.describeSchedule(job.type, schedule)}?`)) {
        storage.updateJob(job.id, { schedule, intervalMs });
        scheduler.updateJob(job.id, { ...job, schedule, intervalMs });
      }

    } else if (action === "Remove job") {
      if (await ctx.ui.confirm("Remove job", `Remove "${job.name}"?`)) {
        storage.removeJob(job.id);
        scheduler.removeJob(job.id);
      }
    }
  }
}

/** Selector label: name, schedule, next run or not-before floor, last run,
 *  state and scope. A wait job has no clock time, so it shows the floor from
 *  which delivery can start; delivery also needs the target session idle.
 *  Times render in local time; a cron expression stays as written so the user
 *  recognizes what they scheduled. */
function jobLabel(job: CronJob, isForeign: boolean, scheduler: CronScheduler): string {
  const parts = [displaySchedule(job)];
  if (job.type === "wait") {
    if (job.notBefore) parts.push(`not before ${formatISOShort(job.notBefore)}`);
  } else {
    const next = scheduler.getNextRun(job.id);
    if (next) parts.push(`next ${formatISOShort(next)}`);
  }
  if (job.lastRun) parts.push(`last ${formatISOShort(job.lastRun)}`);
  const scope = isForeign ? "other session (read-only)" : job.session ? "session-only" : "shared";
  return `${job.name} — ${parts.join(" · ")} · ${job.enabled ? "enabled" : "disabled"} · ${scope}`;
}
