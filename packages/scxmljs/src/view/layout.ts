/**
 * The chart's layout as one model. Every position comes from one layered
 * graph of the whole chart, computed once; routing only draws it.
 *
 *   1. the graph: every leaf box is a node; containers are clusters around
 *      their leaves; a transition is an edge between the boxes it is drawn
 *      between (a container's own transitions leave or enter its border);
 *   2. cycles: each container orders its children (a feedback arc set that
 *      starts from its initial child), so the leaves have one order, the
 *      chart's, and every edge runs with it or against it (a back edge);
 *   3. layers: box layers by longest path in that order, a label layer
 *      between every two; an edge gets a node in every layer it passes: its
 *      label in the layer next to its source (after it, or, for a back edge,
 *      before it), a dummy elsewhere; a container gets a top and a bottom
 *      border node in every layer it spans;
 *   4. order within layers: barycentre sweeps that keep each container's
 *      nodes together, sibling containers in one order in every layer;
 *   5. positions across the layers: Brandes and Köpf, with each node's size
 *      and the gaps around it, so a label has its room before anything is
 *      placed and an edge's nodes line up into one straight line where they
 *      can; a box grows across when its edges need more room than its text;
 *   6. positions along the layers: each layer as wide as its widest node,
 *      each gap as wide as the borders and bends in it;
 *   7. routes: each edge through its nodes, bending only in a gap, in a
 *      channel ordered so its bends cross as few others as they can.
 *
 * Coordinates are canonical (layers along +x) and transposed for `down`.
 * Pure and deterministic.
 */
import { isCompound, type StateNode, type TransitionNode } from "../model.ts";

/** Which way layers run: left to right (`right`) or top to bottom (`down`). */
export type Direction = "right" | "down";

/** A point in the layout's coordinate space (px, origin top-left). */
export interface Point {
  /** horizontal position */
  x: number;
  /** vertical position */
  y: number;
}

/** A size in px. */
export interface Size {
  /** width */
  w: number;
  /** height */
  h: number;
}

/** A rectangle: top-left corner and size. */
export interface Rect extends Point, Size {}

/** Gaps the layout keeps, in px (see `LayoutOptions.spacing`). */
export interface Spacing {
  /** Between boxes of one layer, and between parallel regions. */
  node: number;
  /** Minimum gap between layers (grows to fit labels and bend channels). */
  layer: number;
  /** Inside containers, around their content. */
  padding: number;
  /** Between parallel edge segments (bend channels, back-edge lanes, ports). */
  edge: number;
  /** Space kept around labels. */
  label: number;
}

/** Input to `layoutChart`: how big things are, and which way to lay them out. */
export interface LayoutOptions {
  /** Layers run left→right ("right", default) or top→bottom ("down"). */
  direction?: Direction;
  /**
   * The size a state needs for its own content. Leaves (and collapsed
   * containers): the whole box. Expanded containers: their header (name and
   * anything listed with it); the layout adds room for the children.
   */
  measure: (state: StateNode, collapsed: boolean) => Size;
  /** Size of a transition's label (real orientation). */
  labelSize: (transition: TransitionNode) => Size;
  /** Containers drawn as a single box. */
  collapsed?: ReadonlySet<StateNode>;
  /**
   * Transitions not to route: the element lists them in their source's box instead
   * (see `portalTransitions`). They take no part in the layout.
   */
  portals?: ReadonlySet<TransitionNode>;
  /** Override some of the default gaps. */
  spacing?: Partial<Spacing>;
  /**
   * Width to stay within where the layout has a choice (px): with `direction: "down"`,
   * parallel regions that would sit side by side wrap into fewer columns, down to one.
   */
  maxWidth?: number;
}

/** How a box is drawn: `region` is a child of a `<parallel>`, `collapsed` a folded container. */
export type BoxKind = "root" | "atomic" | "compound" | "parallel" | "region" | "final" | "history" | "collapsed";

/** One state's box. */
export interface BoxLayout {
  /** the state */
  node: StateNode;
  /** how to draw it */
  kind: BoxKind;
  /** where, in the layout's coordinate space */
  rect: Rect;
  /** Height of the header band at the top of a container (0 for leaves). */
  header: number;
  /** Nesting depth (the root is 0). */
  depth: number;
}

/**
 * How an edge is routed: between layers (`forward`), against the layer order
 * (`back`), a state to itself (`self`), or out of / into its own container.
 */
export type EdgeKind = "forward" | "back" | "self" | "to-ancestor" | "to-descendant";

/** One routed edge: a transition to one of its targets. */
export interface EdgeLayout {
  /** the transition */
  transition: TransitionNode;
  /** The transition's actual target (one EdgeLayout per target). */
  target: StateNode;
  /** The boxes the edge is drawn between (a collapsed ancestor stands in for hidden states). */
  from: StateNode;
  /** The box the arrow points at (the target, or a collapsed ancestor standing in for it). */
  to: StateNode;
  /** How it's routed. */
  kind: EdgeKind;
  /** Orthogonal polyline, arrow at the last point. */
  points: Point[];
  /** Where the label sits (centre = middle of the rect), if the transition has one. */
  label?: Rect;
}

/** The dot-and-arrow marking a container's initial state. */
export interface InitialMarker {
  /** the container whose initial state this marks */
  container: StateNode;
  /** The dot's centre. */
  at: Point;
  /** The arrow from the dot to the initial state's box. */
  points: Point[];
  /** the initial state */
  target: StateNode;
}

/** The result of `layoutChart`: everything needed to draw the chart. */
export interface ChartLayout {
  /** total width, px */
  width: number;
  /** total height, px */
  height: number;
  /** the direction actually used */
  direction: Direction;
  /** Every drawn box, parents before children (draw in this order). */
  boxes: BoxLayout[];
  /** Every drawn edge. */
  edges: EdgeLayout[];
  /** One marker per expanded container with an initial state. */
  initials: InitialMarker[];
  /** Transitions not drawn: targetless ones, and ones hidden inside a collapsed box — per box. */
  inside: Map<StateNode, TransitionNode[]>;
}

const SPACING: Spacing = { node: 18, layer: 44, padding: 14, edge: 10, label: 6 };
const INITIAL_DOT = 10;
/** how far an edge's end keeps from its box's corners */
const INSET = 4;
/** the cost of a pixel of the drawing's extent across the layers, and of a box's growth past its text */
const EXTENT = 1;
const GROW = 4;
/** the pull between the tops of two boxes an edge joins: a chain of states keeps level */
const LEVEL = 1;

type NodeKind = "box" | "label" | "dummy" | "top" | "bottom";

/** One node of the layered graph. */
interface GNode {
  id: number;
  kind: NodeKind;
  /** box: its state; top, bottom: the container whose border it is */
  state?: StateNode;
  /** label, dummy: the edge it carries */
  edge?: GEdge;
  /** the expanded container it is drawn in */
  cluster: StateNode;
  layer: number;
  /** index in its layer */
  pos: number;
  /** size along the layers, and across */
  along: number;
  cross: number;
  /** centre across the layers */
  y: number;
}

/** Where an edge ends: a box, or a container's border (`inner`: from inside it). */
interface End {
  state: StateNode;
  inner: boolean;
}

/** One drawn edge: a transition to one of its targets, as a chain of nodes through the layers. */
interface GEdge {
  transition: TransitionNode;
  target: StateNode;
  from: StateNode;
  to: StateNode;
  kind: EdgeKind;
  /** drawn against the layer order: `tail` is `to`, `head` is `from` */
  reversed: boolean;
  /** the end in the earlier layer, and the one in the later */
  tail: End;
  head: End;
  chain: GNode[];
  label?: GNode;
  /** a self loop: no chain; its label node sits after its box */
  loop?: GNode;
}

const within = (s: StateNode, ancestor: StateNode) => {
  for (let n: StateNode | null = s; n; n = n.parent) if (n === ancestor) return true;
  return false;
};
const childOf = (c: StateNode, s: StateNode): StateNode | undefined => {
  let n: StateNode | null = s;
  while (n && n.parent !== c) n = n.parent;
  return n ?? undefined;
};
const tp = (p: Point, down: boolean): Point => (down ? { x: p.y, y: p.x } : p);
const tr = (r: Rect, down: boolean): Rect => (down ? { x: r.y, y: r.x, w: r.h, h: r.w } : r);

/**
 * Lay out a chart: every expanded container's children as nested boxes, every
 * transition as an orthogonal route with its label on it. Pure and
 * deterministic: the same chart and options always give the same layout.
 */
export function layoutChart(root: StateNode, opts: LayoutOptions): ChartLayout {
  // running down, a drawing wider than `maxWidth` wraps its parallel regions into fewer columns, down to one
  if (opts.direction !== "down" || opts.maxWidth === undefined) return layoutWith(root, opts);
  const full = layoutWith(root, opts);
  if (full.width <= opts.maxWidth) return full;
  const regions = (s: StateNode): number => Math.max(s.kind === "parallel" ? s.children.length : 0, ...[...s.children].map(regions));
  for (let k = regions(root) - 1; k >= 1; k--) {
    const l = layoutWith(root, opts, k);
    if (l.width <= opts.maxWidth || k === 1) return l;
  }
  return full;
}

