// 紹介のテストで使う D1（本物の schema と migration・node:sqlite）
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../../../../${rel}`, import.meta.url).href), 'utf8');
export const OFFER = 'offer-amb';
export const PAGE = 'https://furimauto.com/lp/friend/';
export const HOUR = 3600_000;
export const jst = (ms: number) => new Date(ms + 9 * HOUR).toISOString().slice(0, -1) + '+09:00';

/** 本物の schema と migration を当てた D1 */
export function setup() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = OFF');
  sqlite.exec(read('packages/db/schema.sql'));
  for (const f of readdirSync(fileURLToPath(new URL('../../../../packages/db/migrations', import.meta.url).href)).filter((n) => n.endsWith('.sql') && !n.startsWith('027_')).sort()) {
    // 027 は friend_scenarios の作り直し（schema.sql は作り直した後の形）なので当てない
    const sql = read(`packages/db/migrations/${f}`);
    try {
      sqlite.exec(sql);
    } catch (first) {
      // schema.sql に入っている列の追加は二重になる。その列だけ飛ばして残りを当てる
      if (!/duplicate column/.test(String(first))) throw new Error(`${f}: ${first}`);
      for (const stmt of sql.replace(/--.*$/gm, '').split(/;\s*(?:\n|$)/)) {
        if (!stmt.trim()) continue;
        try { sqlite.exec(stmt); } catch (e) { if (!/duplicate column|already exists/.test(String(e))) throw new Error(`${f}: ${e}`); }
      }
    }
  }
  const prepare = (sql: string) => {
    const bound = (args: unknown[]) => ({
      run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...(args as never[])).changes) } }),
      first: async () => (sqlite.prepare(sql).get(...(args as never[])) as unknown) ?? null,
      all: async () => ({ results: sqlite.prepare(sql).all(...(args as never[])) }),
    });
    return { bind: (...args: unknown[]) => bound(args), ...bound([]) };
  };
  const db = { prepare, batch: async (list: Array<{ run: () => Promise<unknown> }>) => Promise.all(list.map((s) => s.run())) } as unknown as D1Database;
  const friend = (id: string, o: { ref?: string; metadata?: string; plan?: string; createdAt?: string; following?: number } = {}) =>
    sqlite.prepare('INSERT INTO friends (id, line_user_id, display_name, ref_code, metadata, plan_name, is_following, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, `U_${id}`, `名前${id}`, o.ref ?? null, o.metadata ?? '{}', o.plan ?? null, o.following ?? 1, o.createdAt ?? jst(Date.now()), o.createdAt ?? jst(Date.now()));
  sqlite.prepare("INSERT OR IGNORE INTO tags (id, name) VALUES ('t-intro', '紹介経由')").run();
  sqlite.prepare("INSERT INTO affiliate_offers (id, name, created_at) VALUES (?, 'アンバサダー', 'x')").run(OFFER);
  friend('amb', { plan: 'PBプラン:メルカリ 全自動化プラン', createdAt: jst(Date.now() - 1000 * HOUR) });
  sqlite.prepare("INSERT INTO affiliates (id, name, code, friend_id, created_at) VALUES ('aff', 'A', 'AMB12345', 'amb', 'x')").run();
  sqlite.prepare("INSERT INTO affiliate_links (id, affiliate_id, ref_code, offer_id, created_at) VALUES ('link', 'aff', 'refcode1', ?, 'x')").run(OFFER);
  return { sqlite, db, friend };
}
