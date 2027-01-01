// The payloads only this viewer's API has (src/app.ts). Shared shapes (graph
// nodes and edges) come from @brainz/contracts.
import type { Edge } from "@brainz/contracts";

export interface ConceptDetail {
  id: string;
  title: string;
  type: string;
  status: string;
  product?: string;
  tags: string[];
  codeAreas?: string[];
  body: string;
  neighbors: { id: string; title: string; type: string; distance: number }[];
  edges: { outgoing: Edge[]; incoming: Edge[] };
}

export interface StatsPayload {
  name: string;
  dir: string;
  concepts: number;
  edges: number;
  products: string[];
  tags: string[];
  byType: Record<string, number>;
  onboarded: boolean;
  /** Concepts linked to nothing (SPEC.md "Orphan guard"). */
  orphans?: number;
  embeddingStatus: "ready" | "unavailable";
}

export interface SearchHitPayload {
  concept: { id: string; title: string; type: string; product?: string; tags: string[] };
  score: number;
  snippet: string;
}