/** The layout, a parallel's regions in rows of at most `columns` (running down: across the page). */
function layoutWith(root: StateNode, opts: LayoutOptions, columns = Number.POSITIVE_INFINITY): ChartLayout {
  const down = opts.direction === "down";
  const sp: Spacing = { ...SPACING, ...opts.spacing };
  const collapsed = opts.collapsed ?? new Set<StateNode>();
  const portals = opts.portals ?? new Set<TransitionNode>();

  // ── the boxes ──
  const drawn = (s: StateNode): StateNode => {
    let top = s;
    for (let n = s.parent; n; n = n.parent) if (collapsed.has(n)) top = n;
    return top;
  };
  const kidsOf = (c: StateNode): StateNode[] => (c.kind === "parallel" ? c.children : [...c.children, ...c.history]);
  const isLeaf = (s: StateNode) =>
    s.kind !== "scxml" && (collapsed.has(s) || !(s.kind === "parallel" || isCompound(s)) || kidsOf(s).length === 0);
  const leaves: StateNode[] = [];
  const containers: StateNode[] = [];
  const depthOf = new Map<StateNode, number>();
  const walk = (s: StateNode, depth: number) => {
    depthOf.set(s, depth);
    if (isLeaf(s)) {
      leaves.push(s);
      return;
    }
    containers.push(s);
    for (const k of kidsOf(s)) walk(k, depth + 1);
  };
  walk(root, 0);
  const canon = (s: Size): { along: number; cross: number } => (down ? { along: s.h, cross: s.w } : { along: s.w, cross: s.h });
  /** a container's header: across the layers running right, along them running down */
  const head = new Map(containers.map((c) => [c, c.kind === "scxml" ? 0 : opts.measure(c, false).h]));
  const headAcross = (c: StateNode) => (down ? 0 : head.get(c)!);
  const headAlong = (c: StateNode) => (down ? head.get(c)! : 0);
  const labelCanon = (t: TransitionNode) => canon(opts.labelSize(t));
  const hasLabel = (t: TransitionNode) => {
    const l = opts.labelSize(t);
    return l.w > 0 && l.h > 0;
  };

  // ── 1. the edges ──
  const inside = new Map<StateNode, TransitionNode[]>();
  const addInside = (s: StateNode, t: TransitionNode) => {
    const list = inside.get(s) ?? inside.set(s, []).get(s)!;
    if (!list.includes(t)) list.push(t);
  };
  const edges: GEdge[] = [];
  const transitions: TransitionNode[] = [];
  const collect = (s: StateNode) => {
    for (const t of s.transitions) if (!portals.has(t)) transitions.push(t);
    for (const k of [...s.children, ...s.history]) collect(k);
  };
  collect(root);
  /** the lowest expanded container holding both */
  const lca = (a: StateNode, b: StateNode) => {
    let c = a.parent!;
    while (!within(b, c)) c = c.parent!;
    return c;
  };
  for (const t of transitions) {
    const from = drawn(t.source);
    if (!t.targets.length) {
      addInside(from, t);
      continue;
    }
    for (const target of t.targets) {
      const to = drawn(target);
      const base = { transition: t, target, from, to, reversed: false, chain: [] as GNode[] };
      if (from === to) {
        if (t.source === target && !collapsed.has(from))
          edges.push({ ...base, kind: "self", tail: { state: from, inner: false }, head: { state: from, inner: false } });
        else addInside(from, t);
      } else if (within(from, to))
        edges.push({ ...base, kind: "to-ancestor", tail: { state: from, inner: false }, head: { state: to, inner: true } });
      else if (within(to, from))
        edges.push({ ...base, kind: "to-descendant", tail: { state: from, inner: true }, head: { state: to, inner: false } });
      else edges.push({ ...base, kind: "forward", tail: { state: from, inner: false }, head: { state: to, inner: false } });
    }
  }

  // ── 2. the chart's order: each container orders its children ──
  const rank = new Map<StateNode, number>();
  for (const c of containers) {
    const kids = kidsOf(c);
    const lifted: { from: StateNode; to: StateNode; weight: number }[] = [];
    for (const e of edges) {
      if (e.kind !== "forward" || lca(e.from, e.to) !== c) continue;
      lifted.push({ from: childOf(c, e.from)!, to: childOf(c, e.to)!, weight: 1 });
    }
    const initial = new Set(
      c.kind === "parallel" ? [] : (c.initial?.targets.map((t) => childOf(c, drawn(t))).filter((k): k is StateNode => !!k) ?? []),
    );
    for (const [k, i] of feedbackArcOrder(kids, lifted, initial)) rank.set(k, i);
  }
  /** a state's place in the chart's order: its ranks from the root down */
  const path = (s: StateNode): number[] => {
    const out: number[] = [];
    for (let n: StateNode = s; n.parent; n = n.parent) out.unshift(rank.get(n) ?? 0);
    return out;
  };
  const before = (a: StateNode, b: StateNode) => {
    const pa = path(a);
    const pb = path(b);
    for (let i = 0; i < Math.min(pa.length, pb.length); i++) if (pa[i] !== pb[i]) return pa[i]! < pb[i]!;
    return pa.length < pb.length;
  };
  const order = [...leaves].sort((a, b) => (before(a, b) ? -1 : before(b, a) ? 1 : 0));
  const index = new Map(order.map((s, i) => [s, i]));
  const leavesMemo = new Map<StateNode, StateNode[]>();
  const leavesOf = (s: StateNode): StateNode[] => {
    let out = leavesMemo.get(s);
    if (!out) {
      out = isLeaf(s) ? [s] : leaves.filter((l) => within(l, s));
      leavesMemo.set(s, out);
    }
    return out;
  };
  for (const e of edges) {
    if (e.kind !== "forward" || !before(e.to, e.from)) continue;
    e.reversed = true;
    e.kind = "back";
    [e.tail, e.head] = [e.head, e.tail];
  }
  // ── 3. layers ──
  // box layers by longest path in the chart's order
  const succ = new Map<StateNode, Set<StateNode>>(leaves.map((l) => [l, new Set()]));
  const pred = new Map<StateNode, Set<StateNode>>(leaves.map((l) => [l, new Set()]));
  for (const e of edges) {
    if (e.kind !== "forward" && e.kind !== "back") continue;
    for (const a of leavesOf(e.tail.state))
      for (const b of leavesOf(e.head.state)) {
        succ.get(a)!.add(b);
        pred.get(b)!.add(a);
      }
  }
  // wrapped regions: each row of them after the row before
  const regionRows = new Map<StateNode, StateNode[][]>();
  for (const c of containers) {
    if (c.kind !== "parallel") continue;
    const regs = kidsOf(c).sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
    const rows: StateNode[][] = [];
    for (let i = 0; i < regs.length; i += Number.isFinite(columns) ? columns : regs.length)
      rows.push(regs.slice(i, i + (Number.isFinite(columns) ? columns : regs.length)));
    regionRows.set(c, rows);
    for (let r = 0; r + 1 < rows.length; r++)
      for (const a of rows[r]!.flatMap(leavesOf))
        for (const b of rows[r + 1]!.flatMap(leavesOf)) {
          succ.get(a)!.add(b);
          pred.get(b)!.add(a);
        }
  }
  const rankOf = new Map<StateNode, number>();
  for (const s of order) rankOf.set(s, Math.max(0, ...[...pred.get(s)!].map((p) => rankOf.get(p)! + 1)));
  // a leaf with nothing coming in waits until just before where it goes
  for (const s of [...order].reverse()) {
    const out = [...succ.get(s)!];
    if (pred.get(s)!.size || !out.length) continue;
    rankOf.set(s, Math.max(rankOf.get(s)!, Math.min(...out.map((b) => rankOf.get(b)!)) - 1));
  }
  // one with no edges at all sits where its container starts
  for (const s of order) {
    if (pred.get(s)!.size || succ.get(s)!.size) continue;
    const mates = leaves.filter((l) => l !== s && l.parent === s.parent && (pred.get(l)!.size || succ.get(l)!.size));
    rankOf.set(s, mates.length ? Math.min(...mates.map((l) => rankOf.get(l)!)) : 0);
  }
  const layerOfLeaf = (s: StateNode) => 2 * rankOf.get(s)!;
  /** the box layers a container spans (a parallel's regions span all of it) */
  const span = new Map<StateNode, { min: number; max: number }>();
  const spanOf = (c: StateNode): { min: number; max: number } => {
    const known = span.get(c);
    if (known) return known;
    const ls = leavesOf(c).map(layerOfLeaf);
    const s = { min: Math.min(...ls), max: Math.max(...ls) };
    span.set(c, s);
    return s;
  };
  for (const c of containers) spanOf(c);
  // a parallel's regions span its row of them (all of it, unwrapped), parents before children
  for (const c of containers) {
    const rows = regionRows.get(c);
    if (!rows) continue;
    for (const row of rows) {
      const ss = row.filter((k) => span.has(k)).map((k) => span.get(k)!);
      const own = row.filter((k) => !span.has(k)).map((k) => layerOfLeaf(k));
      const all = rows.length === 1 ? [span.get(c)!] : [...ss, ...own.map((l) => ({ min: l, max: l }))];
      const rs = { min: Math.min(...all.map((x) => x.min)), max: Math.max(...all.map((x) => x.max)) };
      for (const k of row) if (span.has(k)) span.set(k, { ...rs });
    }
  }
  const covers = (c: StateNode, l: number) => {
    const s = span.get(c)!;
    return s.min <= l && l <= s.max;
  };
  /** the layer an edge's end is in: a box's, or a container's first or last (one past it, from inside) */
  const endLayer = (end: End, atHead: boolean) => {
    if (isLeaf(end.state)) return layerOfLeaf(end.state);
    const s = span.get(end.state)!;
    if (end.inner) return atHead ? s.max + 1 : s.min - 1;
    return atHead ? s.min : s.max;
  };

  // nodes
  let ids = 0;
  const node = (
    kind: NodeKind,
    cluster: StateNode,
    layer: number,
    size: { along: number; cross: number },
    extra: Partial<GNode> = {},
  ): GNode => ({
    id: ids++,
    kind,
    cluster,
    layer,
    pos: 0,
    along: size.along,
    cross: size.cross,
    y: 0,
    ...extra,
  });
  const boxNode = new Map<StateNode, GNode>();
  for (const s of leaves) boxNode.set(s, node("box", s.parent!, layerOfLeaf(s), canon(opts.measure(s, collapsed.has(s))), { state: s }));
  const all: GNode[] = [...boxNode.values()];
  /** the containers an edge passes through on one side, deepest first, below their common container */
  const sideOf = (end: End, top: StateNode): StateNode[] => {
    const out: StateNode[] = [];
    for (let n: StateNode | null = end.inner ? end.state : end.state.parent; n && n !== top; n = n.parent) out.push(n);
    return out;
  };
  for (const e of edges) {
    if (e.kind === "self") {
      const box = e.from;
      const l = isLeaf(box) ? layerOfLeaf(box) : span.get(box)!.max;
      const c = (isLeaf(box) ? box.parent! : box.parent!) as StateNode;
      const lbl = hasLabel(e.transition) ? labelCanon(e.transition) : { along: 0, cross: 0 };
      e.loop = node("label", deepestCovering(c, l + 1), l + 1, lbl, { edge: e });
      if (hasLabel(e.transition)) e.label = e.loop;
      all.push(e.loop);
      continue;
    }
    const t0 = endLayer(e.tail, false);
    const t1 = endLayer(e.head, true);
    const top = e.kind === "to-ancestor" ? e.to : e.kind === "to-descendant" ? e.from : lca(e.from, e.to);
    const tailSide = sideOf(e.tail, top);
    const headSide = sideOf(e.head, top);
    const labelAt = !hasLabel(e.transition) ? -1 : e.reversed ? t1 - 1 : t0 + 1;
    for (let l = t0 + 1; l < t1; l++) {
      const cluster = tailSide.find((c) => covers(c, l)) ?? headSide.find((c) => covers(c, l)) ?? top;
      const n =
        l === labelAt
          ? node("label", cluster, l, labelCanon(e.transition), { edge: e })
          : node("dummy", cluster, l, { along: 0, cross: 0 }, { edge: e });
      if (l === labelAt) e.label = n;
      e.chain.push(n);
      all.push(n);
    }
  }
  /** the deepest container at or below `c`'s ancestors that spans layer `l` */
  function deepestCovering(c: StateNode, l: number): StateNode {
    for (let n: StateNode = c; n.parent; n = n.parent) if (covers(n, l)) return n;
    return root;
  }
  // a final many others lead into (a shared error final): its edges are a trunk
  const sources = new Map<StateNode, Set<StateNode>>();
  for (const e of edges)
    if (e.kind === "forward" || e.kind === "back") (sources.get(e.to) ?? sources.set(e.to, new Set()).get(e.to)!).add(e.from);
  const trunkTarget = (st: StateNode) => st.kind === "final" && (sources.get(st)?.size ?? 0) >= 3;
  // the edges into such a final share their lines where they run side by side: in each layer, the dummies
  // of the edges into it (the same way round, in the same container) are one node, so a
  // dozen refusals into a shared final are one trunk past their labels, not a dozen lines
  {
    const groups = new Map<string, GEdge[]>();
    for (const e of edges) {
      if (e.kind !== "forward" && e.kind !== "back") continue;
      const key = `${e.to.id}|${e.reversed}`;
      (groups.get(key) ?? groups.set(key, []).get(key)!).push(e);
    }
    const merged = new Set<GNode>();
    for (const group of groups.values()) {
      if (group.length < 2 || !trunkTarget(group[0]!.to)) continue;
      const shared = new Map<string, GNode>();
      for (const e of group)
        e.chain = e.chain.map((n) => {
          if (n.kind !== "dummy") return n;
          const key = `${n.layer}|${n.cluster.id}`;
          const keep = shared.get(key);
          if (!keep) {
            shared.set(key, n);
            return n;
          }
          merged.add(n);
          return keep;
        });
    }
    if (merged.size) all.splice(0, all.length, ...all.filter((n) => !merged.has(n)));
  }
  const lastLayer = Math.max(0, ...all.map((n) => n.layer));
  const nLayers = lastLayer + 1;

  // links between neighbouring layers, for the order and the alignment
  const ups = new Map<GNode, GNode[]>(all.map((n) => [n, []]));
  const downs = new Map<GNode, GNode[]>(all.map((n) => [n, []]));
  const link = (a: GNode, b: GNode) => {
    if (downs.get(a)!.includes(b)) return;
    downs.get(a)!.push(b);
    ups.get(b)!.push(a);
  };
  /** a container end's stand-in for the order: where its nodes are */
  const containerEnds = new Map<GNode, StateNode[]>();
  const endNode = (end: End) => (isLeaf(end.state) && !end.inner ? boxNode.get(end.state) : undefined);
  for (const e of edges) {
    if (e.loop) {
      link(boxNode.get(e.from) ?? e.loop, e.loop);
      continue;
    }
    const nodes = [endNode(e.tail), ...e.chain, endNode(e.head)];
    for (let i = 0; i + 1 < nodes.length; i++) if (nodes[i] && nodes[i + 1]) link(nodes[i]!, nodes[i + 1]!);
    if (!endNode(e.tail) && e.chain[0])
      (containerEnds.get(e.chain[0]) ?? containerEnds.set(e.chain[0], []).get(e.chain[0])!).push(e.tail.state);
    const last = e.chain.at(-1);
    if (!endNode(e.head) && last) (containerEnds.get(last) ?? containerEnds.set(last, []).get(last)!).push(e.head.state);
  }
  // ── 4. order within layers ──
  const borderNode = new Map<StateNode, { top: GNode[]; bottom: GNode[] }>();
  const border = (c: StateNode, l: number, kind: "top" | "bottom") => {
    let list = borderNode.get(c);
    if (!list) {
      list = { top: [], bottom: [] };
      borderNode.set(c, list);
    }
    let n = list[kind][l];
    if (!n) list[kind][l] = n = node(kind, c.parent!, l, { along: 0, cross: 0 }, { state: c });
    return n;
  };
  const childContainers = new Map<StateNode, StateNode[]>(containers.map((c) => [c, kidsOf(c).filter((k) => span.has(k))]));
  const layers: GNode[][] = Array.from({ length: nLayers }, () => []);
  for (const n of all) layers[n.layer]!.push(n);
  const docKey = new Map<GNode, number>();
  for (const n of all) {
    const s = n.state ?? n.edge?.from;
    docKey.set(n, s ? (index.get(s) ?? index.get(leavesOf(s)[0]!) ?? 0) + (n.kind === "box" ? 0 : 0.5) : 0);
  }
  /** a container's place in every layer: where its nodes are, on average */
  let clusterKey = new Map<StateNode, number>();
  const p = (n: GNode) => (n.pos + 0.5) / layers[n.layer]!.length;
  const computeClusterKeys = () => {
    const sum = new Map<StateNode, { s: number; n: number }>();
    for (const n of all)
      for (let c: StateNode | null = n.cluster; c; c = c.parent) {
        const v = sum.get(c) ?? sum.set(c, { s: 0, n: 0 }).get(c)!;
        v.s += p(n);
        v.n++;
      }
    clusterKey = new Map([...sum].map(([c, v]) => [c, v.s / v.n]));
  };
  // a state many others lead into (a shared error final) and the lines into it go after the rest of
  // their container, in every layer: the main path runs on undisturbed, the trunk beside it
  const aside = (n: GNode) => (n.kind === "box" ? trunkTarget(n.state!) : !!n.edge && !n.edge.loop && trunkTarget(n.edge.to));
  const arrange = (l: number, key: (n: GNode) => number): GNode[] => {
    const build = (c: StateNode, members: GNode[]): GNode[] => {
      const groups = new Map<StateNode, GNode[]>();
      const items: { key: number; tie: number; nodes: () => GNode[] }[] = [];
      for (const n of members) {
        if (n.cluster === c) items.push({ key: key(n) + (aside(n) ? 1 : 0), tie: docKey.get(n)!, nodes: () => [n] });
        else {
          const k = childOf(c, n.cluster)!;
          (groups.get(k) ?? groups.set(k, []).get(k)!).push(n);
        }
      }
      for (const k of childContainers.get(c) ?? []) if (covers(k, l) && !groups.has(k)) groups.set(k, []);
      for (const [k, ms] of groups)
        items.push({
          key: clusterKey.get(k) ?? 0.5,
          tie: index.get(leavesOf(k)[0]!) ?? 0,
          nodes: () => [border(k, l, "top"), ...build(k, ms), border(k, l, "bottom")],
        });
      items.sort((a, b) => a.key - b.key || a.tie - b.tie);
      return items.flatMap((i) => i.nodes());
    };
    return build(
      root,
      layers[l]!.filter((n) => n.kind !== "top" && n.kind !== "bottom"),
    );
  };
  const setLayer = (l: number, nodes: GNode[]) => {
    layers[l] = nodes;
    nodes.forEach((n, i) => {
      n.pos = i;
    });
  };
  for (let l = 0; l < nLayers; l++)
    setLayer(
      l,
      arrange(l, (n) => docKey.get(n)!),
    );

  /** crossings between neighbouring layers: inversions among each pair's links, counted with a Fenwick tree */
  const crossings = () => {
    let total = 0;
    for (let l = 0; l + 1 < nLayers; l++) {
      const pairs: number[] = [];
      for (const a of layers[l]!) for (const b of downs.get(a) ?? []) pairs.push(a.pos * 65536 + b.pos);
      pairs.sort((x, y) => x - y);
      const size = layers[l + 1]!.length + 1;
      const tree = new Int32Array(size + 1);
      let seen = 0;
      for (const key of pairs) {
        const b = (key % 65536) + 1;
        // how many earlier links end after this one
        let le = 0;
        for (let i = b; i > 0; i -= i & -i) le += tree[i]!;
        total += seen - le;
        for (let i = b; i <= size; i += i & -i) tree[i]!++;
        seen++;
      }
    }
    return total;
  };

  const endKey = (n: GNode): number[] => (containerEnds.get(n) ?? []).map((c) => clusterKey.get(c) ?? 0.5);
  computeClusterKeys();
  let best = layers.map((l) => [...l]);
  let bestCross = crossings();
  for (let it = 0, stale = 0; it < 12 && bestCross > 0 && stale < 3; it++) {
    computeClusterKeys();
    const forward = it % 2 === 0;
    for (let k = 1; k < nLayers; k++) {
      const l = forward ? k : nLayers - 1 - k;
      const near = forward ? ups : downs;
      setLayer(
        l,
        arrange(l, (n) => {
          const ps = [...near.get(n)!.map(p), ...endKey(n)];
          return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : p(n);
        }),
      );
    }
    const c = crossings();
    if (c < bestCross) {
      bestCross = c;
      best = layers.map((l) => [...l]);
      stale = 0;
    } else stale++;
  }
  for (let l = 0; l < nLayers; l++) setLayer(l, best[l]!);
  // ── 5. positions across the layers ──
  const insideOf = (n: GNode, c: StateNode) =>
    n.kind === "top" || n.kind === "bottom" ? n.state !== c && within(n.state!, c) : within(n.cluster, c);
  /** the least distance between the centres of `a` and of `b` just below it in a layer */
  const sep = (a: GNode, b: GNode): number => {
    let gap = 0;
    let inner = false;
    if (a.kind === "top" && (insideOf(b, a.state!) || (b.kind === "bottom" && b.state === a.state))) {
      gap += sp.padding + headAcross(a.state!);
      inner = true;
    }
    if (b.kind === "bottom" && (insideOf(a, b.state!) || (a.kind === "top" && a.state === b.state))) {
      gap += sp.padding;
      inner = true;
    }
    if (!inner) {
      const kinds = [a.kind, b.kind];
      // (running down two labels are two lines: an edge's gap apart, their pills in rows)
      gap = kinds.includes("dummy") || (down && kinds.includes("label")) ? sp.edge : kinds.includes("label") ? sp.label : sp.node;
    }
    // running down a label is wide across the layers: it may lie over a neighbour's line (crossing
    // it), not over a border; labels keep off each other in rows (below)
    const half = (n: GNode, o: GNode) =>
      down && n.kind === "label" && n.edge?.loop !== n && o.kind !== "top" && o.kind !== "bottom" ? 0 : n.cross / 2;
    return half(a, b) + half(b, a) + gap;
  };
  /** how far an edge's end keeps from a box's corners: off a final's rounded ends */
  /** how far an edge's end keeps from a box's corners (a final's rounded ends: see the curve, below) */
  const insetOf = (_s: StateNode, _cross: number) => INSET;
  const isInner = (n: GNode) => n.kind !== "box";
  /** a border node's neighbour on the same border, one layer back */
  const borderUp = (n: GNode, dir: 1 | -1) => {
    if (n.kind !== "top" && n.kind !== "bottom") return undefined;
    const l = n.layer - dir;
    if (l < 0 || l >= nLayers || !covers(n.state!, l)) return undefined;
    return border(n.state!, l, n.kind);
  };
  const brandesKoepf = (): { y: Map<GNode, number>; rootOf: Map<GNode, GNode> } => {
    const results: { y: Map<GNode, number>; dir: 1 | -1; rootOf: Map<GNode, GNode> }[] = [];
    // the solve below refines these: one placement (top down, top first) is start enough
    for (const vdir of [1] as const)
      for (const hdir of [1] as const) {
        const ls = vdir > 0 ? layers : [...layers].reverse();
        const hpos = (n: GNode) => (hdir > 0 ? n.pos : layers[n.layer]!.length - 1 - n.pos);
        const upper = (n: GNode) => (vdir > 0 ? ups : downs).get(n) ?? [];
        // type 1 conflicts: an edge that would cross an inner segment gives way
        const marked = new Set<string>();
        for (let i = 1; i < ls.length; i++) {
          const segs: { u: GNode; v: GNode; inner: boolean }[] = [];
          for (const v of ls[i]!) for (const u of upper(v)) segs.push({ u, v, inner: isInner(u) && isInner(v) });
          for (const s of segs) {
            if (s.inner) continue;
            for (const t of segs)
              if (t.inner && (hpos(s.u) - hpos(t.u)) * (hpos(s.v) - hpos(t.v)) < 0) {
                marked.add(`${s.u.id}|${s.v.id}`);
                break;
              }
          }
        }
        const rootOf = new Map<GNode, GNode>();
        const align = new Map<GNode, GNode>();
        for (const n of layers.flat()) {
          rootOf.set(n, n);
          align.set(n, n);
        }
        for (let i = 1; i < ls.length; i++) {
          const layer = [...ls[i]!].sort((a, b) => hpos(a) - hpos(b));
          // a border keeps its line: it aligns with the same border one layer back, and nothing crosses it
          const forced = layer.map((v) => borderUp(v, vdir));
          const bound: number[] = [];
          let next = Number.POSITIVE_INFINITY;
          for (let k = layer.length - 1; k >= 0; k--) {
            bound[k] = next;
            if (forced[k]) next = hpos(forced[k]!);
          }
          let r = Number.NEGATIVE_INFINITY;
          for (let k = 0; k < layer.length; k++) {
            const v = layer[k]!;
            const f = forced[k];
            if (f) {
              align.set(f, v);
              rootOf.set(v, rootOf.get(f)!);
              align.set(v, rootOf.get(v)!);
              r = hpos(f);
              continue;
            }
            const us = [...upper(v)].sort((a, b) => hpos(a) - hpos(b));
            if (!us.length) continue;
            const d = us.length;
            for (const m of [...new Set([Math.floor((d - 1) / 2), Math.ceil((d - 1) / 2)])]) {
              if (align.get(v) !== v) break;
              const u = us[m]!;
              if (marked.has(`${u.id}|${v.id}`) || marked.has(`${v.id}|${u.id}`)) continue;
              if (!(r < hpos(u) && hpos(u) < bound[k]!)) continue;
              align.set(u, v);
              rootOf.set(v, rootOf.get(u)!);
              align.set(v, rootOf.get(v)!);
              r = hpos(u);
            }
          }
        }
        // compaction: each block as high as the blocks above it in its layers allow
        const preds = new Map<GNode, { from: GNode; w: number }[]>();
        for (const layer of layers) {
          const sorted = [...layer].sort((a, b) => hpos(a) - hpos(b));
          for (let k = 0; k + 1 < sorted.length; k++) {
            const a = sorted[k]!;
            const b = sorted[k + 1]!;
            const w = hdir > 0 ? sep(a, b) : sep(b, a);
            const rb = rootOf.get(b)!;
            (preds.get(rb) ?? preds.set(rb, []).get(rb)!).push({ from: rootOf.get(a)!, w });
          }
        }
        const x = new Map<GNode, number>();
        const place = (b: GNode): number => {
          const known = x.get(b);
          if (known !== undefined) return known;
          x.set(b, 0);
          let v = 0;
          for (const q of preds.get(b) ?? []) v = Math.max(v, place(q.from) + q.w);
          x.set(b, v);
          return v;
        };
        const y = new Map<GNode, number>();
        for (const n of layers.flat()) y.set(n, hdir * place(rootOf.get(n)!));
        results.push({ y, dir: hdir, rootOf });
      }
    return results[0]!;
  };
  /**
   * Every position across the layers at once (as dot does): each link between neighbouring layers
   * costs its weight times how far its ends are apart (32 along an edge's line), every node keeps its
   * gap to the next in its layer, and each container's top border is one variable, its bottom another,
   * so its sides are straight. A box has a top and a bottom of its own, at least its text apart, each
   * pixel more costing a little (a final's more, so its arrows share a point instead); its ports sit
   * between them, off its corners, an edge's spacing apart in the order of where they go (arrows
   * coming in may share one), each pulled level with its edge's line. So whether a box grows or an
   * edge bends is one decision with all the others. Solved by network simplex, from Brandes and Köpf.
   */
  /** where network simplex put each box's port for each neighbour (`${box id}|${neighbour id}`) */
  const portY = new Map<string, number>();
  const textCross = new Map([...boxNode.values()].map((b) => [b, b.cross]));
  const optimise = () => {
    const nodes = layers.flat();
    // a node's variables: its top and bottom (the same one, with offsets, for all but a box)
    const topVar = new Map<GNode, number>();
    const bottomVar = new Map<GNode, number>();
    const borderVar = new Map<string, number>();
    let n = 1; // 0: a root below everything, so the graph is connected
    for (const v of nodes) {
      if (v.kind === "top" || v.kind === "bottom") {
        const key = `${v.state!.id}|${v.kind}`;
        let i = borderVar.get(key);
        if (i === undefined) {
          i = n++;
          borderVar.set(key, i);
        }
        topVar.set(v, i);
        bottomVar.set(v, i);
      } else if (v.kind === "box") {
        topVar.set(v, n++);
        bottomVar.set(v, n++);
      } else {
        const i = n++;
        topVar.set(v, i);
        bottomVar.set(v, i);
      }
    }
    const isBox = (v: GNode) => v.kind === "box";
    const ev: number[] = [];
    const ew: number[] = [];
    const len: number[] = [];
    const wt: number[] = [];
    const seen = new Map<string, number>();
    const constrain = (a: number, b: number, l: number, w = 0) => {
      if (a === b) return;
      const key = `${a}|${b}`;
      const k = seen.get(key);
      if (k !== undefined) {
        len[k] = Math.max(len[k]!, l);
        wt[k] = Math.max(wt[k]!, w);
        return;
      }
      seen.set(key, ev.length);
      ev.push(a);
      ew.push(b);
      len.push(l);
      wt.push(w);
    };
    // neighbours in a layer: the one below starts its gap past the one above's bottom (a box's sizes
    // are its variables', so its half of the gap is taken out)
    for (const layer of layers)
      for (let k = 0; k + 1 < layer.length; k++) {
        const a = layer[k]!;
        const b = layer[k + 1]!;
        const gap = sep(a, b) - (isBox(a) ? a.cross / 2 : 0) - (isBox(b) ? b.cross / 2 : 0);
        constrain(bottomVar.get(a)!, topVar.get(b)!, Math.ceil(gap));
      }
    const capVars: [number, number, number, number][] = []; // the cap's variable, top, bottom, cap
    /** how tall a box's edges need it, on its fuller side, their lines stacked tightly */
    const tightStack = (b: GNode) => {
      let most = 0;
      for (const side of [ups.get(b)!, downs.get(b)!]) {
        if (side.length < 2) continue;
        const sorted = [...side].sort((x, y) => x.pos - y.pos);
        let need = 2 * INSET;
        for (let k = 0; k + 1 < sorted.length; k++)
          need +=
            sep(sorted[k]!, sorted[k + 1]!) -
            (sorted[k]!.kind === "box" ? sorted[k]!.cross / 2 : 0) -
            (sorted[k + 1]!.kind === "box" ? sorted[k + 1]!.cross / 2 : 0);
        most = Math.max(most, need);
      }
      return Math.ceil(most);
    };
    // a box grows past its text at a price; a final keeps its size (its arrows share a point instead)
    for (const b of boxNode.values()) {
      const text = Math.ceil(textCross.get(b)!);
      constrain(topVar.get(b)!, bottomVar.get(b)!, text, b.state!.kind === "final" ? 1000 : GROW);
      // past the height its edges need stacked tightly, a pixel costs ten times more: a box does not
      // stretch to reach edges that went round something (those bend instead)
      // (a box with a self loop is not capped: the loop's label sits among its edges)
      const looped = edges.some((e) => e.loop && e.from === b.state);
      if (b.state!.kind !== "final" && !looped) {
        const cap = Math.max(text, tightStack(b));
        const u = n++;
        capVars.push([u, topVar.get(b)!, bottomVar.get(b)!, cap]);
        constrain(u, topVar.get(b)!, -cap);
        constrain(u, bottomVar.get(b)!, 0, GROW * 10);
      }
    }
    const portVar = new Map<string, number>();
    const pull: [number, number, number][] = []; // a, b, weight
    // a node more than one edge runs through: a trunk's
    const through = new Map<GNode, number>();
    for (const e of edges) for (const c of e.chain) through.set(c, (through.get(c) ?? 0) + 1);
    const shared = (v: GNode) => (through.get(v) ?? 0) > 1;
    const portLinked = new Set<string>();
    const portRuns: { top: number; ports: number[]; gaps: number[] }[] = [];
    for (const b of boxNode.values()) {
      const top = topVar.get(b)!;
      const bottom = bottomVar.get(b)!;
      for (const side of [ups.get(b)!, downs.get(b)!]) {
        const sorted = [...side].sort((x, y) => x.pos - y.pos);
        if (!sorted.length) continue;
        let prev = -1;
        let prevArrow = false;
        // arrows that share a side pull lightly: they may share a point, and all but one bend
        const arrows = sorted.filter((v) => !!v.edge && !v.edge.loop && v.edge.to === b.state).length;
        const run = { top, ports: [] as number[], gaps: [] as number[] };
        portRuns.push(run);
        for (const v of sorted) {
          const pv = n++;
          portVar.set(`${b.id}|${v.id}`, pv);
          portLinked.add(`${b.id}|${v.id}`);
          constrain(top, pv, INSET);
          constrain(pv, bottom, INSET);
          // a line follows the box it leaves before the one it reaches (a tie leaves it level with neither)
          const arrow = !!v.edge && !v.edge.loop && v.edge.to === b.state;
          pull.push([pv, topVar.get(v)!, arrow ? (arrows > 1 ? 2 : 8) : 10]);
          // arrows coming in may share a point (a trunk); an edge leaving keeps its own
          const gap = arrow && prevArrow ? 0 : sp.edge;
          if (prev >= 0) constrain(prev, pv, gap);
          run.ports.push(pv);
          run.gaps.push(prev >= 0 ? gap : 0);
          prev = pv;
          prevArrow = arrow;
        }
      }
    }
    for (const u of nodes)
      for (const v of downs.get(u) ?? []) {
        if (portLinked.has(`${u.id}|${v.id}`) || portLinked.has(`${v.id}|${u.id}`)) continue;
        // a line joining a trunk bends anyway, all but one: it pulls as lightly as an arrow's end
        pull.push([topVar.get(u)!, topVar.get(v)!, shared(u) !== shared(v) ? 1 : 32]);
      }
    // two boxes an edge joins keep level, a little: a chain of states reads as a row, not a staircase
    // (a shared final is no part of the row)
    for (const e of edges) {
      const a = boxNode.get(e.from);
      const b = boxNode.get(e.to);
      if (a && b && a !== b && !e.loop && !trunkTarget(e.to)) pull.push([topVar.get(a)!, topVar.get(b)!, LEVEL]);
    }
    // the drawing's extent across the layers costs a little too, so nothing spreads for nothing
    const extent = n++;
    for (const v of nodes) constrain(bottomVar.get(v)!, extent, isBox(v) ? 0 : Math.ceil(v.cross / 2));
    const auxStart = n;
    // every variable nothing else holds from above hangs from the root
    const held = new Uint8Array(auxStart);
    for (let k = 0; k < ev.length; k++) held[ew[k]!] = 1;
    for (let v = 1; v < auxStart; v++) if (!held[v]) constrain(0, v, 0);
    const constraints = ev.length;
    if (EXTENT > 0) {
      ev.push(0);
      ew.push(extent);
      len.push(0);
      wt.push(EXTENT);
    }
    for (const [a, b, w] of pull) {
      if (a === b) continue;
      const x = n++;
      for (const t of [a, b]) {
        ev.push(x);
        ew.push(t);
        len.push(0);
        wt.push(w);
      }
      ev.push(0);
      ew.push(x);
      len.push(-1e6);
      wt.push(0);
    }
    // a feasible start: Brandes and Köpf's positions, pushed apart where rounding the gaps up needs it
    const rank = new Float64Array(n);
    for (const v of nodes) {
      rank[topVar.get(v)!] = Math.round(v.y - (isBox(v) ? v.cross / 2 : 0));
      if (isBox(v)) rank[bottomVar.get(v)!] = rank[topVar.get(v)!]! + Math.ceil(v.cross);
    }
    for (const run of portRuns) {
      let y = rank[run.top]! + INSET;
      run.ports.forEach((pv, i) => {
        y += run.gaps[i]!;
        rank[pv] = y;
      });
    }
    rank[0] = Math.min(0, ...nodes.map((v) => rank[topVar.get(v)!]!)) - 1e5;
    for (const [u] of capVars) rank[u] = rank[0]!;
    const succ: number[][] = Array.from({ length: auxStart }, () => []);
    const indeg = new Int32Array(auxStart);
    for (let k = 0; k < constraints; k++) {
      succ[ev[k]!]!.push(k);
      indeg[ew[k]!]!++;
    }
    const queue: number[] = [];
    for (let v = 0; v < auxStart; v++) if (indeg[v] === 0) queue.push(v);
    let done = 0;
    while (queue.length) {
      const a = queue.pop()!;
      done++;
      for (const k of succ[a]!) {
        const b = ew[k]!;
        rank[b] = Math.max(rank[b]!, rank[a]! + len[k]!);
        if (--indeg[b]! === 0) queue.push(b);
      }
    }
    if (done < auxStart) return false;
    for (const [u, t, b, cap] of capVars) rank[u] = Math.min(rank[t]! + cap, rank[b]!);
    for (let x = auxStart; x < n; x++) rank[x] = Number.POSITIVE_INFINITY;
    for (let k = constraints; k < ev.length; k++) if (ev[k]! >= auxStart) rank[ev[k]!] = Math.min(rank[ev[k]!]!, rank[ew[k]!]!);
    if (!networkSimplex(n, { ev, ew, len, wt }, rank)) return false;
    for (const v of nodes) {
      if (isBox(v)) {
        const t = rank[topVar.get(v)!]!;
        const b = rank[bottomVar.get(v)!]!;
        v.cross = b - t;
        v.y = (t + b) / 2;
      } else v.y = rank[topVar.get(v)!]!;
    }
    for (const [key, pv] of portVar) portY.set(key, rank[pv]!);
    return true;
  };
  {
    const { y } = brandesKoepf();
    for (const n of layers.flat()) n.y = y.get(n)!;
    // positions by network simplex; Brandes and Köpf's stand when it cannot run (they are valid)
    optimise();
  }
  // an edge's line that steps by less than 12px (a kink): the run on one side of the step moves level
  // with the other, when each of its nodes keeps its gaps in its layer, and a box at its end still
  // reaches it with the port an edge's spacing from the others on that side
  const STEP = 12;
  const slide = (run: GNode[], d: number, end?: { box: GNode; near: GNode }) => {
    for (const u of run) {
      const layer = layers[u.layer]!;
      const prev = layer[u.pos - 1];
      const next = layer[u.pos + 1];
      const y = u.y + d;
      if (prev && !run.includes(prev) && y < prev.y + sep(prev, u) - 0.01) return false;
      if (next && !run.includes(next) && y > next.y - sep(u, next) + 0.01) return false;
    }
    if (end) {
      const key = `${end.box.id}|${end.near.id}`;
      const at = portY.get(key);
      if (at === undefined) return false;
      const y = end.near.y + d;
      const reach = end.box.cross / 2 - insetOf(end.box.state!, end.box.cross);
      if (Math.abs(y - end.box.y) > reach + 0.01) return false;
      for (const [k, v] of portY) {
        if (k === key || !k.startsWith(`${end.box.id}|`) || Math.abs(v - at) < 0.01) continue;
        const other = layers.flat().find((n) => `${end.box.id}|${n.id}` === k);
        if (!other || other.layer !== end.near.layer) continue;
        if (Math.abs(v - y) < sp.edge - 0.01) return false;
      }
      portY.set(key, y);
    }
    for (const u of run) u.y += d;
    return true;
  };
  for (const e of edges) {
    const c = e.chain;
    for (let i = 0; i + 1 < c.length; i++) {
      const d = c[i + 1]!.y - c[i]!.y;
      if (Math.abs(d) < 0.5 || Math.abs(d) >= STEP) continue;
      let a = i;
      while (a > 0 && Math.abs(c[a - 1]!.y - c[i]!.y) < 0.5) a--;
      let b = i + 1;
      while (b + 1 < c.length && Math.abs(c[b + 1]!.y - c[i + 1]!.y) < 0.5) b++;
      const before = c.slice(a, i + 1);
      const after = c.slice(i + 1, b + 1);
      const tailBox = boxNode.get(e.tail.state);
      const headBox = boxNode.get(e.head.state);
      const endOf = (_run: GNode[], atTail: boolean) =>
        atTail
          ? a === 0 && tailBox && !e.tail.inner
            ? { box: tailBox, near: c[0]! }
            : undefined
          : b === c.length - 1 && headBox && !e.head.inner
            ? { box: headBox, near: c.at(-1)! }
            : undefined;
      // a run that ends at a container's border stays (its port is not solved here)
      const free = (run: GNode[], atTail: boolean) => (atTail ? a > 0 || !!tailBox : b < c.length - 1 || !!headBox) && run.length > 0;
      const tries: [GNode[], number, boolean][] =
        before.length <= after.length
          ? [
              [before, d, true],
              [after, -d, false],
            ]
          : [
              [after, -d, false],
              [before, d, true],
            ];
      for (const [run, dd, atTail] of tries) if (free(run, atTail) && slide(run, dd, endOf(run, atTail))) break;
    }
    // a port a few pixels off its line: the line's straight run moves onto the port, or the port onto the line
    for (const atTail of [true, false]) {
      if (!c.length) continue;
      const end = atTail ? e.tail : e.head;
      const box = !end.inner ? boxNode.get(end.state) : undefined;
      if (!box) continue;
      const near = atTail ? c[0]! : c.at(-1)!;
      const key = `${box.id}|${near.id}`;
      const at = portY.get(key);
      if (at === undefined) continue;
      const d = at - near.y;
      if (Math.abs(d) < 0.5 || Math.abs(d) >= STEP) continue;
      const run: GNode[] = [];
      if (atTail) for (let k = 0; k < c.length && Math.abs(c[k]!.y - near.y) < 0.5; k++) run.push(c[k]!);
      else for (let k = c.length - 1; k >= 0 && Math.abs(c[k]!.y - near.y) < 0.5; k--) run.push(c[k]!);
      // the whole line moving would only move the step to the other end
      const whole = run.length === c.length;
      const other = atTail ? e.head : e.tail;
      const otherBox = !other.inner ? boxNode.get(other.state) : undefined;
      const otherKey = otherBox ? `${otherBox.id}|${(atTail ? c.at(-1) : c[0])!.id}` : undefined;
      const otherLevel = otherKey !== undefined && Math.abs((portY.get(otherKey) ?? Number.NaN) - near.y) < 0.5;
      if (!(whole && otherLevel) && slide(run, d, whole && otherKey ? { box: otherBox!, near: (atTail ? c.at(-1) : c[0])! } : undefined))
        continue;
      slide([], 0, { box, near });
    }
  }
  const minY = Math.min(...layers.flat().map((n) => n.y - n.cross / 2));
  for (const n of layers.flat()) n.y -= minY;
  for (const [k, v] of portY) portY.set(k, v - minY);
  // ── 6. positions along the layers ──
  // running down, a label layer's labels take rows, each label in the first row where it touches no other
  const labelRow = new Map<GNode, number>();
  const rowsOf = layers.map((layer) => {
    if (!down) return 1;
    const rows: number[] = [];
    for (const n of [...layer].filter((m) => m.kind === "label" && m.along > 0).sort((a, b) => a.y - b.y)) {
      let r = rows.findIndex((end) => end + sp.label <= n.y - n.cross / 2);
      if (r < 0) r = rows.push(Number.NEGATIVE_INFINITY) - 1;
      rows[r] = n.y + n.cross / 2;
      labelRow.set(n, r);
    }
    return Math.max(1, rows.length);
  });
  const labelAlong = (l: number) => Math.max(0, ...layers[l]!.filter((n) => n.kind === "label").map((n) => n.along));
  const layerW = layers.map((layer, l) =>
    Math.max(
      0,
      ...layer.map((n) => (n.kind === "box" ? n.along : n.kind === "label" && n.along > 0 ? n.along + 2 * sp.label : 0)),
      rowsOf[l]! > 1 ? rowsOf[l]! * (labelAlong(l) + sp.label) + sp.label : 0,
      // a self loop's label sits past the loop
      ...layer.filter((n) => n.edge?.loop === n).map((n) => (n.along > 0 ? n.along + 2 * sp.label : 0) + 0 * l),
    ),
  );
  // how much each container needs at its start and its end, nested ones included
  const dotRoom = sp.edge * 1.6 + INITIAL_DOT;
  const initialTargets = new Map<StateNode, StateNode[]>();
  for (const c of containers) {
    if (c.kind === "parallel" || !c.initial) continue;
    const ts = c.initial.targets.map((t) => drawn(t)).filter((t) => within(t, c) && t !== c);
    initialTargets.set(c, ts);
  }
  const firstLayer = (s: StateNode) => (isLeaf(s) ? layerOfLeaf(s) : span.get(s)!.min);
  const startExtra = new Array(nLayers).fill(0) as number[];
  const startCost = (c: StateNode) => {
    if (c.kind === "scxml") return (initialTargets.get(c) ?? []).some((t) => firstLayer(t) === span.get(c)!.min) ? dotRoom : 0;
    const dot = (initialTargets.get(c) ?? []).some((t) => firstLayer(t) === span.get(c)!.min) ? dotRoom : 0;
    return sp.padding + headAlong(c) + dot;
  };
  for (const ts of initialTargets.values())
    for (const t of ts) {
      const l = firstLayer(t);
      const c = t.parent!;
      if (l !== span.get(c)!.min) startExtra[l] = Math.max(startExtra[l]!, dotRoom);
    }
  const startChain = new Map<StateNode, number>();
  const endChain = new Map<StateNode, number>();
  for (const c of [...containers].reverse()) {
    const s = span.get(c)!;
    const kids = childContainers.get(c)!;
    startChain.set(c, startCost(c) + Math.max(0, ...kids.filter((k) => span.get(k)!.min === s.min).map((k) => startChain.get(k)!)));
    endChain.set(
      c,
      (c.kind === "scxml" ? 0 : sp.padding) + Math.max(0, ...kids.filter((k) => span.get(k)!.max === s.max).map((k) => endChain.get(k)!)),
    );
  }
  const startNeed = new Array(nLayers + 1).fill(0) as number[];
  const endNeed = new Array(nLayers + 1).fill(0) as number[];
  for (const c of containers) {
    const s = span.get(c)!;
    if (!c.parent || span.get(c.parent)!.min !== s.min || c.parent.kind === "scxml")
      startNeed[s.min] = Math.max(startNeed[s.min]!, startChain.get(c)!);
    if (!c.parent || span.get(c.parent)!.max !== s.max || c.parent.kind === "scxml")
      endNeed[s.max] = Math.max(endNeed[s.max]!, endChain.get(c)!);
  }
  // the root's own: its children that start at its start already count it
  startNeed[span.get(root)!.min] = Math.max(startNeed[span.get(root)!.min]!, startChain.get(root)!);
  endNeed[span.get(root)!.max] = Math.max(endNeed[span.get(root)!.max]!, endChain.get(root)!);
  for (let l = 0; l < nLayers; l++) startNeed[l] = Math.max(startNeed[l]!, startExtra[l]!);

  // the bends in each gap (gap l is between layers l and l + 1), and their order
  type Bend = { edge: GEdge; y0: number; y1: number };
  const bends: Bend[][] = Array.from({ length: nLayers }, () => []);
  /** where an edge's ends sit across: clamped onto its box's (or container's) side */
  const rangeOf = (end: End): [number, number] => {
    const n = boxNode.get(end.state);
    if (n && !end.inner) {
      const i = insetOf(end.state, n.cross);
      return [n.y - n.cross / 2 + i, n.y + n.cross / 2 - i];
    }
    const top = border(end.state, end.inner ? span.get(end.state)!.min : span.get(end.state)!.min, "top").y;
    const bottom = border(end.state, span.get(end.state)!.min, "bottom").y;
    return [top + headAcross(end.state) + INSET, bottom - INSET];
  };
  const clamp = (v: number, [lo, hi]: [number, number]) => Math.max(lo, Math.min(hi, v));
  const edgeIds = new Map(edges.map((e, i) => [e, i]));
  const edgeIdOf = (e: GEdge) => edgeIds.get(e)!;
  // ports: the ends on each side of a box (or of a container's border), placed together, in the
  // order of where they go. Each as level with its line as the side allows; when they don't all
  // fit, the ones leaving spread evenly and the arrows coming in that would touch share a point.
  type Port = { edge: GEdge; atHead: boolean; arrow: boolean; want: number; y: number; solved?: number };
  const sides = new Map<string, { range: [number, number]; ports: Port[] }>();
  const portOf = new Map<string, Port>();
  for (const e of edges) {
    if (e.loop) continue;
    const mid = (r: [number, number]) => (r[0] + r[1]) / 2;
    const tailWant = e.chain[0]?.y ?? mid(rangeOf(e.head));
    const headWant = e.chain.at(-1)?.y ?? tailWant;
    for (const [end, atHead, want] of [
      [e.tail, false, tailWant],
      [e.head, true, headWant],
    ] as const) {
      const key = `${end.state.id}|${end.inner}|${atHead}`;
      const side = sides.get(key) ?? sides.set(key, { range: rangeOf(end), ports: [] }).get(key)!;
      const box = !end.inner ? boxNode.get(end.state) : undefined;
      const near = atHead ? e.chain.at(-1) : e.chain[0];
      const solved = box && near ? portY.get(`${box.id}|${near.id}`) : undefined;
      const port: Port = { edge: e, atHead, arrow: atHead !== e.reversed, want, y: want, solved };
      side.ports.push(port);
      portOf.set(`${edgeIdOf(e)}|${atHead}`, port);
    }
  }
  for (const { range, ports } of sides.values()) {
    if (ports.every((q) => q.solved !== undefined)) {
      // the solve values total distance, not being level: a port a few pixels off its line snaps onto
      // it when the box reaches it and the side's other ports stay an edge's spacing away (a shared
      // port takes the one line it reaches)
      const [lo, hi] = range;
      const shared = new Map<number, Port[]>();
      for (const q of ports) (shared.get(q.solved!) ?? shared.set(q.solved!, []).get(q.solved!)!).push(q);
      for (const [y, group] of shared) {
        const reachable = group.map((q) => q.want).filter((w) => w >= lo - 0.01 && w <= hi + 0.01);
        const level = group.length > 1 && reachable.length ? reachable.reduce((a, b) => (Math.abs(b - y) < Math.abs(a - y) ? b : a)) : y;
        for (const q of group) q.y = level;
      }
      // arrows closer than an edge's spacing merge, at the point of one level with its line
      const arrows = ports.filter((q) => q.arrow).sort((a, b) => a.y - b.y);
      for (let i = 0; i < arrows.length; ) {
        let j = i + 1;
        while (j < arrows.length && arrows[j]!.y - arrows[j - 1]!.y < sp.edge - 0.01) j++;
        if (j - i > 1) {
          const group = arrows.slice(i, j);
          const level = group.find((q) => Math.abs(q.want - q.y) < 0.5) ?? group[Math.floor(group.length / 2)]!;
          for (const q of group) q.y = level.y;
        }
        i = j;
      }
      const sorted = [...ports].sort((a, b) => a.y - b.y);
      for (let i = 0; i < sorted.length; i++) {
        const q = sorted[i]!;
        const w = q.want;
        if (Math.abs(w - q.y) < 0.5 || Math.abs(w - q.y) >= 12 || w < lo - 0.01 || w > hi + 0.01) continue;
        if (shared.get(q.solved!)!.length > 1) continue;
        const clear = sorted.every((o) => o === q || o.y === q.y || Math.abs(o.y - w) >= sp.edge - 0.01);
        if (clear) q.y = w;
      }
      continue;
    }
    ports.sort((a, b) => a.want - b.want);
    const [lo, hi] = range;
    const all = row(
      ports.map((q) => q.want),
      ports.map((_, i) => (i ? sp.edge : 0)),
      lo,
      hi,
    );
    if (all) {
      ports.forEach((q, i) => {
        q.y = all[i]!;
      });
      continue;
    }
    // more than its side holds (a crowded container border): spread evenly
    const ys = centred(
      ports.map(() => Math.min(sp.edge, (hi - lo) / ports.length)),
      lo,
      hi - lo,
    );
    ports.forEach((q, i) => {
      q.y = ys[i]!;
    });
  }
  /** an edge's stations across the layers: its tail end, its chain's nodes, its head end */
  const stations = new Map<GEdge, { layer: number; y: number; node?: GNode }[]>();
  /** how many edges run through each node (more than one: a shared trunk) */
  const users = new Map<GNode, number>();
  for (const e of edges) for (const n of e.chain) users.set(n, (users.get(n) ?? 0) + 1);
  for (const e of edges) {
    if (e.loop) continue;
    const t0 = endLayer(e.tail, false);
    const t1 = endLayer(e.head, true);
    const st = [
      { layer: t0, y: portOf.get(`${edgeIdOf(e)}|false`)!.y },
      ...e.chain.map((n) => ({ layer: n.layer, y: n.y, node: n })),
      { layer: t1, y: portOf.get(`${edgeIdOf(e)}|true`)!.y },
    ];
    stations.set(e, st);
    for (let i = 0; i + 1 < st.length; i++)
      if (Math.abs(st[i]!.y - st[i + 1]!.y) > 0.5) bends[st[i]!.layer]!.push({ edge: e, y0: st[i]!.y, y1: st[i + 1]!.y });
  }
  const channel = new Map<string, number>();
  const channels = bends.map((list, l) => {
    // b left of a when that crosses less: a's run in meets b's bend, or b's run out meets a's
    const within1 = (v: number, b: Bend) => v > Math.min(b.y0, b.y1) + 0.5 && v < Math.max(b.y0, b.y1) - 0.5;
    const cost = (a: Bend, b: Bend) => Number(within1(a.y1, b)) + Number(within1(b.y0, a));
    const rest = [...list];
    const out: Bend[] = [];
    while (rest.length) {
      // the one that most wants to be left of the rest
      let pick = 0;
      let bestScore = Number.POSITIVE_INFINITY;
      rest.forEach((a, i) => {
        const score = rest.reduce((s, b) => (b === a ? s : s + cost(a, b) - cost(b, a)), 0);
        if (score < bestScore) {
          bestScore = score;
          pick = i;
        }
      });
      out.push(rest.splice(pick, 1)[0]!);
    }
    // bends into one shared arrow point are one trunk: one channel
    const trunk = (b: Bend) => {
      const st = stations.get(b.edge)!;
      const next = st.find((x) => x.layer === l + 1);
      if (next?.node && (users.get(next.node) ?? 0) > 1) return `node ${next.node.id}`;
      const last = st.at(-1)!;
      return b.edge.reversed || Math.abs(b.y1 - last.y) > 0.5 || last.layer !== l + 1 ? undefined : `${b.edge.head.state.id}|${b.y1}`;
    };
    const slots = new Map<string, number>();
    let n = 0;
    for (const b of out) {
      const k = trunk(b);
      const shared = k === undefined ? undefined : slots.get(k);
      const i = shared ?? n++;
      if (k !== undefined && shared === undefined) slots.set(k, i);
      channel.set(`${l}|${edgeIdOf(b.edge)}`, i);
    }
    return n;
  });
  const gapW = layers.map((_, l) => {
    if (l === nLayers - 1) return 0;
    const labelNext = layerW[l + 1]! > 0 && layers[l + 1]!.some((n) => n.kind === "label");
    const labelHere = layerW[l]! > 0 && layers[l]!.some((n) => n.kind === "label");
    const min = labelNext || labelHere ? sp.edge : sp.layer / 2;
    return endNeed[l]! + Math.max(min, (channels[l]! + 1) * sp.edge) + startNeed[l + 1]!;
  });
  const layerX: number[] = [];
  let x = startNeed[0]!;
  for (let l = 0; l < nLayers; l++) {
    layerX.push(x);
    x += layerW[l]! + gapW[l]!;
  }
  const canonW = x + endNeed[nLayers - 1]!;
  const channelX = (l: number, e: GEdge) => {
    const i = channel.get(`${l}|${edgeIdOf(e)}`) ?? 0;
    const start = layerX[l]! + layerW[l]! + endNeed[l]!;
    const room = gapW[l]! - endNeed[l]! - startNeed[l + 1]!;
    return start + ((i + 1) * room) / (channels[l]! + 1);
  };

  // ── the boxes, in canonical coordinates ──
  const canonRect = new Map<StateNode, Rect>();
  // everything that starts in a layer starts at one line, past the starts of only its own containers
  // that begin there (running down: a box beside a container starts level with the container's top)
  const startOf = (st: StateNode, l: number) => {
    let x = layerX[l]! - startNeed[l]!;
    for (let a = st.parent; a; a = a.parent) if (span.get(a)?.min === l) x += startCost(a);
    return x;
  };
  for (const [s, n] of boxNode) canonRect.set(s, { x: startOf(s, n.layer), y: n.y - n.cross / 2, w: n.along, h: n.cross });
  for (const c of [...containers].reverse()) {
    const s = span.get(c)!;
    if (c.kind === "scxml") continue;
    const tops = [];
    const bottoms = [];
    for (let l = s.min; l <= s.max; l++) {
      tops.push(border(c, l, "top").y);
      bottoms.push(border(c, l, "bottom").y);
    }
    const left = startOf(c, s.min);
    const right = layerX[s.max]! + layerW[s.max]! + endChain.get(c)!;
    canonRect.set(c, { x: left, y: Math.min(...tops), w: right - left, h: Math.max(...bottoms) - Math.min(...tops) });
  }
  const canonH = Math.max(0, ...layers.flat().map((n) => n.y + n.cross / 2));
  canonRect.set(root, { x: 0, y: 0, w: canonW, h: canonH });

  // ── 7. routes ──
  const out: EdgeLayout[] = [];
  const endX = (end: End, atHead: boolean) => {
    const r = canonRect.get(end.state)!;
    if (end.inner) return atHead ? r.x + r.w : r.x;
    return atHead ? r.x : r.x + r.w;
  };
  const labelRect = (e: GEdge): Rect | undefined => {
    const n = e.label;
    if (!n || n.along <= 0) return undefined;
    const l = n.layer;
    const row = labelRow.get(n) ?? 0;
    const x0 = down
      ? layerX[l]! + sp.label + row * (labelAlong(l) + sp.label)
      : e.reversed
        ? layerX[l]! + layerW[l]! - sp.label - n.along
        : layerX[l]! + sp.label;
    return { x: x0, y: n.y - n.cross / 2, w: n.along, h: n.cross };
  };
  for (const e of edges) {
    let pts: Point[];
    let label = labelRect(e);
    if (e.loop) {
      const b = canonRect.get(e.from)!;
      const n = e.loop;
      const half = Math.max(sp.edge / 2, Math.min(n.cross / 2, b.h / 2 - INSET - 1));
      const yc = clamp(n.y, [b.y + INSET + half, b.y + b.h - INSET - half]);
      const xl = layerX[n.layer]!;
      pts = [
        { x: b.x + b.w, y: yc - half },
        { x: xl, y: yc - half },
        { x: xl, y: yc + half },
        { x: b.x + b.w, y: yc + half },
      ];
      if (label) label = { ...label, x: xl + sp.label + (labelRow.get(n) ?? 0) * (labelAlong(n.layer) + sp.label), y: n.y - n.cross / 2 };
    } else {
      const st = stations.get(e)!;
      pts = [{ x: endX(e.tail, false), y: st[0]!.y }];
      for (let i = 0; i + 1 < st.length; i++) {
        const a = st[i]!;
        const b = st[i + 1]!;
        if (Math.abs(a.y - b.y) > 0.5) {
          const cx = channelX(a.layer, e);
          pts.push({ x: cx, y: a.y }, { x: cx, y: b.y });
        }
      }
      pts.push({ x: endX(e.head, true), y: st.at(-1)!.y });
      // a final's end is a half circle: an end off its middle meets the curve further in
      const curve = (end: End, p: Point, dir: 1 | -1) => {
        if (end.inner || end.state.kind !== "final" || collapsed.has(end.state)) return;
        const r = canonRect.get(end.state)!;
        // the corners' radius is half the smaller side; past the side's flat middle the end meets the
        // curve further in
        const R = Math.min(r.h, r.w) / 2;
        const e = Math.min(R, Math.max(0, Math.abs(p.y - (r.y + r.h / 2)) - (r.h / 2 - R)));
        p.x += dir * (R - Math.sqrt(R * R - e * e));
      };
      curve(e.tail, pts[0]!, -1);
      curve(e.head, pts.at(-1)!, 1);
      if (e.reversed) pts.reverse();
    }
    out.push({
      transition: e.transition,
      target: e.target,
      from: e.from,
      to: e.to,
      kind: e.kind,
      points: simplify(pts).map((q) => tp(q, down)),
      label: label && tr(label, down),
    });
  }
  // a transition with several targets is labelled once
  const labelled = new Set<TransitionNode>();
  for (const e of out) {
    if (!e.label) continue;
    if (labelled.has(e.transition)) e.label = undefined;
    else labelled.add(e.transition);
  }
  // initial markers
  const initials: InitialMarker[] = [];
  for (const [c, ts] of initialTargets)
    for (const to of ts) {
      const T = canonRect.get(to)!;
      const ty = T.y + Math.min(T.h / 2, 16);
      const dot = { x: T.x - sp.edge * 1.6 - INITIAL_DOT / 2, y: ty };
      initials.push({
        container: c,
        at: tp(dot, down),
        points: [
          { x: dot.x + INITIAL_DOT / 2, y: ty },
          { x: T.x, y: ty },
        ].map((q) => tp(q, down)),
        target: to,
      });
    }

  // boxes, parents before children
  const boxes: BoxLayout[] = [];
  const place = (c: StateNode, depth: number) => {
    const kind: BoxKind =
      c.kind === "scxml"
        ? "root"
        : collapsed.has(c)
          ? "collapsed"
          : c.kind === "parallel"
            ? "parallel"
            : c.kind === "final"
              ? "final"
              : c.kind === "history"
                ? "history"
                : c.parent?.kind === "parallel"
                  ? "region"
                  : isCompound(c)
                    ? "compound"
                    : "atomic";
    boxes.push({ node: c, kind, rect: tr(canonRect.get(c)!, down), header: isLeaf(c) ? 0 : head.get(c)!, depth });
    if (!isLeaf(c)) for (const k of kidsOf(c)) place(k, depth + 1);
  };
  place(root, 0);
  void depthOf;

  // the drawing: a margin all round
  const all2 = [
    ...boxes.filter((b) => b.kind !== "root").map((b) => b.rect),
    ...out.flatMap((e) => [...e.points.map((q) => ({ ...q, w: 0, h: 0 })), ...(e.label ? [e.label] : [])]),
  ];
  for (const m of initials) all2.push({ x: m.at.x - INITIAL_DOT / 2, y: m.at.y - INITIAL_DOT / 2, w: INITIAL_DOT, h: INITIAL_DOT });
  const minX = Math.min(0, ...all2.map((r) => r.x));
  const minYY = Math.min(0, ...all2.map((r) => r.y));
  const dx = sp.padding - minX;
  const dy = sp.padding - minYY;
  const move = (q: Point) => {
    q.x += dx;
    q.y += dy;
  };
  for (const b of boxes) if (b.kind !== "root") move(b.rect);
  for (const e of out) {
    e.points.forEach(move);
    if (e.label) move(e.label);
  }
  for (const m of initials) {
    move(m.at);
    m.points.forEach(move);
  }
  const width = Math.max(...all2.map((r) => r.x + r.w)) + dx + sp.padding;
  const height = Math.max(...all2.map((r) => r.y + r.h)) + dy + sp.padding;
  boxes[0]!.rect = { x: 0, y: 0, w: width, h: height };
  return { width, height, direction: down ? "down" : "right", boxes, edges: out, initials, inside };
}

