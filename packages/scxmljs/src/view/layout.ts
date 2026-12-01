/**
 * Hierarchical layout for `<scxml-view>`: the whole chart at once, as nested
 * boxes with orthogonal transition routes. Pure and deterministic — no DOM, no
 * randomness — so it is unit-testable and the same chart always looks the same.
 *
 * Per container (the root, compound states), children are arranged with a
 * layered (Sugiyama-style) layout of the transitions between them:
 *   1. transitions between descendants of two different children are lifted to
 *      an edge between those children;
 *   2. cycles are broken by a greedy feedback arc set that starts from the
 *      initial child (document order breaks ties); the back edges are routed
 *      separately;
 *   3. layers by longest path; edges spanning several layers get dummy nodes
 *      that reserve a corridor through the layers in between. When several
 *      children send long edges into one (a shared error final), those edges
 *      share a trunk instead: one dummy per layer, joined after each source;
 *   4. crossings are reduced with barycentre sweeps (the best order wins);
 *   5. positions: layers side by side (gaps sized for labels and bend channels),
 *      nodes aligned towards the centre of their neighbours. A trunk takes no
 *      part in that (it would drag what it collects sideways): it runs straight
 *      beside the layers it passes, and its target moves to meet it.
 * Parallel states arrange their regions in a grid. Containers size themselves
 * around their content, bottom-up.
 *
 * Routing: forward edges leave the source box on its far side, carry their
 * label in the gap after the source's layer, bend in a channel of their own and
 * enter the target box on its near side (edges merged into a trunk share one bend
 * channel per gap past where they join, and one port); back edges leave downwards, run along
 * a lane below the container's content and come back up. Everything is computed
 * in a canonical orientation (layers along +x) and transposed for `direction:
 * "down"`.
 */
import { isCompound, type StateNode, type TransitionNode } from "../model.ts";
import { layoutLayered } from "./layered.ts";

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
  /**
   * Which layout to use while the one-model layout (`layered`) is being built: the current one
   * lays each container out on its own (`nested`, the default). Goes once `layered` replaces it.
   */
  engine?: "nested" | "layered";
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

const DEFAULT_SPACING: Spacing = { node: 18, layer: 44, padding: 14, edge: 10, label: 6 };
const INITIAL_DOT = 10;
/** how far a self loop reaches past its box, in edge spacings */
const SELF_OUT = 1.6;
/**
 * how many children must send long edges into one sibling before they merge into a trunk: two
 * edges read fine side by side, and a trunk takes a path of its own beside the layers
 */
const TRUNK = 3;
/** down: how wide a box may grow to put the labels of its outgoing edges side by side */
const LABEL_ROW = 320;

// ───────────────────────────────── helpers ─────────────────────────────────

const within = (s: StateNode, ancestor: StateNode) => {
  for (let n: StateNode | null = s; n; n = n.parent) if (n === ancestor) return true;
  return false;
};

/** The child of `c` on the way down to `s` (s itself when s is a child), or undefined. */
const childOf = (c: StateNode, s: StateNode): StateNode | undefined => {
  let n: StateNode | null = s;
  while (n && n.parent !== c) n = n.parent;
  return n ?? undefined;
};

const isContainerNode = (s: StateNode) => s.kind === "scxml" || s.kind === "parallel" || isCompound(s);

// canonical ⇄ real: canonical x runs along the layers
const tp = (p: Point, down: boolean): Point => (down ? { x: p.y, y: p.x } : p);
const tr = (r: Rect, down: boolean): Rect => (down ? { x: r.y, y: r.x, w: r.h, h: r.w } : r);

// ───────────────────────────── per-container data ─────────────────────────────

/** One node of a container's layered arrangement: a child state, the initial dot, or a dummy. */
interface LNode {
  id: number;
  state?: StateNode;
  kind: "state" | "initial" | "dummy";
  /** canonical size */
  w: number;
  h: number;
  layer: number;
  order: number;
  /** canonical position of the top-left corner, relative to the content origin */
  x: number;
  y: number;
}

interface LEdge {
  from: LNode;
  to: LNode;
  weight: number;
  /** a back edge, turned to run with the layers for ordering and placing them */
  back?: boolean;
}

interface ContainerInfo {
  state: StateNode;
  kind: "root" | "compound" | "parallel" | "collapsed-leaf";
  /** real size of the whole box */
  size: Size;
  header: number;
  /** real offset of the content area inside the box */
  content: Point;
  // layered data (compound / root)
  nodes: Map<StateNode, LNode>;
  /** room kept before the first layer for an initial dot */
  initialPad: number;
  layers: LNode[][];
  /** canonical x where each layer starts, and its width */
  layerX: number[];
  layerW: number[];
  /** canonical size of the arranged children (without lanes) */
  canonW: number;
  canonH: number;
  /** long-edge dummy chains, keyed by "fromChildId→toChildId#k" */
  chains: Map<string, LNode[]>;
  /** shared corridors into a child that several long edges reach: the child → its dummies, by layer */
  trunks: Map<StateNode, LNode[]>;
  /** lifted pairs that were reversed to break cycles (routed as back edges) */
  reversed: Set<string>;
  lanes: number;
  /** canonical y of the first lane, relative to the content origin */
  laneTop: number;
  /** label space reserved at the start of each gap (canonical width) */
  gapLabel: number[];
  /** label space reserved at the end of each gap, past its channels: back edges' labels, beside their sources */
  gapBack: number[];
  gapChannels: number[];
  /** labels that are part of the layering: the gap each sits in (after its source's layer), whose
   *  label room the layout sized for their rows; across, each centres on its port */
  labelSlots: Map<TransitionNode, number>;
  /** labels that fan out: each one's middle across the layers (relative to the content origin), in
   *  the gap after its source, where its edge runs through it */
  fanLabels: Map<TransitionNode, number>;
  /** per gap, the room at its start where fanned edges jog from their ports to their labels */
  gapFan: number[];
  /** back-edge channels before the first / after the last layer */
  leftMargin: number;
  rightMargin: number;
}

// ─────────────────────────────── the layout ───────────────────────────────

/**
 * Lay out a whole chart (usually `model.root`) as nested boxes with
 * orthogonal edges. Pure and deterministic: no DOM, no randomness. This is
 * what `<scxml-view>` draws; hosts can use it to draw charts themselves.
 */
