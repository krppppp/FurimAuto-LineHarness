import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent } from '../services/event-bus.js';
import { withOutgoingLog } from '../utils/message-log.js';
import { handleFurimAction } from './actions.js';
import { processReferral } from './keyword-actions.js';
import { REFERRAL_INVITE, REFERRAL_NEXT_LINE } from './referral-messages.js';
import { recordReferral } from './referral-store.js';
import { HOUR, OFFER, PAGE, jst, read, setup } from './referral-test-db.js';

const LEGACY = '3a44b4c1-4d29-469b-b29d-723de4a7c052';
const BUILDER = 'b5f10987-cf53-4965-846b-079e20893ff9';
const APPLY = read('scripts/sql/tb6405-referral-invite-apply.sql');
const ROLLBACK = read('scripts/sql/tb6405-referral-invite-rollback.sql');
const SWITCHED = '2026-01-01T00:00:00+09:00';
const LINE_URL = 'https://w.example/auth/line?ref=';
const baseEnv = { WORKER_PUBLIC_URL: 'https://w.example', FURIM_AMBASSADOR_OFFER_ID: OFFER };

type Msg = { type: string; text?: string; altText?: string; contents?: any };
type Push = { to: string; messages: Msg[]; retryKey?: string };

/** 送信口と Stripe のにせもの。line が数字を返すとその状態で断る */
function stubNet(o: { line?: (p: Push, n: number) => number | undefined; subs?: unknown[] | 'down'; discount?: boolean } = {}) {
  const pushes: Push[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('api.line.me')) {
      const body = JSON.parse(String(init?.body));
      const p = { ...body, retryKey: (init?.headers as Record<string, string>)['X-Line-Retry-Key'] } as Push;
      pushes.push(p);
      return new Response('{}', { status: o.line?.(p, pushes.length) ?? 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/v1/subscriptions?')) return o.subs === 'down' ? new Response('x', { status: 500 }) : Response.json({ data: o.subs ?? [{ items: { data: [{ price: { unit_amount: 8980 }, quantity: 1 }] } }] });
    return Response.json(o.discount ? { discount: { id: 'd' } } : {});
  }));
  return pushes;
}

const buttonsOf = (m: Msg) => {
  const actions = m.contents.footer.contents.map((b: any) => b.action);
  const share = actions.find((a: any) => a.label === 'お友達に転送する');
  const copy = actions.find((a: any) => a.label === 'URLをコピー');
  return { url: copy.clipboardText as string, shared: decodeURIComponent(share.uri.replace('https://line.me/R/share?text=', '')) };
};
const shareText = (url: string) =>
  `メルカリの値下げやコメントを自動化できる「FurimAuto」を紹介します。\n\n下のURLから公式LINEを友だち追加すると、無料お試しが14日間から3週間に延びます。月額プランの初月も半額になります。使うには、パソコンのChromeが必要です。\n\n${url}\n\n※紹介した私にも特典があります。`;

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** 本番の 2 行（rollback の SQL）を入れ、apply の SQL を当てた D1 */
function contracted() {
  const s = setup();
  s.sqlite.prepare("INSERT INTO automations (id, name, event_type, conditions, actions, is_active, created_at, updated_at) VALUES ('auto', '月額新規登録フロー', 'stripe_invoice_paid', '{}', '[]', 1, 'x', 'x')").run();
  for (const [id, order, legacy] of [[LEGACY, 19, true], [BUILDER, 20, false]] as const) {
    s.sqlite.prepare("INSERT INTO automation_actions (id, automation_id, step_order, action_type, params, condition_json, created_at, updated_at) VALUES (?, 'auto', ?, 'send_messages', '{}', ?, 'x', 'x')")
      .run(id, order, JSON.stringify({ isNewSubscription: true, isLegacyPlan: legacy }));
  }
  s.sqlite.exec(ROLLBACK);
  s.friend('m1');
  s.friend('m2');
  s.sqlite.prepare("INSERT INTO stripe_events (id, stripe_event_id, event_type, processed_at) VALUES ('se', 'evt', 'x', 'x')").run();
  return s;
}
const params = (s: ReturnType<typeof setup>) => s.sqlite.prepare('SELECT id, params FROM automation_actions ORDER BY step_order').all() as { id: string; params: string }[];

