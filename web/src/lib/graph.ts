/* Pure graph logic: indexing the IR, choosing what to draw, hop rings. No DOM. */
import type { ElementDefinition } from 'cytoscape';
import type { Impact, IRGraph, IRNode, NodeKind } from './types';

export const SYMBOL_KINDS: NodeKind[] = ['function', 'method', 'class', 'test', 'api_endpoint'];
const DRAWN_EDGES = new Set(['CALLS', 'EXPOSES', 'TESTS']);

export interface GraphIndex {
  nodes: Map<string, IRNode>;
  degree: Map<string, number>;
  symbols: IRNode[];               // drawable symbols, most connected first
  files: number;
  counts: Record<string, number>;
  edges: IRGraph['edges'];
  modules: Map<string, string>;    // file path -> module qualified name
}

export function indexGraph(g: IRGraph): GraphIndex {
  const nodes = new Map(g.nodes.map((n) => [n.id, n] as const));
  const degree = new Map<string, number>();
  for (const e of g.edges) {
    if (!DRAWN_EDGES.has(e.kind)) continue;
    degree.set(e.src, (degree.get(e.src) ?? 0) + 1);
    degree.set(e.dst, (degree.get(e.dst) ?? 0) + 1);
  }
  const counts: Record<string, number> = {};
  const files = new Set<string>();
  const modules = new Map<string, string>();
  for (const n of g.nodes) {
    counts[n.kind] = (counts[n.kind] ?? 0) + 1;
    if (n.file) files.add(n.file);
    if (n.kind === 'module') modules.set(n.file, n.id);
  }
  const symbols = g.nodes
    .filter((n) => SYMBOL_KINDS.includes(n.kind))
    .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || a.id.localeCompare(b.id));
  return { nodes, degree, symbols, files: files.size, counts, edges: g.edges, modules };
}

export function shortName(id: string): string {
  if (id.startsWith('endpoint:')) return id.slice('endpoint:'.length);
  const parts = id.split('.');
  return parts.length > 1 ? parts.slice(-2).join('.') : id;
}

export function leafName(id: string): string {
  if (id.startsWith('endpoint:')) return id.slice('endpoint:'.length);
  return id.split('.').pop() ?? id;
}

/* ---------------- overview ---------------- */

export function overviewElements(ix: GraphIndex, limit: number): ElementDefinition[] {
  const chosen = limit > 0 ? ix.symbols.slice(0, limit) : ix.symbols;
  const ids = new Set(chosen.map((n) => n.id));
  const maxDeg = Math.max(1, ...chosen.map((n) => ix.degree.get(n.id) ?? 0));
  const els: ElementDefinition[] = chosen.map((n) => ({
    group: 'nodes',
    data: {
      id: n.id,
      label: leafName(n.id),
      kind: n.kind,
      size: 10 + 26 * Math.sqrt((ix.degree.get(n.id) ?? 0) / maxDeg),
    },
  }));
  let k = 0;
  for (const e of ix.edges) {
    if (DRAWN_EDGES.has(e.kind) && ids.has(e.src) && ids.has(e.dst) && e.src !== e.dst) {
      els.push({ group: 'edges', data: { id: `e${k++}`, source: e.src, target: e.dst, kind: e.kind } });
    }
  }
  return els;
}

/* ---------------- blast rings ---------------- */

export interface BlastLayout {
  elements: ElementDefinition[];
  levels: Map<string, number>;   // node id -> ring (0 = the change itself)
  rings: { level: number; r: number }[];  // outer edge of each hop band (model units)
  maxLevel: number;
  shown: number;
  total: number;
}

const NODE_GAP = 26;   // distance between neighbours on a sub-ring
const BAND_GAP = 46;   // empty space between hop bands

/** Pack each hop level into an annulus of concentric sub-rings, so a level
 *  with hundreds of callers stays compact instead of one enormous circle.
 *  Nodes are ordered by file, so code from the same file sits together. */
function ringPositions(ix: GraphIndex, kept: Map<string, number>, maxLevel: number) {
  const pos = new Map<string, { x: number; y: number }>();
  const rings: { level: number; r: number }[] = [];
  let outer = 0;
  for (let lvl = 0; lvl <= maxLevel; lvl++) {
    const ids = [...kept].filter(([, l]) => l === lvl).map(([id]) => id)
      .sort((a, b) => (ix.nodes.get(a)?.file ?? '').localeCompare(ix.nodes.get(b)?.file ?? '') || a.localeCompare(b));
    if (lvl === 0) {
      ids.forEach((id) => pos.set(id, { x: 0, y: 0 }));
      continue;
    }
    if (!ids.length) continue;
    let radius = Math.max(outer + BAND_GAP, lvl === 1 ? 70 : 0);
    let placed = 0;
    let sub = 0;
    while (placed < ids.length) {
      const capacity = Math.max(6, Math.floor((2 * Math.PI * radius) / NODE_GAP));
      const take = Math.min(capacity, ids.length - placed);
      const offset = sub % 2 ? Math.PI / take : 0;
      for (let i = 0; i < take; i++) {
        const a = -Math.PI / 2 + offset + (2 * Math.PI * i) / take;
        pos.set(ids[placed + i], { x: radius * Math.cos(a), y: radius * Math.sin(a) });
      }
      placed += take;
      if (placed < ids.length) {
        radius += NODE_GAP * 0.9;
        sub++;
      }
    }
    outer = radius;
    rings.push({ level: lvl, r: radius + BAND_GAP / 2 });
  }
  return { pos, rings };
}