export function layoutChart(root: StateNode, opts: LayoutOptions): ChartLayout {
  if (opts.engine === "layered") return layoutLayered(root, opts);
  const direction = opts.direction ?? "right";
  const down = direction === "down";
  const sp: Spacing = { ...DEFAULT_SPACING, ...opts.spacing };
  const collapsed = opts.collapsed ?? new Set<StateNode>();

  // hidden: inside a collapsed container
  const drawn = (s: StateNode): StateNode => {
    let top: StateNode = s;
    for (let n: StateNode | null = s.parent; n; n = n.parent) if (collapsed.has(n)) top = n;
    return top;
  };
  const isLeafBox = (s: StateNode) => !isContainerNode(s) || collapsed.has(s);

  /** Visible children of an expanded container: states, then history pseudo-states. */
  const kidsOf = (c: StateNode): StateNode[] => (c.kind === "parallel" ? c.children : [...c.children, ...c.history]);

  // every transition, grouped by the container that routes it (filled while lifting)
  const transitions: TransitionNode[] = [];
  const all: StateNode[] = [];
  const portals = opts.portals ?? new Set<TransitionNode>();
  const walk = (s: StateNode) => {
    all.push(s);
    for (const t of s.transitions) if (!portals.has(t)) transitions.push(t);
    for (const k of [...s.children, ...s.history]) walk(k);
  };
  walk(root);

  const infos = new Map<StateNode, ContainerInfo>();
  /** drawn as a loop on its own box (see routeEdges) */
  const selfLoop = (t: TransitionNode, target: StateNode) => t.source === target && drawn(target) === target;
  const labelAlong = (t: TransitionNode) => {
    const l = opts.labelSize(t);
    return (down ? l.h : l.w) + 2 * sp.label;
  };

  /** Lay out a container's children; returns its real size. Leaves just measure. */
  const layout = (c: StateNode): Size => {
    if (isLeafBox(c)) return opts.measure(c, collapsed.has(c));
    const head = opts.measure(c, false);
    const kids = kidsOf(c);
    const sizes = new Map(kids.map((k) => [k, layout(k)] as const));
    const info: ContainerInfo = {
      state: c,
      kind: c.kind === "scxml" ? "root" : c.kind === "parallel" ? "parallel" : "compound",
      size: { w: 0, h: 0 },
      header: c.kind === "scxml" ? 0 : head.h,
      content: { x: sp.padding, y: (c.kind === "scxml" ? 0 : head.h) + sp.padding },
      nodes: new Map(),
      initialPad: 0,
      layers: [],
      layerX: [],
      layerW: [],
      canonW: 0,
      canonH: 0,
      chains: new Map(),
      trunks: new Map(),
      reversed: new Set(),
      lanes: 0,
      laneTop: 0,
      gapLabel: [],
      gapBack: [],
      gapChannels: [],
      labelSlots: new Map(),
      fanLabels: new Map(),
      gapFan: [],
      leftMargin: 0,
      rightMargin: 0,
    };
    infos.set(c, info);
    let contentReal: Size;
    if (c.kind === "parallel") contentReal = arrangeRegions(info, kids, sizes);
    else contentReal = arrangeLayers(info, kids, sizes);
    const minW = c.kind === "scxml" ? 0 : head.w;
    info.size = {
      w: Math.max(minW, contentReal.w) + 2 * sp.padding,
      h: info.header + contentReal.h + 2 * sp.padding,
    };
    return info.size;
  };

  /** Parallel regions side by side in a grid (real orientation). */
  const arrangeRegions = (info: ContainerInfo, kids: StateNode[], sizes: Map<StateNode, Size>): Size => {
    // regions stack across the layer direction (each region is itself a chain along it);
    // many regions wrap into a grid
    const n = kids.length;
    const stack = n <= 4 ? n : Math.ceil(Math.sqrt(n));
    let cols = down ? stack : Math.ceil(n / stack);
    // down, in a narrow space: fewer columns (the regions then stack, as rows)
    const gridW = (c: number) =>
      Array.from({ length: c }, (_, ci) => Math.max(0, ...kids.filter((_, i) => i % c === ci).map((k) => sizes.get(k)!.w))).reduce(
        (a, b) => a + b,
        0,
      ) +
      sp.node * (c - 1);
    if (down && opts.maxWidth) while (cols > 1 && gridW(cols) + 2 * sp.padding > opts.maxWidth) cols--;
    const rows = Math.ceil(n / cols);
    const colW = Array.from({ length: cols }, (_, ci) =>
      Math.max(0, ...kids.filter((_, i) => i % cols === ci).map((k) => sizes.get(k)!.w)),
    );
    const rowH = Array.from({ length: rows }, (_, ri) =>
      Math.max(0, ...kids.filter((_, i) => Math.floor(i / cols) === ri).map((k) => sizes.get(k)!.h)),
    );
    kids.forEach((k, i) => {
      const ci = i % cols;
      const ri = Math.floor(i / cols);
      const x = colW.slice(0, ci).reduce((a, b) => a + b + sp.node, 0);
      const y = rowH.slice(0, ri).reduce((a, b) => a + b + sp.node, 0);
      // regions fill their grid cell, so the dashed separators line up
      const s = sizes.get(k)!;
      local.set(k, { x, y, w: Math.max(s.w, colW[ci]!), h: Math.max(s.h, rowH[ri]!) });
    });
    // transitions between regions run along lanes below the grid
    let lanes = 0;
    for (const t of transitions) {
      if (!within(t.source, info.state)) continue;
      const a = childOf(info.state, drawn(t.source));
      for (const target of t.targets) {
        const b = within(target, info.state) ? childOf(info.state, drawn(target)) : undefined;
        if (a && b && a !== b) lanes++;
      }
    }
    info.lanes = lanes;
    return {
      w: colW.reduce((a, b) => a + b, 0) + sp.node * (cols - 1),
      h: rowH.reduce((a, b) => a + b, 0) + sp.node * (rows - 1) + (lanes ? (lanes + 1) * sp.edge : 0),
    };
  };

  /** Real position (relative to the parent's content origin) and final size of every non-root box. */
  const local = new Map<StateNode, Rect>();

  const arrangeLayers = (info: ContainerInfo, kids: StateNode[], sizes: Map<StateNode, Size>): Size => {
    const c = info.state;
    let nextId = 0;
    const mk = (kind: LNode["kind"], w: number, h: number, state?: StateNode): LNode => ({
      id: nextId++,
      state,
      kind,
      w,
      h,
      layer: 0,
      order: 0,
      x: 0,
      y: 0,
    });
    for (const k of kids) {
      const s = sizes.get(k)!;
      const canon = down ? { w: s.h, h: s.w } : s;
      info.nodes.set(k, mk("state", canon.w, canon.h, k));
    }
    const initialTargets = c.initial?.targets.map((t) => childOf(c, t)).filter((t): t is StateNode => !!t && info.nodes.has(t)) ?? [];

    // 1. lift transitions to edges between children
    const weights = new Map<string, LEdge>();
    const addEdge = (a: LNode, b: LNode) => {
      const key = `${a.id}→${b.id}`;
      const e = weights.get(key);
      if (e) e.weight++;
      else weights.set(key, { from: a, to: b, weight: 1 });
    };
    for (const t of transitions) {
      if (!within(t.source, c) || t.source === c) continue;
      const a = childOf(c, drawn(t.source));
      for (const target of t.targets) {
        if (!within(target, c) || target === c) continue;
        const b = childOf(c, drawn(target));
        if (a && b && a !== b) addEdge(info.nodes.get(a)!, info.nodes.get(b)!);
      }
    }
    const edges = [...weights.values()];

    // 2. break cycles: a greedy feedback arc set (Eades, Lin & Smyth) on edge weights —
    //    sinks go last, sources first; within a cycle the initial child comes first (a
    //    chart reads from where it starts), then the node with the most (out − in) weight;
    //    document order breaks ties
    const stateNodes = [...info.nodes.values()];
    const order = stateNodes;
    const initialSet = new Set(initialTargets.map((t) => info.nodes.get(t)!));
    const rank = feedbackArcOrder(stateNodes, edges, initialSet);
    const reversedEdges = new Set(edges.filter((e) => rank.get(e.from)! > rank.get(e.to)!));
    for (const e of reversedEdges) info.reversed.add(`${e.from.state?.id}→${e.to.state?.id}`);
    const dag = edges.filter((e) => !reversedEdges.has(e));

    // 3. layers: longest path
    const indeg = new Map<LNode, number>(order.map((n) => [n, 0]));
    for (const e of dag) indeg.set(e.to, indeg.get(e.to)! + 1);
    const queue = order.filter((n) => indeg.get(n) === 0);
    for (let i = 0; i < queue.length; i++) {
      const n = queue[i]!;
      for (const e of dag) {
        if (e.from !== n) continue;
        e.to.layer = Math.max(e.to.layer, n.layer + 1);
        indeg.set(e.to, indeg.get(e.to)! - 1);
        if (indeg.get(e.to) === 0) queue.push(e.to);
      }
    }
    // a lone initial dot shouldn't cost a whole layer column of its own: keep it, it's small
    const layerCount = Math.max(0, ...order.map((n) => n.layer)) + 1;
    const layers: LNode[][] = Array.from({ length: layerCount }, () => []);
    for (const n of order) layers[n.layer]!.push(n);

    // long edges → dummy chains (one per lifted pair, in layer order; reversed edges run backwards
    // through the same kind of corridor), same-layer edges need none
    const segments: LEdge[] = [];
    // long forward edges from several children into one: a trunk, one dummy per layer that every
    // such edge joins after its source, so they merge into one line on the way to their target
    // (a shared error sink, a common exit) instead of each taking a corridor of its own
    const sinks = new Map<LNode, LEdge[]>();
    for (const e of edges) if (e.to.layer - e.from.layer > 1 && e.to.state) (sinks.get(e.to) ?? sinks.set(e.to, []).get(e.to)!).push(e);
    const trunked = new Set<LEdge>();
    for (const [to, list] of sinks) {
      const target = to.state;
      if (list.length < TRUNK || !target) continue;
      const first = Math.min(...list.map((e) => e.from.layer)) + 1;
      const trunk: LNode[] = [];
      for (let l = first; l < to.layer; l++) {
        const d = mk("dummy", 0, sp.edge);
        d.layer = l;
        layers[l]!.push(d);
        trunk.push(d);
      }
      const along = (l: number) => list.filter((e) => e.from.layer < l).reduce((s, e) => s + e.weight, 0);
      trunk.forEach((d, i) => {
        segments.push({ from: d, to: trunk[i + 1] ?? to, weight: along(d.layer + 1) });
      });
      for (const e of list) {
        trunked.add(e);
        segments.push({ from: e.from, to: trunk[e.from.layer + 1 - first]!, weight: e.weight });
        info.chains.set(`${e.from.state?.id}→${target.id}`, trunk.slice(e.from.layer + 1 - first));
      }
      info.trunks.set(target, trunk);
    }
    for (const raw of edges) {
      if (raw.from.layer === raw.to.layer || trunked.has(raw)) continue;
      const e = raw.from.layer < raw.to.layer ? raw : { from: raw.to, to: raw.from, weight: raw.weight, back: true };
      if (e.to.layer - e.from.layer <= 1) {
        segments.push(e);
        continue;
      }
      const key = `${e.from.state?.id}→${e.to.state?.id}`;
      if (info.chains.has(key)) {
        const chain = info.chains.get(key)!;
        for (const d of chain) d.h += sp.edge;
        continue;
      }
      const chain: LNode[] = [];
      let prev = e.from;
      for (let l = e.from.layer + 1; l < e.to.layer; l++) {
        // one line across: the edges between one pair of boxes run as a bundle
        const d = mk("dummy", 0, sp.edge);
        d.layer = l;
        layers[l]!.push(d);
        chain.push(d);
        segments.push({ from: prev, to: d, weight: e.weight, back: e.back });
        prev = d;
      }
      segments.push({ from: prev, to: e.to, weight: e.weight, back: e.back });
      info.chains.set(key, chain);
    }

    // 4. crossing reduction: barycentre sweeps, keep the best
    layers.forEach((layer) => {
      layer.forEach((n, i) => {
        n.order = i;
      });
    });
    const up = new Map<LNode, LEdge[]>();
    const dn = new Map<LNode, LEdge[]>();
    for (const s of segments) {
      (dn.get(s.from) ?? dn.set(s.from, []).get(s.from)!).push(s);
      (up.get(s.to) ?? up.set(s.to, []).get(s.to)!).push(s);
    }
    const countCrossings = () => {
      let n = 0;
      for (let l = 0; l + 1 < layers.length; l++) {
        const segs = segments.filter((s) => s.from.layer === l);
        for (let i = 0; i < segs.length; i++)
          for (let j = i + 1; j < segs.length; j++) {
            const a = segs[i]!;
            const b = segs[j]!;
            if ((a.from.order - b.from.order) * (a.to.order - b.to.order) < 0) n += a.weight * b.weight;
          }
      }
      return n;
    };
    const snapshot = () => layers.map((layer) => [...layer]);
    let best = snapshot();
    let bestCrossings = countCrossings();
    for (let sweep = 0; sweep < 8 && bestCrossings > 0; sweep++) {
      const forward = sweep % 2 === 0;
      const range = forward
        ? layers.map((_, i) => i).slice(1)
        : layers
            .map((_, i) => i)
            .slice(0, -1)
            .reverse();
      for (const l of range) {
        const layer = layers[l]!;
        const bary = new Map<LNode, number>();
        for (const n of layer) {
          const ns = (forward ? up.get(n) : dn.get(n)) ?? [];
          let sum = 0;
          let w = 0;
          for (const s of ns) {
            sum += (forward ? s.from.order : s.to.order) * s.weight;
            w += s.weight;
          }
          bary.set(n, w ? sum / w : n.order);
        }
        layer.sort((p, q) => bary.get(p)! - bary.get(q)! || p.order - q.order);
        layer.forEach((n, i) => {
          n.order = i;
        });
      }
      const c2 = countCrossings();
      if (c2 < bestCrossings) {
        bestCrossings = c2;
        best = snapshot();
      }
    }
    layers.splice(0, layers.length, ...best);
    layers.forEach((layer) => {
      layer.forEach((n, i) => {
        n.order = i;
      });
    });
    info.layers = layers;

    // running right, a forward transition from one of these boxes to a later layer fans out: its label
    // sits in the gap after its source, spread with the others there by where each edge goes, and its
    // edge jogs from its port to its label. Either way a box sending many labelled edges stays as large
    // as its own content: its ports are an edge spacing apart
    const fans = (t: TransitionNode): boolean => {
      // running down, labels are wide across the layers: they stack in rows at their ports instead,
      // each on its own edge (a line passing behind another's label crosses it square)
      if (down) return false;
      const from = drawn(t.source);
      // an open container's side is crossed by the edges leaving the states inside it: a jog there would
      // cut across them. It is tall anyway: its labels sit at its ports
      if (!isLeafBox(from)) return false;
      const target = t.targets[0];
      const l = opts.labelSize(t);
      if (from.parent !== c || !target || !(l.w > 0 && l.h > 0) || !within(target, c) || target === c) return false;
      const b = childOf(c, drawn(target))!;
      return b !== from && info.nodes.get(b)!.layer > info.nodes.get(from)!.layer;
    };
    /** each box's transitions that fan out */
    const fanned = new Map<LNode, TransitionNode[]>();
    for (const t of transitions)
      if (within(t.source, c) && t.source !== c && fans(t)) {
        const n = info.nodes.get(drawn(t.source))!;
        (fanned.get(n) ?? fanned.set(n, []).get(n)!).push(t);
      }

    // boxes sending labelled edges that don't fan out (self loops, out of this container) grow so each
    // such label gets its own port. Across the layers that costs a label's height when they run right,
    // but its whole width when they run down: then a box grows only up to LABEL_ROW (or its own width),
    // and the labels that don't fit side by side stack in the gap below it instead (5a)
    const outgoing = new Map<LNode, number>();
    /** the widest label (across the layers) leaving each box */
    const widest = new Map<LNode, number>();
    /** how many ports those edges take, and how many of them carry a label */
    const ports = new Map<LNode, number>();
    const labels = new Map<LNode, number>();
    for (const t of transitions) {
      if (!within(t.source, c) || t.source === c) continue;
      const from = drawn(t.source);
      if (from.parent !== c) continue; // only edges leaving the child box itself
      const a = info.nodes.get(from)!;
      const l = opts.labelSize(t);
      for (const target of t.targets) {
        if (!within(target, c) || target === c) {
          // out of this container: through the far side too (its label at the port), as far as this
          // layout can tell (the container's own layout decides which way it goes on)
          const room = target === c ? sp.edge : (down ? l.w : l.h) + sp.label;
          outgoing.set(a, (outgoing.get(a) ?? 0) + room);
          widest.set(a, Math.max(widest.get(a) ?? 0, room));
          ports.set(a, (ports.get(a) ?? 0) + 1);
          if (target !== c && l.w > 0 && l.h > 0) labels.set(a, (labels.get(a) ?? 0) + 1);
          continue;
        }
        const b = childOf(c, drawn(target));
        // forward edges and self loops each take a port slot as wide as their label on the far side
        const loop = b === from && selfLoop(t, target);
        if (b && b !== from && info.nodes.get(b)!.layer > a.layer && isLeafBox(from)) {
          // forward: its label fans out (running right) or stacks at its port (down); its port is an edge spacing
          outgoing.set(a, (outgoing.get(a) ?? 0) + sp.edge);
          ports.set(a, (ports.get(a) ?? 0) + 1);
        } else if (b && (loop || (b !== from && info.nodes.get(b)!.layer > a.layer))) {
          outgoing.set(a, (outgoing.get(a) ?? 0) + (down ? l.w : l.h) + sp.label + (loop ? sp.edge : 0));
          widest.set(a, Math.max(widest.get(a) ?? 0, (down ? l.w : l.h) + sp.label));
          ports.set(a, (ports.get(a) ?? 0) + 1);
          if (l.w > 0 && l.h > 0) labels.set(a, (labels.get(a) ?? 0) + 1);
        }
      }
    }
    /** down: how many rows the labels leaving each box need */
    const labelRows = new Map<LNode, number>();
    for (const [n, need] of outgoing) {
      const room = down ? Math.max(n.h, LABEL_ROW) : Number.POSITIVE_INFINITY;
      const want = Math.min(need + sp.label, room);
      if (want > n.h) n.h = want;
      // the ports then spread evenly over the side, closer together than the labels are wide: a label
      // shares its row only with ports at least its width away
      if (down && need + sp.label > room) {
        const spacing = n.h / ((ports.get(n) ?? 1) + 1);
        const overlapping = Math.min(labels.get(n) ?? 1, Math.ceil((widest.get(n) ?? 0) / spacing));
        labelRows.set(n, Math.max(Math.ceil((need + sp.label) / room), overlapping));
      }
    }

    // labels that are part of the layering: a transition leaving one of these boxes forwards, to a
    // sibling in its own layer, or out of this container, has its label in the gap after its
    // source's layer (on the edge, just past the port); back edges and self loops are placed after
    // routing, where their edges run
    const slotGap = (t: TransitionNode): number | undefined => {
      const from = drawn(t.source);
      const target = t.targets[0];
      const l = opts.labelSize(t);
      if (from.parent !== c || !target || !(l.w > 0 && l.h > 0) || fans(t)) return undefined;
      const na = info.nodes.get(from)!;
      if (na.layer >= layers.length - 1) return undefined;
      if (within(target, c) && target !== c) {
        const b = childOf(c, drawn(target))!;
        if (b === from || info.nodes.get(b)!.layer < na.layer) return undefined;
      }
      return na.layer;
    };

    // 5a. gaps between layers: room for labels (at the source side) and bend channels
    const gapLabel = Array.from({ length: Math.max(0, layers.length - 1) }, () => 0);
    const gapChannels = Array.from({ length: Math.max(0, layers.length - 1) }, () => 0);
    const gapBack = Array.from({ length: Math.max(0, layers.length - 1) }, () => 0);
    /** down: labels leaving a box that couldn't put them side by side stack, in rows */
    const sharedChannels = new Set<string>();
    const stack = (_g: number, from: StateNode, t: TransitionNode) => labelAlong(t) * (labelRows.get(info.nodes.get(from)!) ?? 1);
    for (const t of transitions) {
      if (!within(t.source, c) || t.source === c) continue;
      const a = childOf(c, drawn(t.source));
      for (const target of t.targets) {
        if (!within(target, c) || target === c) {
          // out of this container: its label sits at the port, in the gap after its source
          const na = a && info.nodes.get(a);
          if (na && target !== c && na.layer < layers.length - 1 && slotGap(t) === undefined)
            gapLabel[na.layer] = Math.max(gapLabel[na.layer]!, stack(na.layer, a, t));
          continue;
        }
        const b = childOf(c, drawn(target));
        if (!a || !b) continue;
        const na = info.nodes.get(a)!;
        const nb = info.nodes.get(b)!;
        if (a === b) {
          // a self loop reaches into the gap after its box, its label straddling the loop's far side
          // (down: across the loop's far side; right: beside it)
          if (selfLoop(t, target) && na.layer < layers.length - 1)
            gapLabel[na.layer] = Math.max(gapLabel[na.layer]!, SELF_OUT * sp.edge + labelAlong(t) / (down ? 2 : 1));
          continue;
        }
        if (nb.layer !== na.layer) {
          // forward: label in the gap after the source; reversed: in the gap before it (it leaves backwards)
          const lo = Math.min(na.layer, nb.layer);
          const hi = Math.max(na.layer, nb.layer);
          const lg = nb.layer > na.layer ? na.layer : na.layer - 1;
          // (a back edge's at the gap's end, beside its source, so it and the labels leaving forward
          // from the other side sit side by side, not one over the other)
          if (lg >= 0 && slotGap(t) === undefined && !fans(t)) {
            if (nb.layer > na.layer) gapLabel[lg] = Math.max(gapLabel[lg]!, stack(lg, a, t));
            else gapBack[lg] = Math.max(gapBack[lg]!, stack(lg, a, t) + sp.label);
          }
          // past where they join, the edges of a bundle (a trunk, or one box's long edges to one box)
          // share one channel
          const bundle = nb.layer <= na.layer + 1 ? undefined : info.trunks.has(b) ? `trunk ${b.id}` : `${a.id} ${drawn(target).id}`;
          for (let l = lo; l < hi; l++) {
            if (bundle && l > na.layer) {
              if (sharedChannels.has(`${bundle}|${l}`)) continue;
              sharedChannels.add(`${bundle}|${l}`);
            }
            gapChannels[l]!++;
          }
        } else if (na.layer < layers.length - 1) {
          // same layer: a short loop through the gap after it (or the right margin)
          gapChannels[na.layer]!++;
          if (slotGap(t) === undefined) gapLabel[na.layer] = Math.max(gapLabel[na.layer]!, stack(na.layer, a, t));
        } else info.rightMargin++;
      }
    }

    // 5b. positions across the layers: stack, then pull towards neighbours (order preserved)
    for (const layer of layers) {
      let y = 0;
      for (const n of layer) {
        n.y = y;
        y += n.h + (n.kind === "dummy" ? sp.edge : sp.node);
      }
    }
    const gapAfter = (n: LNode) => (n.kind === "dummy" ? sp.edge : sp.node);
    /** across the layers, between neighbours: boxes keep a node's gap, a line passes an edge's away */
    const gap = (a: LNode, b: LNode) => (a.kind === "dummy" || b.kind === "dummy" ? sp.edge : sp.node);
    /** Move nodes to their desired spots where possible, keeping their order and never overlapping. */
    const settle = (layer: LNode[], desired: Map<LNode, number>) => {
      let prev: LNode | undefined;
      for (const n of layer) {
        n.y = Math.max(desired.get(n) ?? n.y, prev ? prev.y + prev.h + gap(prev, n) : Number.NEGATIVE_INFINITY);
        prev = n;
      }
    };
    const center = (n: LNode) => n.y + n.h / 2;
    // a trunk keeps out of the alignment: it would pull every state it collects towards itself (a
    // chain drifting sideways, one state per layer); it is placed beside them afterwards
    const inTrunk = new Set([...info.trunks.values()].flat());

    // Where an edge leaves a box: the router's ports, worked out the same way (its far side's
    // edges, ordered by where each goes next, in slots as wide as their labels, each as close to
    // where it goes as the others allow), so the alignment lines a state up with the port its edge
    // really leaves from, not with the middle of a box that sends several edges
    /** where the labels fanning out into gap `g` sit across the layers: each as near where its edge goes
     *  (kept beside its source box) as the others allow, an edge spacing apart, in that order */
    /** how far an edge arrives from a box's corners: an edge spacing, a final's rounded ends (as the router keeps) */
    const inset = (n: LNode) => (n.state?.kind === "final" && !collapsed.has(n.state) ? (down ? n.w / 2 : n.h / 4) : sp.edge);
    /** where an edge from `n` will arrive at `via`: level with its middle, unless its other arrivals,
     *  an edge spacing each on the side they come from, push it along its side */
    const arrival = (n: LNode, via: LNode): number => {
      if (via.kind !== "state") return center(via);
      let above = 0;
      let below = 0;
      for (const e of up.get(via) ?? []) {
        if (e.from === n || inTrunk.has(e.from)) continue;
        if (center(e.from) < center(n)) above++;
        else below++;
      }
      const lo = via.y + inset(via) + above * sp.edge;
      const hi = via.y + via.h - inset(via) - below * sp.edge;
      return lo <= hi ? Math.min(hi, Math.max(lo, center(via))) : center(via);
    };
    const fanBand = (g: number): Map<TransitionNode, number> => {
      const items: { t: TransitionNode; want: number; half: number; weight: number; box: number }[] = [];
      for (const n of layers[g] ?? []) {
        const lo = n.y + sp.edge;
        const hi = n.y + n.h - sp.edge;
        const mine = (fanned.get(n) ?? []).map((t) => {
          const b = info.nodes.get(childOf(c, drawn(t.targets[0]!))!)!;
          const via = info.chains.get(`${n.state!.id}→${b.state!.id}`)?.[0] ?? b;
          const l = opts.labelSize(t);
          return { t, to: arrival(n, via), half: (down ? l.w : l.h) / 2 };
        });
        // one edge leaves straight, its label level with its port: the one heading most nearly straight
        // on. The others jog once to labels level with where they go, and run straight on from there
        const middle = center(n);
        const anchor = mine.reduce<(typeof mine)[number] | undefined>(
          (best, m) => (!best || Math.abs(m.to - middle) < Math.abs(best.to - middle) ? m : best),
          undefined,
        );
        for (const m of mine)
          items.push({
            t: m.t,
            want: m === anchor ? Math.min(hi, Math.max(lo, m.to)) : m.to,
            half: m.half,
            weight: m === anchor ? 1e6 : 1,
            box: n.order,
          });
      }
      // a box's labels together, boxes in their order across the layer (so jogs from two boxes don't cross)
      items.sort((a, b) => a.box - b.box || a.want - b.want);
      const at =
        row(
          items.map((i) => i.want),
          items.map((i, k) => (k ? items[k - 1]!.half + i.half + sp.label : 0)),
          Number.NEGATIVE_INFINITY,
          Number.POSITIVE_INFINITY,
          items.map((i) => i.weight),
        ) ?? items.map((i) => i.want);
      return new Map(items.map((i, k) => [i.t, at[k]!] as const));
    };
    const portModel = (n: LNode): { seg: Map<LEdge, number>; label: Map<TransitionNode, number>; spread: boolean } => {
      const out = new Map<LEdge, number>();
      const label = new Map<TransitionNode, number>();
      const state = n.state;
      if (n.kind !== "state" || !state) return { seg: out, label, spread: false };
      // the side ports sit on: a container's leaves its header band clear (running right)
      const header = !down ? (infos.get(state)?.header ?? 0) : 0;
      const start = n.y + header;
      const span = n.h - header;
      const entries: { want: number; room: number; loop: boolean; seg?: LEdge; t: TransitionNode; first: boolean }[] = [];
      const band = fanned.has(n) ? fanBand(n.layer) : undefined;
      for (const t of transitions) {
        if (drawn(t.source) !== state) continue;
        const l = opts.labelSize(t);
        const room = (down ? l.w : l.h) + sp.label;
        for (const [k, target] of t.targets.entries()) {
          const first = k === 0;
          if (!within(target, c) || target === c) {
            entries.push({ want: center(n), room, loop: false, t, first }); // routed further out: its way is unknown here
            continue;
          }
          const b = childOf(c, drawn(target))!;
          const nb = info.nodes.get(b)!;
          if (b === state) {
            if (selfLoop(t, target)) entries.push({ want: center(n), room: room + sp.edge, loop: true, t, first });
            continue;
          }
          if (nb.layer < n.layer) continue; // leaves backwards, from the near side
          const via = nb.layer > n.layer ? (info.chains.get(`${state.id}→${b.id}`)?.[0] ?? nb) : nb;
          const seg = nb.layer > n.layer ? dn.get(n)?.find((e) => e.to === via) : undefined;
          // forward: its label fans out, its port goes towards the label (or where it goes) an edge spacing
          // from the next
          if (nb.layer > n.layer)
            entries.push({
              want: first ? (band?.get(t) ?? center(via)) : center(via),
              room: isLeafBox(state) ? sp.edge : room,
              loop: false,
              seg,
              t,
              first,
            });
          else entries.push({ want: center(via), room, loop: false, seg, t, first });
        }
      }
      // edges coming back to it, and from its own layer, end on this side too: they take ports here
      for (const t of transitions) {
        if (!within(t.source, c) || t.source === c) continue;
        const m = childOf(c, drawn(t.source));
        if (!m || m === state) continue;
        const nm = info.nodes.get(m)!;
        if (nm.layer < n.layer) continue;
        for (const target of t.targets)
          if (drawn(target) === state) entries.push({ want: center(nm), room: sp.edge, loop: false, t, first: false });
      }
      if (!entries.length) return { seg: out, label, spread: false };
      entries.sort((x, y) => x.want - y.want);
      const rooms = entries.map((e) => Math.max(e.room, sp.edge));
      const total = rooms.reduce((x, y) => x + y, 0);
      let at: number[];
      /** spread evenly (labels too wide for slots): the router then slides ports, so the model is approximate */
      let spread = false;
      if (total <= span) {
        // room beside the box for its labels: to its neighbours in the layer, or the content's edge
        const all = layers.flat();
        let lo = Math.min(...all.map((m) => m.y));
        let hi = Math.max(...all.map((m) => m.y + m.h));
        for (const m of layers[n.layer]!) {
          if (m === n || m.kind !== "state") continue;
          if (m.y + m.h <= n.y) lo = Math.max(lo, m.y + m.h + sp.label);
          else if (m.y >= n.y + n.h) hi = Math.min(hi, m.y - sp.label);
        }
        const before = a0(n.y - lo);
        const after = a0(hi - (n.y + n.h));
        at =
          row(
            entries.map((e) => e.want),
            rooms.map((w, i) => (i ? (rooms[i - 1]! + w) / 2 : 0)),
            start + Math.max(sp.edge, rooms[0]! / 2 - (entries[0]!.loop ? 0 : before)),
            start + span - Math.max(sp.edge, rooms.at(-1)! / 2 - (entries.at(-1)!.loop ? 0 : after)),
          ) ?? centred(rooms, start, span);
      } else {
        at = entries.map((_, i) => start + (span * (i + 1)) / (entries.length + 1));
        spread = true;
      }
      const sum = new Map<LEdge, [number, number]>();
      entries.forEach((e, i) => {
        if (e.first && !e.loop) label.set(e.t, at[i]!);
        if (!e.seg) return;
        const [s0, k] = sum.get(e.seg) ?? [0, 0];
        sum.set(e.seg, [s0 + at[i]!, k + 1]);
      });
      for (const [seg, [s0, k]] of sum) out.set(seg, s0 / k);
      return { seg: out, label, spread };
    };
    const portOf = (s: LEdge) => portModel(s.from).seg.get(s) ?? center(s.from);

    for (let round = 0; round < 2; round++) {
      const aligned = layers.map((layer) => layer.filter((n) => !inTrunk.has(n)));
      if (round === 0)
        for (const layer of aligned) {
          let y = 0;
          for (const n of layer) {
            n.y = y;
            y += n.h + gapAfter(n);
          }
        }
      for (let pass = 0; pass < 4; pass++) {
        const forward = pass % 2 === 0;
        const range = forward
          ? layers.map((_, i) => i).slice(1)
          : layers
              .map((_, i) => i)
              .slice(0, -1)
              .reverse();
        for (const l of range) {
          const desired = new Map<LNode, number>();
          for (const n of aligned[l]!) {
            const ns = ((forward ? up.get(n) : dn.get(n)) ?? []).filter((s) => !inTrunk.has(forward ? s.from : s.to));
            if (!ns.length) continue;
            let sum = 0;
            let w = 0;
            for (const s of ns) {
              sum += center(forward ? s.from : s.to) * s.weight;
              w += s.weight;
            }
            desired.set(n, sum / w - n.h / 2);
          }
          settle(aligned[l]!, desired);
        }
      }
      // long-edge corridors run straight, at the level that costs the fewest bends: one inside the
      // reach of both ends' ports needs none, one inside either's reach one, any other two (nearest the
      // ends first). It must pass clear of every box and every straight corridor in the layers between;
      // when no level does, the dummies lie on the line between the chain's ends
      const straight = new Set<LNode>();
      const clear = (chain: LNode[], y: number) =>
        chain.every((d) =>
          layers[d.layer]!.every(
            (n) =>
              (n.kind === "dummy" && !straight.has(n)) || n.y + n.h + sp.edge <= y - d.h / 2 + 0.01 || n.y - sp.edge >= y + d.h / 2 - 0.01,
          ),
        );
      /** where a box's ports can be: its side, clear of its corners */
      const reach = (n: LNode) => [n.y + inset(n), n.y + n.h - inset(n)] as const;
      for (const [key, chain] of info.chains) {
        if (chain.some((d) => inTrunk.has(d))) continue;
        const [fromId, toId] = key.split("→");
        const from = stateNodes.find((n) => n.state?.id === fromId);
        const to = stateNodes.find((n) => n.state?.id === toId);
        if (!from || !to) continue;
        const y0 = center(from);
        const y1 = center(to);
        const h = chain[0]!.h;
        const [f0, f1] = reach(from);
        const [t0, t1] = reach(to);
        const candidates = [y1, y0, Math.max(f0, t0), Math.min(f1, t1), f0, f1, t0, t1];
        for (const d of chain)
          for (const n of layers[d.layer]!)
            if (n.kind !== "dummy" || straight.has(n)) candidates.push(n.y - sp.edge - h / 2, n.y + n.h + sp.edge + h / 2);
        const bends = (y: number) => Number(y < f0 || y > f1) + Number(y < t0 || y > t1);
        // the other edges it would cross: in each gap it passes, two segments cross when their ends are in
        // opposite orders on the gap's two sides (its own ends where its ports can meet the level)
        const own = new Set(chain);
        const crossings = (y: number) => {
          let n = 0;
          for (let g = from.layer; g < to.layer; g++) {
            const yIn = g === from.layer ? Math.min(f1, Math.max(f0, y)) : y;
            const yOut = g === to.layer - 1 ? Math.min(t1, Math.max(t0, y)) : y;
            for (const e of segments) {
              if (e.from.layer !== g || own.has(e.from) || own.has(e.to)) continue;
              if (e.from === from || e.to === to) continue; // sharing a box: its ports keep them apart
              if ((yIn - center(e.from)) * (yOut - center(e.to)) < 0) n += e.weight;
            }
          }
          return n;
        };
        const cost = (y: number) => crossings(y) * 1e9 + bends(y) * 1e6 + Math.abs(y - y0) + Math.abs(y - y1);
        let level: number | undefined;
        for (const y of candidates) if (clear(chain, y) && (level === undefined || cost(y) < cost(level))) level = y;
        chain.forEach((d, i) => {
          const f = (i + 1) / (chain.length + 1);
          d.y = (level ?? y0 + (y1 - y0) * f) - d.h / 2;
        });
        if (level !== undefined) for (const d of chain) straight.add(d);
      }
      // a trunk runs straight beside everything in the layers it passes (on the side nearer its
      // target, level with the target when that is already clear of them), and the target moves to
      // meet it, so the merged edges go in without a bend
      for (const [to, trunk] of info.trunks) {
        const target = info.nodes.get(to)!;
        const others = trunk.flatMap((d) => layers[d.layer]!.filter((n) => !inTrunk.has(n)));
        // a box's labels may reach past its sides (their ports sit where their edges go)
        const reach = (n: LNode) => (widest.get(n) ?? 0) / 2;
        // and the labels fanning out into the gaps it passes
        const fanSpans: (readonly [number, number])[] = [];
        for (let g = trunk[0]!.layer - 1; g < target.layer; g++)
          for (const [t, at] of fanBand(g)) {
            const l = opts.labelSize(t);
            fanSpans.push([at - (down ? l.w : l.h) / 2, at + (down ? l.w : l.h) / 2] as const);
          }
        const lo = Math.min(...others.map((n) => n.y - reach(n)), ...fanSpans.map((f) => f[0])) - sp.node;
        const hi = Math.max(...others.map((n) => n.y + n.h + reach(n)), ...fanSpans.map((f) => f[1])) + sp.node;
        const want = center(target);
        const half = sp.edge / 2; // a trunk's dummies are one edge spacing across
        const y = !others.length || want <= lo - half || want >= hi + half ? want : want - lo <= hi - want ? lo - half : hi + half;
        for (const d of trunk) d.y = y - d.h / 2;
        target.y = y - target.h / 2;
      }
      const trunkTargets = new Set([...info.trunks.keys()].map((k) => info.nodes.get(k)!));
      for (const layer of layers) {
        if (!layer.some((n) => n.kind === "dummy" || trunkTargets.has(n))) continue;
        const desired = new Map(layer.map((n) => [n, n.y] as const));
        // keep the layer's order consistent with the new positions, then resolve overlaps
        layer.sort((p, q) => p.y + p.h / 2 - (q.y + q.h / 2) || p.order - q.order);
        layer.forEach((n, i) => {
          n.order = i;
        });
        settle(layer, desired);
      }
      const single = new Set([...info.chains.values()].filter((ch) => ch.length === 1 && !inTrunk.has(ch[0]!)).map((ch) => ch[0]!));
      // straighten, top down: a state moves so the port of its heaviest edge from the layer before
      // (a corridor's last dummy too, so the corridor goes straight in) faces it, as far as the room
      // between its neighbours allows; nothing else moves, so trunks and straight corridors stay
      for (let l = 1; l < layers.length; l++) {
        const layer = layers[l]!;
        layer.forEach((n, i) => {
          if (n.kind !== "state" || trunkTargets.has(n)) return;
          // (a back edge leaves the other box: lining up with it straightens nothing)
          const ins = (up.get(n) ?? []).filter((e) => !inTrunk.has(e.from) && !e.back);
          if (!ins.length) return;
          // the heaviest; then a direct edge over a corridor's end (a corridor can still pick a level
          // that goes straight in); then the one asking the smallest move
          const move = (e: LEdge) => {
            const at = portOf(e);
            return Math.max(0, n.y + inset(n) - at, at - (n.y + n.h - inset(n)));
          };
          const rank = (e: LEdge) => [e.weight, e.from.kind === "state" ? 1 : 0, -move(e)] as const;
          const better = (a: LEdge, b: LEdge) => {
            const [x, y] = [rank(a), rank(b)];
            return x[0] !== y[0] ? x[0] > y[0] : x[1] !== y[1] ? x[1] > y[1] : x[2] > y[2];
          };
          const partner = ins.reduce((best, e) => (better(e, best) ? e : best));
          // the least move that puts that port where its arrival can meet it: on this box's near side,
          // clear of the corners (a straight edge needs no more, and a column of wide boxes stays one)
          const port = portOf(partner);
          // the box's other arrivals take ports beside it, an edge spacing each, on the side they come from
          let above = 0;
          let below = 0;
          for (const e of up.get(n) ?? []) {
            if (e === partner || inTrunk.has(e.from)) continue;
            if ((e.back ? center(e.from) : portOf(e)) < port) above++;
            else below++;
          }
          const want = Math.min(port - inset(n) - above * sp.edge, Math.max(port - n.h + inset(n) + below * sp.edge, n.y));
          const prev = layer[i - 1];
          const lo = prev ? prev.y + prev.h + gap(prev, n) : Number.NEGATIVE_INFINITY;
          // it may push the states after it that are still to come (they straighten in their turn) and a
          // corridor of one dummy (a point: it stays straight), up to the first other line or trunk target
          let hi = Number.POSITIVE_INFINITY;
          let room = n.h;
          for (let j = i + 1; j < layer.length; j++) {
            const m = layer[j]!;
            room += gap(layer[j - 1]!, m);
            if ((m.kind !== "state" && !single.has(m)) || trunkTargets.has(m)) {
              hi = m.y - room;
              break;
            }
            room += m.h;
          }
          if (lo > hi) return;
          n.y = Math.min(hi, Math.max(lo, want));
          for (let j = i + 1; j < layer.length; j++) {
            const [a, b] = [layer[j - 1]!, layer[j]!];
            b.y = Math.max(b.y, a.y + a.h + gap(a, b));
          }
        });
      }
    }
    // the labels that fan out, gap by gap, and the jogs that bring their edges to them
    const fanAt = new Map<TransitionNode, { gap: number; at: number; half: number }>();
    const gapFan = Array.from({ length: Math.max(0, layers.length - 1) }, () => 0);
    for (let g = 0; g + 1 < layers.length; g++) {
      const band = fanBand(g);
      let jogs = 0;
      let deepest = 0;
      for (const [t, at] of band) {
        const l = opts.labelSize(t);
        fanAt.set(t, { gap: g, at, half: (down ? l.w : l.h) / 2 });
        deepest = Math.max(deepest, labelAlong(t));
        const port = portModel(info.nodes.get(drawn(t.source))!).label.get(t);
        if (port === undefined || Math.abs(port - at) > 0.5) jogs++;
      }
      gapFan[g] = jogs ? (jogs + 1) * sp.edge : 0;
      gapLabel[g] = Math.max(gapLabel[g]!, gapFan[g]! + deepest);
    }
    info.gapFan = gapFan;
    // the drawing holds the labels too: they can reach past the boxes across the layers
    const minY = Math.min(...layers.flat().map((n) => n.y), ...[...fanAt.values()].map((f) => f.at - f.half));
    for (const n of layers.flat()) n.y -= minY;
    for (const [t, f] of fanAt) info.fanLabels.set(t, f.at - minY);
    // the labels in the layering: per gap, each centred across on its port, packed into rows along
    // the gap (a label shares a row with the labels it doesn't overlap); the gap is as deep as its rows
    const rows = new Map<number, { end: number; depth: number; items: { t: TransitionNode }[] }[]>();
    const pending: { t: TransitionNode; gap: number; at: number; half: number; depth: number }[] = [];
    for (const n of stateNodes) {
      const model = portModel(n);
      for (const [t, at] of model.label) {
        const gap = slotGap(t);
        if (gap === undefined || gap !== n.layer) continue;
        const l = opts.labelSize(t);
        // in label-sized slots the router's ports are the model's; spread evenly, the router slides
        // them to meet their edges, so the label counts an edge spacing wider each side
        pending.push({ t, gap, at, half: (down ? l.w : l.h) / 2 + (model.spread ? sp.edge : 0), depth: labelAlong(t) });
      }
    }
    pending.sort((a, b) => a.gap - b.gap || a.at - b.at);
    for (const item of pending) {
      const list = rows.get(item.gap) ?? rows.set(item.gap, []).get(item.gap)!;
      let r = list.find((row) => row.end + sp.label <= item.at - item.half);
      if (!r) {
        r = { end: Number.NEGATIVE_INFINITY, depth: 0, items: [] };
        list.push(r);
      }
      r.end = item.at + item.half;
      r.depth = Math.max(r.depth, item.depth);
      r.items.push(item);
    }
    for (const [gap, list] of rows) {
      let along = 0;
      for (const r of list) {
        for (const { t } of r.items) info.labelSlots.set(t, gap);
        along += r.depth;
      }
      gapLabel[gap] = Math.max(gapLabel[gap]!, along);
    }
    info.gapLabel = gapLabel;
    info.gapBack = gapBack;
    info.gapChannels = gapChannels;
    // the initial dot sits just before its target; targets in the first layer need room for it
    const initialPad = [...initialSet].some((n) => n.layer === 0) ? INITIAL_DOT + sp.edge * 1.6 : 0;
    info.initialPad = initialPad;
    let x = initialPad + (info.leftMargin ? (info.leftMargin + 1) * sp.edge : 0);
    for (let l = 0; l < layers.length; l++) {
      const w = Math.max(0, ...layers[l]!.map((n) => n.w));
      info.layerX.push(x);
      info.layerW.push(w);
      if (l < layers.length - 1) x += w + Math.max(sp.layer, gapLabel[l]! + (gapChannels[l]! + 1) * sp.edge + gapBack[l]!);
      else x += w;
    }
    info.canonW = x + (info.rightMargin ? (info.rightMargin + 1) * sp.edge : 0);
    // boxes start at the beginning of their layer (a short box beside a tall one doesn't float in
    // the middle of it); dummies keep to the middle, where the corridor runs
    for (const [l, layer] of layers.entries())
      for (const n of layer) n.x = info.layerX[l]! + (n.kind === "dummy" ? (info.layerW[l]! - n.w) / 2 : 0);
    info.canonH = Math.max(0, ...layers.flat().map((n) => n.y + n.h), ...[...fanAt.values()].map((f) => f.at - minY + f.half));

    const canonTotalH = info.canonH;

    for (const [k, n] of info.nodes) {
      const r = tr({ x: n.x, y: n.y, w: n.w, h: n.h }, down);
      local.set(k, r);
    }
    return down ? { w: canonTotalH, h: info.canonW } : { w: info.canonW, h: canonTotalH };
  };

  layout(root);

  // ── absolute rectangles (real) ──
  const boxes: BoxLayout[] = [];
  const abs = new Map<StateNode, Rect>();
  const rootInfo = infos.get(root);
  const rootSize = rootInfo?.size ?? opts.measure(root, false);
  abs.set(root, { x: 0, y: 0, w: rootSize.w, h: rootSize.h });
  const place = (c: StateNode, depth: number) => {
    const info = infos.get(c);
    const r = abs.get(c)!;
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
    boxes.push({ node: c, kind, rect: r, header: info?.header ?? 0, depth });
    if (!info) return;
    for (const k of kidsOf(c)) {
      const l = local.get(k)!;
      const size = infos.get(k)?.size;
      // leaves keep their measured size; containers theirs; parallel regions fill their cell
      const w = c.kind === "parallel" ? l.w : (size?.w ?? l.w);
      const h = c.kind === "parallel" ? l.h : (size?.h ?? l.h);
      abs.set(k, { x: r.x + info.content.x + l.x, y: r.y + info.content.y + l.y, w, h });
      place(k, depth + 1);
    }
  };
  place(root, 0);

  const routed = routeEdges({ root, down, sp, opts, infos, abs, drawn, transitions, collapsed });
  polish(routed.edges, boxes, routed.initials, sp);
  return contain({
    width: rootSize.w,
    height: rootSize.h,
    direction,
    boxes,
    edges: routed.edges,
    initials: routed.initials,
    inside: routed.inside,
  });
}

