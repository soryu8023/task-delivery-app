import { createSeed } from '../services/seed';
import { validateCsv } from './csv';

const TODAY = '2026-12-02';
const db = createSeed(TODAY);
const admin = db.users.find((u) => u.id === 'u-lin')!;

const HEADER = 'title,list,due_date,priority,tags,assignee,estimate_hours,description';
const SAMPLE = `${HEADER}
官网回归检查,官网改版任务,2026-12-03,高,测试;回归,陈可,2,官网上线前的回归检查
客户回访记录补录,收件箱,2026-12-03,中,客户,陈可,1,补录上周客户回访
性能基线记录,官网改版任务,,低,性能,,0.5,无截止日期的性能记录
门户文档校对,客户门户任务,2026-12-05,中,文档,林致远,1.5,校对门户接入文档
,收件箱,2026-13-40,中,,,48,缺少标题且日期与估算非法
不存在的清单任务,不存在的清单,2026-12-06,中,,查无此人,1,清单与负责人都不存在`;

describe('CSV 导入预览', () => {
  it('样例 6 行：4 有效、2 无效并给出原因', () => {
    const preview = validateCsv(SAMPLE, db, admin);
    expect(preview.fatalError).toBeUndefined();
    expect(preview.total).toBe(6);
    expect(preview.validCount).toBe(4);
    expect(preview.invalidCount).toBe(2);
    expect(preview.rows[4].errors.join(' ')).toContain('标题必填');
    expect(preview.rows[4].errors.join(' ')).toContain('日期');
    expect(preview.rows[4].errors.join(' ')).toContain('估算');
    expect(preview.rows[5].errors.join(' ')).toContain('清单');
    expect(preview.rows[5].errors.join(' ')).toContain('负责人');
  });

  it('支持 BOM、引号、逗号与 CRLF', () => {
    const csv = `\uFEFF${HEADER}\r\n"含,逗号的标题",收件箱,2026-12-03,中,"标签A;标签B",陈可,1.5,"描述里,也有逗号"\r\n`;
    const preview = validateCsv(csv, db, admin);
    expect(preview.total).toBe(1);
    expect(preview.rows[0].title).toBe('含,逗号的标题');
    expect(preview.rows[0].tags).toEqual(['标签A', '标签B']);
    expect(preview.rows[0].valid).toBe(true);
  });

  it('表头必须完全一致', () => {
    const preview = validateCsv('title,list\na,b', db, admin);
    expect(preview.fatalError).toContain('表头必须为');
    expect(preview.validCount).toBe(0);
  });

  it('空文件与只有表头禁止导入', () => {
    expect(validateCsv('', db, admin).fatalError).toBe('文件为空');
    expect(validateCsv(HEADER, db, admin).fatalError).toContain('只有表头');
  });

  it('清单名称歧义判为无效', () => {
    const dup = structuredClone(db);
    dup.lists.push({ ...dup.lists.find((l) => l.id === 'list-inbox-u-lin')!, id: 'list-dup', name: '收件箱' });
    const preview = validateCsv(`${HEADER}\n任务,收件箱,,中,,,1,`, dup, admin);
    expect(preview.rows[0].valid).toBe(false);
    expect(preview.rows[0].errors[0]).toContain('重名');
  });

  it('优先级、标签、估算与负责人规则', () => {
    const csv = `${HEADER}
任务 A,收件箱,2026-12-03,P9,标签;标签,不存在,0.3,描述
任务 B,收件箱,2026-12-03,中,${Array.from({ length: 11 }, (_, i) => `t${i}`).join(';')},陈可,1,描述
任务 C,收件箱,2026-12-03,中,,,24.5,描述`;
    const preview = validateCsv(csv, db, admin);
    expect(preview.validCount).toBe(0);
    expect(preview.rows[0].errors.join(' ')).toContain('高/中/低');
    expect(preview.rows[1].errors.join(' ')).toContain('10');
    expect(preview.rows[2].errors.join(' ')).toContain('24');
  });
});