/**
 * Network simplex (Gansner, Koutsofios, North and Vo, "A technique for drawing directed graphs",
 * 1993): ranks for `n` nodes that minimise the sum over edges of weight × (rank of head − rank of
 * tail), each edge at least its `len` long. `rank` comes in feasible and leaves optimal.
 */
function networkSimplex(n: number, g: { ev: number[]; ew: number[]; len: number[]; wt: number[] }, rank: Float64Array): boolean {
  const { ev, ew, len, wt } = g;
  const m = ev.length;
  // incidence lists, compact
  const incStart = new Int32Array(n + 1);
  for (let k = 0; k < m; k++) {
    incStart[ev[k]! + 1]!++;
    incStart[ew[k]! + 1]!++;
  }
  for (let v = 0; v < n; v++) incStart[v + 1]! += incStart[v]!;
  const inc = new Int32Array(2 * m);
  {
    const fill = incStart.slice(0, n);
    for (let k = 0; k < m; k++) {
      inc[fill[ev[k]!]!++] = k;
      inc[fill[ew[k]!]!++] = k;
    }
  }
  const slack = (k: number) => rank[ew[k]!]! - rank[ev[k]!]! - len[k]!;
  const EPS = 1e-6;
  // a tight spanning tree
  const inTree = new Uint8Array(n);
  const treeEdge = new Uint8Array(m);
  const members = new Int32Array(n);
  let count = 1;
  members[0] = 0;
  inTree[0] = 1;
  let scanned = 0;
  const grow = (from: number) => {
    for (let i = from; i < count; i++) {
      const v = members[i]!;
      for (let j = incStart[v]!; j < incStart[v + 1]!; j++) {
        const k = inc[j]!;
        const w = ev[k] === v ? ew[k]! : ev[k]!;
        if (inTree[w] || Math.abs(slack(k)) > EPS) continue;
        inTree[w] = 1;
        treeEdge[k] = 1;
        members[count++] = w;
      }
    }
  };
  grow(0);
  while (count < n) {
    let best = -1;
    let bestSlack = Number.POSITIVE_INFINITY;
    for (let k = 0; k < m; k++) {
      if (inTree[ev[k]!] === inTree[ew[k]!]) continue;
      const s = slack(k);
      if (s < bestSlack) {
        bestSlack = s;
        best = k;
      }
    }
    if (best < 0) break;
    const delta = inTree[ev[best]!] ? bestSlack : -bestSlack;
    for (let i = 0; i < count; i++) rank[members[i]!] = rank[members[i]!]! + delta;
    scanned = 0;
    grow(scanned);
  }
  if (count < n) return false;
  // the tree: adjacency, a post-order numbering (lim, and low, the least lim below), parents
  const tAdj: number[][] = Array.from({ length: n }, () => []);
  for (let k = 0; k < m; k++)
    if (treeEdge[k]) {
      tAdj[ev[k]!]!.push(k);
      tAdj[ew[k]!]!.push(k);
    }
  const low = new Int32Array(n);
  const lim = new Int32Array(n);
  const par = new Int32Array(n).fill(-1);
  const byLim = new Int32Array(n + 1);
  const cut = new Float64Array(m);
  const stackV = new Int32Array(n);
  const stackI = new Int32Array(n);
  /** number the subtree below `root` (reached through `parEdge`) in post-order from `from` */
  const number = (root: number, parEdge: number, from: number) => {
    let next = from;
    let sp = 0;
    stackV[0] = root;
    stackI[0] = 0;
    par[root] = parEdge;
    low[root] = next;
    while (sp >= 0) {
      const v = stackV[sp]!;
      const i = stackI[sp]!;
      const adj = tAdj[v]!;
      if (i < adj.length) {
        stackI[sp] = i + 1;
        const k = adj[i]!;
        if (k === par[v]) continue;
        const w = ev[k] === v ? ew[k]! : ev[k]!;
        par[w] = k;
        low[w] = next;
        sp++;
        stackV[sp] = w;
        stackI[sp] = 0;
      } else {
        sp--;
        lim[v] = next;
        byLim[next] = v;
        next++;
      }
    }
  };
  number(0, -1, 1);
  const other = (k: number, v: number) => (ev[k] === v ? ew[k]! : ev[k]!);
  // cut values, children first
  for (let l = 1; l <= n; l++) {
    const child = byLim[l]!;
    const e = par[child]!;
    if (e < 0) continue;
    const p = other(e, child);
    const childIsTail = ev[e] === child;
    let c = wt[e]!;
    for (let j = incStart[child]!; j < incStart[child + 1]!; j++) {
      const f = inc[j]!;
      if (f === e) continue;
      const isOut = ev[f] === child;
      const o = isOut ? ew[f]! : ev[f]!;
      if (o === p) continue;
      const toHead = isOut === childIsTail;
      c += toHead ? wt[f]! : -wt[f]!;
      if (treeEdge[f]) c += toHead ? -cut[f]! : cut[f]!;
    }
    cut[e] = c;
  }
  // ranks from the tree, so every tree edge is tight
  for (let l = n; l >= 1; l--) {
    const v = byLim[l]!;
    const e = par[v]!;
    if (e < 0) continue;
    const p = other(e, v);
    rank[v] = ev[e] === v ? rank[p]! - len[e]! : rank[p]! + len[e]!;
  }
  const descends = (v: number, root: number) => low[root]! <= lim[v]! && lim[v]! <= lim[root]!;
  /** from `v` up to the first node above `w`, adjusting the cut values on the way (Graphviz's treeupdate) */
  const climb = (start: number, w: number, value: number, dir: boolean) => {
    let v = start;
    while (!(low[v]! <= lim[w]! && lim[w]! <= lim[v]!)) {
      const e = par[v]!;
      const d = v === ev[e] ? dir : !dir;
      cut[e] = cut[e]! + (d ? value : -value);
      v = lim[ev[e]!]! > lim[ew[e]!]! ? ev[e]! : ew[e]!;
    }
    return v;
  };
  let cursor = 0;
  for (let it = 0; it < 4 * n + 100; it++) {
    let leave = -1;
    for (let j = 0; j < m; j++) {
      const k = (cursor + j) % m;
      if (treeEdge[k] && cut[k]! < -EPS) {
        leave = k;
        break;
      }
    }
    if (leave < 0) break;
    cursor = leave + 1;
    const v = ev[leave]!;
    const w = ew[leave]!;
    const flip = lim[v]! > lim[w]!;
    const below = flip ? w : v;
    let enter = -1;
    let bestSlack = Number.POSITIVE_INFINITY;
    for (let k = 0; k < m; k++) {
      if (treeEdge[k]) continue;
      if (flip === descends(ev[k]!, below) && flip !== descends(ew[k]!, below)) {
        const s = slack(k);
        if (s < bestSlack) {
          bestSlack = s;
          enter = k;
        }
      }
    }
    if (enter < 0) break;
    // the subtree below the leaving edge moves so the entering one is tight
    const delta = slack(enter);
    if (delta !== 0) {
      const shift = flip ? delta : -delta;
      for (let l = low[below]!; l <= lim[below]!; l++) rank[byLim[l]!] = rank[byLim[l]!]! + shift;
    }
    const value = cut[leave]!;
    const top = climb(ev[enter]!, ew[enter]!, value, true);
    climb(ew[enter]!, ev[enter]!, value, false);
    cut[enter] = -value;
    cut[leave] = 0;
    treeEdge[leave] = 0;
    treeEdge[enter] = 1;
    for (const x of [ev[leave]!, ew[leave]!]) {
      const list = tAdj[x]!;
      list.splice(list.indexOf(leave), 1);
    }
    tAdj[ev[enter]!]!.push(enter);
    tAdj[ew[enter]!]!.push(enter);
    number(top, par[top]!, low[top]!);
  }
  return true;
}