/**
 * Edges routed around a container's outside, and their labels, can reach past the root's box:
 * move everything so nothing has a negative coordinate, and grow the size to hold it all.
 */
/**
 * The last step, on the drawn geometry. First, kinks: an edge that leaves its box, steps a few
 * pixels across and runs on (or runs, steps and enters its box) had its port and its lane land
 * almost level; the port slides onto the lane, so the edge is one straight run. Then, every label
 * on its own edge: one the routing left beside its line (no room there) or away from it moves to
 * the nearest clear place on its route, or, with none, the run it should sit on slides aside the
 * few pixels that make one. A move is made only when it is clear: a port stays on its side (off a
 * final's rounded ends) and apart from the others there, and nothing meets another edge, label
 * or box that did not before.
 */
function polish(edges: EdgeLayout[], boxes: BoxLayout[], initials: InitialMarker[], sp: Spacing): void {
  const SHORT = 12;
  const SLIDE = 24;
  type Seg = [Point, Point];
  type Owner = EdgeLayout | InitialMarker;
  const box = new Map(boxes.map((b) => [b.node, b]));
  const owners: Owner[] = [...edges, ...initials];
  const segsOf = (points: Point[]): Seg[] => points.slice(1).map((b, i) => [points[i]!, b]);
  const len = (a: Point, b: Point) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  const same = (a: Point, b: Point) => len(a, b) < 0.5;
  const level = (a: Point, b: Point) => Math.abs(a.y - b.y) < 0.5;
  const centre = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
  const overlaps = (r: Rect, q: Rect, pad: number) =>
    r.x < q.x + q.w + pad && q.x < r.x + r.w + pad && r.y < q.y + q.h + pad && q.y < r.y + r.h + pad;
  const hits = (r: Rect, [a, b]: Seg, pad: number) =>
    Math.max(a.x, b.x) > r.x - pad &&
    Math.min(a.x, b.x) < r.x + r.w + pad &&
    Math.max(a.y, b.y) > r.y - pad &&
    Math.min(a.y, b.y) < r.y + r.h + pad;
  const inside = (r: Rect, p: Point) => p.x > r.x + 0.5 && p.x < r.x + r.w - 0.5 && p.y > r.y + 0.5 && p.y < r.y + r.h - 0.5;
  // a box with none drawn inside it (a region may be empty)
  const parents = new Set(boxes.map((b) => b.node.parent));
  const leaf = (x: BoxLayout) => !parents.has(x.node);
  /** segment a-b goes into or through box x (not along its border) */
  const enters = (x: BoxLayout, [a, b]: Seg) =>
    inside(x.rect, a) !== inside(x.rect, b) || (!inside(x.rect, a) && hits(x.rect, [a, b], -0.5));
  const near = (c: Point, [a, b]: Seg) => {
    const x = Math.max(Math.min(a.x, b.x), Math.min(Math.max(a.x, b.x), c.x));
    const y = Math.max(Math.min(a.y, b.y), Math.min(Math.max(a.y, b.y), c.y));
    return Math.hypot(x - c.x, y - c.y);
  };
  /** two axis-aligned segments run along each other (closer than `gap`, overlapping), or cross */
  const meets = ([a, b]: Seg, [c, d]: Seg, gap: number): boolean => {
    const h1 = level(a, b);
    const h2 = level(c, d);
    if (h1 === h2) {
      if (Math.abs(h1 ? a.y - c.y : a.x - c.x) >= gap) return false;
      const [p1, q1, p2, q2] = h1
        ? [Math.min(a.x, b.x), Math.max(a.x, b.x), Math.min(c.x, d.x), Math.max(c.x, d.x)]
        : [Math.min(a.y, b.y), Math.max(a.y, b.y), Math.min(c.y, d.y), Math.max(c.y, d.y)];
      return Math.min(q1, q2) - Math.max(p1, p2) > 0.5;
    }
    const [[ha, hb], [va, vb]] = h1
      ? [
          [a, b],
          [c, d],
        ]
      : [
          [c, d],
          [a, b],
        ];
    return (
      va.x > Math.min(ha.x, hb.x) + 0.5 &&
      va.x < Math.max(ha.x, hb.x) - 0.5 &&
      ha.y > Math.min(va.y, vb.y) + 0.5 &&
      ha.y < Math.max(va.y, vb.y) - 0.5
    );
  };
  /** the stretch of `b`'s side that point `p` lies on, along x or y */
  const sideOf = (b: BoxLayout, p: Point): { along: "x" | "y"; lo: number; hi: number } | undefined => {
    const r = b.rect;
    const final = b.kind === "final";
    if (Math.abs(p.x - r.x) < 0.5 || Math.abs(p.x - r.x - r.w) < 0.5) {
      const m = final ? r.h / 4 : 4;
      return { along: "y", lo: r.y + Math.max(m, b.header), hi: r.y + r.h - m };
    }
    if (Math.abs(p.y - r.y) < 0.5 || Math.abs(p.y - r.y - r.h) < 0.5) {
      const m = final ? r.h / 2 : 4;
      return { along: "x", lo: r.x + m, hi: r.x + r.w - m };
    }
    return undefined;
  };
  /** port `port` of box `b` may move to `moved`: on the same side, apart from every other end there */
  const portClear = (b: BoxLayout, port: Point, moved: Point, mine: Owner[]): boolean => {
    const side = sideOf(b, port);
    if (!side) return false;
    const c = side.along === "y" ? moved.y : moved.x;
    if (c < side.lo || c > side.hi) return false;
    for (const o of owners) {
      if (mine.includes(o)) continue;
      for (const q of [o.points[0]!, o.points[o.points.length - 1]!])
        if (
          sideOf(b, q) &&
          len(q, moved) < sp.edge / 2 &&
          (side.along === "y" ? Math.abs(q.x - moved.x) < 0.5 : Math.abs(q.y - moved.y) < 0.5)
        )
          return false;
    }
    return true;
  };
  /** segments `now` of edge `e` (and `mine`, sharing them) in place of `was`: nothing newly met */
  const runClear = (e: EdgeLayout, mine: Owner[], now: Seg[], was: Seg[]): boolean => {
    const gap = Math.min(4, sp.edge / 2);
    const count = (segs: Seg[]) => {
      let n = 0;
      for (const o of owners) if (!mine.includes(o)) for (const s of segsOf(o.points)) for (const t of segs) if (meets(s, t, gap)) n++;
      return n;
    };
    if (count(now) > count(was)) return false;
    for (const x of boxes) {
      if (x.node === e.from || x.node === e.to) continue;
      // a leaf it would run into; a container whose border it did not cross before
      for (const s of now) if (enters(x, s) && (leaf(x) || !was.some((w) => enters(x, w)))) return false;
    }
    for (const o of edges) {
      if (mine.includes(o) || !o.label) continue;
      const l = o.label;
      if (now.some((s) => hits(l, s, 2)) && !was.some((s) => hits(l, s, 2))) return false;
    }
    return true;
  };
  /** how many other lines cross label rect `r` of edge `e`, or undefined where it may not go */
  const labelCost = (e: EdgeLayout, r: Rect, lines: { s: Seg; o: Owner }[]): number | undefined => {
    for (const o of edges) if (o !== e && o.label && overlaps(r, o.label, sp.label / 2)) return undefined;
    for (const x of boxes) {
      if (
        leaf(x) ? overlaps(r, x.rect, sp.label / 2) : x.header > 0 && overlaps(r, { x: x.rect.x, y: x.rect.y, w: x.rect.w, h: x.header }, 0)
      )
        return undefined;
    }
    for (const q of [e.points[0]!, e.points[e.points.length - 1]!])
      if (overlaps(r, { x: q.x, y: q.y, w: 0, h: 0 }, sp.edge)) return undefined;
    let n = 0;
    for (const { s, o } of lines) if (o !== e && hits(r, s, 0)) n++;
    return n;
  };
  const allLines = () => owners.flatMap((o) => segsOf(o.points).map((s) => ({ s, o })));

  // kinks
  for (let pass = 0; pass < 2; pass++)
    for (const e of edges) {
      const p = e.points;
      const n = p.length;
      if (n < 4) continue;
      if (len(p[1]!, p[2]!) < SHORT && len(p[0]!, p[1]!) >= 1) {
        const from = box.get(e.from);
        const d = { x: p[2]!.x - p[1]!.x, y: p[2]!.y - p[1]!.y };
        const moved = { x: p[0]!.x + d.x, y: p[0]!.y + d.y };
        // a trunk out of one port: the edges sharing its first three segments move together
        const mine = edges.filter((o) => o.points.length >= 4 && [0, 1, 2, 3].every((i) => same(o.points[i]!, p[i]!)));
        // a label on the run that moves goes with it
        const label =
          e.label && near(centre(e.label), [p[0]!, p[1]!]) <= 1 && near(centre(e.label), [p[2]!, p[3]!]) > 1
            ? { ...e.label, x: e.label.x + d.x, y: e.label.y + d.y }
            : undefined;
        if (
          from &&
          (!label || mine.length === 1) &&
          portClear(from, p[0]!, moved, mine) &&
          runClear(e, mine, [[moved, p[3]!]], segsOf(p.slice(0, 4))) &&
          (!label || labelFits(e, label))
        ) {
          for (const o of mine) o.points = [{ ...moved }, ...o.points.slice(3)];
          if (label) e.label = label;
          continue;
        }
      }
      if (len(p[n - 3]!, p[n - 2]!) < SHORT && len(p[n - 2]!, p[n - 1]!) >= 1) {
        const to = box.get(e.to);
        const d = { x: p[n - 3]!.x - p[n - 2]!.x, y: p[n - 3]!.y - p[n - 2]!.y };
        const moved = { x: p[n - 1]!.x + d.x, y: p[n - 1]!.y + d.y };
        // a trunk into one port: the edges sharing its last three segments move together
        const mine = edges.filter((o) => {
          const m = o.points.length;
          return m >= 4 && [1, 2, 3].every((i) => same(o.points[m - i]!, p[n - i]!));
        });
        const start = mine.reduce(
          (q, o) => {
            const r = o.points[o.points.length - 4]!;
            return len(r, moved) < len(q, moved) ? r : q;
          },
          p[n - 4]!,
        );
        const label =
          e.label && near(centre(e.label), [p[n - 2]!, p[n - 1]!]) <= 1 && near(centre(e.label), [p[n - 4]!, p[n - 3]!]) > 1
            ? { ...e.label, x: e.label.x + d.x, y: e.label.y + d.y }
            : undefined;
        if (
          to &&
          (!label || mine.length === 1) &&
          portClear(to, p[n - 1]!, moved, mine) &&
          runClear(
            e,
            mine,
            [[start, moved]],
            mine.flatMap((o) => segsOf(o.points.slice(-4))),
          ) &&
          (!label || labelFits(e, label))
        ) {
          for (const o of mine) o.points = [...o.points.slice(0, o.points.length - 3), { ...moved }];
          if (label) e.label = label;
        }
      }
    }
  /** a label moved with its run: crossed by no more lines than where it was */
  function labelFits(e: EdgeLayout, r: Rect): boolean {
    const lines = allLines();
    const now = labelCost(e, r, lines);
    return now !== undefined && now <= (labelCost(e, e.label!, lines) ?? Infinity);
  }

  // labels onto their own edges
  const onRoute = (e: EdgeLayout, r: Rect) => segsOf(e.points).some((s) => near(centre(r), s) <= 1.5);
  /** the clearest place for `e`'s label on segment `s`, nearest `want`, at most `limit` lines across it */
  const spotOn = (e: EdgeLayout, s: Seg, want: Point, limit: number, lines: { s: Seg; o: Owner }[]) => {
    const l = e.label!;
    const [a, b] = s;
    const steps = Math.max(1, Math.ceil(len(a, b) / 4));
    let best: { r: Rect; n: number; d: number } | undefined;
    for (let k = 0; k <= steps; k++) {
      const c = { x: a.x + ((b.x - a.x) * k) / steps, y: a.y + ((b.y - a.y) * k) / steps };
      const r = { x: c.x - l.w / 2, y: c.y - l.h / 2, w: l.w, h: l.h };
      const n = labelCost(e, r, lines);
      if (n === undefined || n > limit) continue;
      const d = Math.hypot(c.x - want.x, c.y - want.y);
      if (!best || n < best.n || (n === best.n && d < best.d)) best = { r, n, d };
    }
    return best;
  };
  for (const e of edges) {
    const l = e.label;
    if (!l || onRoute(e, l)) continue;
    const lines = allLines();
    const limit = labelCost(e, l, lines) ?? Infinity;
    const want = centre(l);
    let best: { r: Rect; n: number; d: number } | undefined;
    for (const s of segsOf(e.points)) {
      const spot = spotOn(e, s, want, limit, lines);
      if (spot && (!best || spot.n < best.n || (spot.n === best.n && spot.d < best.d))) best = spot;
    }
    if (best) {
      e.label = best.r;
      continue;
    }
    // no room on its line: slide one of its runs aside, as little as makes room
    const p = e.points;
    slide: for (let shift = 1; shift <= SLIDE; shift++)
      for (const sign of [1, -1]) {
        for (let i = 0; i + 1 < p.length; i++) {
          const a = p[i]!;
          const b = p[i + 1]!;
          if (len(a, b) < l.w / 2) continue;
          const d = level(a, b) ? { x: 0, y: sign * shift } : { x: sign * shift, y: 0 };
          const q = p.map((pt, j) => (j === i || j === i + 1 ? { x: pt.x + d.x, y: pt.y + d.y } : pt));
          // the runs either side change length only: never turn back
          const turnsBack = (j: number) => {
            if (j < 0 || j + 1 >= p.length) return false;
            const before = { x: p[j + 1]!.x - p[j]!.x, y: p[j + 1]!.y - p[j]!.y };
            const after = { x: q[j + 1]!.x - q[j]!.x, y: q[j + 1]!.y - q[j]!.y };
            return before.x * after.x + before.y * after.y < 0;
          };
          if (turnsBack(i - 1) || turnsBack(i + 1)) continue;
          if (i === 0 && !(box.get(e.from) && portClear(box.get(e.from)!, p[0]!, q[0]!, [e]))) continue;
          if (i + 1 === p.length - 1 && !(box.get(e.to) && portClear(box.get(e.to)!, p[i + 1]!, q[i + 1]!, [e]))) continue;
          const lo = Math.max(0, i - 1);
          const hi = Math.min(p.length - 1, i + 2);
          if (!runClear(e, [e], segsOf(q.slice(lo, hi + 1)), segsOf(p.slice(lo, hi + 1)))) continue;
          const spot = spotOn(
            e,
            [q[i]!, q[i + 1]!],
            want,
            limit,
            lines.filter((x) => x.o !== e),
          );
          if (!spot) continue;
          e.points = q.filter((pt, j) => j === 0 || !same(pt, q[j - 1]!));
          e.label = spot.r;
          break slide;
        }
      }
  }
}

