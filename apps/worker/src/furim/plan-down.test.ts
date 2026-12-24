import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./firebase-client.js', () => ({ getSentGiftBatches: vi.fn(), setSentGiftBatches: vi.fn() }));
vi.mock('@line-crm/db', () => ({
  jstNow: () => '2026-12-24T12:00:00.000+09:00',
  getFriendByLineUserId: vi.fn(), getAffiliateByFriendId: vi.fn(), createAffiliate: vi.fn(), enrollAffiliateInOffer: vi.fn(),
}));

const { mostUsedSite, planDownOptions, removableFeatures, isPlanDownEnabled, isStalePlanDownIntent, itemsSignature, PLAN_DOWN_OPEN_TEXT, pickText } = await import('./plan-down.js');
const { resolvePlanSelectionFrom } = await import('../routes/plan-builder.js');
const { handleFurimAction } = await import('./actions.js');
const { handleButtonAction } = await import('./button-actions.js');
const { handlePlanChangeMessage } = await import('./plan-change.js');

// 本番 D1 furim_master の 2026-12-24 の写し（価格 ID は置き換え）
const master = JSON.parse(readFileSync(fileURLToPath(import.meta.url).replace(/plan-down\.test\.ts$/, '__fixtures__/plan-master-20261224.json'), 'utf8'));
const sel = (packages: string[], features: string[] = [], multiChannelSites: string[] = []) => ({ packages, features, multiChannelSites });
const optionsOf = (s: ReturnType<typeof sel>, mainSite: string | null = null) => planDownOptions(master, s, resolvePlanSelectionFrom(master, s).total, mainSite);
const siteOf = (k: string) => master.packages.find((p: { package_key: string }) => p.package_key === k).site;
const brief = (s: ReturnType<typeof sel>) => optionsOf(s).map((o) => [o.label, o.total]);

