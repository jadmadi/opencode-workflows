// Resuming a workflow reuses existing artifacts and never re-runs completed
// phases; a missing run refuses.
import { mock } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, choice, host, test } from "@anomaly/tear/mbt";

mock.module("@opencode/plugin", () => ({
  Plugin: { define: <T>(value: T): T => value },
}));
const workflowModule = await import("./workflows.ts");

type Act = { op: "resume"; runID: string; task?: string };
type Reply = { ok: boolean; report?: string; error?: string };
interface Snap { files: string[]; sessions: number; prompts: number }
interface State { expectedSessions: number }

const workflowHost = host<{ root: string; ctx: any; sessions: number; prompts: any[] }, Act, Reply, Snap>({
  open() {
    const root = mkdtempSync(join(tmpdir(), "tear-workflows-"));
    process.env.WORKFLOW_ROOT = root;
    mkdirSync(join(root, "seeded"), { recursive: true });
    writeFileSync(join(root, "seeded", "00-task.txt"), "seeded task\n");
    writeFileSync(join(root, "seeded", "05-write.md"), "existing report");
    const app: any = { root, sessions: 0, prompts: [], ctx: null };
    let counter = 0;
    app.ctx = {
      session: {
        create: async () => {
          await Promise.resolve();
          app.sessions += 1;
          return { id: `ses_${++counter}` };
        },
        switchAgent: async () => {},
        switchModel: async () => {},
        prompt: async (input: any) => {
          await Promise.resolve();
          app.prompts.push(input);
          const text = `reply ${app.prompts.length}`;
          app.ctx.contexts.set(input.sessionID, [{ type: "assistant", content: [{ type: "text", text }] }]);
        },
        wait: async () => {},
        context: async ({ sessionID }: any) => app.ctx.contexts.get(sessionID) ?? [],
        get: async () => ({}),
      },
    };
    app.ctx.contexts = new Map();
    return app;
  },
  async act(app, action) {
    try {
      const result = await workflowModule.runWorkflow(app.ctx, "deep-research", action.task ?? "", action.runID);
      return { ok: true, report: result.report };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  },
  observe(app) {
    const runDir = join(app.root, "seeded");
    const files = existsSync(runDir) ? readdirSync(runDir).sort() : [];
    return { files, sessions: app.sessions, prompts: app.prompts.length };
  },
  close(app) {
    rmSync(app.root, { recursive: true, force: true });
  },
});

export default test<Act, State, { workflow: typeof workflowHost }>({
  id: "workflows-resume",
  description: "resume reuses the stored write artifact and missing run fails",
  maxSteps: 8,
  hosts: { workflow: workflowHost },
  state: () => ({ expectedSessions: 0 }),
  choices(w) {
    return [
      choice<Act>({ op: "resume", runID: "seeded" }, 3),
      choice<Act>({ op: "resume", runID: "missing" }),
    ];
  },
  act(w, a) {
    w.hosts.workflow.send(a);
  },
  reply(w, sent, reply) {
    const r = reply as Reply;
    if (sent.action.op === "resume" && sent.action.runID === "missing") {
      assert(!r.ok, "missing-run-rejected", "resume of a missing run should fail");
      return;
    }
    assert(r.ok, "resume-ok", r.error ?? "");
    assert(r.report === "existing report", "reuses-write-artifact", `report=${JSON.stringify(r.report)}`);
    // The pre-existing 05-write.md skips one phase. The first resume runs the
    // other seven child sessions; later resumes reuse every artifact.
    if (w.state.expectedSessions === 0) w.state.expectedSessions = 7;
  },
  check(w) {
    const snap = w.snapshots.workflow;
    assert(
      snap.sessions === w.state.expectedSessions,
      "resume-runs-missing-only",
      `sessions=${snap.sessions}, expected=${w.state.expectedSessions}`,
    );
    assert(snap.files.includes("05-write.md"), "write-artifact-present", `files=${snap.files.join(",")}`);
  },
});
