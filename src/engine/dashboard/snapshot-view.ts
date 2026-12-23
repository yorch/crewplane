import type { Board, Message } from "../../contracts.ts";
import { coordinatorOf, reviewerRoleOf, reviewersOf } from "../../project.ts";
import type { SnapshotContext, snapshot } from "../read-model.ts";
import { pendingDecisions } from "./decisions.ts";
import {
  buildGraph,
  buildGraphBundle,
  type GraphInput,
} from "./graph-builder.ts";
import { movedAway } from "./headless.ts";
import type { MessageFileInfo } from "./message-store.ts";
import {
  boundMessages,
  graphMessages,
  projectMessage,
  readableMessageFile,
  recordBytes,
} from "./message-window.ts";
import { isUuid } from "./sanitize.ts";
import { reviewRequests } from "./task-reviews.ts";

/**
 * The dashboard's view of a snapshot. Core reads the raw, whole board; only
 * here (the dashboard's HTTP layer) is it projected, bounded and summarized
 * for a browser: a bounded message window with exact aggregates, and the
 * relationship graphs. Nothing here feeds back into scheduling or delivery.
 */
type CoreSnapshot = Awaited<ReturnType<typeof snapshot>>;

/** Most ids of unread open messages the snapshot names (ids only, never text). */
export const UNREADABLE_OPEN_IDS = 20;

/**
 * One rule for what the dashboard reads, shared with the paging reader
 * (`GET /api/messages`, see `readableMessageFile`): a record that is not a
 * message (no usable id or time) is `messagesInvalid`; a message file that is
 * a link or not a regular file, over 1 MiB by its size in bytes, or not named
 * `<id>.json` is `messagesUnreadable` (`files` is the one typed directory
 * listing with each file's size; null when unknown, then a size estimate
 * stands in). Both are left out of every total, so the snapshot's totals and a
 * walk through the pages agree. Core still reads them (the board's own reader
 * follows links and has no size limit) and the supervisor acts on them, so
 * `messagesUnreadableOpen` says how many of the open questions and requests
 * core counts (its own `unanswered` list) the dashboard leaves out, with up to
 * UNREADABLE_OPEN_IDS of their ids (never their text).
 */
export function dashboardSnapshot(
  view: CoreSnapshot,
  context: SnapshotContext,
  files: ReadonlyMap<string, MessageFileInfo> | null = null,
) {
  const { configured, policy, runtime } = context;
  const tasks = view.tasks;
  const agents = view.headless.lanes;
  // Bounding happens once, over the full board, and the aggregates are exact:
  // every count the pages show comes from `messageCounts` or `unanswered`.
  const status = new Map<object, "invalid" | "unreadable" | Message>();
  const classify = (raw: Board["messages"][number]) => {
    if (typeof raw !== "object" || raw === null) return "invalid" as const;
    const known = status.get(raw);
    if (known) return known;
    const message = projectMessage(raw);
    let result: "invalid" | "unreadable" | Message;
    if (!message) result = "invalid";
    else {
      const name = `${message.id}.json`;
      const info = files?.get(name);
      const readable = files
        ? info !== undefined &&
          readableMessageFile({
            name,
            id: message.id,
            bytes: info.bytes,
            isRegular: info.isRegular,
          })
        : readableMessageFile({
            name,
            id: message.id,
            bytes: recordBytes(raw),
            isRegular: true,
          });
      result = readable ? message : "unreadable";
    }
    status.set(raw, result);
    return result;
  };
  let invalid = 0;
  let unreadable = 0;
  const all: Message[] = [];
  for (const raw of view.messages as Board["messages"]) {
    const result = classify(raw);
    if (result === "invalid") invalid++;
    else if (result === "unreadable") unreadable++;
    else all.push(result);
  }
  const open: Message[] = [];
  let hiddenOpen = 0;
  const hiddenIds: string[] = [];
  for (const raw of view.unanswered as Board["unanswered"]) {
    const result = classify(raw);
    if (typeof result === "string") {
      hiddenOpen++;
      if (typeof raw?.id === "string" && isUuid(raw.id)) hiddenIds.push(raw.id);
    } else open.push(result);
  }
  hiddenIds.sort();
  const window = boundMessages(all, open, context.assignmentIds);
  // A record without a sender or recipient is still a message, but it joins
  // nobody: left in, the graph validator would refuse the whole input.
  const drawable = (m: Message) => m.from !== "" && m.to !== "";
  const graphSelection = graphMessages(
    all.filter(drawable),
    open.filter(drawable),
    ["question", "request", "answer", "update", "handoff"],
  );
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
      task: m.task || null,
      replyTo: m.replyTo || null,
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
    // Where task cards are read from, so an empty board can say where to add one.
    tasksPath: policy.tasksPath,
    decisions: pendingDecisions(
      runtime,
      context.acceptedTasks,
      movedAway(configured, context.taskOwners),
      context.taskOwners && new Set(view.unanswered.map((m) => m?.id)),
    ),
    reviewRequests: reviewRequests(view, runtime, configured ?? policy),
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
    // Left out of every total, so the totals and the paging agree: records
    // that are not valid messages (no UUID-shaped id, no parseable time), and
    // message files the dashboard will not read (links, oversized, misnamed).
    messagesInvalid: invalid,
    messagesUnreadable: unreadable,
    // Open questions/requests core counts that the dashboard leaves out of
    // both (the supervisor still acts on them).
    messagesUnreadableOpen: hiddenOpen,
    messagesUnreadableOpenIds: hiddenIds.slice(0, UNREADABLE_OPEN_IDS),
    messagesCursor: window.messagesCursor,
    messageCounts: window.messageCounts,
  };
}

export type DashboardSnapshot = ReturnType<typeof dashboardSnapshot>;
