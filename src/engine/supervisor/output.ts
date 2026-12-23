import { startSessionCost } from "../cost-totals.ts";
import { addTokens } from "../harness.ts";
import { nativeTrace } from "../operational-traces.ts";
import type { Supervisor } from "./context.ts";
import { emitTrace, type Run } from "./run.ts";
import { save } from "./state.ts";

const maxLineLength = 4 * 1024 * 1024;

/**
 * Reads what the agent prints: events on stdout, and stderr for a failure log.
 * Returns what to call at the end: a final event without a trailing newline is
 * still complete.
 */
export function readOutput(ctx: Supervisor, run: Run): () => void {
  const { adapter, child, errorOutput, invocation, record, stream, trace } =
    run;
  let buffer = "";
  let droppingLine = false;
  let stderrOmitted = false;
  let stdoutOmitted = false;
  const consumeLine = (line: string) => {
    if (!line.trim()) return;
    try {
      if (line.length > maxLineLength)
        throw new Error("Oversized native metadata");
      const event = JSON.parse(line);
      const previousInput = stream.inputTokens;
      const previousOutput = stream.outputTokens;
      adapter.consume(stream, event);
      if (stream.sessionId) {
        const changed = record.sessionId !== stream.sessionId;
        record.sessionId = stream.sessionId;
        if (changed) {
          startSessionCost(record);
          void save(ctx).catch(() => {
            run.traceIOFailed = true;
          });
        }
        trace.session(stream.sessionId);
      }
      // Rejected events must not add usage/assistant evidence the record lacks.
      if (!stream.invalid)
        for (const metadata of nativeTrace(invocation.harness, event))
          emitTrace(run, metadata);
      if (stream.observedModel) record.observedModel = stream.observedModel;
      record.inputTokensKnown ||= stream.inputTokensKnown === true;
      record.outputTokensKnown ||= stream.outputTokensKnown === true;
      record.inputTokens = addTokens(
        record.inputTokens,
        stream.inputTokens - previousInput,
      );
      record.outputTokens = addTokens(
        record.outputTokens,
        stream.outputTokens - previousOutput,
      );
    } catch {
      if (adapter.strictStream) stream.invalid = true;
      if (!stdoutOmitted) {
        stdoutOmitted = true;
        emitTrace(run, { kind: "omitted", channel: "stdout" });
      }
    }
  };
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    let text = chunk;
    if (droppingLine) {
      const newline = text.indexOf("\n");
      if (newline < 0) return;
      text = text.slice(newline + 1);
      droppingLine = false;
    }
    buffer += text;
    let end = buffer.indexOf("\n");
    while (end >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      consumeLine(line);
      end = buffer.indexOf("\n");
    }
    if (buffer.length > maxLineLength) {
      buffer = "";
      droppingLine = true;
      if (adapter.strictStream) stream.invalid = true;
      emitTrace(run, { kind: "omitted", channel: "stdout" });
    }
  });
  child.stderr?.on("data", (chunk: string) => {
    errorOutput.add(chunk);
    if (!stderrOmitted) {
      stderrOmitted = true;
      emitTrace(run, { kind: "omitted", channel: "stderr" });
    }
  });
  return () => {
    if (!buffer || droppingLine) return;
    consumeLine(buffer);
    buffer = "";
  };
}