describe('下げ先の計算', () => {
  it('全自動化 → 半自動化・基本', () => {
    expect(brief(sel(['m_full']))).toEqual([['メルカリ 半自動化プラン', 5980], ['メルカリ 基本プラン', 3980]]);
  });
  it('全自動化 → 半自動化で使えなくなる機能・残る機能を正しく出す', () => {
    const o = optionsOf(sel(['m_full']))[0];
    expect(o.lost).toHaveLength(1);
    for (const n of ['商品別底値設定', '再出品', '自動いいね対応機能', '自動取引対応機能']) expect(o.lost[0]).toContain(n);
    for (const n of ['値段変更', 'コメント投稿', '自動化処理予約機能']) { expect(o.kept[0]).toContain(n); expect(o.lost[0]).not.toContain(n); }
    expect(JSON.stringify(o)).not.toContain('コピー出品→');
  });
  it('基本 → 値段変更のみ', () => {
    expect(brief(sel(['m_basic']))).toEqual([['メルカリ 値段変更のみ', 1980]]);
  });
  it('2 サイト: 併用割引を入れた額で、片方を下げる・外す', () => {
    const all = optionsOf(sel(['m_full', 'yf_semi']));
    expect(resolvePlanSelectionFrom(master, sel(['m_full', 'yf_semi'])).total).toBe(11480);
    expect(all).toHaveLength(3);
    for (const o of all) expect(o.total).toBe(resolvePlanSelectionFrom(master, o).total);
    expect(all[all.length - 1]).toMatchObject({ label: 'ヤフフリ 半自動化プラン', total: 4480 });
  });
  it('プレミアム → いちばん使っているサイトのプラン。チケット 200 枚が無くなることも出す', () => {
    const o = optionsOf(sel(['premium']), 'mercari');
    expect(o.map((x) => x.total)).toEqual([8980, 5980, 3980]);
    expect(o[0].lost.join()).toContain('コピー出品チケット 200 枚');
  });
  it.each([
    ['yahooFlea', [['ヤフフリ 全自動化プラン', 7980], ['ヤフフリ 半自動化プラン', 4480]]],
    ['rakuma', [['ラクマ 全自動化プラン', 7980], ['ラクマ 半自動化プラン', 4980], ['ラクマ 基本プラン', 2980]]],
    ['mercariShops', [['メルカリShops 基本プラン', 2980]]],
    [null, []],
  ])('プレミアムで %s を主に使う人', (site, want) => {
    expect(optionsOf(sel(['premium']), site).map((o) => [o.label, o.total])).toEqual(want);
    expect(optionsOf(sel(['premium'], ['AutoMultiChannel'], ['ラクマ', 'ヤフフリ']), site).every((o) => o.packages.every((k) => k === 'premium' || siteOf(k) === site))).toBe(true);
  });
  it.each([
    ['yf_full', [['ヤフフリ 半自動化プラン', 4480]]],
    ['yf_semi', [['ヤフフリ 値段変更のみ', 1980]]],
    ['r_full', [['ラクマ 半自動化プラン', 4980], ['ラクマ 基本プラン', 2980]]],
    ['r_semi', [['ラクマ 基本プラン', 2980], ['ラクマ 値段変更のみ', 1980]]],
    ['r_basic', [['ラクマ 値段変更のみ', 1980]]],
    ['ms_basic', [['メルカリShops 値段変更のみ', 1980]]],
  ])('%s の人 → 同じサイトだけ', (key, want) => {
    expect(brief(sel([key]))).toEqual(want);
  });
  it('どの組み合わせでも、契約していないサイトのプラン・機能は出ない', () => {
    const keys = master.packages.map((p: { package_key: string }) => p.package_key).filter((k: string) => k !== 'trial' && k !== 'premium');
    for (const a of keys) for (const b of keys) {
      const sites = new Set([siteOf(a), siteOf(b)]);
      if (a !== b && sites.size === 1) continue;
      for (const o of optionsOf(sel(a === b ? [a] : [a, b]))) {
        for (const k of o.packages) expect(sites).toContain(siteOf(k));
        for (const k of o.features) expect(sites).toContain(master.features.find((f: { feature_key: string }) => f.feature_key === k).site);
      }
    }
  });
  it('巡回オプション付きプレミアム: 必要な在庫管理シートを足した額にする', () => {
    const o = optionsOf(sel(['premium'], ['AutoMultiChannel'], ['メルカリ', 'ラクマ']), 'mercari');
    const withPatrol = o.find((x) => x.features.includes('AutoMultiChannel') && !x.packages.includes('premium'))!;
    expect(withPatrol.features).toContain('InventorySheet');
    expect(o.every((x) => x.total === resolvePlanSelectionFrom(master, x).total)).toBe(true);
  });
  it('単品だけ: 外せる機能と下がる額。1 つだけの人は何も無い', () => {
    expect(brief(sel([], ['mChangePrice', 'mComment']))).toEqual([]);
    expect(removableFeatures(master, sel([], ['mChangePrice', 'mComment']))).toEqual([{ name: 'メルカリ 値段変更', off: 1980 }, { name: 'メルカリ コメント投稿', off: 980 }]);
    expect(removableFeatures(master, sel([], ['yfRelist']))).toEqual([]);
    expect(removableFeatures(master, sel([], ['InventorySheet', 'AutoMultiChannel'], ['メルカリ', 'ラクマ'])).map((r) => r.off)).toEqual([2980]);
  });
  it('どの契約でも、下げ先は必ず今より安く、選んだ形のまま Stripe の品目にできる', () => {
    const keys = master.packages.map((p: { package_key: string }) => p.package_key).filter((k: string) => k !== 'trial' && k !== 'premium');
    for (const a of keys) for (const b of ['', ...keys]) {
      if (b && a.split('_')[0] === b.split('_')[0]) continue;
      const s = sel(b ? [a, b] : [a]);
      const t = resolvePlanSelectionFrom(master, s).total;
      for (const o of optionsOf(s)) { expect(o.total).toBeLessThan(t); expect(o.packages).not.toContain('trial'); }
    }
  });
});