function contain(layout: ChartLayout): ChartLayout {
  const xs: number[] = [0];
  const ys: number[] = [0];
  const xe: number[] = [layout.width];
  const ye: number[] = [layout.height];
  const rect = (r: Rect) => {
    xs.push(r.x);
    ys.push(r.y);
    xe.push(r.x + r.w);
    ye.push(r.y + r.h);
  };
  const point = (p: Point, r = 0) => rect({ x: p.x - r, y: p.y - r, w: 2 * r, h: 2 * r });
  for (const e of layout.edges) {
    for (const p of e.points) point(p);
    if (e.label) rect(e.label);
  }
  for (const m of layout.initials) point(m.at, INITIAL_DOT / 2);
  const dx = -Math.min(...xs);
  const dy = -Math.min(...ys);
  if (dx === 0 && dy === 0 && Math.max(...xe) <= layout.width && Math.max(...ye) <= layout.height) return layout;
  const move = (p: Point) => {
    p.x += dx;
    p.y += dy;
  };
  for (const b of layout.boxes) if (b.kind !== "root") move(b.rect);
  for (const e of layout.edges) {
    e.points.forEach(move);
    if (e.label) move(e.label);
  }
  for (const m of layout.initials) {
    move(m.at);
    m.points.forEach(move);
  }
  layout.width = Math.max(...xe) + dx;
  layout.height = Math.max(...ye) + dy;
  const root = layout.boxes.find((b) => b.kind === "root");
  if (root) root.rect = { x: 0, y: 0, w: layout.width, h: layout.height };
  return layout;
}

