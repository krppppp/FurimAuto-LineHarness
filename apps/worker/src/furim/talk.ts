// お試し 9 日目であまり動かしていない人を、1 対 1 の 30 分に 1 回だけ誘い、予約を受ける（TB-6407）。
// - 始める・止める、枠、条件の数字は furim_talk_settings の 1 行（migration 099）
// - 誘いは 9 日後 9:00 の通の入れ替え（step-swap.ts）。合わない人・選べる枠が無い人・判定に失敗した人には今の通が届く
// - 1 枠 1 人・1 人 1 予約は UNIQUE INDEX、月の上限は INSERT の 1 文の中で数えて守る
import type { LineClient } from '@line-crm/line-sdk';
import { formatJstIso, getFurimCustomer, parseJstDateTime } from './customer-store.js';
import { TEST_LINE_IDS } from './segments.js';

const MIN_MS = 60_000;
const DAY_MS = 24 * 60 * MIN_MS;
export const TALK_MINUTES = 30;
const LEASE_MS = 4 * MIN_MS;
const INVITE_DAY = 9;
const REMIND_HOUR = 18;

export type TalkSettings = {
  enabled: number;
  meet_url: string | null;
  message_content: string | null;
  slots: string;
  closed_dates: string;
  monthly_cap: number;
  max_runs: number;
  allow_reserved: number;
  window_from_day: number;
  window_to_day: number;
  close_hour: number;
};

type Booking = { id: string; invite_no: number; starts_at: string; status: 'booked' | 'cancelled' | 'attended' | 'no_show'; booked_at: string };
type Invite = { no: number; window_from: string; window_to: string };

const jstDay = (ms: number): string => formatJstIso(ms).slice(0, 10);
const jstHour = (ms: number): number => Number(formatJstIso(ms).slice(11, 13));
const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const jstMs = (day: string, time: string): number => Date.parse(`${day}T${time}:00+09:00`);
const hh = (hour: number): string => `${String(hour).padStart(2, '0')}:00`;

export async function getTalkSettings(db: D1Database): Promise<TalkSettings> {
  const s = await db.prepare('SELECT * FROM furim_talk_settings WHERE id = 1').first<TalkSettings>();
  if (!s) throw new Error('furim_talk_settings の行が無い');
  return s;
}

/** 誘い・新しい予約を動かしてよいか */
export function isTalkOpen(s: TalkSettings): boolean {
  return s.enabled === 1 && /^https:\/\/\S+$/.test(s.meet_url ?? '');
}

function parseSlots(s: TalkSettings): { patterns: { dow: number; time: string }[]; closed: Set<string> } {
  const patterns = JSON.parse(s.slots) as { dow: number; time: string }[];
  const closed = JSON.parse(s.closed_dates) as string[];
  const okPattern = (p: { dow: number; time: string }) => Number.isInteger(p.dow) && p.dow >= 0 && p.dow <= 6 && /^([01]\d|2[0-3]):[0-5]\d$/.test(p.time);
  if (!Array.isArray(patterns) || !patterns.every(okPattern)) throw new Error('furim_talk_settings.slots の形が違う');
  if (!Array.isArray(closed) || !closed.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))) throw new Error('furim_talk_settings.closed_dates の形が違う');
  return { patterns, closed: new Set(closed) };
}

/** from〜to（JST の日付）で、いま選べる枠の開始日時。お試しが終わる前に話し終わる枠だけ */
export async function openSlots(db: D1Database, s: TalkSettings, from: string, to: string, trialEndMs: number, nowMs: number): Promise<string[]> {
  const { patterns, closed } = parseSlots(s);
  const slots: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    if (closed.has(day) || nowMs >= jstMs(day, hh(s.close_hour))) continue;
    const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
    for (const p of patterns) {
      const start = jstMs(day, p.time);
      if (p.dow === dow && start > nowMs && start + TALK_MINUTES * MIN_MS <= trialEndMs) slots.push(`${day}T${p.time}:00+09:00`);
    }
  }
  if (slots.length === 0) return [];
  const rows = await db
    .prepare("SELECT starts_at FROM furim_talk_bookings WHERE status <> 'cancelled' AND substr(starts_at, 1, 7) BETWEEN ? AND ?")
    .bind(from.slice(0, 7), to.slice(0, 7))
    .all<{ starts_at: string }>();
  if (!Array.isArray(rows.results)) throw new Error('furim_talk_bookings が読めない');
  const taken = rows.results.map((r) => r.starts_at);
  return [...new Set(slots)].filter((x) => !taken.includes(x) && taken.filter((t) => t.slice(0, 7) === x.slice(0, 7)).length < s.monthly_cap).sort();
}

