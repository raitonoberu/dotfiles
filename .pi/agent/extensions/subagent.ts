import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Scope = { cwd: string; dir: string };
type Turn = { id: string; dir: string; args: string[]; transcript?: string };
type Outcome =
  | { status: "pending" }
  | { status: "failed"; error: string }
  | { status: "completed"; reply: string };
type Job = { controller: AbortController; done: Promise<Outcome> };
type ControlAction = "status" | "wait" | "stop";

const parameters = Type.Object({
  action: Type.Enum(["run", "start", "send", "status", "wait", "stop"], {
    type: "string",
  }),
  id: Type.Optional(
    Type.String({ description: "Agent ID for send, status, wait or stop." }),
  ),
  task: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 32_000,
      description: "Task for run, start or send.",
    }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        "Exact provider/model ID for run or start. Defaults to the current model.",
    }),
  ),
  thinking: Type.Optional(
    Type.Enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"], {
      type: "string",
      description:
        "Thinking level for run or start. Defaults to the current level.",
    }),
  ),
  timeout: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 2_147_483,
      description:
        "Run or wait timeout in seconds. Run stops the agent; wait only stops waiting.",
    }),
  ),
});

export default function (pi: ExtensionAPI) {
  if (process.env.PI_PLAIN_SUBAGENT === "1") return;

  const running = new Map<string, Job>();
  let nextId = 1;
  let shuttingDown = false;

  pi.on("session_start", () => {
    shuttingDown = false;
  });
  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    const jobs = [...running.values()];
    for (const { controller } of jobs) controller.abort();
    await Promise.all(jobs.map(({ done }) => done));
  });

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Run, start, stop, check status, or wait for a subagent. Use send for follow-ups.",
    parameters,
    async execute(
      _id,
      { action, id, task, model, thinking, timeout },
      signal,
      _update,
      ctx,
    ) {
      if (id !== undefined && !/^a[1-9][0-9]*$/.test(id))
        throw new Error("Use an agent ID such as a1.");
      if (timeout !== undefined) {
        if (action !== "run" && action !== "wait")
          throw new Error("Only run and wait take a timeout.");
        const deadline = AbortSignal.timeout(timeout * 1_000);
        signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      }

      const scope = sessionScope(ctx);
      if (action === "status" || action === "wait" || action === "stop") {
        if (
          !id ||
          task !== undefined ||
          model !== undefined ||
          thinking !== undefined
        )
          throw new Error(
            action === "wait"
              ? "wait takes an agent ID and optional timeout."
              : `${action} takes only an agent ID.`,
          );
        return reply(await inspect(scope, action, id, signal));
      }

      if (!task?.trim() || task.includes("\0"))
        throw new Error("Provide a non-empty task without NUL characters.");
      if (shuttingDown) throw new Error("The parent session is shutting down.");
      signal?.throwIfAborted();

      let turn: Turn;
      if (action === "send") {
        if (!id || model !== undefined || thinking !== undefined)
          throw new Error("send takes only an agent ID and task.");
        if (running.has(id)) throw new Error(`Agent ${id} is already running.`);
        turn = resume(scope, id);
      } else {
        if (id !== undefined)
          throw new Error(`${action} does not take an agent ID.`);
        const args = modelArgs(ctx, model, thinking ?? pi.getThinkingLevel());
        turn = { ...reserve(scope, () => `a${nextId++}`), args };
      }

      const job = launch(
        scope,
        turn,
        task,
        action === "run" ? signal : undefined,
      );
      if (action !== "run")
        return reply(`Agent ${turn.id} started. Use wait for the reply.`);

      const outcome = await job.done;
      job.signal.throwIfAborted();
      return reply(`Agent ${turn.id}\n\n${readOutcome(turn.id, outcome)}`);
    },
  });

  async function inspect(
    scope: Scope,
    action: ControlAction,
    id: string,
    signal?: AbortSignal,
  ) {
    const job = running.get(id);
    if (action === "stop") {
      if (!job) return `Agent ${id} is not running.`;
      job.controller.abort(new Error("Stopped by request."));
      await job.done;
      return `Agent ${id} stopped.`;
    }

    if (!job) return readOutcome(id, loadOutcome(scope, id));
    if (action === "status") return `Agent ${id} is running.`;
    return readOutcome(id, await waitFor(job.done, signal));
  }

  function launch(
    scope: Scope,
    turn: Turn,
    task: string,
    parentSignal?: AbortSignal,
  ) {
    const { id } = turn;
    const controller = new AbortController();
    const signal = parentSignal
      ? AbortSignal.any([controller.signal, parentSignal])
      : controller.signal;
    saveOutcome(scope, id, { status: "pending" });

    const done = runTurn(pi, scope, turn, task, signal)
      .then((text): Outcome => ({ status: "completed", reply: text }), failed)
      .then((outcome) => {
        saveOutcome(scope, id, outcome);
        return outcome;
      })
      .catch(failed)
      .finally(() => running.delete(id));
    running.set(id, { controller, done });
    return { done, signal };
  }
}

