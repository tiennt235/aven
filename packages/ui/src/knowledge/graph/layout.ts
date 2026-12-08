import { forceLink, forceManyBody, forceSimulation, forceX, forceY, type Simulation, type SimulationLinkDatum, type SimulationNodeDatum } from "d3-force";
import type { Graph, GraphNode } from "./model.js";

/** A node as the simulation moves it. */
export interface SimNode extends SimulationNodeDatum {
  id: string;
  node: GraphNode;
  /** Radius in world units. */
  r: number;
  x: number;
  y: number;
}

export type SimLink = SimulationLinkDatum<SimNode> & { source: SimNode; target: SimNode; kind: Graph["edges"][number]["kind"] };

/** Dot radius by degree: small for orphans, growing slowly for hubs, like Obsidian. */
export function radiusFor(n: GraphNode): number {
  const base = n.kind === "note" ? 3.5 : n.kind === "ghost" ? 2.5 : 3;
  return Math.min(base + Math.sqrt(n.degree) * 1.6, 16);
}

/**
 * Simulation nodes and links for g. Nodes keep the positions they had in
 * previous (e.g. less filtered) graphs; new ones start next to a placed
 * neighbour, or on a spiral around the centre, so toggling a filter does
 * not scatter the layout.
 */
export function simData(g: Graph, placed: Map<string, { x: number; y: number }>): { nodes: SimNode[]; links: SimLink[] } {
  const byId = new Map<string, SimNode>();
  const nodes: SimNode[] = [];
  let spiral = 0;
  for (const n of g.nodes) {
    const p = placed.get(n.id);
    const s: SimNode = { id: n.id, node: n, r: radiusFor(n), x: p?.x ?? NaN, y: p?.y ?? NaN };
    byId.set(n.id, s);
    nodes.push(s);
  }
  for (const s of nodes) {
    if (!Number.isNaN(s.x)) continue;
    const near = [...(g.adjacent.get(s.id) ?? [])].map((id) => byId.get(id)!).find((m) => !Number.isNaN(m.x));
    if (near) {
      const a = hashAngle(s.id);
      s.x = near.x + Math.cos(a) * 30;
      s.y = near.y + Math.sin(a) * 30;
    } else {
      // Phyllotaxis: an even disc, deterministic (the same vault draws the same).
      const i = spiral++;
      const rad = 10 * Math.sqrt(0.5 + i);
      const a = i * Math.PI * (3 - Math.sqrt(5));
      s.x = rad * Math.cos(a);
      s.y = rad * Math.sin(a);
    }
  }
  const links = g.edges.map((e) => ({ source: byId.get(e.source)!, target: byId.get(e.target)!, kind: e.kind }));
  return { nodes, links };
}

/** Above this many nodes a tick costs tens of ms: lay out in slices instead of animating. */
export const BIG_GRAPH = 1500;

/** The force layout: links pull, nodes repel (Barnes-Hut), a weak pull to the centre keeps islands in view. */
export function createSimulation(nodes: SimNode[], links: SimLink[]): Simulation<SimNode, SimLink> {
  const big = nodes.length > BIG_GRAPH;
  return forceSimulation<SimNode, SimLink>(nodes)
    .force(
      "link",
      forceLink<SimNode, SimLink>(links)
        .distance((l) => (l.kind === "link" ? 36 : 28))
        .strength((l) => (l.kind === "link" ? 0.5 : 0.25)),
    )
    .force("charge", forceManyBody<SimNode>().strength(big ? -24 : -70).theta(big ? 1.5 : 0.9).distanceMax(big ? 260 : 420))
    .force("x", forceX<SimNode>(0).strength(0.06))
    .force("y", forceY<SimNode>(0).strength(0.06))
    .alphaDecay(big ? 0.04 : 0.0228);
}

/** Runs the simulation to rest without a timer (reduced motion, tests): the caller paints once. */
export function settle(sim: Simulation<SimNode, SimLink>): void {
  sim.stop();
  const n = Math.ceil(Math.log(sim.alphaMin()) / Math.log(1 - sim.alphaDecay()));
  for (let i = 0; i < n && sim.alpha() >= sim.alphaMin(); i++) sim.tick();
}

/**
 * settle() in slices of about budgetMs, yielding between them so a large
 * vault does not freeze the page; calls done once at rest. Returns a cancel.
 */
export function settleInSlices(sim: Simulation<SimNode, SimLink>, done: () => void, onSlice?: () => void, budgetMs = 12): () => void {
  sim.stop();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const step = () => {
    const end = performance.now() + budgetMs;
    while (sim.alpha() >= sim.alphaMin()) {
      sim.tick();
      if (performance.now() >= end) {
        onSlice?.();
        timer = setTimeout(step, 0);
        return;
      }
    }
    done();
  };
  step();
  return () => clearTimeout(timer);
}

function hashAngle(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return ((h >>> 0) % 360) * (Math.PI / 180);
}
