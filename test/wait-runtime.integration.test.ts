// Wait-job delivery against the real (unmocked) pi runtime: a real AgentSession
// with the fake provider fixture, temporary coordinator records, temporary
// CronStorage, and the lifecycle wiring src/index.ts installs. The real
// extension factory cannot load here (it hardcodes the home coordinator
// directory), so the test wires the same handler bodies against a scheduler
// built with a temporary coordinator directory.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BashOperations,
  createAgentSession,
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SessionStatus } from "../src/coordinator.js";
import { CronScheduler } from "../src/scheduler.js";
import { type SelfWaitHost, scheduleSelfWait } from "../src/self-wait.js";
import { CronStorage } from "../src/storage.js";
import { fakeProviderConfig } from "./fixtures/lifecycle/fake-provider.js";

const dir = mkdtempSync(join(tmpdir(), "pi-schedule-prompt-wait-runtime-"));
const cwd = join(dir, "cwd");
const agentDir = join(dir, "agent");
const coordinatorDir = join(dir, "coordinator.d");
const sessionId = "wait-runtime";
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

function writeSessionRecord(status: SessionStatus): void {
  writeFileSync(
    join(coordinatorDir, `${encodeURIComponent(sessionId)}.json`),
    JSON.stringify({ sessionId, cwd, pid: process.pid, status }),
  );
}

