const selectableKinds = new Set(["task", "lane", "cluster"]);
const svgNamespace = "http://www.w3.org/2000/svg";
let detailCounter = 0;
const pill = { width: 148, height: 42 };

const CELL_WIDTH = 180;
const CELL_HEIGHT = 62;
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
    dx ? (pill.width / 2 + 3) / Math.abs(dx) : Number.POSITIVE_INFINITY,
    dy ? (pill.height / 2 + 3) / Math.abs(dy) : Number.POSITIVE_INFINITY,
  );
  return { x: from.x + dx * scale, y: from.y + dy * scale };
}
function shorten(label) {
  const text = String(label);
  return text.length > 16 ? `${text.slice(0, 15)}…` : text;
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
/**
 * What a node is doing, as marks with a word: `[{ text, tone }]`, the most
 * telling first. The host can supply its own words with `options.states`.
 */
const plainStates = (node) =>
  (node.kind === "task"
    ? [node.accepted ? "accepted" : node.taskStatus]
    : [node.processStatus, node.taskStatus]
  )
    .filter(Boolean)
    .map((text) => ({ text, tone: "neutral" }));
const clusterText = (node) =>
  `${node.clusterCount ?? 0} ${node.clusterNoun ?? "nodes"}`;
/** Render only the supplied bounded graph projection. Selection IDs are opaque. */
export function renderGraph(document, host, initialSnapshot, options = {}) {
  const formatTime = options.formatTime ?? ((value) => String(value));
  const statesOf = options.states ?? plainStates;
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
  const top = make("div");
  top.className = "relay-graph-head";
  const title = make("h2", undefined, top);
  const controls = make("div", undefined, top);
  controls.className = "relay-graph-controls";
  const searchLabel = make("label", "Find ", controls);
  const search = make("input", undefined, searchLabel);
  search.type = "search";
  search.placeholder = "Name, state or model…";
  const kindLabel = make("label", "Kind ", controls);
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
  const info = make("div");
  info.className = "relay-graph-info";
  const summary = make("p", undefined, info);
  summary.className = "relay-graph-summary";
  summary.setAttribute("role", "status");
  const legend = make("p", undefined, info);
  legend.className = "relay-graph-legend";
  const openLegend = make("p", "waits for an answer", info);
  openLegend.className = "relay-graph-legend is-open";
  const detail = make("p", undefined, info);
  detail.id = `relay-graph-detail-${detailCounter++}`;
  detail.className = "relay-graph-detail";
  search.setAttribute("aria-describedby", detail.id);
  // The diagram is a visual aid; node buttons and the table carry the same data.
  const picture = make("div");
  picture.className = "relay-graph-body";
  const canvas = make("div", undefined, picture);
  canvas.className = "relay-graph-canvas";
  canvas.setAttribute("aria-hidden", "true");
  const svg = svgElement(
    "svg",
    // The nodes drawn here are also buttons in the list beside the diagram.
    { class: "relay-graph-svg", "data-touch-exempt": "equivalent" },
    canvas,
  );
  const nodesHost = make("div", undefined, picture);
  nodesHost.className = "relay-graph-nodes";
  const details = make("details");
  details.open = true;
  make("summary", "All relationships as a table", details);
  const tableScroller = make("div", undefined, details);
  tableScroller.className = "relay-graph-table";
  const table = make("table", undefined, tableScroller);
  make("caption", "Every line of the picture, one per row", table);
  const head = make("thead", undefined, table);
  const header = make("tr", undefined, head);
  for (const text of ["From → to", "Kind and state", "Thread"])
    make("th", text, header).scope = "col";
  const body = make("tbody", undefined, table);
  host.append(root);
  // The layout wraps at the canvas width, so it follows the canvas.
  if (typeof ResizeObserver === "function")
    new ResizeObserver(() => {
      const width = canvas.clientWidth;
      if (
        drawn.nodes.length &&
        (columnsFor(width) !== columnsUsed || (shrinks && width !== widthUsed))
      )
        draw();
    }).observe(canvas);
  /** The badge marks of the page, drawn in the picture. */
  const drawMark = (parent, tone) => {
    if (tone === "warning")
      svgElement("path", { d: "M0-5L5 0L0 5L-5 0z", class: "is-full" }, parent);
    else if (tone === "danger")
      svgElement(
        "rect",
        { x: -4.5, y: -4.5, width: 9, height: 9, class: "is-full" },
        parent,
      );
    else {
      svgElement(
        "circle",
        { r: 3.5, class: tone === "success" ? "is-full" : "is-ring" },
        parent,
      );
      if (tone === "info")
        svgElement(
          "path",
          { d: "M0-3.5A3.5 3.5 0 0 0 0 3.5z", class: "is-full" },
          parent,
        );
    }
  };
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
  let widthUsed = 0;
  // Whether the drawing is a ring, which follows every change of width.
  let shrinks = false;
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
    // A ring cannot wrap like the rows do: on a phone it shrinks a little first.
    const room = canvas.clientWidth || width;
    widthUsed = canvas.clientWidth;
    shrinks = !grouped && view !== "dependencies";
    const scale = width > room ? Math.max(0.72, room / width) : 1;
    svg.setAttribute("width", String(Math.floor(width * scale)));
    svg.setAttribute("height", String(Math.ceil(height * scale)));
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
    const counts = [];
    for (const pair of pairs.values()) {
      const from = positions.get(pair.from);
      const to = positions.get(pair.to);
      const start = pillEdge(from, to);
      const end = pillEdge(to, from);
      // Bend each direction to its own side so A→B and B→A stay readable.
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const length = Math.hypot(dx, dy) || 1;
      const bend = Math.min(18, length * 0.16);
      const middle = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
      const controlX = middle.x - (dy / length) * bend;
      const controlY = middle.y + (dx / length) * bend;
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
      // On the curve itself, whose middle is half way to the control point.
      if (pair.count > 1)
        counts.push({
          text: `×${pair.count}`,
          x: (middle.x + controlX) / 2,
          y: (middle.y + controlY) / 2 + 4,
        });
    }
    // After every line, so that none crosses a count.
    for (const { text, x, y } of counts)
      svgElement("text", { x, y, class: "relay-edge-count" }, svg).textContent =
        text;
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
          rx: 3,
        },
        group,
      );
      const left = position.x - pill.width / 2 + 12;
      const text = (y, words, className) => {
        svgElement(
          "text",
          { x: y.x, y: y.y, class: className },
          group,
        ).textContent = words;
      };
      text(
        { x: left, y: position.y - 4 },
        shorten(node.label),
        "relay-node-name",
      );
      const [state] = node.kind === "cluster" ? [] : statesOf(node);
      if (state) {
        const mark = svgElement(
          "g",
          {
            class: `relay-mark tone-${state.tone}`,
            transform: `translate(${left + 4.5} ${position.y + 10})`,
          },
          group,
        );
        drawMark(mark, state.tone);
      }
      const words = state
        ? state.text
        : node.kind === "cluster"
          ? `${node.clusterOpen ? "▾" : "▸"} ${clusterText(node)}`
          : "";
      if (words)
        text(
          { x: left + (state ? 15 : 0), y: position.y + 14 },
          shorten(words),
          `relay-node-state${state ? ` tone-${state.tone}` : ""}`,
        );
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
    const part = (className) => {
      const span = make("span", undefined, button);
      span.className = className;
      return span;
    };
    nodeParts.set(id, {
      label: part("relay-node-label"),
      states: part("relay-node-states"),
      facts: part("relay-node-facts"),
    });
    return button;
  };
  const showStates = (parent, states) => {
    const key = JSON.stringify(states);
    if (parent.dataset.key === key) return;
    parent.dataset.key = key;
    parent.replaceChildren();
    for (const { text, tone } of states) {
      const mark = make("span", undefined, parent);
      mark.className = `badge tone-${tone}`;
      make("span", undefined, mark).className = "badge-dot";
      make("span", text, mark);
    }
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
    const dependencies = next.view === "dependencies";
    legend.textContent = dependencies
      ? "from a task to what it needs first"
      : "from sender to recipient";
    openLegend.hidden = dependencies;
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
        showStates(
          parts.states,
          trouble
            ? [
                {
                  text: `${trouble} blocked, paused or stale`,
                  tone: "warning",
                },
              ]
            : [],
        );
        parts.facts.textContent = `${clusterText(node)}, ${node.clusterOpen ? "shown. Choose to fold them." : "folded. Choose to show them."}`;
        button.setAttribute("aria-expanded", String(Boolean(node.clusterOpen)));
        button.removeAttribute("aria-pressed");
      } else {
        showStates(parts.states, statesOf(node));
        parts.facts.textContent = (
          node.kind === "task"
            ? []
            : [node.taskId, node.harness, node.observedModel, node.role]
        )
          .filter(Boolean)
          .join(" · ");
        button.removeAttribute("aria-expanded");
        button.setAttribute(
          "aria-pressed",
          String(selected?.kind === node.kind && selected?.id === node.id),
        );
      }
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
      row.children[1].textContent = `${edge.label}${edge.unanswered ? " · unanswered" : ""}${edge.at ? ` · Recorded: ${formatTime(edge.at)}` : ""}`;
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
