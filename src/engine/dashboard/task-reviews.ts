import type { State } from "../../contracts.ts";
import { coordinatorOf, type Roles, reviewersOf } from "../../project.ts";
import type { snapshot } from "../read-model.ts";
import { takenOverRequests } from "../wait-policy.ts";

/**
 * Open review requests that are not simply waiting for their reviewer:
 * - `taken-over`: the operator took over the findings, so nobody will answer;
 * - `replaced`: a later request names the submission this one does not;
 * - `wrong-commit`: pinned to another commit than the submission, so the
 *   reviewer will not start;
 * - `no-submission`: the task has not been submitted yet.
 */
export interface ReviewRequestState {
  state: "taken-over" | "replaced" | "wrong-commit" | "no-submission";
  task: string;
  reviewer: string;
  /** The commit it is pinned to, and the one that was submitted, if any. */
  pinned: string;
  submitted: string | null;
}
const maxRequests = 1000;
const sha = /^[a-f0-9]{40}$/;
type View = Pick<
  Awaited<ReturnType<typeof snapshot>>,
  "tasks" | "messages" | "unanswered"
>;

/** By message id; a request that waits as usual, or is answered, is not named. */
export function reviewRequests(
  view: View,
  state: State | null,
  roles: Roles | null,
): Record<string, ReviewRequestState> {
  const coordinator = coordinatorOf(roles);
  const reviewers = reviewersOf(roles);
  const isReview = (m: View["messages"][number]) =>
    m?.kind === "request" &&
    m.from === coordinator &&
    reviewers.includes(m.to) &&
    typeof m.reviewCommit === "string" &&
    sha.test(m.reviewCommit);
  const takenOver = takenOverRequests({ records: state?.records ?? {} });
  const live = new Map(view.tasks.map((task) => [task.id, task.live]));
  const result: Record<string, ReviewRequestState> = {};
  for (const m of view.unanswered.filter(isReview).slice(-maxRequests)) {
    const task = m.task ? live.get(m.task) : null;
    if (!task || !m.task || !m.reviewCommit) continue;
    // The commit the scheduler lets a review of this task run on.
    const commit = task.accepted
      ? task.accepted.sourceCommit
      : task.status?.state === "ready"
        ? task.status.commit
        : null;
    const submitted = commit && sha.test(commit) ? commit : null;
    const entry = {
      task: m.task,
      reviewer: m.to,
      pinned: m.reviewCommit,
      submitted,
    };
    if (takenOver.has(m.id)) result[m.id] = { state: "taken-over", ...entry };
    else if (submitted === m.reviewCommit) continue;
    else if (!submitted) result[m.id] = { state: "no-submission", ...entry };
    else
      result[m.id] = {
        state: view.messages.some(
          (other) =>
            isReview(other) &&
            other.at > m.at &&
            other.to === m.to &&
            other.task === m.task &&
            other.reviewCommit === submitted,
        )
          ? "replaced"
          : "wrong-commit",
        ...entry,
      };
  }
  return result;
}
