const selectableKinds = new Set(["task", "lane", "cluster"]);
const svgNamespace = "http://www.w3.org/2000/svg";
let detailCounter = 0;
const pill = { width: 128, height: 34 };

const CELL_WIDTH = 180;
const CELL_HEIGHT = 56;
const DEFAULT_WIDTH = 1080;
/** How many 180 unit columns fit the canvas; never fewer than one. */
function columnsFor(pixels) {
  return Math.max(
    1,
    Math.min(
      12,
      Math.floor((pixels > 0 ? pixels : DEFAULT_WIDTH) / CELL_WIDTH),
    ),
  );
}
/** Room below the lowest node, equal to the margin above the first row. */
const heightOf = (positions) =>
  36 + Math.max(0, ...[...positions.values()].map((point) => point.y));
const at = (column, row) => ({
  x: 90 + column * CELL_WIDTH,
  y: 36 + row * CELL_HEIGHT,
});

/**
 * Layered positions: prerequisites to the left; cycles are cut by a visit
 * guard. A chain longer than `columns` wraps into further bands below, so the
 * drawing is never wider than the canvas.
 */
function layeredLayout(nodes, edges, columns) {
  const dependsOn = new Map(nodes.map((node) => [node.id, []]));
  for (const edge of edges)
    if (dependsOn.has(edge.from) && dependsOn.has(edge.to))
      dependsOn.get(edge.from).push(edge.to);
  const depth = new Map();
  const visit = (id, trail) => {
    if (depth.has(id)) return depth.get(id);
    if (trail.has(id)) return 0;
    trail.add(id);
    let value = 0;
    for (const target of dependsOn.get(id))
      value = Math.max(value, visit(target, trail) + 1);
    trail.delete(id);
    depth.set(id, value);
    return value;
  };
  const layers = new Map();
  for (const node of nodes) {
    const layer = visit(node.id, new Set());
    const members = layers.get(layer);
    if (members) members.push(node);
    else layers.set(layer, [node]);
  }
  const positions = new Map();
  const lastLayer = Math.max(0, ...layers.keys());
  // Rows each band needs: the tallest layer in it.
  const bands = [];
  for (const [layer, members] of layers) {
    const band = Math.floor(layer / columns);
    bands[band] = Math.max(bands[band] ?? 0, members.length);
  }
  const top = [];
  let rows = 0;
  for (let band = 0; band < bands.length; band++) {
    top[band] = rows;
    rows += (bands[band] ?? 0) + 0.5;
  }
  for (const [layer, members] of layers)
    for (const [index, node] of members.entries())
      positions.set(
        node.id,
        at(layer % columns, (top[Math.floor(layer / columns)] ?? 0) + index),
      );
  return {
    positions,
    width: CELL_WIDTH * Math.min(columns, lastLayer + 1),
    height: heightOf(positions),
  };
}
/**
 * Clusters as a grid: collapsed clusters and loose nodes fill rows left to
 * right; an expanded cluster takes its own rows, its header first and its
 * members beneath it, so what was just opened sits next to the control that
 * opened it. Members whose cluster is not on this page are drawn as loose nodes.
 */
