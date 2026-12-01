/**
 * The `<scxml-view>` layout, as plain data: every chart in the playground
 * lays out without overlapping siblings, boxes nest inside their parents,
 * edges start and end on their boxes, results are deterministic, and
 * autoCollapse folds large charts under a budget.
 */
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { Window } from "happy-dom";
import { compile, type Model, parseSCXML, type StateNode } from "../src/index.ts";
import {
  autoCollapse,
  type ChartLayout,
  type Direction,
  type Point,
  layoutChart,
  portalTransitions,
  type Rect,
} from "../src/view/layout.ts";

const domParser = new new Window().DOMParser() as unknown as DOMParser;
const NS = `xmlns="http://www.w3.org/2005/07/scxml" version="1.0" datamodel="ecmascript"`;
const CHARTS = new URL("../../../examples/playground/charts/", import.meta.url).pathname;

const load = async (text: string): Promise<Model> =>
  compile(parseSCXML(text, domParser), { loader: async (src) => Bun.file(`${CHARTS}${src.replace(/^.*\//, "")}`).text() });

const byId = (m: Model, id: string) => m.states.find((s) => s.id === id)!;

const lay = (
  model: Model,
  direction: Direction = "right",
  collapsed?: Set<StateNode>,
  extra: { maxWidth?: number; portals?: boolean; engine?: "nested" | "layered" } = {},
) =>
  layoutChart(model.root, {
    engine: extra.engine ?? (process.env.ENGINE as "layered" | undefined),
    direction,
    collapsed,
    maxWidth: extra.maxWidth,
    portals: extra.portals ? portalTransitions(model.root, collapsed) : undefined,
    measure: (s, folded) => ({ w: Math.max(64, s.id.length * 7.6 + 28), h: folded ? 48 : s.children.length ? 30 : 36 }),
    labelSize: (t) => ({ w: t.events.join(" ").length * 6.9 + 14, h: 20 }),
  });

const overlap = (a: Rect, b: Rect) => a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5;
const inside = (a: Rect, b: Rect) => a.x >= b.x - 0.5 && a.y >= b.y - 0.5 && a.x + a.w <= b.x + b.w + 0.5 && a.y + a.h <= b.y + b.h + 0.5;
const onBorder = (p: { x: number; y: number }, r: Rect) =>
  p.x >= r.x - 1.5 && p.x <= r.x + r.w + 1.5 && p.y >= r.y - 1.5 && p.y <= r.y + r.h + 1.5;

function check(layout: ChartLayout) {
  const rect = new Map(layout.boxes.map((b) => [b.node, b.rect]));
  for (const b of layout.boxes) {
    expect(b.rect.w).toBeGreaterThan(0);
    expect(b.rect.x).toBeGreaterThanOrEqual(-0.5);
    expect(b.rect.y).toBeGreaterThanOrEqual(-0.5);
    expect(b.rect.x + b.rect.w).toBeLessThanOrEqual(layout.width + 0.5);
    expect(b.rect.y + b.rect.h).toBeLessThanOrEqual(layout.height + 0.5);
    const parent = b.node.parent && rect.get(b.node.parent);
    if (parent) expect(inside(b.rect, parent)).toBe(true);
  }
  // siblings never overlap
  for (const a of layout.boxes)
    for (const b of layout.boxes) if (a !== b && a.node.parent === b.node.parent) expect(overlap(a.rect, b.rect)).toBe(false);
  // edges start on their source box and end on their target box
  for (const e of layout.edges) {
    expect(e.points.length).toBeGreaterThanOrEqual(2);
    expect(onBorder(e.points[0]!, rect.get(e.from)!)).toBe(true);
    expect(onBorder(e.points.at(-1)!, rect.get(e.to)!)).toBe(true);
  }
  // nothing reaches past the drawing: no negative coordinates, labels and routes inside its size
  for (const e of layout.edges) {
    for (const p of e.points) {
      expect(p.x).toBeGreaterThanOrEqual(-0.5);
      expect(p.y).toBeGreaterThanOrEqual(-0.5);
      expect(p.x).toBeLessThanOrEqual(layout.width + 0.5);
      expect(p.y).toBeLessThanOrEqual(layout.height + 0.5);
    }
    if (e.label) expect(inside(e.label, { x: 0, y: 0, w: layout.width, h: layout.height })).toBe(true);
  }
  // every transition's label is placed once
  const labelled = layout.edges.filter((e) => e.label).map((e) => e.transition);
  expect(new Set(labelled).size).toBe(labelled.length);
}

