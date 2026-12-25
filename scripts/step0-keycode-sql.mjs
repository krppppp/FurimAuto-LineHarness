// 友だち追加の 30 分後の通を、キーコード未発行の人だけ入れ替える文（TB-5946・文は TB-5952／5953）を Flex に組み、furim_step_swaps に入れる SQL を出す。
//   node scripts/step0-keycode-sql.mjs --env prod > step0.sql
//   --test-friend を付けると、SQL の代わりに POST /api/friends/:id/messages に渡す中身を出す（テスト送信用）
// 文が変わったら下の TEXT だけを直して出し直す。enabled には触らない（初めて入れるときは 0=停止）。
import { pathToFileURL } from 'node:url';
import { box, text } from './step14-price-reserve-sql.mjs';

export const TEXT = {
  altText: 'FurimAutoのキーコードを、スマホで受け取れます',
  header: 'FurimAuto｜スマホでできる準備',
  title: 'キーコードができています',
  lead: [
    'フリマサイト自動化サービス、FurimAuto（フリマート）です。キーコードは、値下げなどの自動化をパソコンで使い始めるときに入力する英数字です。',
    '下のボタンを押すと、キーコードがこのトークに届きます。トークに残るので、パソコンの準備は後で大丈夫です。',
    '有料の自動化機能も、友だち追加の日から2週間は無料で試せます。カードの登録はいりません。',
  ],
  button: 'キーコードを受け取る',
};

export const BUTTON_MESSAGE = '【リッチメニュー】キーコード発行';

const STEP_IDS = { prod: 'b34b4c32-0af5-4ad4-aa91-ba7e47dfc0da', dev: '43e6c751-8c27-476b-8729-bd0c568ecffd' };

export function buildFlex(t = TEXT) {
  return {
    type: 'flex',
    altText: t.altText,
    contents: {
      type: 'bubble',
      size: 'mega',
      header: box([text(t.header, { color: '#FFFFFF', weight: 'bold' })], { backgroundColor: '#2FA25B', paddingAll: '12px' }),
      body: box([text(t.title, { size: 'lg', weight: 'bold' }), box(t.lead.map((l) => text(l)))], { paddingAll: '20px' }),
      footer: box([{ type: 'button', style: 'primary', height: 'sm', color: '#D94A3D', action: { type: 'message', label: t.button, text: BUTTON_MESSAGE } }], { spacing: 'md' }),
    },
  };
}

export function buildSql(env) {
  if (!STEP_IDS[env]) throw new Error('--env は prod か dev');
  const content = JSON.stringify(buildFlex()).replaceAll("'", "''");
  return `INSERT INTO furim_step_swaps (step_id, enabled, message_content, updated_at)
VALUES ('${STEP_IDS[env]}', 0, '${content}', strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours') || '+09:00')
ON CONFLICT (step_id) DO UPDATE SET message_content = excluded.message_content, updated_at = excluded.updated_at;
`;
}

export function buildTestMessage() {
  return { messageType: 'flex', content: JSON.stringify(buildFlex()), trackLinks: false };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const env = process.argv[process.argv.indexOf('--env') + 1];
  process.stdout.write(process.argv.includes('--test-friend') ? JSON.stringify(buildTestMessage()) : buildSql(env));
}
