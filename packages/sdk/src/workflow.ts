import {
  parseDurationMs,
  WorkflowWaitSchema,
  type DurationInput,
  type WorkflowWait,
} from "@flaretask/protocol";
import { triggerTaskById, waitForChildRun, type TaskOutput, type TaskPayload } from "./client.js";
import type { TaskContext } from "./context.js";
import { AbortTaskRunError, WorkflowChildError, WorkflowEventTimeoutError } from "./errors.js";
import { getTaskRuntime } from "./runtime-context.js";
import { task, type AnyDefinedTask, type DefinedTask, type TaskDefinitionOptions, type TaskSchema } from "./task.js";

export interface WorkflowSteps {
  /** Checkpoint one JSON result under a unique, stable name. */
  <T>(name: string, fn: () => Promise<T> | T): Promise<T>;
  run<T>(name: string, fn: () => Promise<T> | T): Promise<T>;
}

export interface WorkflowEventOptions {
  /** Duration until WorkflowEventTimeoutError, e.g. "3d". Omit to wait without a deadline. */
  timeout?: DurationInput;
}

export interface ContinueAsNewOptions {
  /** Optional delay before starting the next chained run (e.g. `"30s"`, `"5m"`, or ms). */
  delay?: DurationInput;
}

export interface WorkflowContext<TInput = unknown> extends TaskContext {
  readonly step: WorkflowSteps;
  /** Release the execution slot for a duration, such as "30m" or 30 seconds. */
  sleep(duration: DurationInput): Promise<void>;
  /** Wait for a fixed instant. For a relative delay use sleep(). */
  sleepUntil(date: Date): Promise<void>;
  /** Receive data sent by runs.sendEvent(). A deadline raises WorkflowEventTimeoutError. */
  waitForEvent<T = unknown>(name: string, options?: WorkflowEventOptions): Promise<T>;
  /** Resolve true for approval and false for rejection. A timeout raises WorkflowEventTimeoutError. */
  waitForApproval(name: string, options?: WorkflowEventOptions): Promise<boolean>;
  /** Run a task from this release. Resume with its output or throw WorkflowChildError. */
  run<T extends AnyDefinedTask>(child: T, input: TaskPayload<T>): Promise<TaskOutput<T>>;
  /**
   * Finish this run cleanly and atomically spawn a fresh continuation run with `nextInput`,
   * keeping replay state tiny for multi-hour batch loops.
   */
  continueAsNew(nextInput: TInput, options?: ContinueAsNewOptions): Promise<never>;
}

export interface WorkflowDefinitionOptions<TInput, TOutput>
  extends Omit<TaskDefinitionOptions<TInput, TOutput>, "run"> {
  run(input: TInput, ctx: WorkflowContext<TInput>): Promise<TOutput>;
}

export interface DefinedWorkflow<TInput = unknown, TOutput = unknown, TParsedInput = TInput>
  extends DefinedTask<TInput, TOutput, TParsedInput> {
  readonly workflow: true;
}

// Never serialize these markers as a task output. A compatible executor intercepts them
// before invoking success hooks or sending the result over IPC / HTTP.
const SUSPEND = Symbol.for("@flaretask/workflow/suspend");
const CONTINUE_AS_NEW = Symbol.for("@flaretask/workflow/continue-as-new");
type Suspension = { [SUSPEND]: WorkflowWait };
type Continuation = { [CONTINUE_AS_NEW]: { input: unknown; delayMs?: number } };

