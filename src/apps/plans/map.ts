/** The system map (`system/map.yaml` in the plans repo): parse, check, normalise. */
import { parse as parseYaml } from "yaml";

export const NODE_KINDS = [
  "person",
  "site",
  "service",
  "app",
  "ai",
  "loop",
  "hub",
  "vm",
  "task",
  "backup",
  "repo",
  "external",
] as const;
const ID = /^[a-z0-9-]+$/;

export interface MapGroup {
  id: string;
  label: string;
  summary: string | null;
}
export interface MapNode {
  id: string;
  label: string;
  kind: (typeof NODE_KINDS)[number];
  group: string | null;
  summary: string | null;
  code: string | null;
  deploy: string | null;
  plan: string | null;
}
export interface MapEdge {
  from: string;
  to: string;
  label: string | null;
}
export interface MapFlow {
  id: string;
  label: string;
  summary: string | null;
  steps: MapEdge[];
}
export interface SystemMap {
  schema: 1;
  updated: string | null;
  groups: MapGroup[];
  nodes: MapNode[];
  edges: MapEdge[];
  flows: MapFlow[];
}

export class MapError extends Error {}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, where: string, field: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new MapError(`${where}: ${field} is required`);
  return v.trim();
};
const opt = (v: unknown): string | null => {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean")
    return String(v).trim() || null;
  return null;
};
const list = (v: unknown, name: string): unknown[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new MapError(`${name} must be a list`);
  return v;
};

export function parseMap(text: string): SystemMap {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch {
    throw new MapError("not valid YAML");
  }
  if (!isObj(raw)) throw new MapError("not a mapping");
  if (raw.schema !== 1) throw new MapError("schema must be 1");

  const groups = list(raw.groups, "groups").map((g, i): MapGroup => {
    if (!isObj(g)) throw new MapError(`group ${i + 1}: not a mapping`);
    const id = str(g.id, `group ${i + 1}`, "id");
    if (!ID.test(id)) throw new MapError(`group ${i + 1}: bad id '${id}'`);
    return { id, label: str(g.label, `group ${id}`, "label"), summary: opt(g.summary) };
  });
  const groupIds = new Set<string>();
  for (const g of groups) {
    if (groupIds.has(g.id)) throw new MapError(`duplicate group '${g.id}'`);
    groupIds.add(g.id);
  }

  const nodes = list(raw.nodes, "nodes").map((nd, i): MapNode => {
    if (!isObj(nd)) throw new MapError(`node ${i + 1}: not a mapping`);
    const id = str(nd.id, `node ${i + 1}`, "id");
    if (!ID.test(id)) throw new MapError(`node ${i + 1}: bad id '${id}'`);
    const kind = str(nd.kind, `node ${id}`, "kind");
    if (!(NODE_KINDS as readonly string[]).includes(kind))
      throw new MapError(`node ${id}: unknown kind '${kind}'`);
    const group = opt(nd.group);
    if (group !== null && !groupIds.has(group)) throw new MapError(`node ${id}: unknown group '${group}'`);
    return {
      id,
      label: str(nd.label, `node ${id}`, "label"),
      kind: kind as MapNode["kind"],
      group,
      summary: opt(nd.summary),
      code: opt(nd.code),
      deploy: opt(nd.deploy),
      plan: opt(nd.plan),
    };
  });
  if (!nodes.length) throw new MapError("nodes must not be empty");
  const ids = new Set<string>();
  for (const nd of nodes) {
    if (ids.has(nd.id)) throw new MapError(`duplicate node '${nd.id}'`);
    ids.add(nd.id);
  }
  const edge = (e: unknown, where: string): MapEdge => {
    if (!isObj(e)) throw new MapError(`${where}: not a mapping`);
    const from = str(e.from, where, "from");
    const to = str(e.to, where, "to");
    if (!ids.has(from)) throw new MapError(`${where}: unknown node '${from}'`);
    if (!ids.has(to)) throw new MapError(`${where}: unknown node '${to}'`);
    return { from, to, label: opt(e.label) };
  };
  const edges = list(raw.edges, "edges").map((e, i) => edge(e, `edge ${i + 1}`));
  const flowIds = new Set<string>();
  const flows = list(raw.flows, "flows").map((f, i): MapFlow => {
    if (!isObj(f)) throw new MapError(`flow ${i + 1}: not a mapping`);
    const id = str(f.id, `flow ${i + 1}`, "id");
    if (!ID.test(id) || flowIds.has(id)) throw new MapError(`flow ${i + 1}: bad or duplicate id '${id}'`);
    flowIds.add(id);
    const steps = list(f.steps, `flow ${id} steps`).map((s, j) => edge(s, `flow ${id} step ${j + 1}`));
    if (!steps.length) throw new MapError(`flow ${id}: steps must not be empty`);
    return { id, label: str(f.label, `flow ${id}`, "label"), summary: opt(f.summary), steps };
  });
  return { schema: 1, updated: opt(raw.updated), groups, nodes, edges, flows };
}
