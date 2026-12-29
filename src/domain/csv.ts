import type { Database, Priority, TaskList, User } from './types';
import { canEditList } from './permissions';
import { isValidDate } from './date';

export const CSV_HEADERS = [
  'title',
  'list',
  'due_date',
  'priority',
  'tags',
  'assignee',
  'estimate_hours',
  'description',
] as const;

export interface CsvParsedRow {
  line: number;
  title: string;
  listName: string;
  dueDate?: string;
  priority: Priority;
  tags: string[];
  assigneeName?: string;
  estimateHours?: number;
  description: string;
  listId?: string;
  assigneeId?: string;
  errors: string[];
  valid: boolean;
}

export interface CsvPreview {
  fatalError?: string;
  total: number;
  validCount: number;
  invalidCount: number;
  rows: CsvParsedRow[];
}

export function parseCsv(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

function matchList(lists: TaskList[], name: string): { list?: TaskList; error?: string } {
  const matches = lists.filter((l) => l.name.trim() === name);
  if (matches.length === 0) return { error: `清单「${name}」不存在或无权导入` };
  if (matches.length > 1) return { error: `清单「${name}」重名，无法确定目标` };
  return { list: matches[0] };
}

function matchUser(users: User[], name: string): { user?: User; error?: string } {
  const matches = users.filter((u) => u.name.trim() === name);
  if (matches.length === 0) return { error: `负责人「${name}」不存在` };
  if (matches.length > 1) return { error: `负责人「${name}」重名，无法确定` };
  return { user: matches[0] };
}

export function validateCsv(text: string, db: Database, actor: User): CsvPreview {
  const parsed = parseCsv(text);
  if (parsed.length === 0) {
    return { fatalError: '文件为空', total: 0, validCount: 0, invalidCount: 0, rows: [] };
  }
  const header = parsed[0].map((h) => h.trim());
  if (header.length !== CSV_HEADERS.length || CSV_HEADERS.some((h, i) => header[i] !== h)) {
    return {
      fatalError: `表头必须为：${CSV_HEADERS.join(',')}`,
      total: Math.max(0, parsed.length - 1),
      validCount: 0,
      invalidCount: Math.max(0, parsed.length - 1),
      rows: [],
    };
  }
  const dataRows = parsed.slice(1);
  if (dataRows.length > 1000) {
    return { fatalError: '数据行超过 1000 行上限', total: dataRows.length, validCount: 0, invalidCount: dataRows.length, rows: [] };
  }
  const editableLists = db.lists.filter((l) => (l.scope === 'personal' ? l.ownerId === actor.id : canEditList(db, actor, l)));
  const rows: CsvParsedRow[] = dataRows.map((cells, index) => {
    const errors: string[] = [];
    const line = index + 2;
    if (cells.length !== CSV_HEADERS.length) {
      errors.push(`列数应为 ${CSV_HEADERS.length}，实际 ${cells.length}`);
    }
    const [
      rawTitle = '',
      rawList = '',
      rawDue = '',
      rawPriority = '',
      rawTags = '',
      rawAssignee = '',
      rawEstimate = '',
      rawDescription = '',
    ] = cells.map((c) => c.trim());
    const title = rawTitle;
    const listName = rawList;
    const description = rawDescription;
    if (!title) errors.push('标题必填');
    else if (title.length > 120) errors.push('标题超过 120 字符');
    if (description.length > 2000) errors.push('描述超过 2000 字符');

    let listId: string | undefined;
    if (!listName) errors.push('清单必填');
    else {
      const { list, error } = matchList(editableLists, listName);
      if (error) errors.push(error);
      listId = list?.id;
    }

    let dueDate: string | undefined;
    if (rawDue) {
      if (!isValidDate(rawDue)) errors.push(`截止日期「${rawDue}」不是合法 YYYY-MM-DD`);
      else dueDate = rawDue;
    }

    let priority: Priority = 'medium';
    if (rawPriority) {
      if (rawPriority === 'high' || rawPriority === '高') priority = 'high';
      else if (rawPriority === 'medium' || rawPriority === '中') priority = 'medium';
      else if (rawPriority === 'low' || rawPriority === '低') priority = 'low';
      else errors.push(`优先级「${rawPriority}」必须为高/中/低（high/medium/low）`);
    }

    const tags = [...new Set(rawTags.split(';').map((t) => t.trim()).filter(Boolean))];
    if (tags.length > 10) errors.push('标签超过 10 个');
    if (tags.some((t) => t.length > 20)) errors.push('单个标签超过 20 字符');

    let assigneeId: string | undefined;
    if (rawAssignee) {
      const { user, error } = matchUser(db.users, rawAssignee);
      if (error) errors.push(error);
      else if (user) {
        assigneeId = user.id;
        const targetList = editableLists.find((l) => l.id === listId);
        if (targetList?.scope === 'project' && targetList.projectId) {
          const project = db.projects.find((p) => p.id === targetList.projectId);
          if (project && !project.memberIds.includes(user.id) && project.ownerId !== user.id) {
            errors.push(`负责人「${user.name}」不是目标项目成员`);
          }
        }
      }
    }

    let estimateHours: number | undefined;
    if (rawEstimate) {
      const num = Number(rawEstimate);
      if (!Number.isFinite(num) || num < 0.5 || num > 24 || Math.round(num * 2) !== num * 2) {
        errors.push(`估算「${rawEstimate}」必须为 0.5–24 且步长 0.5`);
      } else {
        estimateHours = num;
      }
    }

    return {
      line,
      title,
      listName,
      dueDate,
      priority,
      tags,
      assigneeName: rawAssignee || undefined,
      estimateHours,
      description,
      listId,
      assigneeId,
      errors,
      valid: errors.length === 0,
    };
  });
  const validCount = rows.filter((r) => r.valid).length;
  return {
    fatalError:
      rows.length === 0
        ? '只有表头，没有可导入的数据行'
        : validCount === 0
          ? '所有数据行均无效，无法导入'
          : undefined,
    total: rows.length,
    validCount,
    invalidCount: rows.length - validCount,
    rows,
  };
}

export const CSV_TEMPLATE = `${CSV_HEADERS.join(',')}\n新建任务示例,收件箱,${new Date().getFullYear()}-01-31,中,示例;标签,林致远,1.5,可选的描述\n`;