async function waitFor(done: Promise<Outcome>, signal?: AbortSignal) {
  if (!signal) return done;
  signal.throwIfAborted();

  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([done, promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function readOutcome(id: string, outcome: Outcome) {
  if (outcome.status === "pending")
    throw new Error(`Agent ${id}'s latest turn was interrupted.`);
  if (outcome.status === "failed")
    throw new Error(`Agent ${id} failed: ${outcome.error}`);
  return outcome.reply;
}

function failed(error: unknown): Outcome {
  return {
    status: "failed",
    error: error instanceof Error ? error.message : String(error),
  };
}

function reply(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

function resume(scope: Scope, id: string): Turn {
  const dir = join(scope.dir, id);
  const transcript = findTranscript(dir);
  if (!transcript) throw new Error(`No saved session for agent ${id}.`);
  return { id, dir, args: ["--session", transcript], transcript };
}

function modelArgs(
  ctx: ExtensionContext,
  model: string | undefined,
  thinking: string,
) {
  const selected = selectModel(ctx, model);
  return [
    "--provider",
    selected.provider,
    "--model",
    selected.id,
    "--thinking",
    thinking,
  ];
}

function selectModel(ctx: ExtensionContext, model?: string) {
  if (model === undefined) {
    if (!ctx.model) throw new Error("No current model.");
    return ctx.model;
  }

  const slash = model.indexOf("/");
  const selected =
    slash > 0
      ? ctx.modelRegistry.find(model.slice(0, slash), model.slice(slash + 1))
      : undefined;
  if (!selected)
    throw new Error(`Unknown model ${model}. Use an exact provider/model ID.`);
  return selected;
}

async function runTurn(
  pi: ExtensionAPI,
  scope: Scope,
  turn: Turn,
  task: string,
  signal: AbortSignal,
) {
  const previous = turn.transcript
    ? readLastTurn(turn.transcript).userId
    : undefined;
  const args = [
    "PI_PLAIN_SUBAGENT=1",
    "pi",
    "-p",
    "--session-dir",
    turn.dir,
    ...turn.args,
    `Task: ${task}`,
  ];
  const result = await pi.exec("env", args, {
    cwd: scope.cwd,
    signal,
    maxBuffer: 8 * 1024 * 1024,
  });
  signal.throwIfAborted();
  if (result.truncated) throw new Error("Subagent output exceeded 8 MiB.");

  const path = turn.transcript ?? findTranscript(turn.dir);
  const latest = path ? readLastTurn(path) : undefined;
  if (latest?.userId && latest.userId !== previous) {
    const { answer } = latest;
    if (result.code === 0 || isPartialReply(result, answer))
      return formatAnswer(answer);
  }

  const reason =
    result.code === 0 ? "No new saved turn." : `Exit code ${result.code}.`;
  throw new Error(result.stderr.trim() || reason);
}

function isPartialReply(
  result: { code: number; stdout: string },
  answer?: AssistantMessage,
) {
  return (
    result.code === 1 &&
    answer?.stopReason === "length" &&
    answerText(answer) === result.stdout.trim()
  );
}

function readLastTurn(path: string) {
  const branch = SessionManager.open(path).getBranch();
  let answer: AssistantMessage | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== "message") continue;
    if (entry.message.role === "user") return { userId: entry.id, answer };
    if (entry.message.role === "assistant") answer ??= entry.message;
  }
  return { userId: undefined, answer };
}

function formatAnswer(answer?: AssistantMessage) {
  if (
    !answer ||
    answer.stopReason === "toolUse" ||
    answer.stopReason === "aborted"
  )
    return "No completed reply for the latest saved turn.";
  if (answer.stopReason === "error")
    return answer.errorMessage || "Subagent failed.";

  const text = answerText(answer);
  if (answer.stopReason === "length") return `${text}\n\n[Response truncated]`;
  return text || "Subagent returned no text.";
}

function answerText(answer: AssistantMessage) {
  return answer.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim();
}

function sessionScope(ctx: ExtensionContext): Scope {
  const cwd = realpathSync(ctx.cwd);
  const id = ctx.sessionManager.getSessionId();
  return { cwd, dir: join(getAgentDir(), "subagents-v2", hash([cwd, id])) };
}

function reserve(scope: Scope, nextId: () => string) {
  mkdirSync(scope.dir, { recursive: true, mode: 0o700 });
  while (true) {
    const id = nextId();
    const dir = join(scope.dir, id);
    try {
      mkdirSync(dir, { mode: 0o700 });
      return { id, dir };
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
    }
  }
}

function findTranscript(dir: string) {
  const files = readIfPresent(() => readdirSync(dir));
  const file = files?.find((name) => name.endsWith(".jsonl"));
  return file && join(dir, file);
}

function loadOutcome(scope: Scope, id: string): Outcome {
  const data = readIfPresent(() =>
    readFileSync(outcomePath(scope, id), "utf8"),
  );
  if (data === undefined) throw new Error(`No saved turn for agent ${id}.`);
  return JSON.parse(data);
}

function saveOutcome(scope: Scope, id: string, outcome: Outcome) {
  const path = outcomePath(scope, id);
  const temp = `${path}.tmp`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(temp, JSON.stringify(outcome), { mode: 0o600 });
  renameSync(temp, path);
}

function outcomePath(scope: Scope, id: string) {
  return join(scope.dir, "turns", `${hash(id)}.json`);
}

function hash(value: string | string[]) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function readIfPresent<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

function hasCode(error: unknown, code: string) {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}
