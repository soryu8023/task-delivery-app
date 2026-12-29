import { diffDays } from './clock.js';

export interface DelayTask {
  id: string;
  title: string;
  status: string;
  dueDate: string | null;
  completedAt: string | null;
  projectId: string | null;
  assigneeId: string | null;
}

export interface DelayEdge {
  id: string;
  predecessorId: string;
  successorId: string;
}

export interface DelayNode {
  id: string;
  title: string;
  status: string;
  originalDate: string | null;
  projectedDate: string | null;
  ownDays: number;
  delayDays: number;
  predecessorId: string | null;
  projectId: string | null;
}

export interface DelayResult {
  nodes: Map<string, DelayNode>;
  paths: Array<{ sourceTaskId: string; edges: Array<{ from: string; to: string; delayDays: number }>; delayDays: number }>;
  mayDelay: boolean;
  reasons: string[];
}

export function ownDelay(task: DelayTask, today: string): number {
  if (task.status === 'todo' && task.dueDate && task.dueDate < today) return diffDays(task.dueDate, today);
  if (task.status === 'done' && task.dueDate && task.completedAt) {
    const completedDate = task.completedAt.slice(0, 10);
    if (completedDate > task.dueDate) return diffDays(task.dueDate, completedDate);
  }
  return 0;
}

/**
 * FR-PRJ-11：delay(t) = own(t) + max(0, max(delay(p)))
 * 图可能有环（历史数据/跨项目），按 Kahn 拓扑；环内节点按已处理前驱保守累计，不无限递归。
 */
export function computeDelays(tasks: DelayTask[], edges: DelayEdge[], today: string): DelayResult {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const nodes = new Map<string, DelayNode>();
  for (const t of tasks) {
    nodes.set(t.id, {
      id: t.id,
      title: t.title,
      status: t.status,
      originalDate: t.dueDate,
      projectedDate: t.dueDate,
      ownDays: ownDelay(t, today),
      delayDays: 0,
      predecessorId: null,
      projectId: t.projectId,
    });
  }
  const preds = new Map<string, DelayEdge[]>();
  const succs = new Map<string, DelayEdge[]>();
  const indegree = new Map<string, number>();
  for (const t of tasks) {
    preds.set(t.id, []);
    succs.set(t.id, []);
    indegree.set(t.id, 0);
  }
  for (const e of edges) {
    if (!byId.has(e.predecessorId) || !byId.has(e.successorId)) continue;
    preds.get(e.successorId)!.push(e);
    succs.get(e.predecessorId)!.push(e);
    indegree.set(e.successorId, (indegree.get(e.successorId) ?? 0) + 1);
  }
  const queue = tasks.filter((t) => (indegree.get(t.id) ?? 0) === 0).map((t) => t.id);
  const processed = new Set<string>();
  while (queue.length) {
    const id = queue.shift()!;
    processed.add(id);
    const node = nodes.get(id)!;
    const incoming = preds.get(id) ?? [];
    let best = 0;
    let bestPred: string | null = null;
    for (const e of incoming) {
      const p = nodes.get(e.predecessorId);
      if (!p) continue;
      if (p.delayDays > best) {
        best = p.delayDays;
        bestPred = p.id;
      }
    }
    node.delayDays = node.ownDays + best;
    node.predecessorId = bestPred;
    if (node.originalDate && node.delayDays > 0) {
      const d = new Date(`${node.originalDate}T00:00:00.000Z`);
      d.setUTCDate(d.getUTCDate() + node.delayDays);
      node.projectedDate = d.toISOString().slice(0, 10);
    }
    for (const e of succs.get(id) ?? []) {
      const next = (indegree.get(e.successorId) ?? 1) - 1;
      indegree.set(e.successorId, next);
      if (next === 0) queue.push(e.successorId);
    }
  }
  // 环兜底：未处理节点使用 own + 已处理前驱
  for (const t of tasks) {
    if (processed.has(t.id)) continue;
    const node = nodes.get(t.id)!;
    let best = 0;
    for (const e of preds.get(t.id) ?? []) {
      const p = nodes.get(e.predecessorId);
      if (p && processed.has(p.id)) best = Math.max(best, p.delayDays);
    }
    node.delayDays = node.ownDays + best;
    if (node.originalDate && node.delayDays > 0) {
      const d = new Date(`${node.originalDate}T00:00:00.000Z`);
      d.setUTCDate(d.getUTCDate() + node.delayDays);
      node.projectedDate = d.toISOString().slice(0, 10);
    }
  }
  const paths: DelayResult['paths'] = [];
  for (const t of tasks) {
    const node = nodes.get(t.id)!;
    if (node.delayDays <= 0) continue;
    const chain: Array<{ from: string; to: string; delayDays: number }> = [];
    let cur: DelayNode | undefined = node;
    const guard = new Set<string>();
    while (cur && cur.predecessorId && !guard.has(cur.id)) {
      guard.add(cur.id);
      const pred = nodes.get(cur.predecessorId);
      if (!pred) break;
      chain.unshift({ from: pred.id, to: cur.id, delayDays: cur.delayDays });
      cur = pred;
    }
    paths.push({ sourceTaskId: cur?.id ?? node.id, edges: chain, delayDays: node.delayDays });
  }
  const reasons: string[] = [];
  const delayed = [...nodes.values()].filter((n) => n.delayDays > 0 && n.status !== 'done');
  if (delayed.length) reasons.push(`${delayed.length} 个任务存在逾期或预计延期`);
  return { nodes, paths, mayDelay: delayed.length > 0, reasons };
}
