import { Hono } from 'hono';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Env } from '../index.js';
import { lpBeacon } from '../routes/lp-beacon.js';
import { handleFurimAction } from './actions.js';
import { buildReferralUrl } from './referral-invite.js';
import { handleButtonAction } from './button-actions.js';
import { handleKeywordAction, processReferral } from './keyword-actions.js';
import { recordReferral } from './referral-store.js';
import { HOUR, OFFER, PAGE, jst, read, setup } from './referral-test-db.js';

// 紹介URLの行き先と、紹介された人への文（TB-5999）。文の正本は TB-5974 の文書 copy の 2 章
const makeClient = () => ({ replyMessage: vi.fn().mockResolvedValue({}), pushMessage: vi.fn().mockResolvedValue({}) });

beforeEach(() => { vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }), text: async () => '' }))); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('紹介URLの行き先と転送文', () => {
  const press = async (env: Record<string, string>) => {
    const { db } = setup();
    const client = makeClient();
    await handleFurimAction(client as never, 'U_amb', 'rt', '【リッチメニュー】アンバサダー制度', { WORKER_PUBLIC_URL: 'https://w.example', FURIM_AMBASSADOR_OFFER_ID: OFFER, ...env }, db);
    const [copy, share] = client.replyMessage.mock.calls[0][1][0].contents.footer.contents;
    return { url: copy.action.clipboardText as string, text: new URL(share.action.uri).searchParams.get('text') };
  };

  it.each([
    ['未設定なら今の友だち追加 URL', {}, 'https://w.example/auth/line?ref=refcode1'],
    ['設定があれば友達向けページ', { FURIM_REFERRAL_PAGE_URL: PAGE }, `${PAGE}?ref=refcode1`],
  ])('%s（コピーと転送の URL は同じ・コードを引き継ぐ）', async (_n, env, expected) => {
    const { url, text } = await press(env);
    expect(url).toBe(expected);
    expect(text).toBe(
      `メルカリの値下げやコメントを自動化できる「FurimAuto」を紹介します。\n\n下のURLから公式LINEを友だち追加すると、無料お試しが14日間から3週間に延びます。月額プランの初月も半額になります。使うには、パソコンのChromeが必要です。\n\n${expected}\n\n※紹介した私にも特典があります。`,
    );
  });

  it('友だち追加 URL を組めないときは null', () => {
    expect(buildReferralUrl({}, 'x')).toBeNull();
  });
});

