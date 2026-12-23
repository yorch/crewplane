import {
  atHourlyLimit,
  holdPending,
  isCheckpointed,
} from "./attention-core.js";
import { el } from "./dom.js";
import {
  healthTones,
  processLabels,
  processTones,
  progressLabels,
  progressTones,
  stateLabels,
  stateTones,
} from "./labels.js";

export function badge(text, tone = "neutral") {
  const node = el("span", undefined, `badge tone-${tone}`);
  node.append(el("span", undefined, "badge-dot"), el("span", text));
  return node;
}
export function taskBadge(state, task) {
  if (isCheckpointed(task)) return badge("Checkpoint", "warning");
  return badge(stateLabels[state] ?? state, stateTones[state] ?? "unknown");
}
export function processBadge(agent) {
  const { status } = agent;
  // "Idle" would say that it is free to work.
  if (atHourlyLimit(agent)) return badge("Hourly limit", "warning");
  if (agent.unsupervised) return badge("Unsupervised", "danger");
  if (agent.queued) return badge("Queued", "info");
  if (holdPending(agent))
    return badge(`${processLabels[status]} · on hold`, "warning");
  if (!status) return badge("No record", "unknown");
  return badge(processLabels[status] ?? status, processTones[status]);
}
export function progressBadge(status, hasTask, task) {
  if (status === "blocked" && isCheckpointed(task))
    return badge("Checkpoint", "warning");
  if (!status) return badge(hasTask ? "No report" : "No task", "unknown");
  return badge(progressLabels[status] ?? status, progressTones[status]);
}
export function healthBadge(state) {
  const text = String(state ?? "unknown");
  return badge(text.replace("-", " "), healthTones[text] ?? "unknown");
}