const pay = (s: ReturnType<typeof setup>, friendId: string, referral: Record<string, unknown> | undefined = baseEnv, o: { event?: string; legacy?: boolean } = {}) =>
  fireEvent(s.db, 'stripe_invoice_paid', { friendId, idempotencyKey: o.event ?? `evt_${friendId}`, eventData: { isNewSubscription: true, isLegacyPlan: o.legacy ?? false } }, 'tok', null, { lineAccessToken: 'tok', referral: referral as never });

describe('本番 D1 の 2 行の更新文', () => {
  it('画像と文字だけがカードに変わり、1 通目は同じ。content の文はコードの定数と同じ。2 回当てても同じ', () => {
    const s = contracted();
    const before = params(s).map((r) => JSON.parse(r.params).messages);
    s.sqlite.exec(APPLY);
    const after = params(s).map((r) => JSON.parse(r.params).messages);
    after.forEach((m, i) => expect(m).toEqual([before[i][0], { messageType: 'referral_invite', content: REFERRAL_INVITE.fallback }]));
    s.sqlite.exec(APPLY);
    expect(params(s).map((r) => JSON.parse(r.params).messages)).toEqual(after);
  });

  it('戻す SQL で元の文字列に戻る', () => {
    const s = contracted();
    const before = params(s);
    s.sqlite.exec(APPLY);
    s.sqlite.exec(ROLLBACK);
    expect(params(s)).toEqual(before);
  });
});

