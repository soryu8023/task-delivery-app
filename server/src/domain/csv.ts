import type { Db, Executor } from '../db/client.js';
import type { Actor } from './permissions.js';
import { isDate } from './clock.js';

export const CSV_HEADERS = ['title', 'list', 'due_date', 'priority', 'tags', 'assignee', 'estimate_hours', 'description'] as const;

export interface CsvRow {
  line: number;
  raw: Record<string, string>;
  valid: boolean;
  errors: string[];
  input?: {
    title: string;
    listName: string;
    listId: string | null;
    dueDate: string | null;
    priority: 'high' | 'medium' | 'low';
    tags: string[];
    assigneeName: string | null;
    estimateHours: number | null;
    description: string;
  };
}

/** 支持引号、双引号转义与 CRLF 的简单 CSV 解析。 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch !== '\r') {
      field += ch;
    }
  }
  row.push(field);
  rows.push(row);
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

export async function validateCsv(
  db: Db,
  exec: Executor,
  actor: Actor,
  text: string,
): Promise<{ total: number; validCount: number; invalidCount: number; rows: CsvRow[]; fatalError?: string }> {
  const trimmed = text.replace(/^\uFEFF/, '');
  if (!trimmed.trim()) return { total: 0, validCount: 0, invalidCount: 0, rows: [], fatalError: 'CSV 内容为空' };
  const parsed = parseCsv(trimmed);
  if (!parsed.length) return { total: 0, validCount: 0, invalidCount: 0, rows: [], fatalError: 'CSV 内容为空' };
  const header = parsed[0].map((h) => h.trim().toLowerCase());
  if (header.length !== CSV_HEADERS.length || CSV_HEADERS.some((h, i) => header[i] !== h)) {
    return {
      total: parsed.length - 1,
      validCount: 0,
      invalidCount: parsed.length - 1,
      rows: [],
      fatalError: `表头必须为：${CSV_HEADERS.join(',')}`,
    };
  }
  if (parsed.length - 1 > 1000) {
    return { total: parsed.length - 1, validCount: 0, invalidCount: parsed.length - 1, rows: [], fatalError: 'CSV 数据行不能超过 1000 行' };
  }
  const rows: CsvRow[] = [];
  for (let i = 1; i < parsed.length; i += 1) {
    const line = i + 1;
    const cells = parsed[i];
    const errors: string[] = [];
    if (cells.length !== CSV_HEADERS.length) errors.push(`列数必须为 ${CSV_HEADERS.length} 列`);
    const raw: Record<string, string> = {};
    CSV_HEADERS.forEach((h, idx) => {
      raw[h] = (cells[idx] ?? '').trim();
    });
    const title = raw.title;
    if (!title) errors.push('标题必填');
    if (title.length > 120) errors.push('标题不超过 120 个字符');
    if (raw.description.length > 2000) errors.push('描述不超过 2000 个字符');
    if (!raw.list) errors.push('清单必填');
    if (raw.due_date && !isDate(raw.due_date)) errors.push('截止日期必须为 YYYY-MM-DD');
    let priority: 'high' | 'medium' | 'low' = 'medium';
    if (raw.priority) {
      if (raw.priority === 'high' || raw.priority === '高') priority = 'high';
      else if (raw.priority === 'medium' || raw.priority === '中') priority = 'medium';
      else if (raw.priority === 'low' || raw.priority === '低') priority = 'low';
      else errors.push('优先级必须为高/中/低（旧的 P0–P3 不接受）');
    }
    const tags = raw.tags ? raw.tags.split(';').map((t) => t.trim()).filter(Boolean) : [];
    if (tags.length > 10) errors.push('标签最多 10 个');
    if (tags.some((t) => t.length > 20)) errors.push('标签长度必须为 1–20 个字符');
    let estimateHours: number | null = null;
    if (raw.estimate_hours) {
      const h = Number(raw.estimate_hours);
      if (!Number.isFinite(h) || h <= 0) errors.push('预估工时必须大于 0');
      else if (Math.round(h * 2) !== h * 2) errors.push('预估工时必须以 0.5 小时为步进');
      else estimateHours = h;
    }
    let list: Record<string, any> | undefined;
    if (raw.list) {
      const candidates = await db.all<Record<string, any>>(
        exec,
        `SELECT * FROM lists WHERE name = ? COLLATE NOCASE AND deleted_at IS NULL AND (
          (scope='personal' AND owner_id=?) OR
          (scope='project' AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=lists.project_id AND pm.user_id=?)))`,
        [raw.list, actor.id, actor.id],
      );
      if (candidates.length > 1) {
        // BE-TSK-10 / D-BE-07：按名称必须唯一匹配；多个项目/清单同名时不得静默取第一个。
        errors.push('清单重名，无法确定目标，请使用唯一清单名');
      } else {
        list = candidates[0];
        if (!list) errors.push('清单不存在或无权编辑');
      }
      if (list?.scope === 'project') {
        const access = await db.one<{ role: string }>(
          exec,
          "SELECT role FROM project_member_roles WHERE project_id=? AND user_id=? AND role IN ('owner','member')",
          [list.project_id, actor.id],
        );
        if (!access) errors.push('没有项目清单的编辑权限');
      }
    }
    let assigneeName: string | null = null;
    let assigneeId: string | null = null;
    if (raw.assignee) {
      const user = await db.one<Record<string, any>>(
        exec,
        "SELECT * FROM users WHERE status='active' AND (display_name = ? OR username = ?) LIMIT 1",
        [raw.assignee, raw.assignee],
      );
      if (!user) errors.push('负责人不存在或已停用');
      else {
        assigneeId = user.id;
        assigneeName = user.display_name;
      }
    }
    if (list?.scope === 'project') {
      if (!raw.assignee) errors.push('项目清单行必须填写负责人');
      else if (assigneeId) {
        const member = await db.one(exec, 'SELECT 1 AS x FROM project_members WHERE project_id=? AND user_id=?', [list.project_id, assigneeId]);
        if (!member) errors.push('负责人不是项目成员');
        if (assigneeId !== actor.id) {
          const manager = await db.one(
            exec,
            "SELECT 1 AS x FROM project_member_roles WHERE project_id=? AND user_id=? AND role='owner'",
            [list.project_id, actor.id],
          );
          // 与 createTask 的服务端权限一致：普通成员只能把任务指派给自己。
          if (!manager) errors.push('普通成员只能把任务指派给自己');
        }
      }
    }
    rows.push({
      line,
      raw,
      valid: errors.length === 0,
      errors,
      input: {
        title,
        listName: raw.list,
        listId: (list?.id as string | undefined) ?? null,
        dueDate: raw.due_date || null,
        priority,
        tags,
        assigneeName,
        estimateHours,
        description: raw.description,
      },
    });
  }
  const validCount = rows.filter((r) => r.valid).length;
  return { total: rows.length, validCount, invalidCount: rows.length - validCount, rows };
}