describe('アンケートで「紹介」と答えた人への案内', () => {
  const answer = async (prepare: (s: ReturnType<typeof setup>) => void, answerText = '紹介') => {
    const s = setup();
    prepare(s);
    const client = makeClient();
    await handleButtonAction(client as never, 'U_new', 'rt', `【ボタン】アンケート回答:${answerText}`, { FURIM_AMBASSADOR_OFFER_ID: OFFER }, s.db);
    const logged = s.sqlite.prepare("SELECT content FROM messages_log WHERE friend_id = 'new'").all() as { content: string }[];
    const sent = client.pushMessage.mock.calls.map((c) => c[1][0].text as string);
    expect(logged.map((l) => l.content)).toEqual(sent);
    expect(s.sqlite.prepare("SELECT count(*) AS n FROM furim_survey_answers WHERE line_user_id = 'U_new'").get()).toEqual({ n: 1 });
    return sent;
  };
  const APPLIED = 'お友達からのご紹介で登録してくださり、ありがとうございます。\n\n紹介の特典は、もう付いています。無料お試しは3週間、月額プランの初月は半額です。\n\n紹介コードを送る必要はありません。メニューの「キーコード発行」から始められます。';
  const PENDING = 'お友達からのご紹介で登録してくださり、ありがとうございます。\n\n紹介の特典は、自動で付きます。付いたら、このLINEでお知らせします。\n\n紹介コードを送る必要はありません。';

  it('特典が付いている: 「紹介経由」タグ、または紹介の記録がある（コードを送った人も）', async () => {
    expect(await answer((s) => { s.friend('new', { ref: 'refcode1' }); s.sqlite.prepare("INSERT INTO friend_tags (friend_id, tag_id) VALUES ('new', 't-intro')").run(); })).toEqual([APPLIED]);
    expect(await answer((s) => { s.friend('new'); s.sqlite.prepare("INSERT INTO furim_referrals (id, affiliate_id, introduced_friend_id, source, created_at) VALUES ('r', 'aff', 'new', 'keyword', 'x')").run(); })).toEqual([APPLIED]);
  });

  it('紹介URLから来て、特典の処理を待っている', async () => {
    expect(await answer((s) => s.friend('new', { ref: 'refcode1' }))).toEqual([PENDING]);
  });

  it.each([
    ['対象外と決まった', { metadata: '{"ambReferralDone":"paid_member"}' }],
    ['月額プランを利用中', { plan: 'PBプラン:メルカリ 全自動化プラン' }],
    ['登録から 2 時間を過ぎた', { createdAt: jst(Date.now() - 2 * HOUR - 60_000) }],
  ])('紹介URLから来たが特典が付かない（%s）→ 何も送らない', async (_n, o) => {
    expect(await answer((s) => s.friend('new', { ref: 'refcode1', ...o }))).toEqual([]);
  });

  it('紹介URLから来ていない → 今のコピペの文のまま', async () => {
    const [text] = await answer((s) => s.friend('new', { ref: 'org_x' }));
    expect(text).toContain('【キーワード】友達紹介コード:XXXXXXXXXXXX');
    expect(text.startsWith('📣お友達からの紹介で登録してくれたお客様へ')).toBe(true);
  });

  it('「紹介」以外の答えには送らない', async () => {
    expect(await answer((s) => s.friend('new', { ref: 'refcode1' }), '物販')).toEqual([]);
  });
});

describe('紹介が成立したときの確認の文', () => {
  const REST = '\n\n無料試用期間を1週間追加して、友達登録から3週間ご利用いただけます。\n\n更に月額プランにご登録の際に、初月の利用料が半額になるクーポンを付与させていただきました♪\n\nそれではキーコードを発行して、3週間存分に使いまわして売り上げUPさせてください⭐️';
  const ready = () => {
    const s = setup();
    s.friend('new', { ref: 'refcode1' });
    for (const id of ['new', 'amb']) s.sqlite.prepare("INSERT INTO furim_customers (line_user_id, stripe_customer_id, created_at, updated_at) VALUES (?, ?, 'x', 'x')").run(`U_${id}`, `cus_${id}`);
    s.sqlite.prepare("INSERT OR REPLACE INTO furim_coupons (name, coupon_id) VALUES ('お友達紹介初回月額プラン半額クーポン', 'half')").run();
    return s;
  };

  // 切り替えの日（FURIM_REFERRAL_FIRST_PAYMENT_FROM）が決まる前でも後でも同じ
  it.each([undefined, '2026-01-01T00:00:00+09:00'])('紹介URLから来た人とコードを送った人で 1 行目だけ違う（切り替えの日: %s）', async (from) => {
    const env = { STRIPE_SECRET_KEY: 'sk', FURIM_REFERRAL_FIRST_PAYMENT_FROM: from };
    const url = makeClient();
    expect(await processReferral(url as never, 'U_new', 'AMB12345', env as never, ready().db, { refCode: 'refcode1' })).toEqual({ ok: true });
    expect(url.pushMessage.mock.calls[0]).toEqual(['U_new', [{ type: 'text', text: `お友達からの紹介を確認しました😆${REST}` }]]);

    const code = makeClient();
    await handleKeywordAction(code as never, 'U_new', 'rt', '【キーワード】友達紹介コード:AMB12345', env as never, ready().db);
    expect(code.replyMessage).toHaveBeenCalledWith('rt', [{ type: 'text', text: `友達紹介コードの確認が取れました😆${REST}` }]);
  });

  it('あとから cron が成立させたとき（silent）も、紹介URLの文', async () => {
    const c = makeClient();
    await processReferral(c as never, 'U_new', 'AMB12345', { STRIPE_SECRET_KEY: 'sk' } as never, ready().db, { silent: true });
    expect(c.pushMessage.mock.calls[0][1][0].text).toBe(`お友達からの紹介を確認しました😆${REST}`);
  });
});