describe('契約直後の LINE', () => {
  const ready = () => { const s = contracted(); s.sqlite.exec(APPLY); return s; };

  it('別々の会員に、それぞれ本人の紹介URLが入る（転送とコピーの両方）', async () => {
    const s = ready();
    const pushes = stubNet();
    expect(await pay(s, 'm1')).toBe(true);
    expect(await pay(s, 'm2', baseEnv, { legacy: true })).toBe(true);
    expect(pushes.map((p) => p.to)).toEqual(['U_m1', 'U_m2']);
    const urls = pushes.map((p) => {
      expect(p.messages.map((m) => m.type)).toEqual(['text', 'flex']);
      expect(p.messages[0].text).toContain('新しいキーコードを発行の上');
      const { url, shared } = buttonsOf(p.messages[1]);
      expect(shared).toBe(shareText(url));
      return url;
    });
    const owner = (url: string) => s.sqlite.prepare('SELECT a.friend_id FROM affiliate_links l JOIN affiliates a ON a.id = l.affiliate_id WHERE l.ref_code = ?').get(url.slice(LINE_URL.length));
    expect(urls.map(owner)).toEqual([{ friend_id: 'm1' }, { friend_id: 'm2' }]);
  });

  it('リッチメニューの「アンバサダー制度」と同じ URL になる', async () => {
    const s = ready();
    const pushes = stubNet();
    await pay(s, 'm1');
    const replyMessage = vi.fn();
    await handleFurimAction({ replyMessage } as never, 'U_m1', 'rt', '【リッチメニュー】アンバサダー制度', baseEnv, s.db);
    expect(buttonsOf(replyMessage.mock.calls[0][1][0])).toEqual(buttonsOf(pushes[0].messages[1]));
  });

  // 友達向けページの公開 × 初めての支払いへの切り替え
  it.each([
    [undefined, undefined, LINE_URL, REFERRAL_INVITE.memberBenefitOnRegister],
    [PAGE, undefined, `${PAGE}?ref=`, REFERRAL_INVITE.memberBenefitOnRegister],
    [undefined, SWITCHED, LINE_URL, REFERRAL_INVITE.memberBenefitFirstPayment],
    [PAGE, SWITCHED, `${PAGE}?ref=`, REFERRAL_INVITE.memberBenefitFirstPayment],
  ])('ページ=%s 切り替え=%s', async (page, from, prefix, benefit) => {
    const s = ready();
    const pushes = stubNet();
    await pay(s, 'm1', { ...baseEnv, FURIM_REFERRAL_PAGE_URL: page, FURIM_REFERRAL_FIRST_PAYMENT_FROM: from });
    const card = pushes[0].messages[1];
    expect(buttonsOf(card).url.startsWith(prefix)).toBe(true);
    const text = JSON.stringify(card);
    expect(text).toContain(benefit);
    expect([REFERRAL_INVITE.memberBenefitOnRegister, REFERRAL_INVITE.memberBenefitFirstPayment].filter((t) => text.includes(t))).toHaveLength(1);
  });

  it.each([
    ['offer が未設定', { WORKER_PUBLIC_URL: 'https://w.example' }],
    ['行き先が未設定', { FURIM_AMBASSADOR_OFFER_ID: OFFER }],
    ['offer が D1 に無い（例外）', { ...baseEnv, FURIM_AMBASSADOR_OFFER_ID: 'none' }],
    ['環境変数が渡っていない', null],
  ])('紹介URLを作れない: %s → キーコードの案内と文字が届く', async (_n, env) => {
    const s = ready();
    const pushes = stubNet();
    expect(await pay(s, 'm1', env as never)).toBe(true);
    expect(pushes).toHaveLength(1);
    expect(pushes[0].messages[0].text).toContain('新しいキーコードを発行の上');
    expect(pushes[0].messages[1]).toEqual({ type: 'text', text: REFERRAL_INVITE.fallback });
  });

  it('カードを LINE に断られたら、同じキーで文字に替えて送り、記録も文字で残る', async () => {
    const s = ready();
    const pushes = stubNet({ line: (_p, n) => (n === 1 ? 400 : 200) });
    expect(await pay(s, 'm1')).toBe(true);
    expect(pushes.map((p) => p.messages[1].type)).toEqual(['flex', 'text']);
    expect(pushes[1].retryKey).toBe(pushes[0].retryKey);
    expect(s.sqlite.prepare("SELECT message_type FROM messages_log WHERE friend_id = 'm1' ORDER BY rowid").all()).toEqual([{ message_type: 'text' }, { message_type: 'text' }]);
  });

  it('再処理しても 2 回送らない。送信が落ちたときの再処理は同じキー', async () => {
    const s = ready();
    const pushes = stubNet({ line: (_p, n) => (n === 1 ? 500 : 200) });
    expect(await pay(s, 'm1')).toBe(false);
    expect(await pay(s, 'm1')).toBe(true);
    expect(await pay(s, 'm1')).toBe(true);
    expect(pushes).toHaveLength(2);
    expect(pushes[0].retryKey).toBeTruthy();
    expect(pushes[1].retryKey).toBe(pushes[0].retryKey);
    expect(pushes[1].messages).toEqual(pushes[0].messages);
  });

  it('D1 を戻せば、今のコードのまま前の 3 通が届く', async () => {
    const s = contracted();
    const pushes = stubNet();
    await pay(s, 'm1');
    expect(pushes[0].messages.map((m) => m.type)).toEqual(['text', 'image', 'text']);
  });
});

