// 8 日後の通を入れ替える文（TB-5668）を Flex に組み、furim_step_swaps に入れる SQL を出す。
//   node scripts/step14-price-reserve-sql.mjs --env prod --link-code <計測リンクの短いコード> > step14.sql
//   --test-friend <friends.id> を付けると、SQL の代わりに POST /api/friends/:id/messages に渡す中身を出す（テスト送信用）
// 文が変わったら下の TEXT だけを直して出し直す。enabled には触らない（初めて入れるときは 0=停止）。
import { pathToFileURL } from 'node:url';

export const TEXT = {
  altText: '今日パソコンを開いたら、値下げの予約を1つ試してみませんか？',
  header: 'DAY 8｜今日はここ：出品一覧ページ',
  title: '今日は、値下げの予約を1つ試す',
  lead: [
    'おはようございます。今日パソコンを開いたら、値下げの予約を1つ試してみませんか？',
    '値下げは、フリマサイト内で商品を見つけてもらうためのSEO対策の1つです。FurimAutoでは、日時を決めてメルカリの値下げを予約できます。無料期間中なので、料金はかかりません。',
    'まずは1商品だけ、下の手順で10分後の値下げを予約してみてください。',
  ],
  cautionTitle: 'はじめに1つだけ注意',
  caution:
    '予約の対象は、最初「処理開始時に出品している全ての商品」になっています。変え忘れると、出品中の商品がすべて値下げされます。手順3で必ず変えてください。',
  stepsTitle: 'パソコンのChromeでの手順',
  steps: [
    '1. メルカリの出品一覧を開き、上に出る「FurimAuto仕様の出品一覧ページはコチラをクリック」を押す。新しいタブが開いたら、元のメルカリのタブは閉じる',
    '2. 400円以上で、値下げしてよい商品を1つチェックし、「値段変更」を選ぶ（最初の設定は100円引き）',
    '3. 「自動化処理を予約する」を押し、時刻を今から10分後に書き換え、対象を「チェックボックスで選択」に変える',
    '4. 「予約を新規作成」を押し、予約一覧に「チェックボックスで選択した数:1」と出たか確かめる。違うときは、予約の枠の中にある×を押して消し、手順2のチェックを確かめて手順3からやり直す',
    '5. 「予約処理実行待機状態へ」を押し、確認が出たら「OK」を押す',
  ],
  closing:
    '値下げが終わるまで、予約したタブを閉じたり、そのタブで別のページへ移動したりしないでください。パソコンもスリープさせずにお待ちください。',
  button: '画面つきで手順を見る',
};

export const LINK_DESTINATION = 'https://furimauto.com/howto/index.html#mTimeReservation';

const ENVS = {
  prod: { stepId: '28b01035-9411-43d9-a0e0-6f02b80b2d22', origin: 'https://line-harness-prod.furimuato.workers.dev' },
  dev: { stepId: 'b25c7fb1-a56c-4618-8f2d-be70dc4ca747', origin: 'https://line-harness.furimuato.workers.dev' },
};

export const text = (t, extra = {}) => ({ type: 'text', text: t, size: 'sm', color: '#333333', wrap: true, lineSpacing: '6px', ...extra });
export const box = (contents, extra = {}) => ({ type: 'box', layout: 'vertical', spacing: 'lg', contents, ...extra });

export function buildFlex(uri, t = TEXT) {
  return {
    type: 'flex',
    altText: t.altText,
    contents: {
      type: 'bubble',
      size: 'mega',
      header: box([text(t.header, { color: '#FFFFFF', weight: 'bold' })], { backgroundColor: '#F68A1D', paddingAll: '12px' }),
      body: box(
        [
          text(t.title, { size: 'lg', weight: 'bold' }),
          box(t.lead.map((l) => text(l))),
          box([text(t.cautionTitle, { size: 'md', color: '#D94A3D', weight: 'bold' }), text(t.caution)], {
            spacing: 'sm', backgroundColor: '#FFF1EC', cornerRadius: '8px', paddingAll: '12px',
          }),
          box([text(t.stepsTitle, { size: 'md', weight: 'bold' }), ...t.steps.map((s) => text(s))]),
          text(t.closing),
        ],
        { paddingAll: '20px' },
      ),
      footer: box([{ type: 'button', style: 'primary', height: 'sm', color: '#FF0000', action: { type: 'uri', label: t.button, uri } }], { spacing: 'md' }),
    },
  };
}

function linkUri(env, linkCode) {
  if (!ENVS[env]) throw new Error('--env は prod か dev');
  if (!/^[A-Za-z0-9]+$/.test(linkCode ?? '')) throw new Error('--link-code に計測リンクの短いコードが必要');
  return `${ENVS[env].origin}/t/${linkCode}?f={{friend_id}}`;
}

export function buildSql(env, linkCode) {
  const content = JSON.stringify(buildFlex(linkUri(env, linkCode))).replaceAll("'", "''");
  return `INSERT INTO furim_step_swaps (step_id, enabled, message_content, updated_at)
VALUES ('${ENVS[env].stepId}', 0, '${content}', strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours') || '+09:00')
ON CONFLICT (step_id) DO UPDATE SET message_content = excluded.message_content, updated_at = excluded.updated_at;
`;
}

export function buildTestMessage(env, linkCode, friendId) {
  return { messageType: 'flex', content: JSON.stringify(buildFlex(linkUri(env, linkCode).replace('{{friend_id}}', friendId))) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = (n) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined);
  const friend = arg('--test-friend');
  process.stdout.write(friend ? JSON.stringify(buildTestMessage(arg('--env'), arg('--link-code'), friend)) : buildSql(arg('--env'), arg('--link-code')));
}