// ──────────────────────────────── routing ────────────────────────────────

interface RouteContext {
  root: StateNode;
  down: boolean;
  sp: Spacing;
  opts: LayoutOptions;
  infos: Map<StateNode, ContainerInfo>;
  abs: Map<StateNode, Rect>;
  drawn: (s: StateNode) => StateNode;
  transitions: TransitionNode[];
  collapsed: ReadonlySet<StateNode>;
}

/** Which side of a box an edge attaches to (canonical: "far" = towards later layers). */
type Side = "near" | "far" | "bottom";

interface Attachment {
  side: Side;
  /** sort key: where the other end is */
  key: number;
  /** assigned position along the side (canonical) */
  at: number;
  /** room the edge wants beside its port: its label's width across the layers (down), or 0 */
  room: number;
  /** the width of the slot it got */
  slot?: number;
  /** a self loop: keeps its room even when the side is too short for every label */
  loop?: boolean;
  /** spread evenly over its side (labels too wide to sit side by side), not in a slot of its label's width */
  spread?: boolean;
}

/**
 * How an edge runs, relative to the layers of the container that routes it:
 *   forward   source layer < target layer
 *   reversed  source layer > target layer (leaves backwards, arrow on the target's far side)
 *   same      same layer (a short loop through the gap after it)
 *   regions   between regions of a parallel state (a lane below the regions)
 */
type Route = "forward" | "reversed" | "same" | "regions" | "self" | "to-ancestor" | "to-descendant";

interface Pending {
  transition: TransitionNode;
  target: StateNode;
  from: StateNode;
  to: StateNode;
  route: Route;
  container: StateNode;
  start?: Attachment;
  end?: Attachment;
  lane?: number;
  /** channel index per gap key ("<container>|<gap>", or "<container>|R" for the right margin) */
  channels: Map<string, number>;
}

