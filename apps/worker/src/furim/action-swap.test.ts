import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { processKaisetsuDeliveries } from '../services/kaisetsu-delivery.js';
// @ts-expect-error 型定義の無い mjs
import { BEFORE, OPERATIONS, TEXT, buildBubble } from '../../../../scripts/closing-price-drop-sql.mjs';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const read = (p: string) => readFileSync(fileURLToPath(new URL(`../../../../packages/db/${p}`, import.meta.url).href), 'utf8');
const table = (sql: string, name: string) => sql.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n\\);`))![0];

const OLD_2 = '【登録は、思っているより簡単です】最短3分で自動化がそのまま続きます';
const OLD_3 = '【時給換算、してみませんか】いちばんお得に始める方法をご案内します';
const DROP = '{"m_changePrice":["-100","円","300","0"]}';

// 実際の発火（processKaisetsuDeliveries）から LINE への送信までを通す
function setup(opts: { remaining?: number; ops?: string[] } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = OFF');
  const schema = read('schema.sql');
  for (const t of ['automations', 'automation_logs', 'tags', 'friend_tags', 'messages_log', 'outgoing_webhooks', 'scoring_rules', 'notification_rules']) sqlite.exec(table(schema, t));
  for (const c of ['line_account_id', 'delivery_type', 'source']) {
    for (const t of ['automations', 'messages_log']) {
      const has = (sqlite.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).some((x) => x.name === c);
      if (!has) sqlite.exec(`ALTER TABLE ${t} ADD COLUMN ${c}`);
    }
  }
  sqlite.exec(`CREATE TABLE friends (id TEXT PRIMARY KEY, line_user_id TEXT, is_following INTEGER, metadata TEXT, updated_at TEXT, score INTEGER DEFAULT 0);
    CREATE TABLE automation_actions (id TEXT PRIMARY KEY, automation_id TEXT, step_order INTEGER, action_type TEXT, params TEXT, condition_json TEXT, on_error TEXT, is_active INTEGER, label TEXT, template_id TEXT, created_at TEXT, updated_at TEXT);`);
  sqlite.exec(table(read('migrations/071_furim_ext_api.sql'), 'furim_execution_logs'));
  sqlite.exec(read('migrations/097_furim_step_swap.sql'));
  sqlite.exec("INSERT INTO automations (id, name, event_type, conditions, actions, is_active) VALUES ('a', 'クロージング配信', 'closing_daily', '{}', '[]', 1)");
  for (const [day, n] of [['day3', 3], ['day2', 2]] as const) {
    sqlite.prepare("INSERT INTO automation_actions VALUES (?, 'a', ?, 'send_messages', ?, ?, 'continue', 1, ?, NULL, 'x', 'x')")
      .run(BEFORE[day].id, 4 - n, BEFORE[day].params, JSON.stringify({ remaining_days_gte: n, remaining_days_lte: n }), BEFORE[day].label);
  }
  const end = new Date(Date.now() + 9 * 3600_000 + (opts.remaining ?? 2) * 86400_000).toISOString().slice(0, 10);
  sqlite.prepare("INSERT INTO friends VALUES ('f1', 'U1', 1, ?, 'x', 0)").run(JSON.stringify({ closing: true, trial_end: end }));
  for (const op of opts.ops ?? ['prepare', 'day3', 'day2', 'swap-on']) sqlite.exec(OPERATIONS[op]());

  const failOn: RegExp[] = [];
  const sqls: string[] = [];
  const prepare = (sql: string) => {
    sqls.push(sql);
    const guard = () => { if (failOn.some((r) => r.test(sql))) throw new Error('D1_ERROR: 落とした'); };
    const bound = (args: unknown[]) => ({
      run: async () => { guard(); return { meta: { changes: Number(sqlite.prepare(sql).run(...(args as never[])).changes) } }; },
      first: async () => { guard(); return (sqlite.prepare(sql).get(...(args as never[])) as unknown) ?? null; },
      all: async () => { guard(); return { results: sqlite.prepare(sql).all(...(args as never[])) }; },
    });
    return { bind: (...args: unknown[]) => bound(args), ...bound([]) };
  };

  const calls: Array<{ alts: string[]; key: string | null; status: number }> = [];
  const line = { status: (_alt: string): number => 200 };
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const alts = (JSON.parse(String(init.body)) as { messages: Array<{ type: string; altText?: string }> }).messages.map((m) => m.altText ?? m.type);
    const status = line.status(alts[0]);
    calls.push({ alts, key: new Headers(init.headers).get('X-Line-Retry-Key'), status });
    return new Response(status === 200 ? '{}' : '{"message":"x"}', { status });
  });

  const log = (options: string | null, count: string | null = '1', user = 'U1') =>
    sqlite.prepare("INSERT INTO furim_execution_logs (id, line_user_id, options, total_target_count, dedupe_key, payload, created_at) VALUES (?, ?, ?, ?, ?, '{}', 'x')").run(crypto.randomUUID(), user, options, count, crypto.randomUUID());
  const run = () => processKaisetsuDeliveries({ prepare } as unknown as D1Database, 'token');
  const delivered = () => calls.filter((c) => c.status === 200).map((c) => c.alts);
  const record = () => sqlite.prepare('SELECT variant, reason, sent_at IS NOT NULL AS sent FROM furim_step_swap_sends').all().map((r) => ({ ...(r as object) }));
  const params = (day: 'day2' | 'day3') => (sqlite.prepare('SELECT params, label FROM automation_actions WHERE id = ?').get(BEFORE[day].id)) as { params: string; label: string };
  return { sqlite, failOn, sqls, calls, line, log, run, delivered, record, params };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-01-28T21:00:30+09:00'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('お試し残り 2 日の出し分け', () => {
  it.each([
    ['メルカリの値下げ', DROP],
    ['予約からの値下げ', '{"isReservation":true,"m_changePrice":["-5","％","1000","0"]}'],
    ['メルカリShops', '{"ms_changePrice":["-100","円"]}'],
    ['ラクマ', '{"r_changePrice":["-5","％"]}'],
    ['ヤフフリ', '{"yf_changePrice":["-50","円"]}'],
    ['シートから取り込んだ、引用符で囲まれた記録', `"${DROP}"`],
  ])('%sを動かした人には見本の文だけが 1 通届く', async (_n, options) => {
    const t = setup();
    t.log(options);
    await t.run();
    expect(t.delivered()).toEqual([[TEXT.swap.altText]]);
    expect(t.record()).toEqual([{ variant: 'swap', reason: 'match', sent: 1 }]);
    const logged = t.sqlite.prepare('SELECT content FROM messages_log').all() as Array<{ content: string }>;
    expect(logged).toHaveLength(1);
    expect(logged[0].content).toContain('合うプランを見る');
    await t.run();
    expect(t.calls).toHaveLength(1);
  });

  it.each([
    ['何も動かしていない', null, '1'],
    ['いいね・取引だけの', '{"m_auto_comment":true}', '1'],
    ['在庫だけの', '{"m_inventorySheetSync":true}', '1'],
    ['底値設定だけの', '{"m_bottomPrice":{"mode":"bulk","bottomPrice":"-1"}}', '1'],
    ['値上げだけの', '{"m_changePrice":["+100","円","300","0"]}', '1'],
    ['下げる額が空の', '{"m_changePrice":["-","％","2000","0"]}', '1'],
    ['対象が 0 商品の', DROP, '0'],
    ['件数が分からない', DROP, null],
  ])('%s人には新しい文だけが 1 通届く', async (_n, options, count) => {
    const t = setup();
    if (options) t.log(options, count);
    await t.run();
    expect(t.delivered()).toEqual([[TEXT.day2.altText]]);
    expect(t.record()).toEqual([{ variant: 'base', reason: 'not_dropped', sent: 1 }]);
  });

  it('ほかの人の値下げでは判定しない', async () => {
    const t = setup();
    t.log(DROP, '1', 'U2');
    await t.run();
    expect(t.delivered()).toEqual([[TEXT.day2.altText]]);
  });
});

describe('判定できないときは、それ以外の人の文を送る', () => {
  it.each([
    ['自動化の記録を読めない', /FROM furim_execution_logs/, [{ variant: 'base', reason: 'error', sent: 1 }]],
    ['開始・停止の行を読めない', /FROM furim_step_swaps/, [{ variant: 'base', reason: 'error', sent: 1 }]],
    ['どちらを送るかを記録できない', /furim_step_swap_sends/, []],
  ])('%s', async (_n, re, record) => {
    const t = setup();
    t.log(DROP);
    t.failOn.push(re);
    await t.run();
    expect(t.delivered()).toEqual([[TEXT.day2.altText]]);
    expect(t.record()).toEqual(record);
  });

  it('入れ替える文が壊れている', async () => {
    const t = setup();
    t.log(DROP);
    t.sqlite.exec("UPDATE furim_step_swaps SET message_content = '{'");
    await t.run();
    expect(t.delivered()).toEqual([[TEXT.day2.altText]]);
    expect(t.record()).toEqual([{ variant: 'base', reason: 'error', sent: 1 }]);
  });

  it('見本の文を LINE が 400 で断ったら、その場でそれ以外の人の文を送る', async () => {
    const t = setup();
    t.log(DROP);
    t.line.status = (alt) => (alt === TEXT.swap.altText ? 400 : 200);
    await t.run();
    expect(t.delivered()).toEqual([[TEXT.day2.altText]]);
    expect(t.record()).toEqual([{ variant: 'base', reason: 'rejected', sent: 1 }]);
    expect(t.calls[0].key).toBe(t.calls[1].key);
  });

  it('届いたか分からない失敗（500）では、2 通にならないよう別の文を送らない', async () => {
    const t = setup();
    t.log(DROP);
    t.line.status = () => 500;
    await t.run();
    expect(t.calls).toHaveLength(1);
    expect(t.record()).toEqual([{ variant: 'swap', reason: 'match', sent: 0 }]);
  });
});

describe('止めている間・始め方・戻し方', () => {
  it.each([['文だけ入れて止めている', ['prepare']], ['何も入れていない', []]])('%sときは、値下げを動かした人にも今の文が届き、判定も記録もしない', async (_n, ops) => {
    const t = setup({ ops });
    t.log(DROP);
    await t.run();
    expect(t.delivered()).toEqual([[OLD_2, 'image', 'image']]);
    expect(t.calls[0].key).toBeNull();
    expect(t.record()).toEqual([]);
    expect(t.sqls.some((s) => s.includes('furim_execution_logs'))).toBe(false);
  });

  it('残り 3 日の人には全員同じ文が届き、出し分けの表は読まない', async () => {
    for (const [ops, alt] of [[[], OLD_3], [['prepare', 'day3', 'day2', 'swap-on'], TEXT.day3.altText]] as const) {
      const t = setup({ remaining: 3, ops: [...ops] });
      t.log(DROP);
      await t.run();
      expect(t.delivered()).toEqual([[alt]]);
      expect(t.sqls.some((s) => s.includes('furim_step_swap'))).toBe(false);
    }
  });

  it('戻す SQL で、2 通とも元の文と名前に 1 文字も違わず戻る', async () => {
    const t = setup();
    expect(t.params('day2').params).not.toBe(BEFORE.day2.params);
    expect(t.params('day3').params).not.toBe(BEFORE.day3.params);
    for (const op of ['swap-off', 'revert-day2', 'revert-day3']) t.sqlite.exec(OPERATIONS[op]());
    for (const day of ['day2', 'day3'] as const) expect({ ...t.params(day) }).toEqual({ params: BEFORE[day].params, label: BEFORE[day].label });
    t.log(DROP);
    await t.run();
    expect(t.delivered()).toEqual([[OLD_2, 'image', 'image']]);
  });

  it('本番の文が控えと違うときは、差し替えも戻しも何もしない', () => {
    const t = setup({ ops: [] });
    t.sqlite.exec("UPDATE automation_actions SET params = '{\"messages\":[]}'");
    for (const op of ['day3', 'day2', 'revert-day3', 'revert-day2']) t.sqlite.exec(OPERATIONS[op]());
    expect([t.params('day2').params, t.params('day3').params]).toEqual(['{"messages":[]}', '{"messages":[]}']);
  });

  it('文を入れ直しても、開始・停止は変わらない', () => {
    const t = setup();
    const enabled = () => (t.sqlite.prepare('SELECT enabled FROM furim_step_swaps').get() as { enabled: number }).enabled;
    t.sqlite.exec(OPERATIONS.prepare());
    expect(enabled()).toBe(1);
    expect((setup({ ops: ['prepare'] }).sqlite.prepare('SELECT enabled FROM furim_step_swaps').get() as { enabled: number }).enabled).toBe(0);
  });
});

describe('確定文（TB-6475）と絵', () => {
  const FINAL = JSON.parse(readFileSync(fileURLToPath(new URL('../../../../scripts/data/closing-20261226-final.json', import.meta.url).href), 'utf8')) as Record<'day3' | 'day2' | 'swap', string>;
  type Node = { type: string; text?: string; url?: string; action?: { label: string; uri: string }; contents?: Node[]; header?: Node; body?: Node; footer?: Node };
  const flat = (n: Node): Node[] => [n, ...[n.header, n.body, n.footer, ...(n.contents ?? [])].filter((x): x is Node => !!x).flatMap(flat)];

  it.each(['day3', 'day2', 'swap'] as const)('%s: 通知・見出し・本文・ボタン・小さい文が、順番も字も確定文と同じ', (k) => {
    const actual = flat(buildBubble(TEXT[k]) as Node).flatMap((n) => {
      if (n.type === 'image') return ['（絵）'];
      if (n.type === 'button') return [`［${n.action!.label}］`];
      if (n.text === undefined) return [];
      return k === 'swap' ? n.text.split('\n') : [n.text.replaceAll('\n', '')];
    });
    const expected = FINAL[k].split('\n').filter((l) => l !== '').map((l) => l.replace(/^（枠）/, '').replace(/^（絵:.*）$/, '（絵）').replace(/^(［.+］) https:.*$/, '$1'));
    expect([`通知: ${TEXT[k].altText}`, ...actual]).toEqual(expected);
    const url = FINAL[k].match(/^［.+］ (https:\S+)$/m)?.[1] ?? 'https://liff.line.me/1660804123-ZfTZnrBV';
    expect(flat(buildBubble(TEXT[k]) as Node).filter((n) => n.action).map((n) => n.action!.uri)).toEqual([url]);
  });

  it('見出しの改行は、くろさんに見せた画像（TB-6477）と同じ文節の位置だけに入る', () => {
    const broken = (k: 'day3' | 'day2' | 'swap') => flat(buildBubble(TEXT[k]) as Node).flatMap((n) => (n.text?.includes('\n') ? [n.text.split('\n')] : []));
    expect(broken('day3')).toEqual([['今夜、値下げを1つ', '予約してみませんか'], ['予約する前に、', '対象を変えてください']]);
    expect(broken('day2')).toEqual([['値下げの予約は、', '無料期間のうちに', '1商品から試せます']]);
    expect(broken('swap')).toEqual([['値下げは夜に予約。', '朝は、出品や発送から。']]);
  });

  it('絵は値下げを動かした人の文にだけ入り、LINE の上限 1024px に収まり、縦横比が元の絵と合う', () => {
    const jpg = readFileSync(fileURLToPath(new URL('../../../../scripts/data/closing-day2-hero.jpg', import.meta.url).href));
    let i = 2;
    while (jpg[i + 1] !== 0xc0 && jpg[i + 1] !== 0xc2) i += 2 + jpg.readUInt16BE(i + 2);
    const [h, w] = [jpg.readUInt16BE(i + 5), jpg.readUInt16BE(i + 7)];
    expect(Math.max(w, h)).toBeLessThanOrEqual(1024);
    expect(TEXT.swap.image.aspectRatio).toBe(`${w}:${h}`);
    const urls = (k: 'day3' | 'day2' | 'swap') => flat(buildBubble(TEXT[k]) as Node).filter((n) => n.type === 'image').map((n) => n.url);
    expect([urls('day3'), urls('day2'), urls('swap')]).toEqual([[], [], [TEXT.swap.image.url]]);
  });
});
