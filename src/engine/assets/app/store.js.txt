// Shared mutable dashboard state and the few late-bound hooks that let lower
// modules (router, api, filters) ask for a render without importing the view
// layer, which would create import cycles. dashboard.js wires the hooks once.
import { createOlder, createOpenPager } from "./messages-core.js";

export const $ = (id) => document.getElementById(id);

export const store = {
  data: undefined,
  /** `data` holds only the agents: the board has not been readable so far. */
  partial: false,
  route: { view: "overview", params: {}, valid: true },
  fingerprint: undefined,
  busy: false,
  /** Transport: "polling" until the event stream delivers, then "live". */
  mode: "polling",
  /** How many `resync` events the stream delivered (the board was too large to push). */
  resyncs: 0,
  lastSuccess: null,
  /** Counts snapshots applied (polled or pushed); a poll started before a newer one is discarded. */
  applied: 0,
  /** Server time (ms) of the newest snapshot applied or confirmed; older pushed ones are ignored. */
  appliedAt: 0,
  internalNavigation: false,
  messageLimit: 100,
  /** Older messages paged in through /api/messages (never part of `data`). */
  older: createOlder(),
  /** Open questions beyond the snapshot's newest 1,000, paged in by the Open tab. */
  openOlder: createOpenPager(),
  /** Threads fetched for a deep link outside the bounded snapshot: id -> {state, messages}. */
  threads: new Map(),
  /** Full text fetched for a shortened message: id -> {state, text, truncated}. */
  fullText: new Map(),
  /** Open questions fetched for one task: task -> {state, messages, hasMore, count}. */
  taskOpen: new Map(),
  messageLimitKey: "",
  filterMemory: {},
  scrollMemory: new Map(),
};
export const hooks = {
  render: () => {},
  commitSnapshot: (_firstLoad) => {},
  /** The server was heard, but the snapshot is the same. */
  unchanged: () => {},
  afterGraphs: (_firstLoad) => {},
};
export const compactLayout = window.matchMedia("(max-width: 860px)");
export const stackedLayout = window.matchMedia("(max-width: 1100px)");
