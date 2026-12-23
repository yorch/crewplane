import type { ChildProcess } from "node:child_process";
import type { RecordState, Work } from "../../contracts.ts";
import type { HarnessAdapter } from "../../ports.ts";
import type { ErrorOutput } from "../failure-log.ts";
import type { HarnessStream } from "../harness.ts";
import type { createTraceStore, TraceInput } from "../operational-traces.ts";
import type { Board } from "./context.ts";

export type TraceStore = Awaited<ReturnType<typeof createTraceStore>>;

/** One agent process and what is known about it, from its start to its outcome. */
export interface Run {
  readonly work: Work;
  readonly record: RecordState;
  readonly runId: string;
  readonly adapter: HarnessAdapter;
  readonly invocation: ReturnType<HarnessAdapter["invoke"]>;
  readonly child: ChildProcess;
  readonly cwd: string;
  /** The model configured when it started. */
  readonly configuredModel: string | null;
  /** The checkout's repository, resolved before the agent could change it. */
  readonly location: NodeJS.ProcessEnv | null;
  /** The board the run was started from. */
  readonly board: Board;
  /** Fingerprint of the task and checkout when the run started. */
  readonly before: string;
  /** The operator notes it was given. */
  readonly notes: string[];
  /** Directory of the lane's run logs, and this run's result file in it. */
  readonly logs: string;
  readonly output: string;
  readonly trace: Awaited<ReturnType<TraceStore["begin"]>>;
  /** What the harness has reported so far. */
  readonly stream: HarnessStream;
  readonly errorOutput: ErrorOutput;
  /** The trace or a session id could not be stored; the run is not a success. */
  traceIOFailed: boolean;
  /** Its time budget ran out. */
  timedOut: boolean;
  /** Its output streams have ended. */
  closed: boolean;
  /** Error code of a process that never started. */
  launchError: string | null;
}

/** Records metadata about a run without waiting; a failure is kept on the run. */
export const emitTrace = (run: Run, input: TraceInput) => {
  void run.trace.emit(input).catch(() => {
    run.traceIOFailed = true;
    run.record.traceLimited = true;
  });
};