describe("layoutChart", async () => {
  const files = [...new Glob("*.scxml").scanSync(CHARTS)].sort();
  const models = await Promise.all(files.map(async (f) => [f, await load(await Bun.file(`${CHARTS}${f}`).text())] as const));

  for (const [file, model] of models)
    for (const direction of ["right", "down"] as const)
      test(`${file} (${direction}): boxes nest, siblings don't overlap, edges attach`, () => check(lay(model, direction)));

  test("deterministic: the same chart lays out the same way", () => {
    const [, model] = models[0]!;
    expect(
      JSON.stringify(lay(model), (k, v) =>
        k === "node" || k === "transition" || k === "target" || k === "from" || k === "to" || k === "container" || k === "inside"
          ? undefined
          : v,
      ),
    ).toBe(
      JSON.stringify(lay(model), (k, v) =>
        k === "node" || k === "transition" || k === "target" || k === "from" || k === "to" || k === "container" || k === "inside"
          ? undefined
          : v,
      ),
    );
  });

  test("direction: layers run left to right, or top to bottom", async () => {
    const m = await load(`<scxml ${NS} initial="a"><state id="a"><transition event="e" target="b"/></state><state id="b"/></scxml>`);
    const at = (l: ChartLayout, id: string) => l.boxes.find((b) => b.node.id === id)!.rect;
    expect(at(lay(m, "right"), "b").x).toBeGreaterThan(at(lay(m, "right"), "a").x);
    expect(at(lay(m, "down"), "b").y).toBeGreaterThan(at(lay(m, "down"), "a").y);
    const l = lay(m);
    expect(l.initials).toHaveLength(1);
    expect(l.initials[0]!.target.id).toBe("a");
    expect(l.edges[0]!.kind).toBe("forward");
  });

  test("cycles, self loops, targetless transitions, parallel regions and history", async () => {
    const m = await load(`<scxml ${NS} initial="p">
      <parallel id="p">
        <state id="r1" initial="a">
          <history id="h"><transition target="a"/></history>
          <state id="a"><transition event="x" target="b"/><transition event="self" target="a"/><transition event="noop"/></state>
          <state id="b"><transition event="back" target="a"/></state>
        </state>
        <state id="r2"><state id="c"><transition event="out" target="done"/></state></state>
      </parallel>
      <final id="done"/>
    </scxml>`);
    const l = lay(m);
    check(l);
    const kinds = new Set(l.edges.map((e) => e.kind));
    expect(kinds.has("self")).toBe(true);
    expect(kinds.has("back")).toBe(true);
    expect(l.boxes.find((b) => b.node.id === "r1")!.kind).toBe("region");
    expect(l.boxes.find((b) => b.node.id === "done")!.kind).toBe("final");
    expect(l.boxes.find((b) => b.node.id === "h")!.kind).toBe("history");
    expect(l.inside.get(byId(m, "a"))!.map((t) => t.events[0])).toEqual(["noop"]);
  });

  // the retry loop on the website: the self loop's ports sat on top of the forward edges' and its
  // label, given no room, was dropped onto "charged"
  test("a cycle through the initial state is drawn from it, however much weight runs back", async () => {
    // two ways back to the cart (declined, gave up) against one way out (checkout): the
    // initial `cart` still comes first, and the ways back are the reversed edges
    const m = await load(`<scxml ${NS} initial="cart">
      <state id="cart"><transition event="checkout" target="paying"/></state>
      <state id="paying">
        <transition event="charged" target="paid"/>
        <transition event="declined" target="cart"/>
        <transition event="error.communication" cond="attempts &lt; 3" target="retrying"/>
        <transition event="error.communication" target="cart"/>
      </state>
      <state id="retrying"><transition event="retry" target="paying"/></state>
      <final id="paid"/></scxml>`);
    for (const direction of ["down", "right"] as const) {
      const l = lay(m, direction);
      check(l);
      const at = (id: string) => {
        const r = l.boxes.find((b) => b.node.id === id)!.rect;
        return direction === "down" ? r.y : r.x;
      };
      expect(at("cart")).toBeLessThan(at("paying"));
      expect(at("paying")).toBeLessThan(at("retrying"));
      expect(at("paying")).toBeLessThan(at("paid"));
      const kind = (from: string, to: string, event: string) =>
        l.edges.find(
          (e) => e.transition.source.id === from && e.transition.events.includes(event) && e.transition.targets.some((t) => t.id === to),
        )!.kind;
      expect(kind("cart", "paying", "checkout")).toBe("forward");
      expect(kind("paying", "cart", "declined")).toBe("back");
      expect(kind("retrying", "paying", "retry")).toBe("back");
    }
  });

  for (const direction of ["down", "right"] as const)
    for (const retry of ["timeout", "timeout.after.a.while.so.try.charging.the.card.once.more"])
      test(`self loop beside forward edges (${direction}, ${retry.length > 10 ? "wider than the box" : "short"} label)`, async () => {
        const m = await load(`<scxml ${NS} initial="charging">
          <state id="charging">
            <transition event="charged" target="paid"/>
            <transition event="${retry}" target="charging"/>
            <transition event="timeout" target="failed"/>
          </state><final id="paid"/><final id="failed"/></scxml>`);
        const l = lay(m, direction);
        check(l);
        const loop = l.edges.find((e) => e.kind === "self")!;
        const others = l.edges.filter((e) => e !== loop);
        // its own ports: neither end of the loop meets another edge leaving the box
        const along = (p: { x: number; y: number }) => (direction === "down" ? p.x : p.y);
        for (const e of others)
          for (const p of [loop.points[0]!, loop.points.at(-1)!]) expect(Math.abs(along(e.points[0]!) - along(p))).toBeGreaterThan(5);
        // labels never overlap, and the loop's label sits between the loop's ends
        const labels = l.edges.map((e) => e.label!);
        for (const a of labels) for (const b of labels) if (a !== b) expect(overlap(a, b)).toBe(false);
        const [lo, hi] = [along(loop.points[0]!), along(loop.points.at(-1)!)].sort((a, b) => a - b);
        const mid = direction === "down" ? loop.label!.x + loop.label!.w / 2 : loop.label!.y + loop.label!.h / 2;
        expect(mid).toBeGreaterThan(lo!);
        expect(mid).toBeLessThan(hi!);
        // the last mile: an edge to the next layer whose ports can line up runs straight, no jog
        for (const e of others) expect(e.points).toHaveLength(2);
      });

  test("the last mile: ports on the arriving side line up with where their edges come from", async () => {
    const m = await load(`<scxml ${NS} initial="a">
      <state id="a"><transition event="x" target="b"/><transition event="y" target="c"/></state>
      <state id="b"><transition event="z" target="c"/></state><state id="c"/></scxml>`);
    for (const direction of ["down", "right"] as const) {
      const l = lay(m, direction);
      check(l);
      const edge = (from: string, to: string) => l.edges.find((e) => e.from.id === from && e.to.id === to)!;
      // to the next layer: one straight line
      expect(edge("a", "b").points).toHaveLength(2);
      expect(edge("b", "c").points).toHaveLength(2);
      // past a layer: the arrow comes in level with the corridor, no jog before the arrowhead
      const across = (p: { x: number; y: number }) => (direction === "down" ? p.x : p.y);
      const ac = edge("a", "c").points;
      expect(across(ac.at(-1)!)).toBeCloseTo(across(ac.at(-2)!), 5);
    }
  });

  // a chain of checks, each refusing into one shared final: the shape of request validation
  const CHECKS = ["items", "address", "payment", "shipping", "coupon", "limits"];
  const validation = () =>
    load(`<scxml ${NS} initial="items">
      ${CHECKS.map(
        (id, i) => `<state id="${id}">
          <transition event="${id}.missing" target="rejected"/>
          <transition event="${id}.malformed" target="rejected"/>
          ${i % 2 ? `<transition event="${id}.not.allowed" target="rejected"/>` : ""}
          <transition event="${id}.ok" target="${CHECKS[i + 1] ?? "accepted"}"/>
        </state>`,
      ).join("")}
      <final id="accepted"/><final id="rejected"/></scxml>`);

  test("edges from many children into one share a trunk, beside a chain kept in one column", async () => {
    const m = await validation();
    for (const direction of ["down", "right"] as const) {
      const l = lay(m, direction);
      check(l);
      const box = (id: string) => l.boxes.find((b) => b.node.id === id)!.rect;
      // (where a box starts across the layers: boxes grow to give their edges room, so a column is
      // boxes that start level, not boxes of one middle)
      const across = (r: Rect) => (direction === "down" ? r.x : r.y);
      // the chain reads straight on: every step to the next check is one straight line, and the
      // checks stay in one column (no drift: each within a box's width of the first)
      CHECKS.forEach((id, i) => {
        const step = l.edges.find((e) => e.from.id === id && e.to.id === (CHECKS[i + 1] ?? "accepted"))!;
        expect(step.points).toHaveLength(2);
        expect(Math.abs(across(box(id)) - across(box(CHECKS[0]!)))).toBeLessThan(direction === "down" ? box(id).w / 2 : box(id).h);
      });
      // the refusals share a trunk into `rejected`: they arrive at its point, but for the last check's
      // own (it is next to `rejected`), cross no step of the chain, and run through no check
      const refusals = l.edges.filter((e) => e.to.id === "rejected");
      expect(refusals).toHaveLength(15);
      const at = (e: (typeof refusals)[number]) => `${Math.round(e.points.at(-1)!.x)},${Math.round(e.points.at(-1)!.y)}`;
      const ends = new Set(refusals.filter((e) => e.from.id !== CHECKS.at(-1)).map(at));
      expect(ends.size).toBe(1);
      const steps = l.edges.filter((e) => e.to.id !== "rejected");
      const segs = (e: (typeof refusals)[number]) => e.points.slice(1).map((b, i) => [e.points[i]!, b] as const);
      const crosses = ([a, b]: readonly [Point, Point], [c, d]: readonly [Point, Point]) => {
        const side = (p: Point, q: Point, r: Point) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
        return side(c, d, a) * side(c, d, b) < -1e-6 && side(a, b, c) * side(a, b, d) < -1e-6;
      };
      for (const e of refusals)
        for (const s of segs(e)) {
          for (const f of steps) for (const t of segs(f)) expect(crosses(s, t)).toBe(false);
          for (const id of CHECKS) {
            const r = box(id);
            const [a, b] = s;
            const inside =
              Math.min(a.x, b.x) < r.x + r.w - 0.5 &&
              Math.max(a.x, b.x) > r.x + 0.5 &&
              Math.min(a.y, b.y) < r.y + r.h - 0.5 &&
              Math.max(a.y, b.y) > r.y + 0.5;
            expect(inside).toBe(false);
          }
        }
    }
  });

  test("labels are part of the layering: each on its own edge, in the gap just past its source", async () => {
    const m = await validation();
    for (const direction of ["down", "right"] as const) {
      const l = lay(m, direction);
      check(l);
      const box = (id: string) => l.boxes.find((b) => b.node.id === id)!.rect;
      for (const e of l.edges) {
        if (!e.label) continue;
        const mid = { x: e.label.x + e.label.w / 2, y: e.label.y + e.label.h / 2 };
        // on its edge: on a segment along the layers
        const on = e.points.slice(1).some((b, i) => {
          const a = e.points[i]!;
          return direction === "down"
            ? Math.abs(a.x - mid.x) < 0.5 && Math.abs(b.x - mid.x) < 0.5 && Math.min(a.y, b.y) < mid.y && mid.y < Math.max(a.y, b.y)
            : Math.abs(a.y - mid.y) < 0.5 && Math.abs(b.y - mid.y) < 0.5 && Math.min(a.x, b.x) < mid.x && mid.x < Math.max(a.x, b.x);
        });
        expect(on).toBe(true);
        // past its source, before the next state: running down on the stretch leaving its port (its
        // labels stack there), running right in the gap after it (its labels fan out there)
        const src = box(e.from.id);
        const i = CHECKS.indexOf(e.from.id);
        if (i < 0 || i + 1 >= CHECKS.length) continue;
        const next = box(CHECKS[i + 1]!);
        if (direction === "down") {
          expect(mid.x).toBeCloseTo(e.points[0]!.x, 5);
          expect(mid.y).toBeGreaterThan(src.y + src.h);
          expect(mid.y).toBeLessThan(next.y);
        } else {
          expect(mid.x).toBeGreaterThan(src.x + src.w);
          expect(mid.x).toBeLessThan(next.x);
        }
      }
    }
  });

  test("edges into one state from a container and from states inside it arrive in order: none cross", async () => {
    // a checkout whose steps and the checkout itself can each give up: every way out reaches "abandoned"
    const m = await load(`<scxml ${NS} initial="checkout">
      <state id="checkout" initial="cart">
        <transition event="session.expired" target="abandoned"/>
        <transition event="customer.left" target="abandoned"/>
        <state id="cart"><transition event="cart.ok" target="address"/><transition event="cart.emptied" target="abandoned"/></state>
        <state id="address"><transition event="address.ok" target="placed"/><transition event="address.refused" target="abandoned"/>
          <transition event="address.unreachable" target="abandoned"/></state>
      </state>
      <final id="placed"/><final id="abandoned"/></scxml>`);
    const cross = (
      p1: { x: number; y: number },
      p2: { x: number; y: number },
      p3: { x: number; y: number },
      p4: { x: number; y: number },
    ) => {
      const d = (a: typeof p1, b: typeof p1, c: typeof p1) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
      return d(p3, p4, p1) * d(p3, p4, p2) < -1e-6 && d(p1, p2, p3) * d(p1, p2, p4) < -1e-6;
    };
    for (const direction of ["right", "down"] as const) {
      const l = lay(m, direction);
      check(l);
      const segs = l.edges.map((e) => e.points.slice(1).map((q, i) => [e.points[i]!, q] as const));
      let n = 0;
      for (let i = 0; i < segs.length; i++)
        for (let j = i + 1; j < segs.length; j++) for (const [a, b] of segs[i]!) for (const [c, d] of segs[j]!) if (cross(a, b, c, d)) n++;
      expect(n).toBe(0);
    }
  });

  test("a check that refuses in many ways still steps straight on to the next one", async () => {
    // its box grows to hold every refusal's label; the next state lines up with the port it leaves from
    const reasons = ["missing", "malformed", "expired", "revoked", "not.allowed", "too.large"];
    const m = await load(`<scxml ${NS} initial="card">
      <state id="cart"><transition event="cart.ok" target="card"/></state>
      <state id="card">${reasons.map((r) => `<transition event="card.${r}" target="declined"/>`).join("")}
        <transition event="card.ok" target="capture"/></state>
      <state id="capture"><transition event="capture.ok" target="paid"/><transition event="capture.failed" target="declined"/></state>
      <state id="paid"><transition event="receipt.sent" target="done"/><transition event="receipt.bounced" target="declined"/></state>
      <final id="done"/><final id="declined"/></scxml>`);
    for (const direction of ["down", "right"] as const) {
      const l = lay(m, direction);
      check(l);
      for (const [from, to] of [
        ["card", "capture"],
        ["capture", "paid"],
        ["paid", "done"],
      ])
        expect(l.edges.find((e) => e.from.id === from && e.to.id === to)!.points).toHaveLength(2);
    }
  });

  test("down: a label sits after its source, before the next box, on no other edge's run", async () => {
    const m = await validation();
    const l = lay(m, "down");
    const box = (id: string) => l.boxes.find((b) => b.node.id === id)!.rect;
    for (const e of l.edges) {
      if (!e.label || e.from.id === "limits") continue;
      const i = CHECKS.indexOf(e.from.id);
      expect(e.label.y).toBeGreaterThanOrEqual(box(e.from.id).y + box(e.from.id).h);
      expect(e.label.y + e.label.h).toBeLessThanOrEqual(box(CHECKS[i + 1]!).y);
      // a pill hides what runs along it: no other edge's horizontal run lies under a label
      const label = e.label;
      for (const o of l.edges) {
        if (o.transition === e.transition) continue;
        for (let k = 1; k < o.points.length; k++) {
          const [a, b] = [o.points[k - 1]!, o.points[k]!];
          if (Math.abs(a.y - b.y) > 0.01 || a.y <= label.y + 2 || a.y >= label.y + label.h - 2) continue;
          const run = Math.min(Math.max(a.x, b.x), label.x + label.w) - Math.max(Math.min(a.x, b.x), label.x);
          expect(run).toBeLessThan(6);
        }
      }
    }
  });
});

