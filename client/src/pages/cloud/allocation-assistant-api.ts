import { apiFetch } from '../../api/client';
export type Choice = { nodeId: string; freeGpu: number | null; ready: boolean; conflicts: number; candidates: number;
  results: { taskId: string; priority: boolean; conflict: boolean; status: string; reason: string; placements: string[] }[] };
export type Result = { scenarios: Choice[]; reviewable: boolean; hypothetical: boolean; explanation?: string };
export type PlannerContext = { snapshotId: string; sampledAt: string; protectedId: string; nodes: {id:string; cap:{gpu:number|null}}[];
  queue:{id:string;name:string|null}[] };
export const compare = (snapshotId:string, options:object) => apiFetch<Result>('/api/cloud/aliyun/allocation-assistant', { method:'POST',body:JSON.stringify({snapshotId,...options}) });