async function retryKeyOf(seed: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(seed))).slice(0, 16);
  h[6] = (h[6] & 0x0f) | 0x40;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

async function logPush(db: D1Database, friendId: string, content: string, source: string, now: string): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, delivery_type, source, created_at)
         VALUES (?, ?, 'outgoing', 'text', ?, NULL, NULL, 'push', ?, ?)`,
      )
      .bind(crypto.randomUUID(), friendId, content, source, now)
      .run();
  } catch (err) {
    console.error('[furim/talk] 履歴に残せなかった', friendId, err);
  }
}

type InviteTarget = { friendScenarioId: string; stepId: string; friendId: string; lineUserId: string };

/** 誘う相手なら番号の行を作って 'match'。お試し中・回数・未払いは呼び出し元（step-swap の judgeSwap）が先に見ている */
export async function claimTalkInvite(db: D1Database, s: TalkSettings, t: InviteTarget, nowMs = Date.now()): Promise<'match' | 'internal' | 'other_trial' | 'paid' | 'not_day' | 'no_slot' | 'invited'> {
  if (TEST_LINE_IDS.has(t.lineUserId)) return 'internal';
  const c = await getFurimCustomer(db, t.lineUserId);
  if (!c?.key_code?.startsWith('2weektrial_') || c.trial_campaign_at) return 'other_trial';
  const paid = await db
    .prepare("SELECT COUNT(*) AS n FROM furim_payments WHERE stripe_customer_id = ? AND stripe_customer_id <> '' AND actual_paid_amount > 0")
    .bind(c.stripe_customer_id ?? '')
    .first<{ n: number }>();
  if (typeof paid?.n !== 'number') throw new Error('furim_payments の件数が読めない');
  if (paid.n > 0) return 'paid';

  const fs = await db.prepare('SELECT COALESCE(day_zero_at, started_at) AS day0 FROM friend_scenarios WHERE id = ?').bind(t.friendScenarioId).first<{ day0: string }>();
  const day0Ms = parseJstDateTime(fs?.day0);
  if (day0Ms == null) throw new Error('友だち追加の日が読めない');
  const day0 = jstDay(day0Ms);
  if (addDays(day0, INVITE_DAY) !== jstDay(nowMs)) return 'not_day';
  const from = addDays(day0, s.window_from_day);
  const to = addDays(day0, s.window_to_day);
  if ((await openSlots(db, s, from, to, parseJstDateTime(c.subscription_end_at) ?? 0, nowMs)).length === 0) return 'no_slot';

  await db
    .prepare(
      `INSERT INTO furim_talk_invites (line_user_id, friend_id, friend_scenario_id, step_id, window_from, window_to, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (line_user_id) DO NOTHING`,
    )
    .bind(t.lineUserId, t.friendId, t.friendScenarioId, t.stepId, from, to, formatJstIso(nowMs))
    .run();
  const row = await db.prepare('SELECT friend_scenario_id FROM furim_talk_invites WHERE line_user_id = ?').bind(t.lineUserId).first<{ friend_scenario_id: string }>();
  if (!row) throw new Error('誘いの番号を作れなかった');
  return row.friend_scenario_id === t.friendScenarioId ? 'match' : 'invited';
}

export type TalkView =
  | { state: 'not_invited' | 'closed' | 'done' }
  | { state: 'open'; slots: string[] }
  | { state: 'booked'; startsAt: string; meetUrl: string };

async function getInvite(db: D1Database, lineUserId: string): Promise<Invite | null> {
  return db
    .prepare(
      `SELECT i.no, i.window_from, i.window_to
       FROM furim_talk_invites i
       JOIN furim_step_swap_sends d ON d.friend_scenario_id = i.friend_scenario_id AND d.step_id = i.step_id
       JOIN friends f ON f.line_user_id = i.line_user_id
       WHERE i.line_user_id = ? AND d.variant = 'swap' AND d.sent_at IS NOT NULL AND f.is_following = 1`,
    )
    .bind(lineUserId)
    .first<Invite>();
}

const activeBooking = (db: D1Database, inviteNo: number): Promise<Booking | null> =>
  db.prepare("SELECT * FROM furim_talk_bookings WHERE invite_no = ? AND status <> 'cancelled'").bind(inviteNo).first<Booking>();

async function slotsForInvite(db: D1Database, s: TalkSettings, lineUserId: string, invite: Invite, nowMs: number): Promise<string[]> {
  const end = parseJstDateTime((await getFurimCustomer(db, lineUserId))?.subscription_end_at);
  return end == null ? [] : openSlots(db, s, invite.window_from, invite.window_to, end, nowMs);
}

export async function getTalkView(db: D1Database, lineUserId: string, nowMs = Date.now()): Promise<TalkView> {
  const invite = await getInvite(db, lineUserId);
  if (!invite) return { state: 'not_invited' };
  const s = await getTalkSettings(db);
  const b = await activeBooking(db, invite.no);
  if (b) {
    if (b.status !== 'booked' || Date.parse(b.starts_at) + TALK_MINUTES * MIN_MS <= nowMs) return { state: 'done' };
    return { state: 'booked', startsAt: b.starts_at, meetUrl: s.meet_url ?? '' };
  }
  if (!isTalkOpen(s)) return { state: 'closed' };
  return { state: 'open', slots: await slotsForInvite(db, s, lineUserId, invite, nowMs) };
}

export type BookResult = { ok: true; created: boolean; inviteNo: number; startsAt: string; meetUrl: string } | { ok: false; reason: 'not_invited' | 'closed' | 'already_booked' | 'unavailable' };

export async function bookTalk(db: D1Database, lineUserId: string, startsAt: string, nowMs = Date.now()): Promise<BookResult> {
  const invite = await getInvite(db, lineUserId);
  if (!invite) return { ok: false, reason: 'not_invited' };
  const s = await getTalkSettings(db);
  if (!isTalkOpen(s)) return { ok: false, reason: 'closed' };
  const mine = async (): Promise<BookResult | null> => {
    const b = await activeBooking(db, invite.no);
    if (!b) return null;
    return b.starts_at === startsAt && b.status === 'booked'
      ? { ok: true, created: false, inviteNo: invite.no, startsAt, meetUrl: s.meet_url! }
      : { ok: false, reason: 'already_booked' };
  };
  const before = await mine();
  if (before) return before;
  if (!(await slotsForInvite(db, s, lineUserId, invite, nowMs)).includes(startsAt)) return { ok: false, reason: 'unavailable' };
  const ins = await db
    .prepare(
      `INSERT INTO furim_talk_bookings (id, invite_no, starts_at, booked_at)
       SELECT ?, ?, ?, ? FROM furim_talk_settings s
       WHERE s.id = 1 AND s.enabled = 1
         AND (SELECT COUNT(*) FROM furim_talk_bookings b WHERE b.status <> 'cancelled' AND substr(b.starts_at, 1, 7) = ?) < s.monthly_cap
       ON CONFLICT DO NOTHING`,
    )
    .bind(crypto.randomUUID(), invite.no, startsAt, formatJstIso(nowMs), startsAt.slice(0, 7))
    .run();
  if (ins.meta.changes === 1) return { ok: true, created: true, inviteNo: invite.no, startsAt, meetUrl: s.meet_url! };
  return (await mine()) ?? { ok: false, reason: 'unavailable' };
}

/** 開始前なら本人が取り消せる。枠は空きに戻る */
export async function cancelTalk(db: D1Database, lineUserId: string, nowMs = Date.now()): Promise<{ inviteNo: number; startsAt: string } | null> {
  const row = await db
    .prepare("SELECT b.* FROM furim_talk_bookings b JOIN furim_talk_invites i ON i.no = b.invite_no WHERE i.line_user_id = ? AND b.status = 'booked'")
    .bind(lineUserId)
    .first<Booking>();
  if (!row || Date.parse(row.starts_at) <= nowMs) return null;
  const r = await db
    .prepare("UPDATE furim_talk_bookings SET status = 'cancelled', cancelled_at = ? WHERE id = ? AND status = 'booked'")
    .bind(formatJstIso(nowMs), row.id)
    .run();
  return r.meta.changes === 1 ? { inviteNo: row.invite_no, startsAt: row.starts_at } : null;
}

/** 予約の画面。LIFF_URL は https://liff.line.me/<LIFF ID> */
export const talkPageUrl = (liffUrl: string): string => `${liffUrl.split('?')[0]}?page=talk`;

/** 例: 2月4日（木）20:00 */
export function talkDateLabel(startsAt: string): string {
  const day = startsAt.slice(0, 10);
  return `${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日（${'日月火水木金土'[new Date(`${day}T00:00:00Z`).getUTCDay()]}）${startsAt.slice(11, 16)}`;
}

// 文の正本は TB-6406 の文書 line-copy（12/25 確定）
const HOW_TO_JOIN = (meetUrl: string): string => `■ 入り方
時間になったら、パソコンのChromeで下のURLを開いてください。
${meetUrl}
名前を聞かれたら入力し、「参加をリクエスト」を押してください。こちらでお通しします。

パソコンでLINEを使っていないときは、Chromeでmeet.google.comを開きます。「コードを入力」を押し、上のURLの「meet.google.com/」より後ろの文字を入れてください。

■ ご用意いただくもの
FurimAutoを使うパソコンで、マイクが使えるものをお願いします。通話で見せていただくのはChromeの画面だけで、お顔は映さなくてかまいません。400円以上で、値段を100円下げてよい商品を1つ決めておいてください。`;
const talkText = (lead: string, startsAt: string, meetUrl: string, pageUrl: string): string => `${lead}

■ 日時
${talkDateLabel(startsAt)}から30分

${HOW_TO_JOIN(meetUrl)}

始まる前なら、予約の画面からいつでも取り消せます。
${pageUrl}`;
export const bookedText = (startsAt: string, meetUrl: string, pageUrl: string): string => talkText('ご予約ありがとうございます。', startsAt, meetUrl, pageUrl);
export const reminderText = (startsAt: string, meetUrl: string, pageUrl: string): string => talkText('明日は、FurimAutoの黒岩と1対1で値下げを動かす30分です。', startsAt, meetUrl, pageUrl);
export const cancelledText = (startsAt: string, pageUrl: string): string => `${talkDateLabel(startsAt)}の予約を取り消しました。ご連絡は要りません。お送りしたGoogle MeetのURLは、もう開かなくて大丈夫です。

別の日時がよいときは、空きがあれば予約の画面から選び直せます。
${pageUrl}

取り消しても、無料期間の長さは変わりません。使っていて分からない所があれば、このLINEにそのまま書いてください。`;

/** 本人への知らせ。送れなくても予約・取り消しは成り立たせる */
export async function pushTalkText(db: D1Database, lineClient: LineClient, lineUserId: string, text: string, nowMs = Date.now()): Promise<void> {
  try {
    await lineClient.pushMessage(lineUserId, [{ type: 'text', text }]);
    const f = await db.prepare('SELECT id FROM friends WHERE line_user_id = ?').bind(lineUserId).first<{ id: string }>();
    if (f) await logPush(db, f.id, text, 'talk', formatJstIso(nowMs));
  } catch (err) {
    console.error('[furim/talk] 本人への知らせに失敗', err);
  }
}

/** 前日 18〜21 時台に 1 通。18 時より後に入った予約には送らない（予約の知らせが届いたばかりなので） */
export async function sendTalkReminders(db: D1Database, lineClient: LineClient, pageUrl: string, nowMs = Date.now()): Promise<number> {
  const hour = jstHour(nowMs);
  if (hour < REMIND_HOUR || hour > REMIND_HOUR + 3) return 0;
  const today = jstDay(nowMs);
  const rows = await db
    .prepare(
      `SELECT b.id, b.starts_at, i.line_user_id, i.friend_id, s.meet_url
       FROM furim_talk_bookings b JOIN furim_talk_invites i ON i.no = b.invite_no JOIN friends f ON f.line_user_id = i.line_user_id JOIN furim_talk_settings s ON s.id = 1
       WHERE b.status = 'booked' AND b.reminded_at IS NULL AND substr(b.starts_at, 1, 10) = ? AND b.booked_at < ? AND f.is_following = 1`,
    )
    .bind(addDays(today, 1), `${today}T${hh(REMIND_HOUR)}`)
    .all<{ id: string; starts_at: string; line_user_id: string; friend_id: string; meet_url: string | null }>();
  let sent = 0;
  for (const r of rows.results ?? []) {
    try {
      const claim = await db
        .prepare("UPDATE furim_talk_bookings SET reminder_attempt_ms = ? WHERE id = ? AND status = 'booked' AND reminded_at IS NULL AND COALESCE(reminder_attempt_ms, 0) <= ?")
        .bind(nowMs, r.id, nowMs - LEASE_MS)
        .run();
      if (claim.meta.changes !== 1) continue;
      const text = reminderText(r.starts_at, r.meet_url ?? '', pageUrl);
      await lineClient.pushMessage(r.line_user_id, [{ type: 'text', text }], { retryKey: await retryKeyOf(`talk-reminder:${r.id}`) });
      const now = formatJstIso(nowMs);
      await db.prepare('UPDATE furim_talk_bookings SET reminded_at = ? WHERE id = ?').bind(now, r.id).run();
      sent++;
      await logPush(db, r.friend_id, text, 'talk-reminder', now);
    } catch (err) {
      console.error('[furim/talk] 前日の知らせに失敗', r.id, err);
    }
  }
  return sent;
}