/** Spread evenly: rooms side by side, centred in [start, start + span]. */
function centred(rooms: number[], start: number, span: number): number[] {
  let x = start + (span - rooms.reduce((a, b) => a + b, 0)) / 2;
  return rooms.map((w) => {
    x += w;
    return x - w / 2;
  });
}

/**
 * Positions for a row in a fixed order: each as close to its wish as it can be (least squares), at
 * least `seps[i]` after the one before it, all within [lo, hi]; undefined when the row is longer than
 * its bounds. Subtracting the cumulative gaps makes it an isotonic regression (pool adjacent
 * violators); a pooled run puts its nearest member exactly on its wish, the others at their gaps.
 */
function row(wants: number[], seps: number[], lo: number, hi: number): number[] | undefined {
  const off: number[] = [];
  seps.forEach((g, i) => {
    off.push(i ? off[i - 1]! + g : 0);
  });
  const top = hi - (off.at(-1) ?? 0);
  if (top < lo - 0.01) return undefined;
  const blocks: { sum: number; n: number }[] = [];
  for (let i = 0; i < wants.length; i++) {
    blocks.push({ sum: wants[i]! - off[i]!, n: 1 });
    while (blocks.length > 1 && blocks.at(-2)!.sum / blocks.at(-2)!.n > blocks.at(-1)!.sum / blocks.at(-1)!.n) {
      const b = blocks.pop()!;
      blocks.at(-1)!.sum += b.sum;
      blocks.at(-1)!.n += b.n;
    }
  }
  const q = blocks.map((b) => Math.min(top, Math.max(lo, b.sum / b.n)));
  let first = 0;
  blocks.forEach((b, i) => {
    if (b.n > 1) {
      let pin = first;
      for (let k = first; k < first + b.n; k++)
        if (Math.abs(wants[k]! - off[k]! - q[i]!) < Math.abs(wants[pin]! - off[pin]! - q[i]!)) pin = k;
      const at = wants[pin]! - off[pin]!;
      if (at >= lo && at <= top && (i === 0 || at >= q[i - 1]!) && (i + 1 === blocks.length || at <= q[i + 1]!)) q[i] = at;
    }
    first += b.n;
  });
  const out: number[] = [];
  blocks.forEach((b, i) => {
    for (let k = 0; k < b.n; k++) out.push(q[i]! + off[out.length]!);
  });
  return out;
}