function groupedLayout(nodes, columns) {
  const headers = new Set(
    nodes.filter((node) => node.kind === "cluster").map((node) => node.id),
  );
  const membersOf = new Map();
  const loose = new Set();
  for (const node of nodes) {
    if (node.kind === "cluster") continue;
    if (node.clusterId && headers.has(node.clusterId)) {
      const list = membersOf.get(node.clusterId);
      if (list) list.push(node);
      else membersOf.set(node.clusterId, [node]);
    } else loose.add(node);
  }
  const positions = new Map();
  let column = 0;
  let row = 0;
  let widest = 1;
  const next = () => {
    widest = Math.max(widest, column + 1);
    if (++column >= columns) {
      column = 0;
      row++;
    }
  };
  const newRow = () => {
    if (column > 0) {
      row++;
      column = 0;
    }
  };
  for (const node of nodes) {
    if (node.kind !== "cluster") {
      if (!loose.has(node)) continue;
      positions.set(node.id, at(column, row));
      next();
      continue;
    }
    const members = membersOf.get(node.id) ?? [];
    if (!node.clusterOpen || !members.length) {
      positions.set(node.id, at(column, row));
      next();
      continue;
    }
    newRow();
    positions.set(node.id, at(0, row));
    widest = Math.max(widest, 1);
    row++;
    for (const member of members) {
      positions.set(member.id, at(column, row));
      next();
    }
    newRow();
  }
  return {
    positions,
    width: CELL_WIDTH * Math.max(1, Math.min(columns, widest)),
    height: heightOf(positions),
  };
}
// Smallest ring radius at which no two pills of `count` nodes come within
// `gap` of each other (on at least one axis). Pills are wider than tall, so
// the ring is widened until every pair clears, not just neighbours.
function ringRadius(count, gap = 12) {
  // The same angles circularLayout places the nodes at.
  const angle = (index) => (2 * Math.PI * index) / count - Math.PI / 2;
  const clear = (radius) => {
    for (let a = 0; a < count; a++)
      for (let b = a + 1; b < count; b++) {
        const dx = radius * (Math.cos(angle(a)) - Math.cos(angle(b)));
        const dy = radius * (Math.sin(angle(a)) - Math.sin(angle(b)));
        if (Math.abs(dx) < pill.width + gap && Math.abs(dy) < pill.height + gap)
          return false;
      }
    return true;
  };
  let radius = Math.max(70, (count * 150) / (2 * Math.PI));
  // Bounded: the drawn graph holds at most the node cap, and a radius of
  // (cap * width) always clears.
  while (!clear(radius) && radius < count * (pill.width + gap)) radius += 4;
  return radius;
}
function circularLayout(nodes) {
  const radius = ringRadius(nodes.length);
  const centerX = radius + 90;
  const centerY = radius + 40;
  const positions = new Map();
  nodes.forEach((node, index) => {
    const angle = (2 * Math.PI * index) / nodes.length - Math.PI / 2;
    positions.set(node.id, {
      x: centerX + radius * Math.cos(angle),
      y: centerY + radius * Math.sin(angle),
    });
  });
  return { positions, width: centerX * 2, height: centerY * 2 };
}
function pillEdge(from, to) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const scale = Math.min(
    dx ? (pill.width / 2 + 6) / Math.abs(dx) : Number.POSITIVE_INFINITY,
    dy ? (pill.height / 2 + 6) / Math.abs(dy) : Number.POSITIVE_INFINITY,
  );
  return { x: from.x + dx * scale, y: from.y + dy * scale };
}
function shorten(label) {
  const text = String(label);
  return text.length > 18 ? `${text.slice(0, 17)}…` : text;
}

const counted = (count, one, many) => `${count} ${count === 1 ? one : many}`;
/** What is not in the picture, in words; nothing is said about a zero. */
const leftOut = (rows) =>
  rows
    .map(([label, nodes, edges]) => {
      const parts = [
        nodes ? counted(nodes, "node", "nodes") : "",
        edges ? counted(edges, "relationship", "relationships") : "",
      ].filter(Boolean);
      return parts.length ? `${label}: ${parts.join(", ")}.` : "";
    })
    .filter(Boolean)
    .join(" ");
