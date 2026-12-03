export type NodeKind = 'module' | 'class' | 'function' | 'method' | 'api_endpoint' | 'test';
export type EdgeKind = 'CONTAINS' | 'CALLS' | 'IMPORTS' | 'INHERITS' | 'EXPOSES' | 'TESTS';

export interface IRNode {
  id: string;
  kind: NodeKind;
  name: string;
  file: string;
  line: number;
  end_line?: number;
  meta?: Record<string, unknown>;
}

export interface IREdge {
  src: string;
  dst: string;
  kind: EdgeKind;
}

export interface IRGraph {
  language: string;
  root: string;
  nodes: IRNode[];
  edges: IREdge[];
}

export type RepoStatus = 'pending' | 'analyzing' | 'ready' | 'failed';

export interface Repo {
  id: number;
  name: string;
  source: string;
  status: RepoStatus;
  error: string;
  n_nodes: number;
  n_edges: number;
  analyzed_at: string | null;
}

export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH';

export interface Impact {
  ambiguous: false;
  target: string;
  affected_functions: string[];
  affected_files: string[];
  affected_endpoints: string[];
  affected_tests: string[];
  coupled_files: string[];
  call_depth: number;
  risk_score: number;
  risk_level: RiskLevel;
  depths: Record<string, number>;
  risk_breakdown: Record<'callers' | 'endpoints' | 'tests' | 'depth' | 'coupled', number>;
}

export interface Ambiguous {
  ambiguous: true;
  candidates: string[];
}

export interface Hotspot {
  id: string;
  risk: number;
  level: RiskLevel;
  callers: number;
  endpoints: number;
  tests: number;
  file: string;
  line: number;
}

export interface Session {
  email: string;
  demo: boolean;
  csrf: string;
}

export interface Meta {
  version: string;
  ai: boolean;
  ai_provider: string;
  demo: boolean;
  git_hosts: string[];
}