function userTexts(session: any): string[] {
  return session.messages
    .filter((m: any) => m.role === "user")
    .map((m: any) =>
      typeof m.content === "string"
        ? m.content
        : m.content
            .filter((part: any) => part.type === "text")
            .map((part: any) => part.text)
            .join("\n"),
    );
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll until `predicate` holds, so the real scheduler's 1s tick sets the pace. */
async function waitFor(
  predicate: () => boolean,
  describe: () => string = () => "",
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs}ms${describe() ? `; ${describe()}` : ""}`);
    }
    await delay(5);
  }
}

interface SessionOptions {
  /** Runs inside `session_start`, once the scheduler has started. */
  onStart?: (host: SelfWaitHost) => void | Promise<void>;
  /**
   * Operations a guard extension returns from `user_bash`. Omitted keeps pi's
   * local shell, so the test never spawns a real process.
   */
  bashOperations?: BashOperations;
}

interface Harness {
  session: any;
  /** Delivered prompts and run lifecycle, in order. */
  events: string[];
  /** Extension errors pi reported through `bindExtensions`. */
  errors: Array<{ event: string; error: string }>;
  host: SelfWaitHost;
  stop(): Promise<void>;
}

async function startSession(options: SessionOptions = {}): Promise<Harness> {
  const events: string[] = [];
  const errors: Array<{ event: string; error: string }> = [];
  let scheduler: CronScheduler | undefined;
  let host: SelfWaitHost | undefined;

  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      (pi) => {
        // Same wiring as src/index.ts: a per-session scheduler and idle
        // tracking from pi's own events.
        pi.on("session_start", async (_event, ctx) => {
          const storage = new CronStorage(ctx.cwd);
          scheduler = new CronScheduler(storage, pi, ctx, coordinatorDir);
          scheduler.start();
          host = { storage, scheduler, sessionId: ctx.sessionManager.getSessionId() };
          await options.onStart?.(host);
        });

        pi.on("input", (event) => {
          events.push(`input:${event.text}`);
          if (event.source !== "extension") scheduler?.onUserInput();
        });

        pi.on("agent_start", () => {
          writeSessionRecord("working");
          events.push("agent_start");
          scheduler?.onBusy();
        });

        pi.on("agent_settled", (event) => {
          writeSessionRecord("settled");
          events.push("agent_settled");
          scheduler?.onSettled(event.aborted);
        });

        // A `!` command restarts the idle clock; registered before the guard so
        // the bookkeeping runs even when a later handler takes the command.
        pi.on("user_bash", () => {
          scheduler?.onUserActivity();
        });

        if (options.bashOperations) {
          pi.on("user_bash", () => ({ operations: options.bashOperations as BashOperations }));
        }
      },
    ],
  });
  await loader.reload();

  const runtime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: null,
  });
  runtime.registerProvider("fake", fakeProviderConfig);
  const model = new ModelRegistry(runtime).find("fake", "m");
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    sessionManager: SessionManager.inMemory(cwd, { id: sessionId }),
    settingsManager: SettingsManager.inMemory(),
    modelRuntime: runtime,
    model,
    resourceLoader: loader,
  });

  await session.bindExtensions({ onError: (e) => errors.push(e) });
  if (!host) throw new Error("session_start did not run");

  return {
    session,
    events,
    errors,
    host,
    async stop() {
      await scheduler?.stop();
      session.dispose();
    },
  };
}

describe("wait delivery (real pi)", () => {
  beforeAll(() => {
    mkdirSync(cwd, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(coordinatorDir, { recursive: true });
    // Keep CronStorage's project files inside the test directory.
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writeSessionRecord("settled");
  });

  afterAll(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it("delivers two eligible wait jobs one by one, in creation order, with agent_settled between starts", async () => {
    const harness = await startSession({
      onStart: async (host) => {
        // Wait jobs from the shared creation path.
        const first = scheduleSelfWait(host, { name: "first", prompt: "first" });
        await delay(2); // Distinct createdAt: creation order, not insertion luck.
        const second = scheduleSelfWait(host, { name: "second", prompt: "second" });
        if (!first.ok || !second.ok) {
          throw new Error(`failed to create waits: ${JSON.stringify([first, second])}`);
        }
      },
    });

    try {
      // A rejected delivery is the race this test guards: stop early and let the
      // assertions below report the lost prompt and the extension error.
      await waitFor(
        () => userTexts(harness.session).length >= 2 || harness.errors.length > 0,
        () => `events: ${harness.events.join(", ")}, errors: ${JSON.stringify(harness.errors)}`,
      );
      await harness.session.waitForIdle();

      // No delivery is rejected as "already processing a prompt".
      expect(harness.errors).toEqual([]);
      // Both prompts reach the transcript, in creation order.
      expect(userTexts(harness.session)).toEqual(["first", "second"]);
      // The second job waits for the first run to settle before it starts.
      expect(harness.events).toEqual([
        "input:first",
        "agent_start",
        "agent_settled",
        "input:second",
        "agent_start",
        "agent_settled",
      ]);
    } finally {
      await harness.stop();
    }
  }, 15_000);

  // Characterization test for a known limitation, not a contract to keep: a
  // foreground `!` bash command makes pi report neither busy nor streaming, so
  // the wait poll still sees an idle receiver and delivers into the chat while
  // the command is pending. A fix would hold the delivery until the command
  // finishes; until then this test records the current behavior.
  it("delivers a wait prompt while a foreground `!` command is unresolved", async () => {
    const execCommands: string[] = [];
    let releaseExec!: (exitCode: number) => void;
    // Held open until the test releases it: no shell process ever runs.
    const execGate = new Promise<number>((resolve) => {
      releaseExec = resolve;
    });
    let bashSettled = false;

    const operations: BashOperations = {
      exec: async (command: string) => {
        execCommands.push(command);
        return { exitCode: await execGate };
      },
    };

    const harness = await startSession({ bashOperations: operations });
    const { session, host } = harness;

    try {
      const command = "cat /dev/null";
      // Mirror interactive mode's `!` path: emit user_bash, then execute the
      // command with the operations the extension returned.
      const intercepted = await session.extensionRunner.emitUserBash({
        type: "user_bash",
        command,
        excludeFromContext: false,
        cwd,
      });
      expect(intercepted?.operations).toBe(operations);

      const bashRun = session.executeBash(command, undefined, {
        operations: intercepted?.operations,
      });
      const settle = () => {
        bashSettled = true;
      };
      void bashRun.then(settle, settle);
      await waitFor(() => execCommands.length === 1, () => "exec never started");

      // Created only now: the poll is armed by this call, so it cannot deliver
      // the prompt before the command is pending.
      const created = scheduleSelfWait(host, {
        name: "while-bash-runs",
        prompt: "wait prompt",
      });
      expect(created).toMatchObject({ ok: true, created: true });

      await waitFor(
        () => userTexts(session).includes("wait prompt"),
        () => `bash settled: ${bashSettled}, events: ${harness.events.join(", ")}`,
      );

      // The delivery happened while `exec` was still unresolved.
      expect(bashSettled).toBe(false);
      expect(execCommands).toEqual([command]);

      releaseExec(0);
      const bashResult = await bashRun;
      expect(bashResult.exitCode).toBe(0);
      await session.waitForIdle();

      expect(harness.errors).toEqual([]);
      expect(userTexts(session)).toEqual(["wait prompt"]);
      expect(bashSettled).toBe(true);
    } finally {
      releaseExec(0);
      await harness.stop();
    }
  }, 15_000);
});