function routeEdges(ctx: RouteContext): Pick<ChartLayout, "edges" | "initials" | "inside"> {
  const { down, sp, infos, abs, drawn } = ctx;
  const R = (s: StateNode): Rect => tr(abs.get(s)!, down); // canonical rectangle
  const inside = new Map<StateNode, TransitionNode[]>();
  const addInside = (s: StateNode, t: TransitionNode) => {
    const list = inside.get(s) ?? inside.set(s, []).get(s)!;
    if (!list.includes(t)) list.push(t);
  };
  /** canonical origin of a container's content area */
  const contentOrigin = (c: StateNode): Point => {
    const info = infos.get(c)!;
    const r = abs.get(c)!;
    return tp({ x: r.x + info.content.x, y: r.y + info.content.y }, down);
  };
  const layerOf = (c: StateNode, child: StateNode) => infos.get(c)!.nodes.get(child)!.layer;
  const labelCanon = (t: TransitionNode): Size => {
    const l = ctx.opts.labelSize(t);
    return down ? { w: l.h, h: l.w } : l;
  };

  // ── 1. classify every (transition, target) pair ──
  const pending: Pending[] = [];
  for (const t of ctx.transitions) {
    const from = drawn(t.source);
    if (!t.targets.length) {
      addInside(from, t);
      continue;
    }
    for (const target of t.targets) {
      const to = drawn(target);
      const base = { transition: t, target, from, to, channels: new Map<string, number>() };
      if (from === to) {
        if (t.source === target && !ctx.collapsed.has(from)) pending.push({ ...base, route: "self", container: from });
        else addInside(from, t);
        continue;
      }
      if (within(from, to)) {
        pending.push({ ...base, route: "to-ancestor", container: to });
        continue;
      }
      if (within(to, from)) {
        pending.push({ ...base, route: "to-descendant", container: from });
        continue;
      }
      let c = from.parent!;
      while (!within(to, c)) c = c.parent!;
      if (infos.get(c)!.kind === "parallel") {
        pending.push({ ...base, route: "regions", container: c });
        continue;
      }
      const a = layerOf(c, childOf(c, from)!);
      const b = layerOf(c, childOf(c, to)!);
      pending.push({ ...base, route: b > a ? "forward" : b < a ? "reversed" : "same", container: c });
    }
  }

  // ── 2. ports: attachments per box side, spread evenly, ordered by where the other end is ──
  const attachments = new Map<string, Attachment[]>();
  const attach = (box: StateNode, side: Side, key: number, room = 0): Attachment => {
    const a: Attachment = { side, key, at: 0, room };
    const k = `${box.id}|${side}`;
    (attachments.get(k) ?? attachments.set(k, []).get(k)!).push(a);
    return a;
  };
  const boxOf = new Map<Attachment, StateNode>();
  const at = (box: StateNode, side: Side, key: number, room = 0) => {
    const a = attach(box, side, key, room);
    boxOf.set(a, box);
    return a;
  };
  const cy = (s: StateNode) => R(s).y + R(s).h / 2;
  const cx = (s: StateNode) => R(s).x + R(s).w / 2;
  // hierarchy-aware exits: leave nested boxes on one side without crossing their siblings
  const visibleKids = (P: StateNode) => (P.kind === "parallel" ? P.children : [...P.children, ...P.history]);
  const escapes = new Map<StateNode, number>();
  const gutter = (P: StateNode, y: number) => {
    const i = escapes.get(P) ?? 0;
    escapes.set(P, i + 1);
    const PR = R(P);
    const top = contentOrigin(P).y - sp.padding / 2;
    const bottom = PR.y + PR.h - sp.padding / 2;
    return { gy: Math.abs(y - top) <= Math.abs(y - bottom) ? top : bottom, off: sp.edge * (0.6 + (i % 3) * 0.4) };
  };
  /** From `start` on a side of `from` (dir +1 = far, −1 = near) out through the same side of its ancestor `upTo`;
   *  a detour around a sibling takes the gutter on the side of `toward`, where the edge goes on (else of where it is) */
  const exit = (from: StateNode, upTo: StateNode, start: Point, dir: 1 | -1, toward?: number): Point[] => {
    const pts = [start];
    let cur = from;
    let p = start;
    while (cur !== upTo) {
      const P = cur.parent!;
      const PR = R(P);
      const cr = R(cur);
      const border = dir > 0 ? PR.x + PR.w : PR.x;
      const blocked = visibleKids(P).some((k) => {
        if (k === cur) return false;
        const r = R(k);
        const beyond = dir > 0 ? r.x >= cr.x + cr.w - 0.5 : r.x + r.w <= cr.x + 0.5;
        return beyond && r.y - 2 < p.y && p.y < r.y + r.h + 2;
      });
      if (blocked) {
        const { gy, off } = gutter(P, toward ?? p.y);
        // forward, past the labels at the start of the gap after its layer first: its own label sits there
        const info = infos.get(P);
        const l = info?.nodes.get(cur)?.layer;
        const zone =
          dir > 0 && info && l !== undefined && l < info.layers.length - 1
            ? contentOrigin(P).x + info.layerX[l]! + info.layerW[l]! + info.gapLabel[l]! - (cr.x + cr.w)
            : 0;
        const xe = dir > 0 ? cr.x + cr.w + Math.max(0, zone) + off : cr.x - off;
        pts.push({ x: xe, y: p.y }, { x: xe, y: gy });
        p = { x: border, y: gy };
      } else p = { x: border, y: p.y };
      pts.push(p);
      cur = P;
    }
    return pts;
  };
  /** Through `upTo`'s side into `end` on the same side of `to` (the reverse of an exit; `toward`: where it comes from). */
  const enter = (to: StateNode, upTo: StateNode, end: Point, dir: 1 | -1, toward?: number) => exit(to, upTo, end, dir, toward).reverse();
  const trunkOf = (p: Pending) => (p.to.parent === p.container ? infos.get(p.container)!.trunks.get(p.to) : undefined);
  /** forward edges to the next layer out of boxes nested in a child, per (child, target) */
  const outOfNested = new Map<string, number>();
  /** the corridor (dummy chain) a long edge between siblings' subtrees runs through, or none */
  const chainOf = (p: Pending) => {
    const c = p.container;
    const [early, late] = p.route === "reversed" ? [p.to, p.from] : [p.from, p.to];
    return infos.get(c)!.chains.get(`${childOf(c, early)!.id}→${childOf(c, late)!.id}`);
  };
  /**
   * Long forward edges that merge: into a trunk (from many children into one), or from one box to
   * one box through a corridor (a check's several refusals). Past where they join they run as one
   * line, in one channel per gap, and arrive at one port; each still leaves from a port of its own.
   */
  const bundleOf = (p: Pending): string | undefined => {
    if (p.route !== "forward") return undefined;
    if (trunkOf(p)) return `trunk ${p.to.id}`;
    // keyed by the child it leaves: edges from boxes nested in one child merge once out of it
    const key = `${childOf(p.container, p.from)!.id} ${p.to.id}`;
    if (chainOf(p)?.length) return key;
    // to the next layer: edges out of boxes nested in one child, two or more into one box, merge
    // in the gap they come into (a direct one is straight already, merging would bend it)
    return (outOfNested.get(key) ?? 0) > 1 ? `out ${key}` : undefined;
  };
  /** the gap a bundle's edges join in: past it they run in one channel (out of nested boxes: in it) */
  const joins = (p: Pending, a: number) => (bundleOf(p)?.startsWith("out ") ? a - 1 : a);
  const bundlePorts = new Map<string, Attachment>();
  for (const p of pending) {
    if (p.route !== "forward" || trunkOf(p) || chainOf(p)?.length || p.to.parent !== p.container) continue;
    const A = childOf(p.container, p.from)!;
    if (A === p.from) continue;
    const key = `${A.id} ${p.to.id}`;
    outOfNested.set(key, (outOfNested.get(key) ?? 0) + 1);
  }
  /** edges through one corridor that don't merge (a bundle, and a back edge the other way) each keep
   *  a lane of their own across it, so none runs on another and splits off just before its arrow */
  const lane = new Map<Pending, number>();
  const sharing = new Map<LNode[], string[]>();
  const laneKey = (p: Pending) => bundleOf(p) ?? `edge ${pending.indexOf(p)}`;
  for (const p of pending) {
    if (p.route !== "forward" && p.route !== "reversed") continue;
    const chain = chainOf(p);
    if (!chain?.length || trunkOf(p)) continue;
    const keys = sharing.get(chain) ?? sharing.set(chain, []).get(chain)!;
    if (!keys.includes(laneKey(p))) keys.push(laneKey(p));
  }
  for (const p of pending) {
    const chain = (p.route === "forward" || p.route === "reversed") && !trunkOf(p) ? chainOf(p) : undefined;
    const keys = chain && sharing.get(chain);
    if (keys) lane.set(p, (keys.indexOf(laneKey(p)) - (keys.length - 1) / 2) * sp.edge);
  }
  /** a forward edge whose label fans out: the height (canonical across) of its label, where it runs
   *  through the gap after its source; its transition's other targets' edges share its port's spacing */
  const fanY = (p: Pending): number | undefined => {
    if (p.route !== "forward" || p.from.parent !== p.container || p.target !== p.transition.targets[0]) return undefined;
    const at = infos.get(p.container)!.fanLabels.get(p.transition);
    return at === undefined ? undefined : contentOrigin(p.container).y + at;
  };
  const fansOut = (p: Pending) =>
    p.route === "forward" && p.from.parent === p.container && infos.get(p.container)!.fanLabels.has(p.transition);
  /** where a forward edge crosses the next layer: its corridor's (or trunk's) first dummy, else its target */
  const next = (p: Pending) => {
    const first = chainOf(p)?.[0];
    if (first) return contentOrigin(p.container).y + first.y + first.h / 2 + (lane.get(p) ?? 0);
    // into a box nested in a sibling: where its way in reaches that sibling's side (straight in, or
    // round a gutter), worked out without taking a gutter slot
    const B = childOf(p.container, p.to)!;
    if (B === p.to) return cy(p.to);
    const saved = new Map(escapes);
    const T = R(p.to);
    const y = enter(p.to, B, { x: T.x, y: cy(p.to) }, -1, cy(p.from))[0]!.y;
    escapes.clear();
    for (const [k, v] of saved) escapes.set(k, v);
    return y;
  };
  for (const p of pending) {
    switch (p.route) {
      case "forward": {
        // ordered by where the edge goes next: its label when it fans out, else the first dummy of its
        // corridor, or its target. A label at the port (out of a nested box) needs room as wide (down)
        // or as tall (right) as itself; one that fans out leaves an edge spacing
        // (a leaf's ports are an edge spacing apart, its labels fan out or stack; a container's and a
        // nested box's labels sit at their ports, as wide or as tall as themselves)
        const leaf = p.from.parent === p.container && !infos.has(p.from);
        p.start = at(p.from, "far", fanY(p) ?? next(p), leaf ? sp.edge : labelCanon(p.transition).h + sp.label);
        const bundle = bundleOf(p);
        if (bundle) {
          const last = (trunkOf(p) ?? chainOf(p))?.at(-1);
          const key = last ? contentOrigin(p.container).y + last.y : cy(childOf(p.container, p.from)!);
          p.end = bundlePorts.get(bundle) ?? bundlePorts.set(bundle, at(p.to, "near", key)).get(bundle)!;
        } else p.end = at(p.to, "near", cy(p.from));
        break;
      }
      case "reversed":
        p.start = at(p.from, "near", cy(p.to));
        p.end = at(p.to, "far", cy(p.from));
        break;
      case "same":
        p.start = at(p.from, "far", cy(p.to));
        p.end = at(p.to, "far", cy(p.from));
        break;
      case "regions":
        p.start = at(p.from, "bottom", cx(p.to));
        p.end = at(p.to, "bottom", cx(p.from));
        break;
      case "to-ancestor":
        p.start = at(p.from, "far", cy(p.from));
        break;
      case "to-descendant":
        p.end = at(p.to, "near", Number.NEGATIVE_INFINITY);
        break;
      case "self":
        // one slot on the far side, wide enough for the label to sit on the loop
        p.start = at(p.from, "far", cy(p.from), labelCanon(p.transition).h + sp.label + sp.edge);
        p.start.loop = true;
        break;
    }
  }
  /** where a forward edge leaving a nested box enters its container's gap: the end of its exit, worked
   *  out without taking a gutter slot (the real exit, routed later, takes it) */
  const leaves = (p: Pending): number => {
    const A = childOf(p.container, p.from)!;
    if (A === p.from) return p.start!.at;
    const saved = new Map(escapes);
    const S = R(p.from);
    const y = exit(p.from, A, { x: S.x + S.w, y: p.start!.at }, 1, next(p)).at(-1)!.y;
    escapes.clear();
    for (const [k, v] of saved) escapes.set(k, v);
    return y;
  };
  /** where an edge between sibling boxes reaches the box on the later layer: level with the port it
   *  leaves from, or with the last dummy of its corridor */
  const arrives = new Map<Attachment, number | Attachment | (() => number)>();
  /** where an arrival's edge comes from, once the far sides' ports are placed */
  const from = (v: number | Attachment | (() => number)) => (typeof v === "number" ? v : typeof v === "function" ? v() : v.at);
  for (const p of pending) {
    if (p.route !== "forward" && p.route !== "reversed") continue;
    const fwd = p.route === "forward";
    const [early, late] = fwd ? [p.from, p.to] : [p.to, p.from];
    const c = p.container;
    // a nested end may detour around siblings: an edge into a nested box is left alone, one out of
    // a nested box comes from where its exit leaves its container
    if (late.parent !== c || (!fwd && early.parent !== c)) continue;
    const last = (fwd && trunkOf(p)?.at(-1)) || chainOf(p)?.at(-1);
    // (read when the arrival is placed: labels go level with their ports, and corridors with their labels, first)
    const level = last ? () => contentOrigin(c).y + last.y + last.h / 2 + (lane.get(p) ?? 0) : undefined;
    if (fwd) arrives.set(p.end!, level ?? (fanY(p) !== undefined ? () => fanY(p)! : early.parent === c ? p.start! : () => leaves(p)));
    else arrives.set(p.start!, level ?? p.end!);
  }
  /** free room (canonical, across the layers) beside a box: to its neighbours in its layer, or its container's content edge */
  const besides = (box: StateNode) => {
    const parent = box.parent;
    const pinfo = parent && infos.get(parent);
    if (!parent || !pinfo || pinfo.kind === "parallel") return { before: 0, after: 0 };
    const r = R(box);
    const P = R(parent);
    let lo = contentOrigin(parent).y;
    let hi = P.y + P.h - sp.padding;
    const layer = pinfo.nodes.get(box)?.layer;
    for (const [k, n] of pinfo.nodes) {
      if (k === box || n.layer !== layer) continue;
      const o = R(k);
      if (o.y + o.h <= r.y) lo = Math.max(lo, o.y + o.h + sp.label);
      else if (o.y >= r.y + r.h) hi = Math.min(hi, o.y - sp.label);
    }
    return { before: a0(r.y - lo), after: a0(hi - (r.y + r.h)) };
  };
  const range = new Map<Attachment[], { start: number; span: number }>();
  for (const list of attachments.values()) {
    list.sort((a, b) => a.key - b.key);
    const box = boxOf.get(list[0]!)!;
    const r = R(box);
    const info = infos.get(box);
    // on containers, keep ports clear of the header band
    const headerAcross = info && !down ? info.header : 0;
    const headerAlong = info && down ? info.header : 0;
    const span = a0(list[0]!.side === "bottom" ? r.w - headerAlong : r.h - headerAcross);
    const start = list[0]!.side === "bottom" ? r.x + headerAlong : r.y + headerAcross;
    let rooms = list.map((a) => Math.max(a.room, sp.edge));
    let total = rooms.reduce((x, y) => x + y, 0);
    const loops = list.filter((a) => a.loop).reduce((x, a) => x + Math.max(a.room, sp.edge), 0);
    const others = list.filter((a) => !a.loop).length;
    if (total > span && loops > 0 && loops + others * sp.edge <= span) {
      // too short for every label: self loops keep their room (their label sits on them), the other
      // ports share the rest evenly (their labels slide along their edges instead)
      rooms = list.map((a) => (a.loop ? Math.max(a.room, sp.edge) : (span - loops) / others));
      total = span;
    }
    if (list.some((a) => a.room > 0) && total <= span) {
      // ports in slots as wide as their labels, each as close to where its edge goes as the others
      // allow, so it can run straight on; a label may reach past the box into free space beside it
      const { before, after } = besides(box);
      const lo = start + Math.max(sp.edge, rooms[0]! / 2 - (list[0]!.loop ? 0 : before));
      const hi = start + span - Math.max(sp.edge, rooms.at(-1)! / 2 - (list.at(-1)!.loop ? 0 : after));
      const seps = rooms.map((w, i) => (i ? (rooms[i - 1]! + w) / 2 : 0));
      const placed =
        row(
          list.map((a) => a.key),
          seps,
          lo,
          hi,
        ) ?? centred(rooms, start, span);
      list.forEach((a, i) => {
        a.at = placed[i]!;
        a.slot = rooms[i]!;
      });
    } else
      list.forEach((a, i) => {
        a.at = start + span * ((i + 1) / (list.length + 1));
        a.slot = span / (list.length + 1);
        a.spread = true;
      });
    range.set(list, { start, span });
  }
  // a label that fans out goes level with the port its edge really leaves from (the layout's port could
  // only be guessed: other edges' ends share the side), when that keeps it clear of the gap's other
  // labels; the smallest moves first. Its edge then leaves straight, without a jog
  {
    const groups = new Map<string, Pending[]>();
    for (const p of pending) {
      if (fanY(p) === undefined) continue;
      const key = `${p.container.id}|${layerOf(p.container, p.from)}`;
      (groups.get(key) ?? groups.set(key, []).get(key)!).push(p);
    }
    for (const list of groups.values()) {
      const half = (p: Pending) => labelCanon(p.transition).h / 2;
      const order = [...list].sort((a, b) => Math.abs(a.start!.at - fanY(a)!) - Math.abs(b.start!.at - fanY(b)!));
      for (const p of order) {
        const y = p.start!.at;
        if (Math.abs(y - fanY(p)!) < 0.01) continue;
        const clear = list.every((o) => o === p || Math.abs(fanY(o)! - y) >= half(o) + half(p) + sp.label - 0.01);
        if (clear) infos.get(p.container)!.fanLabels.set(p.transition, y - contentOrigin(p.container).y);
      }
    }
  }
  // a corridor that runs at one level, from a label that fans out, takes its lane from the label (when
  // that is within its reach), so the edge runs on straight from its label
  for (const p of pending) {
    const y = fanY(p);
    const chain = y === undefined || trunkOf(p) ? undefined : chainOf(p);
    if (y === undefined || !chain?.length || chain.some((d) => Math.abs(d.y - chain[0]!.y) > 0.01)) continue;
    const off = y - (contentOrigin(p.container).y + chain[0]!.y + chain[0]!.h / 2);
    if (Math.abs(off) <= chain[0]!.h / 2 + sp.edge) lane.set(p, off);
  }
  // the last mile: a port where its edge arrives moves to meet it, so the edge runs straight in
  // (between its neighbours, and off a final's rounded ends; a history circle keeps its ports)
  for (const list of attachments.values()) {
    const box = boxOf.get(list[0]!)!;
    if (list[0]!.side !== "near" || box.kind === "history") continue;
    const r = R(box);
    const { start, span } = range.get(list)!;
    const inset = box.kind === "final" ? (down ? r.w / 2 : r.h / 4) : sp.edge;
    // every port as close to where its edge arrives as the others allow (ordered by that, so the
    // edges coming in don't cross); a port nothing arrives at keeps its place as its wish
    const want = (a: Attachment) => {
      const v = arrives.get(a);
      return v === undefined ? a.at : from(v);
    };
    // the places they had, ascending, go to them in the order they arrive
    const places = list.map((a) => a.at).sort((x, y) => x - y);
    list.sort((a, b) => want(a) - want(b) || a.key - b.key);
    list.forEach((a, i) => {
      a.at = places[i]!;
    });
    if (span - 2 * inset >= (list.length - 1) * sp.edge) {
      const placed = row(
        list.map(want),
        list.map((_, i) => (i ? sp.edge : 0)),
        start + inset,
        start + span - inset,
      );
      if (placed)
        list.forEach((a, i) => {
          a.at = placed[i]!;
        });
    }
    list.forEach((a) => {
      const v = arrives.get(a);
      if (v === undefined) return;
      const want = from(v);
      // still short: the port it leaves from slides within its slot to meet it
      // (in a row of label slots, within its slot; in an evenly spread row, up to its neighbours)
      if (typeof v === "object" && Math.abs(a.at - want) > 0.5 && boxOf.get(v)!.kind !== "history") {
        const reach = Math.max(0, (v.slot ?? 0) - sp.edge) / (v.spread ? 1 : 2);
        const side = attachments.get(`${boxOf.get(v)!.id}|${v.side}`)!;
        const k = side.indexOf(v);
        const own = range.get(side)!; // and on its box's side, clear of the corners
        const lo = Math.max(v.at - reach, own.start + sp.edge, k > 0 ? side[k - 1]!.at + sp.edge : Number.NEGATIVE_INFINITY);
        const hi = Math.min(
          v.at + reach,
          own.start + own.span - sp.edge,
          k + 1 < side.length ? side[k + 1]!.at - sp.edge : Number.POSITIVE_INFINITY,
        );
        if (lo <= hi) v.at = Math.min(hi, Math.max(lo, a.at));
      }
    });
  }

  // a corridor that runs at one level takes its lane from the port it arrives at (when that is within
  // reach), so it goes in without a jog before the arrowhead
  for (const p of pending) {
    if (p.route !== "forward" && p.route !== "reversed") continue;
    if (p.route === "forward" && trunkOf(p)) continue;
    const chain = chainOf(p);
    const arrival = p.route === "forward" ? p.end : p.start;
    if (!chain?.length || !arrival || chain.some((d) => Math.abs(d.y - chain[0]!.y) > 0.01)) continue;
    const off = arrival.at - (contentOrigin(p.container).y + chain[0]!.y + chain[0]!.h / 2);
    if (Math.abs(off) <= chain[0]!.h / 2 + sp.edge) lane.set(p, off);
  }

  // ── 3. bend channels per gap (in order of the source port) and lanes per parallel state ──
  const channelUse = new Map<string, Pending[]>();
  const useChannel = (p: Pending, key: string) => (channelUse.get(key) ?? channelUse.set(key, []).get(key)!).push(p);
  /** past the gap where it joins, an edge of a bundle runs in the bundle's one channel */
  const bundleRuns = new Map<string, Pending[]>();
  for (const p of pending) {
    const c = p.container;
    if (p.route === "forward" || p.route === "reversed") {
      const a = layerOf(c, childOf(c, p.from)!);
      const b = layerOf(c, childOf(c, p.to)!);
      const bundle = bundleOf(p);
      for (let g = Math.min(a, b); g < Math.max(a, b); g++) {
        const key = `${c.id}|${g}`;
        if (bundle && g > joins(p, a)) {
          const run = bundleRuns.get(`${bundle}|${key}`) ?? bundleRuns.set(`${bundle}|${key}`, []).get(`${bundle}|${key}`)!;
          run.push(p);
          if (run.length > 1) continue;
        }
        useChannel(p, key);
      }
    } else if (p.route === "same") {
      const a = layerOf(c, childOf(c, p.from)!);
      useChannel(p, a < infos.get(c)!.layers.length - 1 ? `${c.id}|${a}` : `${c.id}|R`);
    }
  }
  // order bends in a gap so parallel runs don't cross: an edge going down bends further out the
  // higher it starts; an edge going up, the lower it starts (canonical: "out" = towards the next layer)
  /** where an edge comes into gap `g` and where it goes out of it (canonical y, earlier layer first):
   *  at its ports in the gaps next to its ends (a forward edge out of a nested box where its exit
   *  leaves its container), at its corridor's dummies in the gaps between */
  const ends = (p: Pending, g?: number) => {
    const c = p.container;
    const fwd = p.route !== "reversed";
    let s0 = fwd ? (fanY(p) ?? leaves(p)) : p.end!.at;
    let s1 = fwd ? p.end!.at : p.start!.at;
    const chain = (p.route === "forward" || p.route === "reversed") && g !== undefined ? chainOf(p) : undefined;
    if (chain?.length) {
      const lo = layerOf(c, childOf(c, fwd ? p.from : p.to)!);
      const at = (d: LNode) => contentOrigin(c).y + d.y + d.h / 2 + (lane.get(p) ?? 0);
      if (g! > lo) s0 = at(chain[g! - lo - 1]!);
      if (g! - lo < chain.length) s1 = at(chain[g! - lo]!);
    }
    return { s0, s1 };
  };
  for (const [key, list] of channelUse) {
    const gap = Number(key.slice(key.lastIndexOf("|") + 1));
    list.sort((p, q) => {
      const a = ends(p, Number.isNaN(gap) ? undefined : gap);
      const b = ends(q, Number.isNaN(gap) ? undefined : gap);
      const downA = a.s1 >= a.s0;
      const downB = b.s1 >= b.s0;
      if (downA !== downB) return downA ? -1 : 1;
      return downA ? b.s0 - a.s0 || b.s1 - a.s1 : a.s0 - b.s0 || a.s1 - b.s1;
    });
    list.forEach((p, i) => {
      p.channels.set(key, i);
    });
  }
  for (const [k, [first, ...rest]] of bundleRuns) {
    const key = k.slice(k.lastIndexOf("|", k.lastIndexOf("|") - 1) + 1);
    for (const p of rest) p.channels.set(key, first!.channels.get(key)!);
  }
  // the fan: an edge whose label sits off its port jogs to it at the start of the gap, in a channel of
  // its own, ordered as the bend channels are so the jogs don't cross
  const fanIndex = new Map<Pending, number>();
  const fanUse = new Map<string, Pending[]>();
  for (const p of pending) {
    const y = fanY(p);
    if (y === undefined || Math.abs(y - p.start!.at) <= 0.5) continue;
    const key = `${p.container.id}|${layerOf(p.container, p.from)}`;
    (fanUse.get(key) ?? fanUse.set(key, []).get(key)!).push(p);
  }
  for (const list of fanUse.values()) {
    const span = (p: Pending) => ({ s0: p.start!.at, s1: fanY(p)! });
    list.sort((p, q) => {
      const a = span(p);
      const b = span(q);
      const downA = a.s1 >= a.s0;
      const downB = b.s1 >= b.s0;
      if (downA !== downB) return downA ? -1 : 1;
      return downA ? b.s0 - a.s0 || b.s1 - a.s1 : a.s0 - b.s0 || a.s1 - b.s1;
    });
    list.forEach((p, i) => {
      fanIndex.set(p, i);
    });
  }
  const laneUse = new Map<StateNode, Pending[]>();
  for (const p of pending) if (p.route === "regions") (laneUse.get(p.container) ?? laneUse.set(p.container, []).get(p.container)!).push(p);
  for (const list of laneUse.values()) {
    list.sort((p, q) => Math.abs(cx(p.from) - cx(p.to)) - Math.abs(cx(q.from) - cx(q.to)) || p.transition.order - q.transition.order);
    list.forEach((p, i) => {
      p.lane = i;
    });
  }

  const gapStart = (c: StateNode, g: number) => {
    const info = infos.get(c)!;
    return contentOrigin(c).x + info.layerX[g]! + info.layerW[g]!;
  };
  const channelX = (p: Pending, c: StateNode, g: number) => {
    const info = infos.get(c)!;
    const last = info.layers.length - 1;
    if (g >= last) {
      const i = p.channels.get(`${c.id}|R`) ?? 0;
      return contentOrigin(c).x + info.layerX[last]! + info.layerW[last]! + (i + 1) * sp.edge;
    }
    const i = p.channels.get(`${c.id}|${g}`) ?? 0;
    return gapStart(c, g) + info.gapLabel[g]! + (i + 1) * sp.edge;
  };

  /** Horizontal run through layers lo…hi (canonical), bending in each gap's channel and passing dummies. */
  const corridor = (p: Pending, c: StateNode, lo: number, hi: number, yStart: number, yEnd: number): Point[] => {
    const info = infos.get(c)!;
    const A = childOf(c, p.route === "reversed" ? p.to : p.from)!;
    const B = childOf(c, p.route === "reversed" ? p.from : p.to)!;
    const chain = info.chains.get(`${A.id}→${B.id}`) ?? [];
    const pts: Point[] = [];
    let y = yStart;
    for (let g = lo; g < hi; g++) {
      const x = channelX(p, c, g);
      pts.push({ x, y });
      const next = g + 1 < hi ? chain[g - lo] : undefined;
      y = next ? contentOrigin(c).y + next.y + next.h / 2 + (lane.get(p) ?? 0) : yEnd;
      pts.push({ x, y });
      if (next) pts.push({ x: contentOrigin(c).x + info.layerX[g + 1]! + info.layerW[g + 1]!, y });
    }
    return pts;
  };
  const laneY = (c: StateNode, lane: number) => {
    const r = R(c);
    return r.y + r.h - sp.padding / 2 - (infos.get(c)!.lanes - lane) * sp.edge;
  };

  // ── 4. points (canonical); each edge names the segment its label prefers ──
  interface Routed {
    edge: EdgeLayout;
    points: Point[];
    prefer: number;
    /** across, where it leaves its source's far side (its label's slot centres on it) */
    port?: number;
    /** across, where its label sits when it fans out */
    fan?: number;
  }
  const routed: Routed[] = [];
  for (const p of pending) {
    const S = R(p.from);
    const T = R(p.to);
    let pts: Point[] = [];
    let prefer = 0; // index of the segment the label would like to sit on
    const c = p.container;
    switch (p.route) {
      case "forward": {
        const A = childOf(c, p.from)!;
        const B = childOf(c, p.to)!;
        const out = exit(p.from, A, { x: S.x + S.w, y: p.start!.at }, 1, next(p));
        const fy = fanY(p);
        const k = fanIndex.get(p);
        if (fy !== undefined && k !== undefined) {
          // the jog to its label, in its fan channel at the start of the gap
          const x = gapStart(c, layerOf(c, A)) + (k + 1) * sp.edge;
          out.push({ x, y: p.start!.at }, { x, y: fy });
        }
        const last = chainOf(p)?.at(-1);
        const inn = enter(p.to, B, { x: T.x, y: p.end!.at }, -1, last ? contentOrigin(c).y + last.y + last.h / 2 : out.at(-1)!.y);
        pts = [...out, ...corridor(p, c, layerOf(c, A), layerOf(c, B), out[out.length - 1]!.y, inn[0]!.y), ...inn];
        prefer = 0; // at the source: a label further along reads as belonging to something else
        break;
      }
      case "reversed": {
        // laid out like a forward edge from the target to the source, then reversed
        const A = childOf(c, p.from)!;
        const B = childOf(c, p.to)!;
        const out = exit(p.to, B, { x: T.x + T.w, y: p.end!.at }, 1, cy(p.from));
        const inn = enter(p.from, A, { x: S.x, y: p.start!.at }, -1);
        pts = [...out, ...corridor(p, c, layerOf(c, B), layerOf(c, A), out[out.length - 1]!.y, inn[0]!.y), ...inn].reverse();
        prefer = 0; // (reversed) at the source too
        break;
      }
      case "same": {
        const A = childOf(c, p.from)!;
        const B = childOf(c, p.to)!;
        const out = exit(p.from, A, { x: S.x + S.w, y: p.start!.at }, 1);
        const inn = enter(p.to, B, { x: T.x + T.w, y: p.end!.at }, 1);
        const x = channelX(p, c, layerOf(c, A));
        pts = [...out, { x, y: out[out.length - 1]!.y }, { x, y: inn[0]!.y }, ...inn];
        prefer = 0;
        break;
      }
      case "regions": {
        const x0 = p.start!.at;
        const x1 = p.end!.at;
        const ly = laneY(c, p.lane!);
        pts = [
          { x: x0, y: S.y + S.h },
          { x: x0, y: ly },
          { x: x1, y: ly },
          { x: x1, y: T.y + T.h },
        ];
        prefer = 1;
        break;
      }
      case "to-ancestor": {
        const out = exit(p.from, childOf(p.to, p.from)!, { x: S.x + S.w, y: p.start!.at }, 1);
        const last = out[out.length - 1]!;
        pts = [...out, { x: T.x + T.w - 2, y: last.y }];
        prefer = 0;
        break;
      }
      case "to-descendant": {
        // from just inside the container, along its top gutter, then down just before the target
        const B = childOf(p.from, p.to)!;
        const inn = enter(p.to, B, { x: T.x, y: p.end!.at }, -1);
        const first = inn[0]!;
        const gy = contentOrigin(p.from).y - sp.padding / 2;
        const fi = infos.get(p.from)!;
        const xg = fi.kind === "parallel" ? first.x - sp.edge : contentOrigin(p.from).x + fi.layerX[layerOf(p.from, B)]! - sp.edge;
        pts = [{ x: S.x + sp.padding / 3, y: gy }, { x: xg, y: gy }, { x: xg, y: first.y }, ...inn];
        prefer = 0;
        break;
      }
      case "self": {
        const out = sp.edge * SELF_OUT;
        // the loop's ends, as far apart as its label needs, within its slot
        const half = Math.max(sp.edge / 2, Math.min(labelCanon(p.transition).h + sp.label, p.start!.slot! - sp.edge) / 2);
        const yA = p.start!.at - half;
        const yB = p.start!.at + half;
        pts = [
          { x: S.x + S.w, y: yA },
          { x: S.x + S.w + out, y: yA },
          { x: S.x + S.w + out, y: yB },
          { x: S.x + S.w, y: yB },
        ];
        prefer = 1;
        break;
      }
    }
    const kind: EdgeKind =
      p.route === "forward" ? "forward" : p.route === "self" || p.route === "to-ancestor" || p.route === "to-descendant" ? p.route : "back";
    const simple = simplify(pts);
    // map the preferred segment through simplification: nearest segment to the original midpoint
    const a = pts[Math.min(prefer, pts.length - 2)]!;
    const b = pts[Math.min(prefer + 1, pts.length - 1)]!;
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    let best = 0;
    let bestD = Number.POSITIVE_INFINITY;
    for (let i = 0; i + 1 < simple.length; i++) {
      const d = distToSegment(mid, simple[i]!, simple[i + 1]!);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    const edge: EdgeLayout = {
      transition: p.transition,
      target: p.target,
      from: p.from,
      to: p.to,
      kind,
      points: simple.map((q) => tp(q, down)),
    };
    routed.push({
      edge,
      points: simple,
      prefer: best,
      port: p.start?.side === "far" && !p.start.loop ? p.start.at : undefined,
      fan: fanY(p),
    });
  }

  // ── 5. labels (canonical): on their own route — the preferred segment first, then the others,
  //       sliding along each; only then stepping aside ──
  const obstacles: Rect[] = [];
  for (const [s, r] of abs) {
    const info = infos.get(s);
    if (s === ctx.root) continue;
    if (!info) obstacles.push(tr(r, down));
    else if (info.header > 0) obstacles.push(tr({ x: r.x, y: r.y, w: r.w, h: info.header }, down));
  }
  const placed: Rect[] = [];
  // the labels that are part of the layering, packed into rows again from the ports their edges
  // really leave from (the layout's port model can be a little off), within the depth it reserved
  // for them; one that would need a row more is placed like the others, below
  const slotAlong = new Map<TransitionNode, number>();
  {
    const groups = new Map<
      string,
      { gap: number; reserved: number; items: { t: TransitionNode; at: number; half: number; depth: number }[] }
    >();
    const seen = new Set<TransitionNode>();
    for (const r of routed) {
      const t = r.edge.transition;
      if (seen.has(t)) continue;
      seen.add(t);
      const P = r.edge.from.parent;
      const pinfo = P && infos.get(P);
      const gap = pinfo?.labelSlots.get(t);
      if (!P || !pinfo || gap === undefined || r.port === undefined) continue;
      const key = `${P.id}|${gap}`;
      const group = groups.get(key) ?? groups.set(key, { gap, reserved: pinfo.gapLabel[gap]!, items: [] }).get(key)!;
      const size = labelCanon(t);
      group.items.push({ t, at: r.port, half: size.h / 2, depth: size.w + 2 * sp.label });
    }
    for (const { reserved, items } of groups.values()) {
      items.sort((a, b) => a.at - b.at);
      const rows: { end: number; depth: number; items: TransitionNode[] }[] = [];
      for (const item of items) {
        let row = rows.find((r) => r.end + sp.label <= item.at - item.half);
        if (!row) {
          row = { end: 0, depth: 0, items: [] };
          rows.push(row);
        }
        row.end = item.at + item.half;
        row.depth = Math.max(row.depth, item.depth);
        row.items.push(item.t);
      }
      let along = 0;
      for (const row of rows) {
        if (along + row.depth > reserved + 0.5) break;
        // each at its row's start, however much deeper the row's widest label makes it
        for (const t of row.items) slotAlong.set(t, along + sp.label + labelCanon(t).w / 2);
        along += row.depth;
      }
    }
  }
  /** the segments of every route, to keep a label from hiding a stretch of another edge */
  const runs = routed.flatMap((r) => r.points.slice(1).map((b, i) => ({ transition: r.edge.transition, a: r.points[i]!, b })));
  /** while true, a label may not lie along another edge's segment (crossing one is fine: a pill hides a dot of it) */
  let strict = true;
  let current: TransitionNode | undefined;
  const hides = (r: Rect) =>
    runs.some(({ transition, a, b }) => {
      if (transition === current) return false;
      // along the label's long side, inside it for more than a few px
      const alongX = r.w >= r.h;
      if (alongX ? Math.abs(a.y - b.y) > 0.01 : Math.abs(a.x - b.x) > 0.01) return false;
      const across = alongX ? a.y : a.x;
      if (alongX ? across <= r.y || across >= r.y + r.h : across <= r.x || across >= r.x + r.w) return false;
      const [lo, hi] = alongX ? [Math.min(a.x, b.x), Math.max(a.x, b.x)] : [Math.min(a.y, b.y), Math.max(a.y, b.y)];
      const [rlo, rhi] = alongX ? [r.x, r.x + r.w] : [r.y, r.y + r.h];
      return Math.min(hi, rhi) - Math.max(lo, rlo) > 4;
    });
  const free = (r: Rect) =>
    !placed.some((o) => overlaps(o, r)) && !obstacles.some((o) => overlaps(o, r)) && !(strict && hides(inflate(r, -2)));
  const labelled = new Set<TransitionNode>(); // a transition with several targets is labelled once
  // self loops first: their label has one place (on the loop); the others can slide along their edges
  const labelOrder = [...routed.filter((r) => r.edge.kind === "self"), ...routed.filter((r) => r.edge.kind !== "self")];
  for (const { edge, points, prefer, port, fan } of labelOrder) {
    const real = ctx.opts.labelSize(edge.transition);
    if (!(real.w > 0 && real.h > 0) || labelled.has(edge.transition)) continue;
    labelled.add(edge.transition);
    const size = labelCanon(edge.transition);
    const segs = points.slice(1).map((b, i) => [points[i]!, b] as const);
    // the preferred segment, then the ones next to it along the route (a label far from its source
    // reads as belonging to something else), longer ones first among equals
    const order = [
      prefer,
      ...segs
        .map((_, i) => i)
        .filter((i) => i !== prefer)
        .sort((i, j) => Math.abs(i - prefer) - Math.abs(j - prefer) || segLen(segs[j]!) - segLen(segs[i]!)),
    ];
    let chosen: Rect | undefined;
    const rectAt = (x: number, y: number): Rect => ({ x: x - size.w / 2, y: y - size.h / 2, w: size.w, h: size.h });
    current = edge.transition;
    // a label that fans out: in the band after its gap's fan, at its height, when its edge passes there
    const fanGap = edge.from.parent && fan !== undefined ? infos.get(edge.from.parent)!.nodes.get(edge.from)?.layer : undefined;
    if (fan !== undefined && fanGap !== undefined) {
      const P = edge.from.parent!;
      const x = gapStart(P, fanGap) + infos.get(P)!.gapFan[fanGap]! + sp.label + size.w / 2;
      const passes = segs.some(
        ([a, b]) => Math.abs(a.y - fan) < 0.5 && Math.abs(b.y - fan) < 0.5 && Math.min(a.x, b.x) <= x && x <= Math.max(a.x, b.x),
      );
      strict = false;
      const r = rectAt(x, fan);
      if (passes && free(inflate(r, 1))) chosen = r;
    }
    // a label that is part of the layering: its slot in the gap after its source, on its port, when
    // its edge does pass there and nothing else is in the way
    const P = edge.from.parent;
    const gap = P ? infos.get(P)?.labelSlots.get(edge.transition) : undefined;
    const along = slotAlong.get(edge.transition);
    if (!chosen && P && gap !== undefined && along !== undefined && port !== undefined) {
      // its row counts from its own box's far side (a box narrower than its layer has room after it)
      const x = R(edge.from).x + R(edge.from).w + along;
      const passes = segs.some(
        ([a, b]) => Math.abs(a.y - port) < 0.5 && Math.abs(b.y - port) < 0.5 && Math.min(a.x, b.x) <= x && x <= Math.max(a.x, b.x),
      );
      strict = false;
      const r = rectAt(x, port);
      if (passes && free(inflate(r, 1))) chosen = r;
    }
    // first clear of other edges, on the preferred segment only (a label further along reads as
    // belonging to something else); then anywhere, as close to the source as it goes
    for (strict of chosen ? [] : [true, false]) {
      const tried = strict ? [prefer] : order;
      for (const i of tried) {
        const [a, b] = segs[i]!;
        const horizontal = Math.abs(a.y - b.y) < 0.01;
        const room = horizontal ? Math.abs(b.x - a.x) - size.w : Math.abs(b.y - a.y) - size.h;
        if (room < 4) continue;
        // an edge between layers that runs straight from its port: the label just past the port first
        const len = segLen(segs[i]!);
        const nearPort =
          i === 0 && horizontal && (edge.kind === "forward" || edge.kind === "back") ? [(size.w / 2 + 2 * sp.label) / len] : [];
        for (const t of [...nearPort, 0.5, 0.3, 0.7, 0.15, 0.85]) {
          const r = rectAt(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
          // keep the label inside the segment's extent
          if (
            horizontal
              ? r.x < Math.min(a.x, b.x) || r.x + r.w > Math.max(a.x, b.x)
              : r.y < Math.min(a.y, b.y) || r.y + r.h > Math.max(a.y, b.y)
          )
            continue;
          if (free(inflate(r, 2))) {
            chosen = r;
            break;
          }
        }
        if (chosen) break;
      }
      // beside a segment, just clear of the line: either side, preferred segment first
      for (const i of chosen ? [] : tried) {
        const [a, b] = segs[i]!;
        const horizontal = Math.abs(a.y - b.y) < 0.01;
        const room = horizontal ? Math.abs(b.x - a.x) - size.w : Math.abs(b.y - a.y) - size.h;
        if (room < 0) continue;
        const off = (horizontal ? size.h : size.w) / 2 + 4;
        for (const t of [0.5, 0.3, 0.7]) {
          const mx = a.x + (b.x - a.x) * t;
          const my = a.y + (b.y - a.y) * t;
          for (const side of [1, -1]) {
            const r = horizontal ? rectAt(mx, my + side * off) : rectAt(mx + side * off, my);
            if (free(inflate(r, 2))) {
              chosen = r;
              break;
            }
          }
          if (chosen) break;
        }
        if (chosen) break;
      }
      if (!chosen && !strict) {
        // step aside from a segment, closest first: the preferred one, then the others
        const mid = (i: number) => {
          const [a, b] = segs[i]!;
          return { horizontal: Math.abs(a.y - b.y) < 0.01, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
        };
        for (const i of order) {
          const { horizontal, mx, my } = mid(i);
          const step = (horizontal ? size.h : size.w) + 4;
          for (const k of [1, -1, 2, -2, 3, -3, 4, -4, 5, -5]) {
            const r = horizontal ? rectAt(mx, my + k * step * 0.6) : rectAt(mx + k * step * 0.6, my);
            if (free(inflate(r, 2))) {
              chosen = r;
              break;
            }
          }
          if (chosen) break;
        }
        const { mx, my } = mid(prefer);
        chosen ??= rectAt(mx, my);
      }
      if (chosen) break;
    }
    placed.push(chosen!);
    edge.label = tr(chosen!, down);
  }

  // ── 6. initial markers: a dot just before each (drawn) initial target ──
  const initials: InitialMarker[] = [];
  for (const [c, info] of infos) {
    if (info.kind === "parallel" || !c.initial) continue;
    for (const target of c.initial.targets) {
      const to = drawn(target);
      if (!within(to, c) || to === c) continue;
      const T = R(to);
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
  }

  return { edges: routed.map((r) => r.edge), initials, inside };
}

const a0 = (n: number) => Math.max(0, n);

/** A row of slots as wide as `rooms`, centred on a side from `start` over `span`: each slot's middle. */
function centred(rooms: number[], start: number, span: number): number[] {
  let x = start + (span - rooms.reduce((a, b) => a + b, 0)) / 2;
  return rooms.map((w) => {
    x += w;
    return x - w / 2;
  });
}

/**
 * Positions for a row of ports in a fixed order: each as close to its wish as it can be (least
 * squares, each weighed by `weights[i]`, 1 when none), at least `seps[i]` after the one before it, all within [lo, hi]. Subtracting the
 * cumulative gaps turns it into an isotonic regression (pool adjacent violators), whose solution
 * clamped to the bounds is the bounded one. Undefined when the row is longer than its bounds.
 */
function row(wants: number[], seps: number[], lo: number, hi: number, weights?: number[]): number[] | undefined {
  const off: number[] = [];
  seps.forEach((g, i) => {
    off.push(i ? off[i - 1]! + g : 0);
  });
  const top = hi - (off.at(-1) ?? 0);
  if (top < lo - 0.01) return undefined;
  // pool adjacent violators, each wish weighed (a heavier one moves less)
  const blocks: { sum: number; w: number; n: number }[] = [];
  for (let i = 0; i < wants.length; i++) {
    const w = weights?.[i] ?? 1;
    blocks.push({ sum: (wants[i]! - off[i]!) * w, w, n: 1 });
    while (blocks.length > 1 && blocks.at(-2)!.sum / blocks.at(-2)!.w > blocks.at(-1)!.sum / blocks.at(-1)!.w) {
      const b = blocks.pop()!;
      blocks.at(-1)!.sum += b.sum;
      blocks.at(-1)!.w += b.w;
      blocks.at(-1)!.n += b.n;
    }
  }
  // a pooled run moves together: rather than all a little off their wishes (each a kink), one goes
  // exactly to its wish (the nearest, or the heaviest) and the others take their gaps from it, when
  // that keeps the run within the bounds and between its neighbours
  const q = blocks.map((b) => Math.min(top, Math.max(lo, b.sum / b.w)));
  let first = 0;
  blocks.forEach((b, i) => {
    if (b.n > 1) {
      let pin = first;
      for (let k = first; k < first + b.n; k++) {
        const d = (k: number) => Math.abs(wants[k]! - off[k]! - q[i]!) / (weights?.[k] ?? 1);
        if (d(k) < d(pin)) pin = k;
      }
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
const segLen = ([a, b]: readonly [Point, Point]) => Math.abs(b.x - a.x) + Math.abs(b.y - a.y);

function distToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inflate = (r: Rect, d: number): Rect => ({ x: r.x - d, y: r.y - d, w: r.w + 2 * d, h: r.h + 2 * d });

/** Straighten sub-pixel jogs, then drop repeated points and the middle of collinear runs. */
function simplify(input: Point[]): Point[] {
  const points = input.map((p) => ({ ...p }));
  // a jog of less than a pixel (ports that differ by rounding) only splits a straight line in two:
  // move the run of points sharing the jogged coordinate onto the previous point's
  for (let i = 1; i < points.length; i++)
    for (const axis of ["x", "y"] as const) {
      const d = Math.abs(points[i]![axis] - points[i - 1]![axis]);
      if (!(d > 0.01 && d < 1)) continue;
      const old = points[i]![axis];
      for (let j = i; j < points.length && Math.abs(points[j]![axis] - old) < 0.01; j++) points[j]![axis] = points[i - 1]![axis];
    }
  const out: Point[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 0.01 && Math.abs(last.y - p.y) < 0.01) continue;
    out.push(p);
    while (out.length >= 3) {
      const [a, b, c] = out.slice(-3) as [Point, Point, Point];
      const collinear =
        (Math.abs(a.x - b.x) < 0.01 && Math.abs(b.x - c.x) < 0.01) || (Math.abs(a.y - b.y) < 0.01 && Math.abs(b.y - c.y) < 0.01);
      if (!collinear) break;
      out.splice(out.length - 2, 1);
    }
  }
  return out;
}

/**
 * Greedy feedback arc set ordering (Eades, Lin & Smyth 1993), weighted: returns
 * each node's position in an order that keeps most edge weight pointing
 * forward. When no node is a source or a sink, a `preferred` node (the initial
 * child) goes first whatever its weights, so a cycle through the initial state
 * is drawn from it: a retry loop's heavier way back (paying → cart) must not
 * put `paying` before the `cart` the chart starts in. Deterministic: then the
 * most (out − in) weight, then input order.
 */
function feedbackArcOrder<N>(nodes: N[], edges: { from: N; to: N; weight: number }[], preferred: Set<N>): Map<N, number> {
  const left: N[] = [];
  const right: N[] = [];
  const remaining = new Set(nodes);
  const inW = (n: N) => edges.reduce((s, e) => s + (e.to === n && e.from !== n && remaining.has(e.from) ? e.weight : 0), 0);
  const outW = (n: N) => edges.reduce((s, e) => s + (e.from === n && e.to !== n && remaining.has(e.to) ? e.weight : 0), 0);
  const pick = (pred: (n: N) => boolean) => {
    const cands = nodes.filter((n) => remaining.has(n) && pred(n));
    return cands.find((n) => preferred.has(n)) ?? cands[0];
  };
  while (remaining.size) {
    let changed = true;
    while (changed) {
      changed = false;
      // sinks (nothing going out) go to the end — but never the preferred start while it has alternatives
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
