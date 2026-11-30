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
import { scheduleSelfWait } from "../src/self-wait.js";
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
    const events: string[] = [];
    const errors: Array<{ event: string; error: string }> = [];
    let scheduler: CronScheduler | undefined;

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
          // Same wiring as src/index.ts: a per-session scheduler, wait jobs from
          // the shared creation path, and idle tracking from pi's own events.
          pi.on("session_start", async (_event, ctx) => {
            const storage = new CronStorage(ctx.cwd);
            scheduler = new CronScheduler(storage, pi, ctx, coordinatorDir);
            scheduler.start();

            const host = { storage, scheduler, sessionId: ctx.sessionManager.getSessionId() };
            const first = scheduleSelfWait(host, { name: "first", prompt: "first" });
            await delay(2); // Distinct createdAt: creation order, not insertion luck.
            const second = scheduleSelfWait(host, { name: "second", prompt: "second" });
            if (!first.ok || !second.ok) {
              throw new Error(`failed to create waits: ${JSON.stringify([first, second])}`);
            }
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

    try {
      await session.bindExtensions({ onError: (e) => errors.push(e) });

      const deadline = Date.now() + 10_000;
      // A rejected delivery is the race this test guards: stop early and let the
      // assertions below report the lost prompt and the extension error.
      while (userTexts(session).length < 2 && errors.length === 0) {
        if (Date.now() > deadline) {
          throw new Error(`timed out; events: ${events.join(", ")}, errors: ${JSON.stringify(errors)}`);
        }
        await delay(5);
      }
      await session.waitForIdle();

      // No delivery is rejected as "already processing a prompt".
      expect(errors).toEqual([]);
      // Both prompts reach the transcript, in creation order.
      expect(userTexts(session)).toEqual(["first", "second"]);
      // The second job waits for the first run to settle before it starts.
      expect(events).toEqual([
        "input:first",
        "agent_start",
        "agent_settled",
        "input:second",
        "agent_start",
        "agent_settled",
      ]);
    } finally {
      await scheduler?.stop();
      session.dispose();
    }
  }, 15_000);
});
