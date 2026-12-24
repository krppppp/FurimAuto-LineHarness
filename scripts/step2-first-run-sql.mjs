// 翌日 13:00 の通を、まだ自動化 0 回の人だけ入れ替える文（TB-5744・文は TB-5739）を Flex に組み、furim_step_swaps に入れる SQL を出す。
//   node scripts/step2-first-run-sql.mjs --env prod --link-code <計測リンクの短いコード> > step2.sql
//   --test-friend <friends.id> を付けると、SQL の代わりに POST /api/friends/:id/messages に渡す中身を出す（テスト送信用）
// 文が変わったら下の TEXT だけを直して出し直す。enabled には触らない（初めて入れるときは 0=停止）。
import { pathToFileURL } from 'node:url';
import { box, text } from './step14-price-reserve-sql.mjs';

export const TEXT = {
  altText: '今日パソコンを開いたら、値下げを1商品だけ自動でやってみませんか？',
  header: 'DAY 1｜今日はここ：出品一覧ページ',
  title: '今日は、値下げを1商品だけ自動で',
  lead: [
    'FurimAutoです。今日パソコンを開いたら、自動化を1つ動かしてみませんか？',
    'おすすめは値下げです。商品の編集画面を開いて価格を打ち直す作業を、FurimAutoが代わりに進めます。無料期間中なので、料金はかかりません。',
    '何商品でもまとめて選べますが、まずは1商品だけ試してみてください。',
  ],
  stepsTitle: 'パソコンのChromeでの手順',
  steps: [
    '1. メルカリの出品一覧を開き、上に出る「FurimAuto仕様の出品一覧ページはコチラをクリック」を押す。新しいタブが開いたら、元のメルカリのタブは閉じる',
    '2. 500円以上で、値下げしてよい商品を1つだけチェックする',
    '3. 「値段変更」を選び、「-」「100」「円」になっているか確かめる',
    '4. 「チェック済み商品数」が1か確かめて、赤い「自動化処理実行」を押す（押すとすぐに始まります）',
  ],
  closing: [
    '新しいタブが開いて、処理が進みます。「一括処理が終了しました」と出るまで、タブを閉じずにお待ちください。',
    '終わったらページを更新して、価格が100円下がったか確かめてください。元の価格に戻したいときは、同じ手順で「-」を「+」に変えて実行します。',
  ],
  button: '出品一覧の開き方を画面で見る',
};

export const IMAGE = 'https://furimauto.com/howto/images/func1.png';
export const LINK_NAME = 'step_first_run_day1';
export const LINK_DESTINATION = 'https://furimauto.com/howto/#furimAutoTab';

const ENVS = {
  prod: { stepId: '4891d8a3-5726-41fa-8849-3fa69ffec0e6', origin: 'https://line-harness-prod.furimuato.workers.dev' },
  dev: { stepId: '44057fdf-b2d0-428e-b74f-956d678ba9ca', origin: 'https://line-harness.furimuato.workers.dev' },
};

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
          box([text(t.stepsTitle, { size: 'md', weight: 'bold' }), ...t.steps.map((s) => text(s))]),
          { type: 'image', url: IMAGE, size: 'full', aspectRatio: '1109:857', aspectMode: 'fit', action: { type: 'uri', label: '画像を大きく見る', uri: IMAGE } },
          box(t.closing.map((l) => text(l))),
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

/** trackLinks: false が無いと、画像の URL まで計測リンクに書き換わる */
export function buildTestMessage(env, linkCode, friendId) {
  return { messageType: 'flex', content: JSON.stringify(buildFlex(linkUri(env, linkCode).replace('{{friend_id}}', friendId))), trackLinks: false };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = (n) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined);
  const friend = arg('--test-friend');
  process.stdout.write(friend ? JSON.stringify(buildTestMessage(arg('--env'), arg('--link-code'), friend)) : buildSql(arg('--env'), arg('--link-code')));
}
