/**
 * pi-schedule-prompt — A pi extension for scheduling agent prompts
 *
 * Provides:
 * - A `schedule_prompt` tool for managing scheduled prompts
 * - A widget displaying all scheduled prompts with status
 * - /schedule-prompt command for interactive management
 * - Persistence: jobs in <agentDir>/schedule-prompts/projects/<sha256(cwd)>.json; settings in
 *   <agentDir>/schedule-prompts-settings.json (global) and .pi/schedule-prompts-settings.json (project, trusted only)
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, Text } from "@earendil-works/pi-tui";
import { registerSchedulePromptApi } from "./api.js";
import { CronScheduler } from "./scheduler.js";
import { loadSettings, type ScheduleSettings, saveSettings } from "./settings.js";
import { CronStorage } from "./storage.js";
import { createCronTool } from "./tool.js";
import { runAddFlow } from "./ui/add-flow.js";
import { CronWidget } from "./ui/cron-widget.js";
import { runJobsFlow } from "./ui/jobs-flow.js";

/** Longest pi quit waits for in-flight subagent teardown. */
const SHUTDOWN_TEARDOWN_TIMEOUT_MS = 10_000;

/** Resolve when all `pending` settle or after `ms`, whichever is first. */
export async function waitForTeardowns(pending: Set<Promise<void>>, ms: number): Promise<void> {
  if (pending.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  const outcome = await Promise.race([
    Promise.allSettled([...pending]).then(() => "done" as const),
    timeout,
  ]);
  clearTimeout(timer);
  if (outcome === "timeout") {
    console.warn(
      `[pi-schedule-prompt] Subagent teardown did not finish within ${ms}ms of shutdown; exiting anyway.`,
    );
  }
}

/** Optional `/schedule-prompt` argument; also the autocomplete source. */
const VISIBILITY_ARGS = [
  { value: "hide", label: "hide", description: "Collapse the widget to a single line" },
  { value: "show", label: "show", description: "Expand the widget to the job table" },
  { value: "toggle", label: "toggle", description: "Flip between collapsed and expanded" },
] as const satisfies readonly AutocompleteItem[];

type VisibilityArg = (typeof VISIBILITY_ARGS)[number]["value"];

function parseVisibilityArg(argument: string): VisibilityArg | undefined {
  return VISIBILITY_ARGS.find((item) => item.value === argument)?.value;
}

export default async function (pi: ExtensionAPI) {
  let storage: CronStorage;
  let scheduler: CronScheduler;
  let widget: CronWidget;
  // Subagent teardowns still running, from every scheduler this extension has
  // created. pi (>=1.5) always emits session_shutdown before replacing a
  // session, but initializeSession also tears down defensively; tracking here
  // keeps that path from dropping in-flight teardowns. Awaited, bounded, on shutdown.
  const pendingTeardowns = new Set<Promise<void>>();
  // Session that owns the live resources; undefined between shutdown and the
  // next session_start. The extension API reads it through a closure.
  let currentSessionId: string | undefined;
  // Refreshed in initializeSession; mutated by Settings submenu. The tool and
  // widget read via closure so toggles take effect without re-registering.
  let settings: ScheduleSettings = {};
  const isWidgetVisible = () => settings.widgetVisible !== false;
  // ctx.isProjectTrusted() at session start. Project-local files (settings
  // override, legacy job store) are honored only for trusted projects.
  let projectTrusted = false;
  const notPersistedReason = () => (projectTrusted ? "failed to persist" : "project not trusted");
  // Unset means expanded: only an explicit `false` collapses the widget.
  const isJobsVisible = () => settings.jobsVisible !== false;

  // Hide/show flips `jobsVisible`, which keeps the widget mounted as a one-line
  // header; `widgetVisible` is the setting that unmounts it.
  const setJobsVisible = (ctx: any, next: boolean): boolean => {
    settings = { ...settings, jobsVisible: next };
    widget.show(ctx);
    return saveSettings(ctx.cwd, { jobsVisible: next }, projectTrusted);
  };

  // Register custom message renderer for scheduled prompts
  pi.registerMessageRenderer("scheduled_prompt", (message, _options, theme) => {
    const details = message.details as
      | {
          jobId: string;
          jobName: string;
          prompt: string;
          mode?: "subagent_start" | "subagent_done" | "subagent_error";
          model?: string;
          output?: string;
          error?: string;
        }
      | undefined;
    const jobName = details?.jobName || "Unknown";
    const prompt = details?.prompt || "";
    const model = details?.model;
    const tag = model ? ` (subagent: ${model})` : "";

    let line: string;
    switch (details?.mode) {
      case "subagent_start":
        line =
          theme.fg("accent", `🕐 Scheduled${tag}: ${jobName}`) +
          (prompt ? theme.fg("dim", ` → "${prompt}"`) : "");
        break;
      case "subagent_done":
        line =
          theme.fg("accent", `✓ Scheduled${tag} finished: ${jobName}`) +
          (details?.output ? theme.fg("dim", ` → ${details.output}`) : "");
        break;
      case "subagent_error":
        line =
          theme.fg("error", `✗ Scheduled${tag} failed: ${jobName}`) +
          (details?.error ? theme.fg("dim", ` → ${details.error}`) : "");
        break;
      default:
        line =
          theme.fg("accent", `🕐 Scheduled: ${jobName}`) +
          (prompt ? theme.fg("dim", ` → "${prompt}"`) : "");
    }

    return new Text(line, 0, 0);
  });

  // Opt in at process startup. Never change the active tool set during a session.
  if (process.env.PI_SCHEDULE_PROMPT_TOOL === "1") {
    const tool = createCronTool(
      () => storage,
      () => scheduler,
      () => settings.defaultJobScope ?? "session",
    );
    pi.registerTool(tool);
  }
  // Other extensions discover this handle through `pi.events`; see src/api.ts.
  registerSchedulePromptApi(pi, {
    current: () =>
      storage && scheduler && currentSessionId
        ? { storage, scheduler, sessionId: currentSessionId }
        : undefined,
  });

  // --- Session initialization ---

  const initializeSession = (ctx: any) => {
    // Idempotent: tear down any prior instance before creating a new one.
    // Without this, every `session_start` (fires on reload/resume/fork too, not
    // only on fresh startup) leaks a live croner timer into the event loop,
    // accumulating duplicate fires for every recurring job over time.
    // The old runs' teardown finishes in the background (tracked in pendingTeardowns).
    cleanupSession(ctx);

    projectTrusted = ctx.isProjectTrusted?.() === true;
    settings = loadSettings(ctx.cwd, projectTrusted);
    storage = new CronStorage(ctx.cwd);
    const migration = storage.migrateLegacy(projectTrusted);
    if (migration === "untrusted") {
      ctx.ui?.notify?.(
        "Scheduled prompts in this project's .pi/schedule-prompts.json were not imported: the project is not trusted.",
        "warning",
      );
    } else if (migration === "failed") {
      ctx.ui?.notify?.(
        "Could not import this project's .pi/schedule-prompts.json; see the log.",
        "warning",
      );
    }
    scheduler = new CronScheduler(storage, pi, ctx);
    currentSessionId = ctx.sessionManager.getSessionId();
    widget = new CronWidget(
      storage,
      scheduler,
      pi,
      isWidgetVisible,
      isJobsVisible,
      ctx.sessionManager.getSessionId(),
    );

    scheduler.start();

    // Show widget
    if (isWidgetVisible()) {
      widget.show(ctx);
    }
  };

  const cleanupSession = (ctx: any): void => {
    // Invalidate the extension API until the next session initializes.
    currentSessionId = undefined;
    // Stop scheduler (timers clear synchronously; subagent teardown settles later)
    if (scheduler) {
      const stopped = scheduler.stop();
      pendingTeardowns.add(stopped);
      void stopped.finally(() => pendingTeardowns.delete(stopped));
    }

    // Hide widget
    if (widget) {
      widget.hide(ctx);
      widget.destroy();
    }
  };

  const autoCleanupDisabledJobs = (ctx: any) => {
    // Only sweep our own (or unbound) disabled jobs — never another session's.
    if (!storage) return;
    const mySessionId = ctx.sessionManager.getSessionId();
    const disabledJobs = storage
      .getAllJobs()
      .filter(
        (j) =>
          !j.enabled &&
          CronScheduler.isLoadedFor(j, mySessionId) &&
          // A failed delivery that opted in to `deleteAfterDelivery` is kept
          // for inspection. Its own delivery already stopped it, so the sweep
          // must not erase the error it was kept to show.
          !(j.deleteAfterDelivery === true && j.lastStatus === "error"),
      );

    if (disabledJobs.length > 0) {
      console.log(`Auto-cleanup: removing ${disabledJobs.length} disabled job(s)`);
      for (const job of disabledJobs) {
        storage.removeJob(job.id);
      }
    }
  };

  // --- Lifecycle events ---

  pi.on("session_start", async (event, ctx) => {
    if (event.reason !== "startup") {
      autoCleanupDisabledJobs(ctx);
    }
    initializeSession(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    autoCleanupDisabledJobs(ctx);
    cleanupSession(ctx);
    // pi exits right after session_shutdown handlers resolve, which would cut
    // off subagent extensions' cleanup (orphaning e.g. MCP child processes).
    // Wait for it, but bounded: a run stuck in setup (e.g. a hung extension
    // session_start) never settles, and quit must not hang on it.
    await waitForTeardowns(pendingTeardowns, SHUTDOWN_TEARDOWN_TIMEOUT_MS);
  });

  // --- Idle tracking for `idle` jobs ---
  // `agent_settled`, not `agent_end`: pi can start more runs after agent_end
  // (retries, compaction retry, queued follow-ups); settled is the final-idle signal.
  pi.on("agent_start", async () => {
    scheduler?.onBusy();
  });

  pi.on("agent_settled", async (event) => {
    scheduler?.onSettled(event.aborted);
  });

  pi.on("input", async (event) => {
    // Our own scheduled prompts arrive as source "extension" and must not
    // start a new idle stretch, or an idle job would re-arm itself.
    if (event.source !== "extension") scheduler?.onUserInput();
  });

  pi.on("user_bash", async () => {
    scheduler?.onUserActivity();
  });

  // Blocking dialogs, including this extension's own /schedule-prompt menus.
  pi.on("ui_prompt_start", async (event) => {
    scheduler?.onPromptStart(event.kind);
  });

  pi.on("ui_prompt_end", async (event) => {
    scheduler?.onPromptEnd(event.kind);
  });

  // --- Register /schedule-prompt command ---

  pi.registerCommand("schedule-prompt", {
    description: "Manage scheduled prompts interactively",
    getArgumentCompletions: (argumentPrefix: string) => {
      const matches = VISIBILITY_ARGS.filter((item) => item.value.startsWith(argumentPrefix));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      const mySessionId = ctx.sessionManager.getSessionId();

      // A few call sites still pass `[]`; only a non-empty trimmed string is an
      // argument, anything else opens the menu.
      const requested = typeof args === "string" ? args.trim() : "";
      if (requested) {
        const visibility = parseVisibilityArg(requested);
        if (!visibility) {
          ctx.ui.notify(`Unknown argument "${requested}" — use hide, show, or toggle`, "error");
          return;
        }

        const next = visibility === "toggle" ? !isJobsVisible() : visibility === "show";
        const persisted = setJobsVisible(ctx, next);
        const count = storage
          .getAllJobs()
          .filter((j) => CronScheduler.isLoadedFor(j, mySessionId)).length;
        const jobsLabel = `${count} ${count === 1 ? "job" : "jobs"}`;
        const state = next
          ? `Jobs shown (${jobsLabel})`
          : `Jobs hidden (${jobsLabel}) — /schedule-prompt show to expand`;
        ctx.ui.notify(
          persisted ? state : `${state} (session only; failed to persist)`,
          persisted ? "info" : "warning",
        );
        return;
      }

      const action = await ctx.ui.select("Scheduled Prompts", ["Jobs", "Settings"]);
      if (!action) return;

      switch (action) {
        case "Jobs": {
          // pi reports the add-flow dialogs as part of the overlay, which
          // doesn't pause idle jobs, so pause them here like any question
          // dialog. The Jobs menu stays usable underneath.
          await runJobsFlow(ctx, storage, scheduler, mySessionId, async () => {
            scheduler.pauseForDialog();
            try {
              await runAddFlow(ctx, storage, scheduler, settings, mySessionId);
            } finally {
              scheduler.resumeAfterDialog();
            }
          });
          break;
        }

        case "Settings": {
          // Loop so the menu redraws with current state after each change —
          // the menu is the truth display; only persist failures need a toast.
          while (true) {
            const widgetState = isWidgetVisible() ? "shown" : "hidden";
            const bound = (settings.defaultJobScope ?? "session") === "session";
            const choice = await ctx.ui.select("Settings", [
              `Widget visibility: ${widgetState}`,
              `Jobs visibility: ${isJobsVisible() ? "shown" : "hidden"}`,
              `Bind new jobs to session: ${bound ? "yes" : "no"}`,
              "Back",
            ]);
            if (!choice || choice === "Back") return;
            if (choice.startsWith("Widget visibility:")) {
              const next = !isWidgetVisible();
              settings = { ...settings, widgetVisible: next };
              next ? widget.show(ctx) : widget.hide(ctx);
              const persisted = saveSettings(ctx.cwd, { widgetVisible: next }, projectTrusted);
              if (!persisted) {
                ctx.ui.notify(
                  `Widget ${next ? "shown" : "hidden"} (session only; ${notPersistedReason()})`,
                  "warning",
                );
              }
            } else if (choice.startsWith("Jobs visibility:")) {
              const next = !isJobsVisible();
              if (!setJobsVisible(ctx, next)) {
                ctx.ui.notify(
                  `Jobs ${next ? "shown" : "hidden"} (session only; failed to persist)`,
                  "warning",
                );
              }
            } else if (choice.startsWith("Bind new jobs to session:")) {
              // Affects newly-created jobs only; existing jobs keep their binding.
              const next = bound ? "workdir" : "session";
              settings = { ...settings, defaultJobScope: next };
              const persisted = saveSettings(ctx.cwd, { defaultJobScope: next }, projectTrusted);
              if (!persisted) {
                ctx.ui.notify(
                  `Bind new jobs to session: ${next === "session" ? "yes" : "no"} (session only; ${notPersistedReason()})`,
                  "warning",
                );
              }
            }
          }
        }
      }
    },
  });
}