// Detect a replay that now asks for a different input without storing the payload twice.
async function childInputDigest(input: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(input ?? null));
  const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function execute<Input, Output>(
  run: WorkflowDefinitionOptions<Input, Output>["run"],
  input: Input,
  ctx: TaskContext
): Promise<Output | Suspension | Continuation> {
  const runtime = getTaskRuntime();
  if (!runtime?.workflowResumes || !runtime.attemptToken || !runtime.controlPlaneUrl) {
    throw new AbortTaskRunError("This workflow needs a FlareTask runner with workflow support.", {
      code: "WORKFLOW_UNSUPPORTED",
    });
  }
  const history = new Map(Object.entries(runtime.workflowResumes));
  const names = new Set<string>();
  let position = 0;
  let busy = false;
  let interrupted = false;
  let pause!: (reason: Suspension | Continuation) => void;
  let fail!: (err: Error) => void;
  const boundary = new Promise<Suspension | Continuation>((resolve, reject) => {
    pause = resolve;
    fail = reject;
  });

  function invalid(message: string): never {
    const error = new AbortTaskRunError(message, { code: "WORKFLOW_REPLAY_ERROR" });
    interrupted = true;
    fail(error);
    throw error;
  }

  // A runner can persist one pending wait. Reject concurrent or nested calls
  // before one branch can suspend the run and silently lose the other branch.
  async function sequential<T>(work: () => Promise<T>): Promise<T> {
    if (busy) invalid("Await each workflow operation in order. Do not nest waits inside a step.");
    busy = true;
    try {
      await Promise.resolve();
      if (interrupted) invalid("This workflow attempt has already ended.");
      ctx.signal.throwIfAborted();
      return await work();
    } finally {
      busy = false;
    }
  }

  function next(signature: string) {
    const key = `${position++}:${signature}`;
    const resume = history.get(key);
    if ((!resume && history.size) || (resume && resume.wait.key !== key)) {
      invalid(`Workflow wait order changed at "${key}". Keep branches deterministic across replays.`);
    }
    history.delete(key);
    return { key, resume };
  }

  function suspend(wait: WorkflowWait): Promise<never> {
    ctx.signal.throwIfAborted();
    const parsed = WorkflowWaitSchema.safeParse(wait);
    if (!parsed.success) invalid(`Invalid workflow wait: ${parsed.error.message}`);
    // Let a concurrent operation or a run() that returned without awaiting
    // this wait fail before a suspension can be committed.
    queueMicrotask(() => pause({ [SUSPEND]: parsed.data }));
    // Return control to the executor without throwing into user catch/finally
    // blocks. This invocation ends here. A fresh invocation replays on wake.
    return new Promise<never>(() => {});
  }

  function checkpoint<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
    return sequential(async () => {
      if (!name.trim() || names.has(name)) invalid("Each workflow step needs a unique, non-empty name.");
      names.add(name);
      const saved = await ctx.step.run(`step:${name}`, async () => ({ value: await fn() }));
      return saved.value;
    });
  }

  function timer(signature: string, untilMs: number, elapsed: boolean): Promise<void> {
    return sequential(async () => {
      // A past deadline needs no history entry unless it previously suspended.
      // In particular a zero wait must not consume the next event's position.
      if (elapsed && !history.has(`${position}:${signature}`)) return;
      const { key, resume } = next(signature);
      if (resume) {
        if (resume.wait.kind !== "sleep" || resume.outcome !== "ready") invalid("Unexpected sleep checkpoint.");
        return;
      }
      return suspend({ kind: "sleep", key, untilMs });
    });
  }

  function waitForEvent<T>(name: string, options?: WorkflowEventOptions, approval?: true) {
    return sequential(async () => {
      const timeoutMs = options?.timeout === undefined ? undefined : parseDurationMs(options.timeout);
      const { key, resume } = next("event");
      if (!resume) return suspend({ kind: "event", key, name, timeoutMs, approval });
      const wait = resume.wait;
      if (wait.kind !== "event" || wait.name !== name ||
          wait.timeoutMs !== timeoutMs || wait.approval !== approval) {
        invalid(`Expected a matching event wait for "${name}" at ${key}.`);
      }
      if (resume.outcome === "timeout") throw new WorkflowEventTimeoutError(name);
      if (approval && typeof resume.data !== "boolean") {
        invalid(`Approval "${name}" requires true or false.`);
      }
      return resume.data as T;
    });
  }

  const context: WorkflowContext<Input> = {
    ...ctx,
    step: Object.assign(checkpoint, { run: checkpoint }),
    sleep(duration) {
      const ms = parseDurationMs(duration);
      return timer(`sleep:${ms}`, Date.now() + ms, ms === 0);
    },
    sleepUntil(date) {
      const ms = date.getTime();
      if (!Number.isFinite(ms)) invalid("sleepUntil requires a valid Date.");
      return timer(`until:${ms}`, ms, ms <= Date.now());
    },
    waitForEvent,
    waitForApproval: (name, options) => waitForEvent<boolean>(name, options, true),
    continueAsNew(nextInput, options) {
      return sequential(async () => {
        if (history.size) {
          invalid("Workflow called continueAsNew() before replaying all completed waits.");
        }
        const delayMs = options?.delay === undefined ? undefined : parseDurationMs(options.delay);
        ctx.signal.throwIfAborted();
        queueMicrotask(() =>
          pause({
            [CONTINUE_AS_NEW]: {
              input: nextInput,
              ...(delayMs !== undefined ? { delayMs } : {}),
            },
          })
        );
        return new Promise<never>(() => {});
      });
    },
    run<T extends AnyDefinedTask>(child: T, payload: TaskPayload<T>) {
      return sequential(async () => {
        const { key, resume } = next("child");
        const digest = await childInputDigest(payload);
        ctx.signal.throwIfAborted();
        const receipt = await ctx.step.run(`submit:${key}`, async () => {
          if (resume) invalid("Missing child submission checkpoint.");
          const handle = await triggerTaskById(child.id, payload, {
            idempotencyKey: `workflow:${ctx.runId}:${key}`,
            releaseMode: "strict",
          });
          if (handle.releaseId !== ctx.releaseId) invalid("Child was submitted to a different release.");
          return { taskId: child.id, runId: handle.runId, digest };
        });
        if (receipt.taskId !== child.id || receipt.digest !== digest) {
          invalid(`Child task or input changed at ${key}. Checkpoint variable inputs before ctx.run().`);
        }
        const { runId } = receipt;
        if (!resume) return suspend({ kind: "child", key, runId });
        if (resume.wait.kind !== "child" || resume.wait.runId !== runId || resume.outcome !== "ready") {
          invalid(`Expected completion of child ${runId} at ${key}.`);
        }
        // The scheduler has already observed a terminal child. Capture its result
        // once so future replays do not depend on the child's retention period.
        const result = await ctx.step.run(`result:${key}`, () =>
          waitForChildRun<TaskOutput<T>>(runId, { pollTimeoutSec: 1, maxWaitMs: 30_000 })
        );
        if (!result.ok) throw new WorkflowChildError(runId, result.error);
        return result.output;
      });
    },
  };

  const execution = run(input, context).then((output) => {
    if (busy) invalid("Await workflow operations before returning a result.");
    if (history.size) invalid("Workflow returned before replaying all completed waits.");
    return output;
  });
  return Promise.race([execution, boundary]);
}

/** Define a durable workflow. Each resume starts run() again and reuses completed steps. */
export function workflow<TSchema extends TaskSchema, TOutput>(
  options: WorkflowDefinitionOptions<TSchema["_output"], TOutput> & { schema: TSchema }
): { readonly schema: TSchema } & DefinedWorkflow<TSchema["_input"], TOutput, TSchema["_output"]>;
export function workflow<TInput = unknown, TOutput = unknown>(
  options: WorkflowDefinitionOptions<TInput, TOutput>
): DefinedWorkflow<TInput, TOutput>;
export function workflow<TInput, TOutput>(
  options: WorkflowDefinitionOptions<TInput, TOutput> & { schema?: TaskSchema }
) {
  const base = task<TInput, TOutput>({
    ...options,
    // Only the runner observes a suspension. Task handles always resolve to the final output.
    run: (input, ctx) => execute(options.run, input, ctx) as Promise<TOutput>,
  });
  return { ...base, workflow: true as const, schema: options.schema };
}
