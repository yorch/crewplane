import type { Board } from "../../contracts.ts";
import { coordinatorOf, reviewerRoleOf, reviewersOf } from "../../project.ts";
import type { SnapshotContext, snapshot } from "../read-model.ts";
import {
  buildGraph,
  buildGraphBundle,
  type GraphInput,
} from "./graph-builder.ts";
import {
  boundMessages,
  graphMessages,
  MESSAGE_FILE_MAX,
  projectMessage,
  recordBytes,
} from "./message-window.ts";

/**
 * The dashboard's view of a snapshot. Core reads the raw, whole board; only
 * here (the dashboard's HTTP layer) is it projected, bounded and summarized
 * for a browser: a bounded message window with exact aggregates, and the
 * relationship graphs. Nothing here feeds back into scheduling or delivery.
 */
type CoreSnapshot = Awaited<ReturnType<typeof snapshot>>;

/**
 * One rule for what the dashboard reads, shared with the paging reader
 * (`GET /api/messages`): a record that is not a message, a file that is a link
 * or not a regular file (a message is read only when `regularFiles`, the ids
 * of the regular message files, holds its id; null when unknown) and a record over
 * MESSAGE_FILE_MAX are all left out of every total and counted in
 * `messagesInvalid`, so the snapshot's totals and a walk through the pages
 * agree. (Core still reads them: the board's own reader follows links.)
 */
export function dashboardSnapshot(
  view: CoreSnapshot,
  context: SnapshotContext,
  regularFiles: ReadonlySet<string> | null = null,
) {
  const { configured, policy } = context;
  const tasks = view.tasks;
  const agents = view.headless.lanes;
  // Bounding happens once, over the full board, and the aggregates are exact:
  // every count the pages show comes from `messageCounts` or `unanswered`.
  const readable = (m: Board["messages"][number]) =>
    (regularFiles === null || regularFiles.has(m?.id)) &&
    recordBytes(m) <= MESSAGE_FILE_MAX;
  const all = (view.messages as Board["messages"]).flatMap((m) =>
    readable(m) ? (projectMessage(m) ?? []) : [],
  );
  const open = (view.unanswered as Board["unanswered"]).flatMap((m) =>
    readable(m) ? (projectMessage(m) ?? []) : [],
  );
  const window = boundMessages(all, open, context.assignmentIds);
  const graphSelection = graphMessages(all, open, [
    "question",
    "request",
    "answer",
    "update",
    "handoff",
  ]);
  const graphInput: GraphInput = {
    version: 1,
    tasks: tasks
      .filter((t) => t.live?.assignment)
      .sort(
        (a, b) =>
          Number(Boolean(a.live?.accepted)) -
            Number(Boolean(b.live?.accepted)) || a.id.localeCompare(b.id),
      )
      .slice(0, 1000)
      .map((t) => ({
        id: t.id,
        label: t.title.slice(0, 256),
        status: t.live?.accepted
          ? "accepted"
          : (t.live?.status?.state ?? "assigned"),
        accepted: Boolean(t.live?.accepted),
        phase: t.phase ? String(t.phase).slice(0, 64) : null,
        owner: t.owner && t.owner !== "—" ? String(t.owner).slice(0, 64) : null,
        dependsOn:
          t.live?.scheduling?.dependsOn.map((dep) => ({
            taskId: dep.taskId,
            require: dep.require,
          })) ?? [],
      })),
    lanes: [...agents]
      .sort(
        (a, b) =>
          Number(b.status === "running") - Number(a.status === "running") ||
          Number(Boolean(configured?.lanes[b.lane])) -
            Number(Boolean(configured?.lanes[a.lane])),
      )
      .slice(0, 64)
      .map((lane) => ({
        id: lane.lane,
        role:
          lane.lane === coordinatorOf(configured ?? policy)
            ? "Coordinator"
            : reviewersOf(configured ?? policy).includes(lane.lane)
              ? reviewerRoleOf(configured ?? policy, lane.lane) === "visual"
                ? "Browser QA"
                : "Code review"
              : "Implementation",
        harness: lane.observedHarness,
        observedModel: lane.observedModel,
        taskId: lane.task,
        processStatus: lane.status,
        taskStatus: lane.taskStatus,
        accepted: Boolean(lane.acceptedCommit),
      })),
    messages: graphSelection.messages.map((m) => ({
      id: m.id,
      from: m.from,
      to: m.to,
      kind: m.kind as GraphInput["messages"][number]["kind"],
      task: m.task,
      replyTo: m.replyTo,
      at: m.at,
    })),
    unansweredIds: graphSelection.unansweredIds,
  };
  // Display validation must never take down the authoritative board read.
  let graphState = "available";
  let graphs: ReturnType<typeof buildGraphBundle>["graphs"];
  // The larger model behind the 50 node display cap, for clusters, focus and
  // paging in the page. Absent when the graph is unavailable.
  let graphModels:
    | ReturnType<typeof buildGraphBundle>["graphModels"]
    | undefined;
  try {
    // One validation and one projection per view feed both sections.
    ({ graphs, graphModels } = buildGraphBundle(graphInput));
  } catch {
    graphState = "unavailable";
    graphs = {
      dependencies: buildGraph(
        { version: 1, tasks: [], lanes: [], messages: [], unansweredIds: [] },
        "dependencies",
      ),
      communication: buildGraph(
        { version: 1, tasks: [], lanes: [], messages: [], unansweredIds: [] },
        "communication",
      ),
    };
  }
  return {
    ...view,
    graphs,
    ...(graphModels ? { graphModels } : {}),
    graphCoverage: {
      state: graphState,
      lanesTotal: agents.length,
      lanesIncluded: graphInput.lanes.length,
      tasksTotal: tasks.filter((t) => t.live?.assignment).length,
      tasksIncluded: graphInput.tasks.length,
      messagesTotal: window.messagesTotal,
      messagesIncluded: graphInput.messages.length,
      dependencyMetadata: `${tasks.filter((t) => t.live?.scheduling).length} structured schedules; legacy dependencies unavailable`,
    },
    messages: window.messages,
    unanswered: window.unanswered,
    messagesTotal: window.messagesTotal,
    messagesIncluded: window.messagesIncluded,
    messagesTruncated: window.messagesTruncated,
    messagesShortened: window.messagesShortened,
    // Records that are not valid messages (no UUID-shaped id, no parseable
    // time): left out of every total, so the totals and the paging agree.
    messagesInvalid: view.messages.length - all.length,
    messagesCursor: window.messagesCursor,
    messageCounts: window.messageCounts,
  };
}

export type DashboardSnapshot = ReturnType<typeof dashboardSnapshot>;