describe("layoutChart: space", () => {
  test("down: a box starts at the top of its layer, beside a taller one", async () => {
    const m =
      await load(`<scxml ${NS} initial="a"><state id="a"><transition event="go" target="tall"/><transition event="x" target="b"/></state>
      <state id="b"><transition event="y" target="c"/></state>
      <state id="tall" initial="t1"><state id="t1"><transition event="n" target="t2"/></state><state id="t2"><transition event="n" target="t3"/></state><state id="t3"/></state>
      <state id="c"/></scxml>`);
    const l = lay(m, "down");
    check(l);
    const r = (id: string) => l.boxes.find((b) => b.node.id === id)!.rect;
    expect(r("b").y).toBe(r("tall").y);
  });

  test("portals: a container's transitions into itself, and far ones, are listed instead of routed", async () => {
    const m = await load(`<scxml ${NS} initial="top"><state id="top" initial="a">
        <transition event="reset" target="a"/>
        <state id="a" initial="a1"><state id="a1" initial="a2"><state id="a2" initial="deep"><state id="deep"><transition event="bail" target="out"/></state></state></state></state>
        <state id="near"><transition event="back" target="a"/></state>
        <state id="out"/>
      </state></scxml>`);
    const portals = portalTransitions(m.root);
    const names = [...portals].map((t) => t.events[0]).sort();
    expect(names).toEqual(["bail", "reset"]); // "back" crosses no border: an edge
    const l = lay(m, "down", undefined, { portals: true });
    check(l);
    expect(l.edges.some((e) => names.includes(e.transition.events[0]!))).toBe(false);
    expect(l.edges.some((e) => e.transition.events[0] === "back")).toBe(true);
    // folding the deep container brings "bail" closer: from the folded box it crosses fewer borders
    expect([...portalTransitions(m.root, new Set([byId(m, "a")]))].map((t) => t.events[0])).toEqual(["reset"]);
  });

  test("maxWidth: parallel regions wrap into fewer columns when they run down", async () => {
    const region = (r: string) =>
      `<state id="${r}" initial="${r}1"><state id="${r}1"><transition event="n" target="${r}2"/></state><state id="${r}2"/></state>`;
    const m = await load(`<scxml ${NS}><parallel id="p">${["alpha", "beta", "gamma"].map(region).join("")}</parallel></scxml>`);
    const x = (l: ChartLayout, id: string) => l.boxes.find((b) => b.node.id === id)!.rect.x;
    const wide = lay(m, "down");
    expect(new Set(["alpha", "beta", "gamma"].map((id) => x(wide, id))).size).toBe(3);
    const narrow = lay(m, "down", undefined, { maxWidth: 200 });
    check(narrow);
    expect(new Set(["alpha", "beta", "gamma"].map((id) => x(narrow, id))).size).toBe(1);
    expect(narrow.width).toBeLessThan(wide.width);
  });

  test("every label sits on its own edge, and no edge steps aside a few pixels at a port", async () => {
    const near = (c: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }) => {
      const x = Math.max(Math.min(a.x, b.x), Math.min(Math.max(a.x, b.x), c.x));
      const y = Math.max(Math.min(a.y, b.y), Math.min(Math.max(a.y, b.y), c.y));
      return Math.hypot(x - c.x, y - c.y);
    };
    const off: string[] = [];
    const kinks: string[] = [];
    for await (const f of new Glob("*.scxml").scan(CHARTS)) {
      const m = await load(await Bun.file(CHARTS + f).text());
      for (const d of ["down", "right"] as const) {
        const layout = lay(m, d);
        check(layout);
        for (const e of layout.edges) {
          const p = e.points;
          const name = `${f} ${d} ${e.from.id}→${e.to.id}`;
          // a self loop's label sits beside the loop
          if (e.label && e.kind !== "self") {
            const c = { x: e.label.x + e.label.w / 2, y: e.label.y + e.label.h / 2 };
            if (!p.slice(1).some((b, i) => near(c, p[i]!, b) <= 1.5)) off.push(name);
          }
          const short = (i: number) => Math.abs(p[i + 1]!.x - p[i]!.x) + Math.abs(p[i + 1]!.y - p[i]!.y) < 12;
          if (p.length >= 4 && (short(1) || short(p.length - 3))) kinks.push(name);
        }
      }
    }
    // two have no clear place on their line: four labelled edges leave one box's side 10px apart
    // (fulfillment, right), and two back edges run closer than their labels are wide (down)
    expect(off.length).toBeLessThanOrEqual(2);
    // the kinks left are where straightening would run into another edge, label or box (24 before)
    expect(kinks.length).toBeLessThanOrEqual(13);
  });

  test("every playground chart, with portals and as for a phone, stays within its drawing", async () => {
    for await (const f of new Glob("*.scxml").scan(CHARTS)) {
      const m = await load(await Bun.file(CHARTS + f).text());
      for (const d of ["down", "right"] as const) check(lay(m, d, undefined, { portals: true, maxWidth: 550 }));
    }
  });
});