describe('紹介成立の LINE', () => {
  const on = { ...baseEnv, STRIPE_SECRET_KEY: 'sk', FURIM_REFERRAL_NEXT_BUTTON: 'on' };
  const run = async (env: Record<string, unknown>, net: Parameters<typeof stubNet>[0] = {}) => {
    const s = setup();
    s.friend('new', { ref: 'refcode1' });
    for (const id of ['new', 'amb']) s.sqlite.prepare("INSERT INTO furim_customers (line_user_id, stripe_customer_id, created_at, updated_at) VALUES (?, ?, 'x', 'x')").run(`U_${id}`, `cus_${id}`);
    for (const [name, id] of [['お友達紹介初回月額プラン半額クーポン', 'half'], ['アンバサダー3000円引きクーポン', 'c3000']]) s.sqlite.prepare('INSERT OR REPLACE INTO furim_coupons (name, coupon_id) VALUES (?, ?)').run(name, id);
    const pushes = stubNet(net);
    const { LineClient } = await import('@line-crm/line-sdk');
    const go = () => processReferral(withOutgoingLog(new LineClient('tok'), s.db, 'new'), 'U_new', 'AMB12345', env as never, s.db, { refCode: 'refcode1', silent: true });
    expect(await go()).toEqual({ ok: true });
    return { s, go, all: pushes, toAmb: pushes.filter((p) => p.to === 'U_amb') };
  };
  const plainText = async (env: Record<string, unknown>, net = {}) => (await run({ ...env, FURIM_REFERRAL_NEXT_BUTTON: undefined }, net)).toAmb[0].messages[0].text!;

  it.each([
    [undefined, undefined, LINE_URL],
    [PAGE, undefined, `${PAGE}?ref=`],
    [undefined, SWITCHED, LINE_URL],
    [PAGE, SWITCHED, `${PAGE}?ref=`],
  ])('ページ=%s 切り替え=%s: 今の文が 1 字も変わらず入り、1 文とボタンが付く', async (page, from, prefix) => {
    const env = { ...on, FURIM_REFERRAL_PAGE_URL: page, FURIM_REFERRAL_FIRST_PAYMENT_FROM: from };
    const before = await plainText(env);
    const { toAmb } = await run(env);
    expect(toAmb).toHaveLength(1);
    const [card] = toAmb[0].messages;
    const [head, detail, ...added] = card.contents.body.contents;
    expect(`${head.text}\n\n${detail.text}`).toBe(before);
    expect([head.weight, detail.weight]).toEqual(['bold', undefined]);
    expect(added.map((c: any) => c.text)).toEqual([undefined, REFERRAL_NEXT_LINE]);
    expect(card.altText).toBe(before.split('\n')[0]);
    expect(buttonsOf(card)).toEqual({ url: `${prefix}refcode1`, shared: shareText(`${prefix}refcode1`) });
  });

  it.each([
    ['設定が未設定', { ...on, FURIM_REFERRAL_NEXT_BUTTON: undefined }, {}],
    ['紹介した人が契約していない', on, { subs: [] }],
    ['契約を読めない', on, { subs: 'down' as const }],
    ['紹介URLを作れない', { ...on, FURIM_AMBASSADOR_OFFER_ID: undefined }, {}],
    ['offer が D1 に無い', { ...on, FURIM_AMBASSADOR_OFFER_ID: 'none' }, {}],
  ])('%s → 今の文字の通知のまま', async (_n, env, net) => {
    const { toAmb } = await run(env, net);
    expect(toAmb).toEqual([{ to: 'U_amb', messages: [{ type: 'text', text: await plainText(env, net) }], retryKey: undefined }]);
  });

  it('カードを送れなければ、同じキーで文字を送る', async () => {
    const { toAmb } = await run(on, { line: (p) => (p.messages[0].type === 'flex' ? 400 : 200) });
    expect(toAmb.map((p) => p.messages[0].type)).toEqual(['flex', 'text']);
    expect(toAmb[0].retryKey).toBeTruthy();
    expect(toAmb[1].retryKey).toBe(toAmb[0].retryKey);
  });

  it('再処理しても 2 回送らない。「初めて払ったとき」の通知のキー（紹介 ID）は使わない', async () => {
    const { s, go, all, toAmb } = await run(on);
    const n = all.length;
    expect(await go()).toEqual({ ok: false, reason: 'already_referred' });
    expect(all).toHaveLength(n);
    const { id } = s.sqlite.prepare('SELECT id FROM furim_referrals').get() as { id: string };
    expect(toAmb[0].retryKey).not.toBe(id);
  });
});

