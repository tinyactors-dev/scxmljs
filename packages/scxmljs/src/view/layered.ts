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
import type {
  BoxKind,
  BoxLayout,
  ChartLayout,
  EdgeKind,
  EdgeLayout,
  InitialMarker,
  LayoutOptions,
  Point,
  Rect,
  Size,
  Spacing,
} from "./layout.ts";

const SPACING: Spacing = { node: 18, layer: 44, padding: 14, edge: 10, label: 6 };
const INITIAL_DOT = 10;
/** how far an edge's end keeps from its box's corners */
const INSET = 4;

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

export function layoutLayered(root: StateNode, opts: LayoutOptions): ChartLayout {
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
  const leavesOf = (s: StateNode): StateNode[] => (isLeaf(s) ? [s] : leaves.filter((l) => within(l, s)));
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
  for (const c of containers) if (c.kind === "parallel") for (const k of kidsOf(c)) if (span.has(k)) span.set(k, { ...span.get(c)! });
  // a region inside a region: the outer one's widening reaches it too
  for (let changed = true; changed; ) {
    changed = false;
    for (const c of containers) {
      const s = span.get(c)!;
      for (const k of kidsOf(c)) {
        const ks = span.get(k);
        if (!ks || c.kind !== "parallel") continue;
        if (ks.min !== s.min || ks.max !== s.max) {
          span.set(k, { ...s });
          changed = true;
        }
      }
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
  const lastLayer = Math.max(0, ...all.map((n) => n.layer));
  const nLayers = lastLayer + 1;

  // links between neighbouring layers, for the order and the alignment
  const ups = new Map<GNode, GNode[]>(all.map((n) => [n, []]));
  const downs = new Map<GNode, GNode[]>(all.map((n) => [n, []]));
  const link = (a: GNode, b: GNode) => {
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
  const borderNode = new Map<string, GNode>();
  const border = (c: StateNode, l: number, kind: "top" | "bottom") => {
    const key = `${c.id}|${l}|${kind}`;
    let n = borderNode.get(key);
    if (!n) {
      n = node(kind, c.parent!, l, { along: 0, cross: 0 }, { state: c });
      borderNode.set(key, n);
    }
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
  const arrange = (l: number, key: (n: GNode) => number): GNode[] => {
    const build = (c: StateNode, members: GNode[]): GNode[] => {
      const groups = new Map<StateNode, GNode[]>();
      const items: { key: number; tie: number; nodes: () => GNode[] }[] = [];
      for (const n of members) {
        if (n.cluster === c) items.push({ key: key(n), tie: docKey.get(n)!, nodes: () => [n] });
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

  const crossings = () => {
    let total = 0;
    for (let l = 0; l + 1 < nLayers; l++) {
      const pairs: [number, number][] = [];
      for (const a of layers[l]!) for (const b of downs.get(a) ?? []) pairs.push([a.pos, b.pos]);
      for (let i = 0; i < pairs.length; i++)
        for (let j = i + 1; j < pairs.length; j++) {
          const [a, b] = pairs[i]!;
          const [c, d] = pairs[j]!;
          if ((a - c) * (b - d) < 0) total++;
        }
    }
    return total;
  };
  const endKey = (n: GNode): number[] => (containerEnds.get(n) ?? []).map((c) => clusterKey.get(c) ?? 0.5);
  computeClusterKeys();
  let best = layers.map((l) => [...l]);
  let bestCross = crossings();
  for (let it = 0; it < 12 && bestCross > 0; it++) {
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
    }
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
      gap =
        kinds.includes("dummy") || (down && a.kind === "label" && b.kind === "label")
          ? sp.edge
          : kinds.includes("label")
            ? sp.label
            : sp.node;
    }
    // running down a label is wide across the layers: it may lie over a neighbour's line (crossing
    // it), not over a border; labels keep off each other in rows (below)
    const half = (n: GNode, o: GNode) =>
      down && n.kind === "label" && n.edge?.loop !== n && o.kind !== "top" && o.kind !== "bottom" ? 0 : n.cross / 2;
    return half(a, b) + half(b, a) + gap;
  };
  /** how far an edge's end keeps from a box's corners: off a final's rounded ends */
  const insetOf = (s: StateNode, cross: number) => {
    if (s.kind !== "final" || collapsed.has(s)) return INSET;
    return down ? Math.max(INSET, boxNode.get(s)!.along / 2) : cross / 4;
  };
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
    for (const vdir of [1, -1] as const)
      for (const hdir of [1, -1] as const) {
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
    const nodes = layers.flat();
    const extent = (y: Map<GNode, number>) => {
      let lo = Number.POSITIVE_INFINITY;
      let hi = Number.NEGATIVE_INFINITY;
      for (const n of nodes) {
        lo = Math.min(lo, y.get(n)! - n.cross / 2);
        hi = Math.max(hi, y.get(n)! + n.cross / 2);
      }
      return { lo, hi };
    };
    const narrowest = results.reduce((a, b) => {
      const ea = extent(a.y);
      const eb = extent(b.y);
      return eb.hi - eb.lo < ea.hi - ea.lo ? b : a;
    });
    const target = extent(narrowest.y);
    for (const r of results) {
      const e = extent(r.y);
      const shift = r.dir > 0 ? target.lo - e.lo : target.hi - e.hi;
      for (const n of nodes) r.y.set(n, r.y.get(n)! + shift);
    }
    // the one whose edges bend least: a link is straight when its ends are level, or one is a box
    // the other reaches
    const bendsOf = (y: Map<GNode, number>) => {
      let n = 0;
      for (const u of nodes)
        for (const v of downs.get(u) ?? []) {
          const [a, b] = [y.get(u)!, y.get(v)!];
          const box = u.kind === "box" ? u : v.kind === "box" ? v : undefined;
          const other = box === u ? b : a;
          const at = box === u ? a : b;
          if (box ? Math.abs(other - at) > box.cross / 2 - INSET : Math.abs(a - b) > 0.5) n++;
        }
      return n;
    };
    let pick = narrowest;
    let fewest = bendsOf(narrowest.y);
    for (const r of results) {
      const n = bendsOf(r.y);
      if (n < fewest) {
        fewest = n;
        pick = r;
      }
    }
    return pick;
  };
  // a box is as tall across as its edges need to leave (or arrive) side by side, stacked tightly; a
  // final keeps its size: its edges arrive close together
  for (const b of boxNode.values()) {
    if (down || b.state!.kind === "final") continue;
    for (const side of [ups.get(b)!, downs.get(b)!]) {
      if (side.length < 2) continue;
      const sorted = [...side].sort((x, y) => x.pos - y.pos);
      // each edge's line is as wide as the widest node on it (its label)
      const wide = (n: GNode) => Math.max(n.cross, ...(n.edge && !n.edge.loop ? n.edge.chain.map((c) => c.cross) : [0]));
      const gapOf = (x: GNode, y: GNode) =>
        wide(x) > 0 || wide(y) > 0
          ? (x.kind === "dummy" && wide(x) === 0) || (y.kind === "dummy" && wide(y) === 0)
            ? sp.edge
            : sp.label
          : sp.edge;
      let need = 2 * INSET + wide(sorted[0]!) / 2 + wide(sorted.at(-1)!) / 2;
      for (let k = 0; k + 1 < sorted.length; k++) need += gapOf(sorted[k]!, sorted[k + 1]!);
      for (let k = 1; k + 1 < sorted.length; k++) need += wide(sorted[k]!);
      b.cross = Math.max(b.cross, need);
    }
  }
  {
    const { y, rootOf } = brandesKoepf();
    for (const n of layers.flat()) n.y = y.get(n)!;
    // each straight block (a box, or an edge's line) slides to where most of its links run straight,
    // within the room its neighbours in each layer leave: a link is straight when its ends are level,
    // or one is a box the other reaches
    // (a box is a block of its own here: it needn't be level with any one edge, only reach them all)
    const byRoot = new Map<GNode, GNode[]>();
    for (const n of layers.flat()) {
      const r = rootOf.get(n)!;
      (byRoot.get(r) ?? byRoot.set(r, []).get(r)!).push(n);
    }
    const blocks = new Map<GNode, GNode[]>();
    for (const list of byRoot.values()) {
      let run: GNode[] = [];
      for (const n of list.sort((a, b) => a.layer - b.layer)) {
        if (n.kind === "box") {
          if (run.length) blocks.set(run[0]!, run);
          blocks.set(n, [n]);
          run = [];
        } else run.push(n);
      }
      if (run.length) blocks.set(run[0]!, run);
    }
    const reach = (n: GNode) => (n.kind === "box" ? n.cross / 2 - insetOf(n.state!, n.cross) : 0);
    for (let round = 0; round < 4; round++) {
      let moved = false;
      for (const block of blocks.values()) {
        const mine = new Set(block);
        const at = block[0]!.y;
        let lo = Number.NEGATIVE_INFINITY;
        let hi = Number.POSITIVE_INFINITY;
        const wants: [number, number][] = [];
        for (const u of block) {
          const layer = layers[u.layer]!;
          const prev = layer[u.pos - 1];
          const next = layer[u.pos + 1];
          if (prev && !mine.has(prev)) lo = Math.max(lo, prev.y + sep(prev, u) - (u.y - at));
          if (next && !mine.has(next)) hi = Math.min(hi, next.y - sep(u, next) - (u.y - at));
          for (const v of [...(ups.get(u) ?? []), ...(downs.get(u) ?? [])]) {
            if (mine.has(v)) continue;
            const slack = reach(u) + reach(v);
            const c = v.y - (u.y - at);
            wants.push([c - slack, c + slack]);
          }
          // an edge out of or into a container: its border's side
          for (const c of containerEnds.get(u) ?? []) {
            if (c.kind === "scxml") continue;
            const sp0 = span.get(c)!.min;
            const top = border(c, sp0, "top").y + headAcross(c) + INSET - (u.y - at);
            const bottom = border(c, sp0, "bottom").y - INSET - (u.y - at);
            if (top <= bottom) wants.push([top, bottom]);
          }
        }
        if (!wants.length || lo > hi) continue;
        // the point inside most wanted intervals, nearest where it is
        const points = [at, ...wants.flat()].map((v) => Math.max(lo, Math.min(hi, v)));
        let best = at;
        let bestN = wants.filter(([a, b]) => a - 0.01 <= at && at <= b + 0.01).length;
        for (const v of points) {
          const k = wants.filter(([a, b]) => a - 0.01 <= v && v <= b + 0.01).length;
          if (k > bestN || (k === bestN && Math.abs(v - at) < Math.abs(best - at))) {
            best = v;
            bestN = k;
          }
        }
        if (Math.abs(best - at) > 0.01) {
          for (const u of block) u.y += best - at;
          moved = true;
        }
      }
      if (!moved) break;
    }
  }
  const minY = Math.min(...layers.flat().map((n) => n.y - n.cross / 2));
  for (const n of layers.flat()) n.y -= minY;

  // ── 6. positions along the layers ──
  // running down, a label layer's labels take rows, each label in the first row where it touches no other
  const labelRow = new Map<GNode, number>();
  const rowsOf = layers.map((layer) => {
    if (!down) return 1;
    const rows: number[] = [];
    for (const n of [...layer].filter((m) => m.kind === "label" && m.along > 0 && m.edge?.loop !== m).sort((a, b) => a.y - b.y)) {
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
  type Port = { edge: GEdge; atHead: boolean; arrow: boolean; want: number; y: number };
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
      const port: Port = { edge: e, atHead, arrow: atHead !== e.reversed, want, y: want };
      side.ports.push(port);
      portOf.set(`${edgeIdOf(e)}|${atHead}`, port);
    }
  }
  for (const { range, ports } of sides.values()) {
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
    const leaving = ports.filter((q) => !q.arrow);
    const ys =
      row(
        leaving.map((q) => q.want),
        leaving.map((_, i) => (i ? sp.edge : 0)),
        lo,
        hi,
      ) ??
      centred(
        leaving.map(() => Math.min(sp.edge, (hi - lo) / Math.max(1, leaving.length))),
        lo,
        hi - lo,
      );
    leaving.forEach((q, i) => {
      q.y = ys[i]!;
    });
    // arrows closer than an edge's spacing share a point: one already level with its line, if any
    const arrows = ports.filter((q) => q.arrow);
    const groups: Port[][] = [];
    for (const q of arrows) {
      const g = groups.at(-1);
      if (g && clamp(q.want, range) - clamp(g.at(-1)!.want, range) < sp.edge) g.push(q);
      else groups.push([q]);
    }
    for (const g of groups) {
      const level = g.find((q) => q.want >= lo && q.want <= hi);
      const y = level ? level.want : clamp(g[Math.floor(g.length / 2)]!.want, range);
      for (const q of g) q.y = y;
    }
  }
  /** an edge's stations across the layers: its tail end, its chain's nodes, its head end */
  const stations = new Map<GEdge, { layer: number; y: number }[]>();
  for (const e of edges) {
    if (e.loop) continue;
    const t0 = endLayer(e.tail, false);
    const t1 = endLayer(e.head, true);
    const st = [
      { layer: t0, y: portOf.get(`${edgeIdOf(e)}|false`)!.y },
      ...e.chain.map((n) => ({ layer: n.layer, y: n.y })),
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
      const last = stations.get(b.edge)!.at(-1)!;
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
  for (const [s, n] of boxNode) canonRect.set(s, { x: layerX[n.layer]!, y: n.y - n.cross / 2, w: n.along, h: n.cross });
  for (const c of [...containers].reverse()) {
    const s = span.get(c)!;
    if (c.kind === "scxml") continue;
    const tops = [];
    const bottoms = [];
    for (let l = s.min; l <= s.max; l++) {
      tops.push(border(c, l, "top").y);
      bottoms.push(border(c, l, "bottom").y);
    }
    const left = layerX[s.min]! - startChain.get(c)!;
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
      if (label) label = { ...label, x: xl + sp.label, y: n.y - n.cross / 2 };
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