describe("layoutChart: one model (engine: layered)", () => {
  test("every playground chart stays within its drawing, every label on its own edge", async () => {
    const near = (c: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }) =>
      Math.hypot(
        Math.max(Math.min(a.x, b.x), Math.min(Math.max(a.x, b.x), c.x)) - c.x,
        Math.max(Math.min(a.y, b.y), Math.min(Math.max(a.y, b.y), c.y)) - c.y,
      );
    for await (const f of new Glob("*.scxml").scan(CHARTS)) {
      const m = await load(await Bun.file(CHARTS + f).text());
      for (const d of ["down", "right"] as const)
        for (const portals of [false, true]) {
          const layout = lay(m, d, undefined, { portals, engine: "layered" });
          check(layout);
          for (const e of layout.edges)
            if (e.label && e.kind !== "self") {
              const c = { x: e.label.x + e.label.w / 2, y: e.label.y + e.label.h / 2 };
              expect(e.points.slice(1).some((b, i) => near(c, e.points[i]!, b) <= 1.5)).toBe(true);
            }
        }
    }
  });
});

describe("autoCollapse", () => {
  test("folds the largest containers until the chart fits, keeping what's asked for", async () => {
    const group = (g: number, n: number) =>
      `<state id="g${g}">${Array.from({ length: n }, (_, i) => `<state id="g${g}s${i}"/>`).join("")}</state>`;
    const m = await load(`<scxml ${NS}>${group(0, 20)}${group(1, 10)}${group(2, 3)}</scxml>`);
    expect(autoCollapse(m.root, 100).size).toBe(0);
    const folded = autoCollapse(m.root, 20);
    expect([...folded].map((s) => s.id)).toEqual(["g0"]);
    // a container holding a kept (e.g. active) state folds last
    expect([...autoCollapse(m.root, 30)].map((s) => s.id)).toEqual(["g0"]);
    expect([...autoCollapse(m.root, 30, new Set([byId(m, "g0s3")]))].map((s) => s.id)).toEqual(["g1"]);
    expect(autoCollapse(m.root, 20, new Set([byId(m, "g0s3")])).has(byId(m, "g0"))).toBe(true);
    const l = lay(m, "right", folded);
    check(l);
    expect(l.boxes.find((b) => b.node.id === "g0")!.kind).toBe("collapsed");
    expect(l.boxes.some((b) => b.node.id === "g0s1")).toBe(false);
  });
});
