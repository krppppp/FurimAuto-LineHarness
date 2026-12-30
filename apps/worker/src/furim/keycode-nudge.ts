// キーコード未受領でお試し中の人が決めたボタンを押したとき、返事の最後に「キーコードを受け取る」を 1 人 1 回だけ付ける（TB-7068）。
// - 使うのは replyToken だけ。push には付けない
// - 判定・記録・送信のどれかに失敗したら、今の返事だけを送る
// - 送る前に記録の行を取った 1 回だけが付ける。同時に押しても 2 通にならない
import type { LineClient, Message } from '@line-crm/line-sdk';
import { jstNow } from '@line-crm/db';
import { RICHMENU_MESSAGE_PREFIX } from './bot-routed-message.js';
import { judgeSwap } from './step-swap.js';

export const KEYCODE_NUDGE_SETTING = 'furim_keycode_nudge';
/** 判定がこれより長引いたら付けずに今の返事を送る */
export const KEYCODE_NUDGE_TIMEOUT_MS = 1000;
const MAX_REPLY_MESSAGES = 5;

/** 文は配信文担当が決めたもの（TB-7067） */
export const KEYCODE_NUDGE_TEXT = {
  altText: 'FurimAutoの自動化を始めるときに使うキーコードのご案内',
  body: 'キーコードは、パソコンでFurimAutoの自動化を始めるときに使います。下のボタンを押すと、このトークに届きます。',
  button: 'キーコードを受け取る',
};

const MENU_BUTTONS: ReadonlySet<string> = new Set([
  'ホームタブ', 'ガイドタブ', 'Q&Aタブ', 'AIチャットボットを終了する', '限定特典GET', 'Youtube動画講座', '簡単解説1分動画',
  // 「プラン確認」は「プラン診断」の古い名前
  'Meet予約', 'プラン診断', 'プラン確認', 'クーポンGET', '利用方法説明書', 'ホームページ', 'メルカリ物販Lab', 'アップデート情報',
]);

/** 付けてよいボタンの名前。付けないものは null */
export function keycodeNudgeButton(text: string): string | null {
  if (text.startsWith(RICHMENU_MESSAGE_PREFIX)) {
    const name = text.slice(RICHMENU_MESSAGE_PREFIX.length);
    return MENU_BUTTONS.has(name) ? name : null;
  }
  if (text.startsWith('【ボタン】[簡単解説1分動画]')) return '簡単解説1分動画の動画';
  // 「サブアカウント」は返事のあとに顧客マスターへ入るので、判定では社内と分からない
  if (text.startsWith('【ボタン】アンケート回答:') && !text.includes('サブアカウント')) return 'アンケート回答';
  return null;
}

export function buildKeycodeNudge(t = KEYCODE_NUDGE_TEXT): Message {
  return {
    type: 'flex',
    altText: t.altText,
    contents: {
      type: 'bubble',
      size: 'mega',
      body: { type: 'box', layout: 'vertical', paddingAll: '20px', contents: [{ type: 'text', text: t.body, size: 'md', color: '#111111', wrap: true }] },
      footer: {
        type: 'box',
        layout: 'vertical',
        contents: [{ type: 'button', style: 'primary', height: 'sm', color: '#D94A3D', action: { type: 'message', label: t.button, text: `${RICHMENU_MESSAGE_PREFIX}キーコード発行` } }],
      },
    },
  } as never;
}

export type KeycodeNudge = {
  /** ハンドラーに渡す LineClient。最初の reply の最後に付ける */
  client: LineClient;
  /** 返事の無いタブ（ホーム・ガイド）用。対象の人にだけ、この文だけを返す */
  replyAlone(replyToken: string): Promise<void>;
};

export function withKeycodeNudge(client: LineClient, db: D1Database, friend: { id: string; line_user_id: string }, text: string): KeycodeNudge {
  const button = keycodeNudgeButton(text);
  if (!button) return { client, replyAlone: async () => {} };

  // 今の返事を待たせないよう、ハンドラーが動いている間に判定を済ませる。ここでは何も書かない
  const eligible = isEligible(db, friend);
  let used = false;

  const send = async (replyToken: string, messages: Message[]): Promise<unknown> => {
    const attach = !used && messages.length < MAX_REPLY_MESSAGES && (await claimInTime(db, friend.id, button, eligible));
    used = true;
    if (!attach) return messages.length ? client.replyMessage(replyToken, messages) : undefined;
    let result: unknown;
    try {
      result = await client.replyMessage(replyToken, [...messages, buildKeycodeNudge()]);
    } catch (err) {
      console.error(`[keycode-nudge] 付けた返事が送れなかった friend=${friend.id}:`, err);
      // 断られた返事では replyToken が残るので、今の返事だけで送り直す。使用済みなら LINE が断り、2 通にはならない
      return messages.length ? client.replyMessage(replyToken, messages) : undefined;
    }
    await markSent(db, friend.id);
    return result;
  };

  return {
    client: new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === 'replyMessage') return send;
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as LineClient,
    replyAlone: async (replyToken) => {
      if (!used) await send(replyToken, []);
    },
  };
}

async function isEligible(db: D1Database, friend: { id: string; line_user_id: string }): Promise<boolean> {
  try {
    const setting = await db
      .prepare(`SELECT value FROM account_settings WHERE line_account_id = 'system' AND key = ?`)
      .bind(KEYCODE_NUDGE_SETTING)
      .first<{ value: string }>();
    if (setting?.value !== '1') return false;
    return (await judgeSwap(db, friend.line_user_id, 'key_unissued')) === 'match';
  } catch (err) {
    console.error(`[keycode-nudge] 判定に失敗したので付けない friend=${friend.id}:`, err);
    return false;
  }
}

async function claimInTime(db: D1Database, friendId: string, button: string, eligible: Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), KEYCODE_NUDGE_TIMEOUT_MS);
  });
  try {
    if (!(await Promise.race([eligible, timeout]))) return false;
    return await Promise.race([claim(db, friendId, button), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function claim(db: D1Database, friendId: string, button: string): Promise<boolean> {
  try {
    const r = await db
      .prepare('INSERT INTO furim_keycode_nudges (friend_id, button, decided_at) VALUES (?, ?, ?) ON CONFLICT (friend_id) DO NOTHING')
      .bind(friendId, button, jstNow())
      .run();
    return r.meta.changes === 1;
  } catch (err) {
    console.error(`[keycode-nudge] 記録に失敗したので付けない friend=${friendId}:`, err);
    return false;
  }
}

async function markSent(db: D1Database, friendId: string): Promise<void> {
  try {
    await db.prepare('UPDATE furim_keycode_nudges SET sent_at = ? WHERE friend_id = ?').bind(jstNow(), friendId).run();
  } catch (err) {
    console.error(`[keycode-nudge] 送信済みの記録に失敗 friend=${friendId}:`, err);
  }
}