describe('止める方法', () => {
  it.each([[undefined, false], ['', false], ['off', false], ['on', true], ['U1,U2', true], ['U2', false]])('FURIM_PLAN_DOWN=%s → %s', (v, want) => {
    expect(isPlanDownEnabled({ FURIM_PLAN_DOWN: v as string }, 'U1')).toBe(want);
  });
});

// ── 返信の流れ ──

const PERIOD_END = Math.floor(Date.parse('2027-01-10T09:00:00+09:00') / 1000);
type Sub = Record<string, unknown>;
const stripeSub = (over: Sub = {}): Sub => ({
  id: 'sub_1', status: 'active', customer: 'cus_1', current_period_end: PERIOD_END, schedule: null,
  metadata: { source: 'plan-builder', packages: 'm_full', features: '' },
  items: { data: [{ id: 'si_1', price: { id: 'price_m_full', unit_amount: 8980 }, quantity: 1 }] },
  discounts: [], ...over,
});
let sub: Sub;
let stripeWrites: Array<{ url: string; body: string }>;
let intents: Map<string, { payload: string; used_at: string | null; created_at: string; stage: string | null; error: string | null }>;
let annual: boolean;
let customer: Record<string, unknown> | null;
let masterBroken: boolean;
let usage: Array<{ service: string; days: number; runs: number }> | 'broken' | 'hang';
let usageReads: unknown[][];

const db = {
  prepare(sql: string) {
    const make = (a: unknown[]) => ({
      run: async () => {
        if (/INSERT INTO plan_builder_intents/.test(sql)) intents.set(String(a[0]), { payload: String(a[2]), used_at: null, created_at: String(a[3]), stage: null, error: null });
        if (/SET used_at/.test(sql)) intents.get(String(a[1]))!.used_at = String(a[0]);
        if (/SET stage/.test(sql)) { const i = intents.get(String(a[3])); if (i) { i.stage = String(a[0]); i.error = (a[1] as string) ?? i.error; } }
        return { meta: { changes: 1 } };
      },
      first: async () => {
        if (/FROM plan_builder_intents/.test(sql)) return intents.get(String(a[0])) ?? null;
        if (/FROM furim_annual_prepay/.test(sql)) return annual ? { x: 1 } : null;
        if (/stripe_customer_id FROM furim_customers/.test(sql)) return { stripe_customer_id: 'cus_1' };
        if (/FROM furim_customers/.test(sql)) return customer;
        return null;
      },
      all: async () => {
        if (/FROM furim_master/.test(sql)) {
          if (masterBroken) throw new Error('D1 down');
          return { results: [...master.features.map((f: Record<string, unknown>) => ({ kind: 'feature', key: f.feature_key, payload: JSON.stringify(f) })), ...master.packages.map((p: Record<string, unknown>) => ({ kind: 'package', key: p.package_key, payload: JSON.stringify(p) }))] };
        }
        if (/FROM furim_execution_logs/.test(sql)) {
          usageReads.push(a);
          if (usage === 'broken') throw new Error('D1 down');
          if (usage === 'hang') return new Promise(() => {});
          return { results: usage };
        }
        return { results: [] };
      },
    });
    return { bind: (...a: unknown[]) => make(a), ...make([]) };
  },
} as unknown as D1Database;

const client = () => ({ replyMessage: vi.fn().mockResolvedValue({}), pushMessage: vi.fn().mockResolvedValue({}) });
const env = { STRIPE_SECRET_KEY: 'sk_test_x', FURIM_PLAN_DOWN: 'on' };
const tapMember = (c: ReturnType<typeof client>, e: Record<string, string> = env) => handleFurimAction(c as never, 'U1', 'rt', '【リッチメニュー】月額会員ページ', e, db);
const tap = (c: ReturnType<typeof client>, t: string, e: Record<string, string> = env) => handleButtonAction(c as never, 'U1', 'rt', t, e, db);
const sent = (c: ReturnType<typeof client>, n = 0) => c.replyMessage.mock.calls[n][1] as Array<Record<string, any>>;