/** Place every affected symbol on a ring by hop distance from the change.
 *  Endpoints sit one ring outside the function that serves them; tests that
 *  aren't callers sit one ring outside the code they cover. */
export function blastElements(ix: GraphIndex, d: Impact, cap = 600): BlastLayout {
  const levels = new Map<string, number>([[d.target, 0]]);
  for (const [id, hop] of Object.entries(d.depths)) levels.set(id, hop);

  const affected = new Set(levels.keys());
  const endpoints = new Set(d.affected_endpoints);
  const tests = new Set(d.affected_tests);
  for (const e of ix.edges) {
    if (e.kind === 'EXPOSES' && endpoints.has(e.dst) && affected.has(e.src)) {
      const lvl = (levels.get(e.src) ?? 0) + 1;
      levels.set(e.dst, Math.min(levels.get(e.dst) ?? Infinity, lvl));
    }
    if (e.kind === 'TESTS' && tests.has(e.src) && affected.has(e.dst) && !d.depths[e.src]) {
      const lvl = (levels.get(e.dst) ?? 0) + 1;
      levels.set(e.src, Math.min(levels.get(e.src) ?? Infinity, lvl));
    }
  }
  for (const id of [...endpoints, ...tests]) if (!levels.has(id)) levels.set(id, 1);

  const total = levels.size;
  let ordered = [...levels.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  if (ordered.length > cap) ordered = ordered.slice(0, cap);
  const kept = new Map(ordered);
  const maxLevel = Math.max(0, ...kept.values());

  const { pos, rings } = ringPositions(ix, kept, maxLevel);
  const els: ElementDefinition[] = [];
  for (const [id, lvl] of kept) {
    const n = ix.nodes.get(id);
    const kind = n?.kind ?? (id.startsWith('endpoint:') ? 'api_endpoint' : 'function');
    els.push({
      group: 'nodes',
      data: { id, label: leafName(id), kind, level: lvl, ring: Math.min(lvl, 4) },
      position: pos.get(id),
      classes: lvl === 0 ? 'origin' : `hop hop${Math.min(lvl, 4)}`,
    });
  }
  let k = 0;
  for (const e of ix.edges) {
    if (DRAWN_EDGES.has(e.kind) && kept.has(e.src) && kept.has(e.dst) && e.src !== e.dst) {
      els.push({ group: 'edges', data: { id: `b${k++}`, source: e.src, target: e.dst, kind: e.kind }, classes: 'blastedge' });
    }
  }
  return { elements: els, levels: kept, rings, maxLevel, shown: kept.size, total };
}

/** Callers grouped by ring, for the impact panel. */
export function callersByHop(d: Impact): [number, string[]][] {
  const groups = new Map<number, string[]>();
  for (const [id, hop] of Object.entries(d.depths)) {
    if (!groups.has(hop)) groups.set(hop, []);
    groups.get(hop)!.push(id);
  }
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([h, ids]) => [h, ids.sort()]);
}

/* ---------------- tests ---------------- */

/** tests.test_payments.TestX.test_y -> tests/test_payments.py::TestX::test_y */
export function pytestId(ix: GraphIndex, id: string): string {
  const n = ix.nodes.get(id);
  if (!n?.file) return id;
  const mod = ix.modules.get(n.file);
  const rest = mod && id.startsWith(mod + '.') ? id.slice(mod.length + 1) : n.name;
  return `${n.file}::${rest.split('.').join('::')}`;
}

export function pytestCommand(ix: GraphIndex, tests: string[]): string {
  if (!tests.length) return '';
  const ids = tests.map((t) => pytestId(ix, t));
  return 'pytest ' + ids.map((i) => (/^[\w./:-]+$/.test(i) ? i : `'${i.replace(/'/g, "'\\''")}'`)).join(' ');
}

/** Client-side symbol search: exact leaf matches first, then substring. */
export function searchSymbols(ix: GraphIndex, q: string, limit = 12): IRNode[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return [];
  const scored: [number, IRNode][] = [];
  for (const n of ix.symbols) {
    const id = n.id.toLowerCase();
    const leaf = leafName(id);
    let score = -1;
    if (leaf === needle) score = 0;
    else if (leaf.startsWith(needle)) score = 1;
    else if (id.includes(needle)) score = 2;
    if (score >= 0) scored.push([score * 1e6 - (ix.degree.get(n.id) ?? 0), n]);
    if (scored.length > 4000) break;
  }
  return scored.sort((a, b) => a[0] - b[0]).slice(0, limit).map((s) => s[1]);
}
