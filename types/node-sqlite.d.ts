// Minimal ambient types for the built-in `node:sqlite` module (Node 25).
// @types/node@20 predates these declarations; we only type the surface we use.
declare module 'node:sqlite' {
  type SQLParams = Record<string, unknown> | unknown[] | unknown;

  class StatementSync {
    get(...params: SQLParams[]): unknown;
    all(...params: SQLParams[]): unknown[];
    run(...params: SQLParams[]): { changes: number; lastInsertRowid: number | bigint };
  }

  export class DatabaseSync {
    constructor(path: string, options?: { readOnly?: boolean; open?: boolean });
    prepare(sql: string): StatementSync;
    exec(sql: string): void;
    close(): void;
  }
}