/** Render only the supplied bounded graph projection. Selection IDs are opaque. */
export function renderGraph(document, host, initialSnapshot, options = {}) {
  const formatTime = options.formatTime ?? ((value) => String(value));
  const root = document.createElement("section");
  root.className = "relay-graph";
  root.setAttribute("aria-label", "Operational relationships");
  const make = (tag, text, parent = root) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    parent.append(element);
    return element;
  };
  const svgElement = (tag, attributes, parent) => {
    const element = document.createElementNS(svgNamespace, tag);
    for (const [name, value] of Object.entries(attributes))
      element.setAttribute(name, String(value));
    parent?.append(element);
    return element;
  };
  const title = make("h2");
  const legend = make("p", "Arrows run from source to target.");
  legend.className = "relay-graph-legend";
  const controls = make("div");
  controls.className = "relay-graph-controls";
  const searchLabel = make("label", "Filter text ", controls);
  const search = make("input", undefined, searchLabel);
  search.type = "search";
  const kindLabel = make("label", "Node kind ", controls);
  const kind = make("select", undefined, kindLabel);
  for (const [value, label] of [
    ["", "All nodes"],
    ["lane", "Agents"],
    ["task", "Tasks"],
  ]) {
    const option = make("option", label, kind);
    option.value = value;
  }
  // Short polite live message; the long coverage detail is static and not live.
  const summary = make("p");
  summary.className = "relay-graph-summary";
  summary.setAttribute("role", "status");
  const detail = make("p");
  detail.id = `relay-graph-detail-${detailCounter++}`;
  detail.className = "relay-graph-detail";
  search.setAttribute("aria-describedby", detail.id);
  // The diagram is a visual aid; node buttons and the table carry the same data.
  const canvas = make("div");
  canvas.className = "relay-graph-canvas";
  canvas.setAttribute("aria-hidden", "true");
  const svg = svgElement(
    "svg",
    // The nodes drawn here are also buttons in the list beside the diagram.
    { class: "relay-graph-svg", "data-touch-exempt": "equivalent" },
    canvas,
  );
  const nodesHost = make("div");
  nodesHost.className = "relay-graph-nodes";
  const details = make("details");
  details.open = true;
  make("summary", "Relationship table (accessible graph fallback)", details);
  const tableScroller = make("div", undefined, details);
  tableScroller.className = "relay-graph-table";
  const table = make("table", undefined, tableScroller);
  make("caption", "Explicit directed relationships", table);
  const head = make("thead", undefined, table);
  const header = make("tr", undefined, head);
  for (const text of ["Source → target", "Kind / state", "Select thread"])
    make("th", text, header).scope = "col";
  const body = make("tbody", undefined, table);
  host.append(root);
  // The layout wraps at the canvas width, so it follows the canvas.
  if (typeof ResizeObserver === "function")
    new ResizeObserver(() => {
      if (drawn.nodes.length && columnsFor(canvas.clientWidth) !== columnsUsed)
        draw();
    }).observe(canvas);
  const nodeElements = new Map();
  const nodeParts = new Map();
  // With a focus action each node is a wrapper holding its button and a
  // second "Focus" button; without one the button itself is the list item.
  const nodeItems = new Map();
  const focusButtons = new Map();
  const edgeElements = new Map();
  let snapshot;
  let selected = null;
  let drawn = { nodes: [], edges: [], view: "communication" };
  let columnsUsed = 0;
  const draw = () => {
    const { nodes, edges, view } = drawn;
    canvas.hidden = nodes.length === 0;
    svg.replaceChildren();
    if (!nodes.length) return;
    const columns = columnsFor(canvas.clientWidth);
    columnsUsed = columns;
    const grouped = nodes.some((node) => node.kind === "cluster");
    const { positions, width, height } = grouped
      ? groupedLayout(nodes, columns)
      : view === "dependencies"
        ? layeredLayout(nodes, edges, columns)
        : circularLayout(nodes);
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(height));
    const defs = svgElement("defs", {}, svg);
    for (const [id, className] of [
      ["relay-arrow", "relay-arrow"],
      ["relay-arrow-open", "relay-arrow relay-arrow-open"],
    ]) {
      const marker = svgElement(
        "marker",
        {
          id,
          viewBox: "0 0 10 10",
          refX: 9,
          refY: 5,
          markerWidth: 7,
          markerHeight: 7,
          orient: "auto-start-reverse",
        },
        defs,
      );
      svgElement("path", { d: "M0 0L10 5L0 10z", class: className }, marker);
    }
    const pairs = new Map();
    for (const edge of edges) {
      if (
        edge.from === edge.to ||
        !positions.has(edge.from) ||
        !positions.has(edge.to)
      )
        continue;
      const key = JSON.stringify([edge.from, edge.to]);
      const pair = pairs.get(key) ?? {
        from: edge.from,
        to: edge.to,
        count: 0,
        open: false,
      };
      pair.count++;
      pair.open ||= edge.unanswered;
      pairs.set(key, pair);
    }
    for (const pair of pairs.values()) {
      const from = positions.get(pair.from);
      const to = positions.get(pair.to);
      const start = pillEdge(from, to);
      const end = pillEdge(to, from);
      // Bend each direction to its own side so A→B and B→A stay readable.
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const length = Math.hypot(dx, dy) || 1;
      const controlX = (start.x + end.x) / 2 - (dy / length) * 18;
      const controlY = (start.y + end.y) / 2 + (dx / length) * 18;
      svgElement(
        "path",
        {
          d: `M${start.x} ${start.y}Q${controlX} ${controlY} ${end.x} ${end.y}`,
          class: pair.open ? "relay-edge relay-edge-open" : "relay-edge",
          "marker-end": pair.open
            ? "url(#relay-arrow-open)"
            : "url(#relay-arrow)",
        },
        svg,
      );
      if (pair.count > 1) {
        const label = svgElement(
          "text",
          { x: controlX, y: controlY, class: "relay-edge-count" },
          svg,
        );
        label.textContent = `×${pair.count}`;
      }
    }
    for (const node of nodes) {
      const position = positions.get(node.id);
      const isSelected =
        selected?.kind === node.kind && selected.id === node.id;
      const group = svgElement(
        "g",
        {
          class: `relay-node relay-node-${node.kind}${isSelected ? " is-selected" : ""}`,
          "data-node-id": node.id,
          "data-node-kind": node.kind,
        },
        svg,
      );
      svgElement("title", {}, group).textContent = node.label;
      svgElement(
        "rect",
        {
          x: position.x - pill.width / 2,
          y: position.y - pill.height / 2,
          width: pill.width,
          height: pill.height,
          rx: 8,
        },
        group,
      );
      svgElement(
        "text",
        { x: position.x, y: position.y + 4 },
        group,
      ).textContent =
        node.kind === "cluster"
          ? shorten(`${node.clusterOpen ? "▾" : "▸"} ${node.label}`)
          : shorten(node.label);
    }
  };
  const choose = (value) => {
    // A cluster is not a destination: it expands or collapses in place.
    if (value.kind === "cluster") {
      options.onToggleCluster?.(value.id);
      return;
    }
    selected = value;
    for (const [id, button] of nodeElements)
      if (button.dataset.kind !== "cluster")
        button.setAttribute(
          "aria-pressed",
          String(selected.kind === button.dataset.kind && selected.id === id),
        );
    for (const row of edgeElements.values()) {
      const button = row.querySelector("button");
      if (button)
        button.setAttribute(
          "aria-pressed",
          String(
            selected.kind === "thread" && selected.id === button.dataset.thread,
          ),
        );
    }
    draw();
    options.onSelect?.({ ...value });
  };
  svg.addEventListener("click", (event) => {
    const group = event.target.closest?.("[data-node-id]");
    if (!group || !selectableKinds.has(group.dataset.nodeKind)) return;
    choose({ kind: group.dataset.nodeKind, id: group.dataset.nodeId });
  });
  const syncOrder = (parent, elements) => {
    elements.forEach((element, index) => {
      if (parent.children[index] !== element)
        parent.insertBefore(element, parent.children[index] ?? null);
    });
  };
  const createNodeButton = (id) => {
    const button = document.createElement("button");
    button.type = "button";
    button.addEventListener("click", () =>
      choose({ kind: button.dataset.kind, id }),
    );
    const heading = make("span", undefined, button);
    heading.className = "relay-node-heading";
    const label = make("span", undefined, heading);
    label.className = "relay-node-label";
    const nodeKind = make("span", undefined, heading);
    nodeKind.className = "relay-node-kind";
    const primary = make("span", undefined, button);
    primary.className = "relay-node-line";
    const secondary = make("span", undefined, button);
    secondary.className = "relay-node-line relay-node-muted";
    nodeParts.set(id, { label, nodeKind, primary, secondary });
    return button;
  };
  const createFocusButton = (id) => {
    const focus = document.createElement("button");
    focus.type = "button";
    focus.className = "relay-node-focus";
    focus.addEventListener("click", () => options.focusAction.onFocus(id));
    return focus;
  };
  function update(next) {
    snapshot = next;
    const activeControl = root.contains(document.activeElement)
      ? document.activeElement
      : null;
    const scrollTop = host.scrollTop;
    const scrollLeft = host.scrollLeft;
    title.textContent =
      next.view === "dependencies"
        ? "Task dependencies"
        : "Communication threads";
    const suppliedNodes = next.nodes.slice(0, 50);
    const suppliedEdges = next.edges.slice(0, 100);
    const known = new Map(suppliedNodes.map((node) => [node.id, node]));
    const query = search.value.toLocaleLowerCase();
    const visible = suppliedNodes.filter(
      (node) =>
        (!kind.value || node.kind === kind.value) &&
        [
          node.label,
          node.role,
          node.taskId,
          node.harness,
          node.observedModel,
          node.processStatus,
          node.taskStatus,
        ].some((value) =>
          String(value ?? "")
            .toLocaleLowerCase()
            .includes(query),
        ),
    );
    const ids = new Set(visible.map((node) => node.id));
    const nodeOrder = [];
    for (const node of visible) {
      let button = nodeElements.get(node.id);
      if (!button) {
        button = createNodeButton(node.id);
        nodeElements.set(node.id, button);
        if (options.focusAction) {
          const item = document.createElement("div");
          item.className = "relay-node-item";
          const focus = createFocusButton(node.id);
          item.append(button, focus);
          nodeItems.set(node.id, item);
          focusButtons.set(node.id, focus);
        }
      }
      button.dataset.kind = node.kind;
      button.disabled = !selectableKinds.has(node.kind);
      const parts = nodeParts.get(node.id);
      parts.label.textContent = node.label;
      parts.nodeKind.textContent =
        node.kind === "lane"
          ? "Agent"
          : node.kind === "cluster"
            ? "Group"
            : node.kind;
      const focusButton = focusButtons.get(node.id);
      if (focusButton) {
        const focused = next.scale?.focus?.id === node.id;
        focusButton.hidden = node.kind === "cluster";
        focusButton.textContent = focused ? "Clear focus" : "Focus";
        focusButton.setAttribute(
          "aria-label",
          `${focused ? "Clear focus on" : "Focus on"} ${node.label}`,
        );
        focusButton.setAttribute("aria-pressed", String(focused));
      }
      if (node.kind === "cluster") {
        const trouble = node.clusterTrouble ?? 0;
        parts.primary.textContent = `${node.clusterCount ?? 0} ${node.clusterNoun ?? "nodes"}${trouble ? ` · ${trouble} blocked, paused or stale` : ""}`;
        parts.secondary.textContent = node.clusterOpen
          ? "Expanded. Choose to collapse this group."
          : "Collapsed. Choose to show its members.";
        button.setAttribute("aria-expanded", String(Boolean(node.clusterOpen)));
        button.removeAttribute("aria-pressed");
      } else button.removeAttribute("aria-expanded");
      if (node.kind === "cluster") {
        // handled above
      } else if (node.kind === "task") {
        parts.primary.textContent = `Task status: ${node.taskStatus ?? "unknown"}`;
        parts.secondary.textContent = `Accepted: ${node.accepted ? "yes" : "no"}`;
      } else {
        parts.primary.textContent = `Process: ${node.processStatus ?? "unknown"} · Task status: ${node.taskStatus ?? "unknown"}`;
        parts.secondary.textContent = `Role: ${node.role ?? "unknown"} · Harness: ${node.harness ?? "unknown"} · Observed model: ${node.observedModel ?? "unknown"} · Task: ${node.taskId ?? "unknown"} · Accepted: ${node.accepted ? "yes" : "no"}`;
      }
      if (node.kind !== "cluster")
        button.setAttribute(
          "aria-pressed",
          String(selected?.kind === node.kind && selected?.id === node.id),
        );
      nodeOrder.push(nodeItems.get(node.id) ?? button);
    }
    for (const [id, element] of nodeElements)
      if (!ids.has(id)) {
        (nodeItems.get(id) ?? element).remove();
        nodeElements.delete(id);
        nodeParts.delete(id);
        nodeItems.delete(id);
        focusButtons.delete(id);
      }
    syncOrder(nodesHost, nodeOrder);
    // Somebody without a node is still a sender or recipient by name; a task
    // without one is worth saying, because something waits for it.
    const nameOf = (id) =>
      known.get(id)?.label ??
      (next.view === "dependencies"
        ? `${id} (not in this graph)`
        : id === "all"
          ? "everyone"
          : id);
    const edges = suppliedEdges.filter(
      (edge) =>
        (next.view === "dependencies"
          ? edge.kind === "dependency"
          : edge.kind !== "dependency") &&
        (!known.has(edge.from) || ids.has(edge.from)) &&
        (!known.has(edge.to) || ids.has(edge.to)),
    );
    const edgeIds = new Set(edges.map((edge) => edge.id));
    const edgeOrder = [];
    for (const edge of edges) {
      let row = edgeElements.get(edge.id);
      if (!row) {
        row = document.createElement("tr");
        for (let index = 0; index < 3; index++)
          row.append(document.createElement("td"));
        edgeElements.set(edge.id, row);
      }
      row.children[0].textContent = `${nameOf(edge.from)} → ${nameOf(edge.to)}`;
      row.children[1].textContent = `${edge.kind}: ${edge.label} · ${edge.unanswered ? "unanswered" : "not marked unanswered"}${edge.at ? ` · Recorded: ${formatTime(edge.at)}` : ""}`;
      const cell = row.children[2];
      if (edge.threadId !== null) {
        let button = cell.querySelector("button");
        if (!button) {
          cell.textContent = "";
          button = document.createElement("button");
          button.type = "button";
          button.addEventListener("click", () =>
            choose({ kind: "thread", id: button.dataset.thread }),
          );
          cell.append(button);
        }
        button.dataset.thread = edge.threadId;
        button.textContent = `Open thread: ${edge.label}`;
        button.setAttribute(
          "aria-pressed",
          String(selected?.kind === "thread" && selected?.id === edge.threadId),
        );
      } else cell.textContent = "No thread reference";
      edgeOrder.push(row);
    }
    for (const [id, row] of edgeElements)
      if (!edgeIds.has(id)) {
        row.remove();
        edgeElements.delete(id);
      }
    syncOrder(body, edgeOrder);
    const missing = edges.filter(
      (edge) => !known.has(edge.from) || !known.has(edge.to),
    ).length;
    const summaryText = `${visible.length} nodes, ${edges.length} relationships${visible.length === 0 ? ". No matching nodes" : ""}`;
    const detailText = leftOut([
      [
        "Left out as accepted or archived",
        next.hidden.nodes,
        next.hidden.edges,
      ],
      // A page of a large graph says so itself, above the diagram.
      ...(next.scale
        ? []
        : [
            [
              "Not drawn because there are too many",
              (next.truncated?.nodes ?? 0) +
                Math.max(0, next.nodes.length - 50),
              (next.truncated?.edges ?? 0) +
                Math.max(0, next.edges.length - 100),
            ],
          ]),
      [
        "Hidden by the filters above",
        suppliedNodes.length - visible.length,
        suppliedEdges.length - edges.length,
      ],
      ["Lead to a name that has no node here", 0, missing],
    ]);
    // Assign only on change so polling never re-announces the live region.
    if (summary.textContent !== summaryText) summary.textContent = summaryText;
    if (detail.textContent !== detailText) detail.textContent = detailText;
    drawn = { nodes: visible, edges, view: next.view };
    draw();
    if (activeControl?.isConnected && root.contains(activeControl)) {
      activeControl.focus({ preventScroll: true });
    }
    host.scrollTop = scrollTop;
    host.scrollLeft = scrollLeft;
  }
  const filter = () => update(snapshot);
  search.addEventListener("input", filter);
  kind.addEventListener("change", filter);
  update(initialSnapshot);
  return {
    update,
    destroy() {
      search.removeEventListener("input", filter);
      kind.removeEventListener("change", filter);
      root.remove();
      nodeElements.clear();
      nodeParts.clear();
      nodeItems.clear();
      focusButtons.clear();
      edgeElements.clear();
    },
  };
}