/** Drop points that add nothing: repeats, and ones in line with their neighbours. */
function simplify(input: Point[]): Point[] {
  const pts: Point[] = [];
  for (const q of input) {
    const last = pts.at(-1);
    if (last && Math.abs(last.x - q.x) < 0.01 && Math.abs(last.y - q.y) < 0.01) continue;
    pts.push({ ...q });
  }
  for (let i = 1; i + 1 < pts.length; ) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const c = pts[i + 1]!;
    if ((Math.abs(a.x - b.x) < 0.01 && Math.abs(b.x - c.x) < 0.01) || (Math.abs(a.y - b.y) < 0.01 && Math.abs(b.y - c.y) < 0.01))
      pts.splice(i, 1);
    else i++;
  }
  return pts;
}

/** A greedy feedback arc set (Eades, Lin and Smyth): an order of `nodes` that few weighted edges run against, from `preferred`. */
function feedbackArcOrder<N>(nodes: N[], edges: { from: N; to: N; weight: number }[], preferred: Set<N>): Map<N, number> {
  const left: N[] = [];
  const right: N[] = [];
  const remaining = new Set(nodes);
  const inW = (n: N) => edges.reduce((s, e) => s + (e.to === n && e.from !== n && remaining.has(e.from) ? e.weight : 0), 0);
  const outW = (n: N) => edges.reduce((s, e) => s + (e.from === n && e.to !== n && remaining.has(e.to) ? e.weight : 0), 0);
  const pick = (ok: (n: N) => boolean) => {
    const cands = nodes.filter((n) => remaining.has(n) && ok(n));
    return cands.find((n) => preferred.has(n)) ?? cands[0];
  };
  while (remaining.size) {
    let changed = true;
    while (changed) {
      changed = false;
      const sink = nodes.filter((n) => remaining.has(n) && outW(n) === 0 && !(preferred.has(n) && remaining.size > 1)).pop();
      if (sink !== undefined) {
        remaining.delete(sink);
        right.unshift(sink);
        changed = true;
        continue;
      }
      const source = pick((n) => inW(n) === 0);
      if (source !== undefined) {
        remaining.delete(source);
        left.push(source);
        changed = true;
      }
    }
    if (!remaining.size) break;
    const start = nodes.find((n) => remaining.has(n) && preferred.has(n));
    if (start !== undefined) {
      remaining.delete(start);
      left.push(start);
      continue;
    }
    let best: N | undefined;
    let bestDelta = Number.NEGATIVE_INFINITY;
    for (const n of nodes) {
      if (!remaining.has(n)) continue;
      const delta = outW(n) - inW(n);
      if (delta > bestDelta) {
        bestDelta = delta;
        best = n;
      }
    }
    remaining.delete(best!);
    left.push(best!);
  }
  return new Map([...left, ...right].map((n, i) => [n, i]));
}