describe('判定の SQL', () => {
  it('30 日以内の 1 件目だけを数え、自作自演とすぐブロックした人を外す', async () => {
    const s = setup();
    const now = Date.now();
    const DAY = 24 * HOUR;
    const receive = (id: string, daysAgo: number, type: string, content: string) => {
      s.friend(id);
      s.sqlite.prepare("INSERT INTO messages_log (id, friend_id, direction, message_type, content, source, created_at) VALUES (?, ?, 'outgoing', ?, ?, 'automation', ?)").run(`log-${id}`, id, type, content, jst(now - daysAgo * DAY));
      s.sqlite.prepare("INSERT INTO affiliates (id, name, code, friend_id, created_at) VALUES (?, 'A', ?, ?, 'x')").run(`aff-${id}`, `C-${id}`, id);
    };
    const refer = async (by: string, id: string, daysAgo: number, o: { ip?: string; blocked?: boolean; paid?: number } = {}) => {
      const at = jst(now - daysAgo * DAY);
      s.friend(id, { createdAt: at, following: o.blocked ? 0 : 1 });
      s.sqlite.prepare('INSERT INTO ref_tracking (id, ref_code, friend_id, ip_address, created_at) VALUES (?, ?, ?, ?, ?)').run(`rt-${id}`, 'r', id, o.ip ?? id, at);
      await recordReferral(s.db, { affiliateId: `aff-${by}`, ambassadorFriendId: by, introducedFriendId: id, source: 'url' });
      s.sqlite.prepare('UPDATE furim_referrals SET created_at = ? WHERE introduced_friend_id = ?').run(at, id);
      if (o.paid !== undefined) s.sqlite.prepare("INSERT INTO furim_payments (invoice_id, line_user_id, actual_paid_amount, paid_at, created_at) VALUES (?, ?, ?, ?, 'x')").run(`in-${id}`, `U_${id}`, o.paid, jst(now - (daysAgo - 1) * DAY));
    };
    const card = '{"uri":"https://line.me/R/share?text=x"}';
    receive('good', 50, 'flex', card);
    await refer('good', 'g1', 45, { paid: 3980 });
    await refer('good', 'g2', 40, { paid: 0 });
    await refer('good', 'g-late', 10, { paid: 3980 });
    receive('fake', 50, 'flex', card);
    await refer('fake', 'f1', 45, { ip: '9.9.9.9', paid: 3980 });
    await refer('fake', 'f2', 45, { ip: '9.9.9.9' });
    receive('blocked', 50, 'flex', card);
    await refer('blocked', 'b1', 45, { blocked: true });
    receive('veteran', 50, 'flex', card);
    await refer('veteran', 'v0', 90);
    await refer('veteran', 'v1', 45);
    receive('fresh', 5, 'flex', card);
    receive('nourl', 50, 'text', REFERRAL_INVITE.fallback);
    receive('oldtext', 50, 'text', '【アンバサダー制度でお得にご利用いただけます💡】');
    receive('other', 50, 'flex', '{}');

    const sql = read('scripts/sql/tb6405-referral-invite-report.sql')
      .replace(/'[^']+' AS from_at/, `'${jst(now - 60 * DAY)}' AS from_at`)
      .replace(/'[^']+' AS to_at/, `'${jst(now)}' AS to_at`);
    const zero = { received: 1, within_30d: 0, referred_30d: 0, introduced_30d: 0, introduced_paid: 0, excluded_self_made: 0, excluded_blocked: 0 };
    expect(s.sqlite.prepare(sql).all()).toEqual([
      { kind: 'card', received: 5, within_30d: 1, referred_30d: 1, introduced_30d: 2, introduced_paid: 1, excluded_self_made: 2, excluded_blocked: 1 },
      { kind: 'old', ...zero },
      { kind: 'text', ...zero },
    ]);
  });
});