beforeEach(() => {
  sub = stripeSub(); stripeWrites = []; intents = new Map(); annual = false; masterBroken = false; usage = []; usageReads = [];
  customer = { stripe_customer_id: 'cus_1', subscription_id: 'sub_1', subscription_source: 'plan-builder', packages: 'm_full', features: '', multi_channel_sites: '' };
  vi.stubGlobal('fetch', vi.fn(async (u: string, init: { method?: string; body?: unknown } = {}) => {
    const url = String(u);
    const ok = (j: unknown) => ({ ok: true, json: async () => j, text: async () => '' });
    if (url.includes('billing_portal')) return ok({ url: 'https://billing.stripe.com/p/x' });
    if (init.method === 'POST') {
      stripeWrites.push({ url, body: decodeURIComponent(String(init.body)) });
      return ok({ id: 'sched_1', phases: [{ start_date: 1, end_date: PERIOD_END }] });
    }
    if (url.includes('/subscriptions/sub_1')) return ok(sub);
    if (url.includes('/subscriptions?')) return ok({ data: [sub] });
    return ok({ data: [] });
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('1. 月額会員ページの返信', () => {
  it('会員ページの画像が 1 通目に今までどおり出て、2 通目に案内が付く。解約できることも書く', async () => {
    const c = client(); await tapMember(c);
    const m = sent(c);
    expect(m).toHaveLength(2);
    expect(m[0]).toMatchObject({ type: 'imagemap', actions: [{ linkUri: 'https://billing.stripe.com/p/x', area: { x: 0, y: 0, width: 1040, height: 1040 } }] });
    expect(JSON.stringify(m[1])).toContain('解約は、上の画像から今までどおり');
  });
  it.each([
    ['止めている', () => ({ STRIPE_SECRET_KEY: 'k' })],
    ['下げ先が無い（単品 1 つ）', () => { customer!.packages = ''; customer!.features = 'yfRelist'; return env; }],
    ['年払い中', () => { annual = true; return env; }],
    ['旧プラン', () => { customer!.subscription_source = 'legacy'; return env; }],
    ['会員ではない', () => { customer!.subscription_id = null; return env; }],
    ['マスタが読めない', () => { masterBroken = true; return env; }],
  ])('%s → 会員ページだけ', async (_n, setup) => {
    const e = setup(); const c = client(); await tapMember(c, e as never);
    expect(sent(c).map((m) => m.type)).toEqual(['imagemap']);
  });
  it('LINE が 2 通の返信を断っても、会員ページは必ず届く', async () => {
    const c = client();
    c.replyMessage.mockRejectedValue(new Error('400'));
    await tapMember(c);
    expect(c.pushMessage).toHaveBeenCalledTimes(1);
    expect((c.pushMessage.mock.calls[0][1] as Array<{ type: string }>).map((m) => m.type)).toEqual(['imagemap']);
  });
});

describe('2〜4. 比べる → 確認 → 予約', () => {
  const pick = pickText({ label: 'メルカリ 半自動化プラン', total: 5980 });
  const codeIn = (m: Record<string, any>) => String(m.contents.footer.contents[0].action.text);

  it('比べる・確認の段階では Stripe に何も書かない', async () => {
    const c = client();
    expect(await tap(c, PLAN_DOWN_OPEN_TEXT)).toBe(true);
    expect(sent(c)[0].contents.contents).toHaveLength(3);
    await tap(c, pick);
    const s = JSON.stringify(sent(c, 1));
    expect(s).toContain('1月10日'); expect(s).toContain('今より月 3,000円 下がります'); expect(s).toContain('本日のお支払いはありません');
    expect(stripeWrites).toEqual([]);
  });

  it('予約すると、今ある流れで次回更新日から新しいプランになる。もう一度押しても 2 回目は動かない', async () => {
    const c = client(); await tap(c, pick);
    const text = codeIn(sent(c)[0]);
    await handlePlanChangeMessage(db, c as never, 'U1', 'rt', text, env);
    const last = stripeWrites[stripeWrites.length - 1];
    expect(last.url).toContain('subscription_schedules/sched_1');
    expect(last.body).toContain('phases[0][items][0][price]=price_m_full');
    expect(last.body).toContain('phases[1][items][0][price]=price_m_semi');
    expect(last.body).toContain('phases[1][proration_behavior]=none');
    expect(sent(c, 1)[0].altText).toBe('プラン変更を予約しました');
    const n = stripeWrites.length;
    await handlePlanChangeMessage(db, c as never, 'U1', 'rt', text, env);
    expect(stripeWrites).toHaveLength(n);
    expect(sent(c, 2)[0].text).toContain('すでに受け付けています');
    expect(c.pushMessage).not.toHaveBeenCalled();
  });

  it('予約の前に契約が変わっていたら、何も変えずに出し直しを案内する', async () => {
    const c = client(); await tap(c, pick);
    const text = codeIn(sent(c)[0]);
    sub = stripeSub({ items: { data: [{ id: 'si_2', price: { id: 'price_m_basic', unit_amount: 3980 }, quantity: 1 }] } });
    await handlePlanChangeMessage(db, c as never, 'U1', 'rt', text, env);
    expect(stripeWrites).toEqual([]);
    expect(sent(c, 1)[0].text).toContain('プランは変えていません');
    expect([...intents.values()][0].stage).toBe('manual:plan_down_expired');
  });

  it('期限（24 時間）を過ぎた予約ボタンは古い扱い。ほかの経路の予約には影響しない', () => {
    const items = { data: [{ price: { id: 'p' }, quantity: 1 }] };
    const p = { source: 'plan-down', expiresAtMs: 1000, fromItems: itemsSignature(items) };
    expect(isStalePlanDownIntent(p, items, 999)).toBe(false);
    expect(isStalePlanDownIntent(p, items, 1000)).toBe(true);
    expect(isStalePlanDownIntent({}, items, 9e15)).toBe(false);
  });

  it('金額が変わった古いボタン → 予約を作らず、今の内容を出し直す', async () => {
    const c = client(); await tap(c, pickText({ label: 'メルカリ 半自動化プラン', total: 4980 }));
    expect(intents.size).toBe(0);
    expect(sent(c)).toHaveLength(2);
  });

  it.each([
    ['支払い失敗中', { status: 'past_due' }, 'お支払いが確認できていない'],
    ['年払い中', { discounts: [{ id: 'di', coupon: { id: 'annual-prepay-12m', percent_off: 100, duration: 'repeating' } }] }, '担当者がご案内'],
    ['解約予約中', { cancel_at_period_end: true }, '担当者がご案内'],
  ])('%s → プランを出さずに案内する', async (_n, over, want) => {
    sub = stripeSub(over as Sub); const c = client(); await tap(c, PLAN_DOWN_OPEN_TEXT);
    expect(sent(c)[0].text).toContain(want); expect(intents.size).toBe(0);
  });

  it('止めたあとに残ったボタンを押した → プラン診断を案内するだけ', async () => {
    const c = client(); await tap(c, pick, { STRIPE_SECRET_KEY: 'k' });
    expect(sent(c)[0].text).toContain('liff.line.me'); expect(intents.size).toBe(0);
  });

  it('併用割引の人は、割引後の額どうしで比べる', async () => {
    sub = stripeSub({
      metadata: { source: 'plan-builder', packages: 'm_full,yf_semi', features: '' },
      items: { data: [{ id: 'a', price: { id: 'price_m_full', unit_amount: 8980 } }, { id: 'b', price: { id: 'price_yf_semi', unit_amount: 4480 } }] },
      discounts: [{ id: 'di', coupon: { id: 'combo-f1-s1', amount_off: 1980, duration: 'forever' } }],
    });
    const c = client(); await tap(c, PLAN_DOWN_OPEN_TEXT);
    expect(JSON.stringify(sent(c)[0])).toContain('11,480円');
  });

  it('巡回オプション（Stripe では単価が空の段階料金）の人も、今の月額を正しく出す', async () => {
    sub = stripeSub({
      metadata: { source: 'plan-builder', packages: 'premium', features: 'AutoMultiChannel', multiChannelSites: 'メルカリ/ラクマ/ヤフフリ' },
      items: { data: [{ id: 'a', price: { id: 'price_premium', unit_amount: 19800 } }, { id: 'b', price: { id: 'price_AutoMultiChannel', unit_amount: null }, quantity: 3 }] },
    });
    usage = [{ service: 'メルカリ', days: 28, runs: 59 }];
    const c = client(); await tap(c, PLAN_DOWN_OPEN_TEXT);
    expect(JSON.stringify(sent(c)[0])).toContain('24,760円');
  });
});

describe('プレミアムの人は、使っているサイトのプランを見せる', () => {
  const yf = { service: 'ヤフフリ', days: 20, runs: 40 };
  const premiumSub = () => stripeSub({
    metadata: { source: 'plan-builder', packages: 'premium', features: '' },
    items: { data: [{ id: 'si_1', price: { id: 'price_premium', unit_amount: 19800 }, quantity: 1 }] },
  });
  const bubbles = (m: Record<string, any>) => (m.contents.type === 'carousel' ? m.contents.contents : [m.contents]);
  const labels = (m: Record<string, any>) => bubbles(m).map((b: Record<string, any>) => b.footer.contents[0].action.text ?? b.footer.contents[0].action.label);
  beforeEach(() => { sub = premiumSub(); });

  it('ヤフフリを主に使う人には、ヤフフリのプランだけ。メルカリの記録が少しあっても出さない', async () => {
    usage = [yf, { service: 'メルカリ', days: 2, runs: 90 }];
    const c = client(); await tap(c, PLAN_DOWN_OPEN_TEXT);
    expect(labels(sent(c)[0])).toEqual(['【ボタン】料金を下げる：ヤフフリ 全自動化プラン 7,980円', '【ボタン】料金を下げる：ヤフフリ 半自動化プラン 4,480円', '機能を選んで料金を見る']);
    expect(usageReads).toEqual([['U1', '2026-11-24T12:00:00.000+09:00']]);
  });
  it.each([
    ['記録が無い', []],
    ['同点', [yf, { ...yf, service: 'ラクマ' }]],
    ['プランの無いヤフオクが最多', [{ ...yf, service: 'ヤフオク' }, { ...yf, days: 1 }]],
    ['記録を読めない', 'broken'],
    ['記録の読み取りが返ってこない', 'hang'],
  ])('%s → 「機能を選んで料金を見る」だけ', async (_n, u) => {
    usage = u as typeof usage;
    const c = client(); await tap(c, PLAN_DOWN_OPEN_TEXT);
    expect(labels(sent(c)[0])).toEqual(['機能を選んで料金を見る']);
  });
  it('日数が同じなら回数の多いサイト', async () => {
    usage = [{ service: 'ラクマ', days: 20, runs: 41 }, yf];
    expect(await mostUsedSite(db, 'U1')).toBe('rakuma');
  });
  it('見せたあとに最多のサイトが変わっても、押したボタンのプランを確認に出す', async () => {
    usage = [{ service: 'メルカリ', days: 21, runs: 50 }, yf];
    const c = client(); await tap(c, pickText({ label: 'ヤフフリ 半自動化プラン', total: 4480 }));
    expect(sent(c)[0].altText).toBe('プラン変更の内容をご確認ください');
    expect(JSON.parse([...intents.values()][0].payload).packages).toEqual(['yf_semi']);
  });
  it('会員ページの返信では利用の記録を読まない（遅くしない・落とさない）', async () => {
    customer!.packages = 'premium'; usage = 'hang';
    const c = client(); await tapMember(c);
    expect(sent(c).map((m) => m.type)).toEqual(['imagemap', 'flex']);
    expect(usageReads).toEqual([]);
  });
});