describe('友達向けページの数', () => {
  it('view と cta を保存し、sid で友だち追加とつなぎ、自作自演とすぐブロックした人を除いて数える', async () => {
    const { sqlite, db, friend } = setup();
    const app = new Hono<Env>();
    app.route('/', lpBeacon);
    const beacon = (sid: string, type: string) =>
      app.request('/api/lp-beacon', { method: 'POST', body: JSON.stringify({ sid, page: '/lp/friend/', ref: 'org_seo', mobile: true, events: [{ type }] }) }, { DB: db } as never);
    for (const [sid, type] of [['s1', 'view'], ['s1', 'view'], ['s1', 'cta'], ['s2', 'view'], ['s3', 'view'], ['s3', 'cta']]) expect((await beacon(sid, type)).status).toBe(204);
    expect(sqlite.prepare("SELECT event_type, count(*) AS n FROM lp_events WHERE page = '/lp/friend/' GROUP BY 1 ORDER BY 1").all()).toEqual([{ event_type: 'cta', n: 2 }, { event_type: 'view', n: 4 }]);

    const now = jst(Date.now());
    const later = jst(Date.now() + 100 * HOUR);
    const track = (id: string, ip: string, sid: string | null = null) =>
      sqlite.prepare('INSERT INTO ref_tracking (id, ref_code, friend_id, ip_address, lp_session_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(`rt-${id}`, 'refcode1', id, ip, sid, now);
    track('amb', '1.1.1.1');
    const join = async (id: string, ip: string, sid: string | null, o: { following?: number; updatedAt?: string } = {}) => {
      friend(id, { ref: 'refcode1', following: o.following });
      if (o.updatedAt) sqlite.prepare('UPDATE friends SET updated_at = ? WHERE id = ?').run(o.updatedAt, id);
      track(id, ip, sid);
      await recordReferral(db, { affiliateId: 'aff', ambassadorFriendId: 'amb', introducedFriendId: id, refCode: 'refcode1', source: 'url', trialExtendedDays: 7 } as never);
    };
    await join('ok-page', '2.2.2.1', 's1');
    await join('ok-old-url', '2.2.2.2', null);
    await join('ok-late-block', '2.2.2.3', 's3', { following: 0, updatedAt: later });
    await join('quick-block', '2.2.2.4', null, { following: 0 });
    await join('same-ip-amb', '1.1.1.1', null);
    await join('same-ip-1', '3.3.3.3', null);
    await join('same-ip-2', '3.3.3.3', null, { following: 0 });
    await join('same-card', '2.2.2.5', null);
    sqlite.prepare("UPDATE furim_referrals SET reward_hold_reason = 'same_card' WHERE introduced_friend_id = 'same-card'").run();
    await join('revoked', '2.2.2.6', null);
    sqlite.prepare("UPDATE furim_referrals SET reward_applied_at = 'x' WHERE introduced_friend_id = 'revoked'").run();

    const sql = read('scripts/sql/referral-page-report.sql')
      .replace(/'[^']+' AS from_at/, `'${jst(Date.now() - HOUR)}' AS from_at`)
      .replace(/'[^']+' AS to_at/, `'${jst(Date.now() + HOUR)}' AS to_at`);
    expect(sqlite.prepare(sql).get()).toEqual({
      page_views: 4, page_view_people: 3, cta_people: 2,
      adds_all: 9, self_made: 5, quick_blocked: 1, adds: 3, adds_from_page: 2,
    });
  });
});
