// The group canvas: its data, sizes and names.

import { isReadyApp } from '../../components/ui/index.ts';

export type NodeType = 'app' | 'service' | 'project' | 'worker' | 'cron';

export type GNode = {
  id: string;
  type: NodeType;
  slug: string;
  name: string;
  status: string;
  server: number | null;
  serverName: string | null;
  memBytes: number | null;
  cpu: number | null;
  containers: { name: string; memBytes: number | null; cpu: number | null }[];
  domain?: string | null;
  framework?: string | null;
  buildType?: string;
  static?: boolean;
  memoryLimit?: string;
  lastDeploy?: {
    id: number;
    status: string;
    trigger: string;
    createdAt: string;
    finishedAt: string | null;
    commit: string;
    message: string;
  } | null;
  template?: string;
  templateName?: string;
  category?: string;
  volumes?: { name: string; path: string; container?: string }[];
  components?: string[];
  app?: string;
  jobId?: number;
  command?: string;
  schedule?: string;
  tz?: string;
  enabled?: boolean;
  lastRun?: string | null;
  lastStatus?: string;
};

type GEdge = { id: string; from: string; to: string; kind: 'service' | 'supabase' | 'route' | 'job'; label: string };

export type Graph = {
  group: { slug: string; name: string; canEdit: boolean };
  nodes: GNode[];
  edges: GEdge[];
  layout: Record<string, [number, number]>;
};

// ---------------- sizes and looks ----------------

const W = 272;

const JOB_W = 224;

export const TOP_H = 104;

export const ROW_H = 34;

export const CHIPS_H = 34;

const JOB_H = 68;

export const isJob = (n: GNode) => n.type === 'worker' || n.type === 'cron';

export const sizeOf = (n: GNode) => {
  if (isJob(n)) return { w: JOB_W, h: JOB_H };
  const vols = n.volumes?.length ?? 0;
  return { w: W, h: TOP_H + (n.type === 'project' ? CHIPS_H : 0) + vols * ROW_H };
};

// A ready-made web app (template service with category "app").
export const isReady = (n: GNode) => n.type === 'service' && isReadyApp(n);