/** How many container borders a transition crosses from `from` to `to` (their boxes, as drawn). */
function borders(from: StateNode, to: StateNode): number {
  let lca: StateNode | null = from.parent;
  while (lca && !within(to, lca)) lca = lca.parent;
  if (!lca) return 0;
  return from.depth - lca.depth - 1 + (to.depth - lca.depth - 1);
}

/** A transition crossing at least this many container borders is listed, not routed. */
export const PORTAL_BORDERS = 3;

/**
 * Transitions better listed in their source's box ("event → target") than drawn as edges:
 * a container's transitions into its own descendants ("from anywhere in here"), and
 * transitions that cross `PORTAL_BORDERS` or more container borders on their way. Both
 * would otherwise run long lines across the chart. Pass the result to `layoutChart` as
 * `portals`. Deterministic; depends on which containers are `collapsed`.
 */
export function portalTransitions(root: StateNode, collapsed: ReadonlySet<StateNode> = new Set()): Set<TransitionNode> {
  const drawn = (s: StateNode): StateNode => {
    let top = s;
    for (let n = s.parent; n; n = n.parent) if (collapsed.has(n)) top = n;
    return top;
  };
  const out = new Set<TransitionNode>();
  const walk = (s: StateNode) => {
    for (const t of s.transitions) {
      if (!t.targets.length) continue;
      const from = drawn(t.source);
      const far = t.targets.every((target) => {
        const to = drawn(target);
        if (to === from) return false;
        if (within(to, from)) return true; // from anywhere inside `from`
        if (within(from, to)) return false; // out to an ancestor: a short hop through its border
        return borders(from, to) >= PORTAL_BORDERS;
      });
      if (far) out.add(t);
    }
    for (const k of [...s.children, ...s.history]) walk(k);
  };
  walk(root);
  return out;
}

