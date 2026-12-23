import { fields } from "./dom.js";
import { $, store } from "./store.js";

/** Tasks whose schedule lists what they depend on; null when not reported. */
const scheduled = (coverage) => {
  const count = /^\d+/.exec(coverage.dependencyMetadata ?? "")?.[0];
  return count === undefined ? null : Number(count);
};

/** How much of the board the chosen graph was built from, without empty rows. */
export function renderRelationships() {
  const coverage = store.data.graphCoverage ?? {};
  const fraction = (included, total) =>
    Number.isFinite(included) && Number.isFinite(total)
      ? `${included} of ${total}`
      : null;
  const rows =
    store.route.params.graph === "dependencies"
      ? [
          [
            "Assigned tasks included",
            coverage.tasksTotal,
            fraction(coverage.tasksIncluded, coverage.tasksTotal),
          ],
          [
            "Tasks that list dependencies",
            coverage.tasksTotal,
            fraction(scheduled(coverage), coverage.tasksTotal),
          ],
        ]
      : [
          [
            "Agents included",
            coverage.lanesTotal,
            fraction(coverage.lanesIncluded, coverage.lanesTotal),
          ],
          [
            "Messages included",
            coverage.messagesTotal,
            fraction(coverage.messagesIncluded, coverage.messagesTotal),
          ],
        ];
  const shown = rows
    .filter(([, total]) => total !== 0)
    .map(([label, , value]) => [label, value, "Not reported"]);
  const list = fields(
    shown.length ? shown : [["Assigned tasks", "None yet"]],
    "fields-inline",
  );
  $("graph-coverage").replaceChildren(...list.children);
}
