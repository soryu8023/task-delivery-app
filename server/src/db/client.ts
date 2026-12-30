import { createClient, type Client, type InStatement, type ResultSet, type Row } from '@libsql/client';

export type DbValue = string | number | null | bigint | Uint8Array;

export interface Executor {
  execute(statement: InStatement | string, args?: DbValue[]): Promise<ResultSet>;
  /** libSQL client/transaction 支持多语句 DDL（触发器含 BEGIN/END）。 */
  executeMultiple(sql: string): Promise<void>;
}

export class Db {
  readonly client: Client;

  constructor(url: string) {
    this.client = createClient({ url });
  }

  async init(): Promise<void> {
    await this.client.execute('PRAGMA foreign_keys = ON');
    await this.client.execute('PRAGMA journal_mode = WAL');
    await this.client.execute('PRAGMA busy_timeout = 5000');
    await this.client.execute('PRAGMA synchronous = FULL');
  }

  async all<T = Row>(exec: Executor, sql: string, args: DbValue[] = []): Promise<T[]> {
    const rs = await exec.execute({ sql, args });
    return rs.rows as unknown as T[];
  }

  async one<T = Row>(exec: Executor, sql: string, args: DbValue[] = []): Promise<T | undefined> {
    const rows = await this.all<T>(exec, sql, args);
    return rows[0];
  }

  async run(exec: Executor, sql: string, args: DbValue[] = []): Promise<ResultSet> {
    return exec.execute({ sql, args });
  }

  /** 写事务：BEGIN IMMEDIATE 语义由 libSQL 的 write transaction 提供。 */
  async tx<T>(fn: (tx: Executor) => Promise<T>): Promise<T> {
    const txn = await this.client.transaction('write');
    try {
      const result = await fn(txn);
      await txn.commit();
      return result;
    } catch (error) {
      try {
        await txn.rollback();
      } catch {
        /* 连接已回滚时忽略 */
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    this.client.close();
  }
}

export type DbRow = Record<string, unknown>;