/**
 * Which containers to fold so that at most `maxBoxes` boxes are drawn: the
 * largest containers first (each folds into one box), never the root, and
 * never a container that holds one of the `keep` states (e.g. the active ones)
 * while there is anything else to fold. Deterministic.
 */
export function autoCollapse(root: StateNode, maxBoxes: number, keep: ReadonlySet<StateNode> = new Set()): Set<StateNode> {
  const size = new Map<StateNode, number>();
  const count = (s: StateNode): number => {
    let n = 0;
    for (const k of [...s.children, ...s.history]) n += 1 + count(k);
    size.set(s, n);
    return n;
  };
  let visible = count(root);
  const collapsed = new Set<StateNode>();
  const holdsKept = (s: StateNode) => [...keep].some((k) => k !== s && within(k, s));
  const candidates = () => {
    const out: StateNode[] = [];
    const walk = (s: StateNode) => {
      for (const k of s.children) {
        if (!(k.children.length || k.history.length)) continue;
        out.push(k);
        walk(k);
      }
    };
    walk(root);
    return out.filter((c) => ![...collapsed].some((x) => within(c, x)));
  };
  while (visible > maxBoxes) {
    const list = candidates();
    if (!list.length) break;
    // prefer containers without kept states; among those the largest (then document order)
    list.sort((a, b) => Number(holdsKept(a)) - Number(holdsKept(b)) || size.get(b)! - size.get(a)! || a.order - b.order);
    const c = list[0]!;
    // folding c hides its descendants, minus the ones already hidden by folded containers inside it
    let hidden = size.get(c)!;
    for (const x of collapsed)
      if (within(x, c)) {
        hidden -= size.get(x)!;
        collapsed.delete(x);
      }
    collapsed.add(c);
    visible -= hidden;
  }
  return collapsed;
}
