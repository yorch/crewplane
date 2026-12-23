import type { ChildProcess } from "node:child_process";
import type { snapshot } from "../../board.ts";
import type { Config, State } from "../../contracts.ts";
import type { publishJson } from "../../io.ts";
import type { probeProcess } from "../../liveness.ts";
import type { createHistoryWriter } from "../control-history.ts";
import type { createDecisionWriter } from "../decision-history.ts";

export type Board = Awaited<ReturnType<typeof snapshot>>;

export interface ServeOptions {
  store?: string;
  gitCommon?: string;
  readBoard?: typeof snapshot;
  /** Called once, after startup checks passed and state reports running. */
  onStarted?: () => void;
  writeState?: typeof publishJson;
  runTimeoutMs?: number;
  cleanupGraceMs?: number;
  stdioGraceMs?: number;
  /** Liveness probe for retained child pids and (negative) process groups. */
  probe?: typeof probeProcess;
  /** Control history file limits and filesystem seam (tests inject failures and small bounds). */
  controlHistory?: Parameters<typeof createHistoryWriter>[1];
  /** The same for the decision history. */
  decisionHistory?: Parameters<typeof createDecisionWriter>[1];
}

/**
 * Everything the parts of one running supervisor share. `serve` makes one and
 * passes it on; no module keeps state of its own. The fields that are not
 * readonly are replaced while it runs, so read them here each time instead of
 * keeping a copy across an `await`.
 */
export interface Supervisor {
  /** The private control directory. */
  readonly directory: string;
  /** The board and the traces: the only location children are told about. */
  readonly store: string;
  readonly statePath: string;
  readonly commandsDir: string;
  /** Aborted by the operator's stop signal. */
  readonly signal: AbortSignal;
  readonly startedAt: string;
  readonly options: ServeOptions;
  readonly probe: typeof probeProcess;
  readonly readBoard: typeof snapshot;
  readonly history: ReturnType<typeof createHistoryWriter>;
  readonly decisions: ReturnType<typeof createDecisionWriter>;
  /** Changed in place, never replaced; persisted by `save`. */
  readonly state: State;
  /** The last valid configuration; replaced by a reload. */
  config: Config;
  /** Commands issued for the supervisor before this one are recognised by it. */
  previousGeneration: string | undefined;
  /** Something changed that can alter the schedule: scan on the next tick. */
  rescan: boolean;
  /** The last state write queued; each one waits for the one before it. */
  saving: Promise<void>;
  /** Live child processes by record key. */
  readonly children: Map<string, ChildProcess>;
  /** Completions being persisted, by record key. */
  readonly settling: Map<string, Promise<void>>;
  /** Pending SIGKILL escalations of cancelled runs, by record key. */
  readonly cancelTimers: Map<string, ReturnType<typeof setTimeout>>;
}
