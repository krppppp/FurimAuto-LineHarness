// お試し残り 3 日・残り 2 日（21:00・closing_daily）の文を差し替える SQL と、戻す SQL を出す（TB-6476）。
//   node scripts/closing-price-drop-sql.mjs <下の操作名> > out.sql
//   prepare      値下げを動かした人向けの文を、止めた状態（enabled=0）で furim_step_swaps に入れる。届く文は変わらない
//   day3 / day2  automation_actions の文を差し替える。day2 は「それ以外の人」向け（判定できないときもこの文）
//   swap-on / swap-off            値下げを動かした人への入れ替えを始める / 止める
//   revert-day3 / revert-day2     2026-12-26 に本番で読んだ文に戻す
//   test-day3 / test-day2 / test-swap   SQL の代わりに POST /api/friends/:id/messages に渡す中身を出す（テスト送信用）
// day3・day2・revert は、今の文が想定と違えば 0 行更新で何もしない。文が変わったら下の TEXT と data/closing-20261226-final.json を直す。
// prepare と test-swap の前に、絵を R2 に置いて URL が 200 になるのを見る（置かないと絵の所が空いて届く）: apps/worker で
//   npx wrangler r2 object put line-harness-images/closing-day2-hero-20261227.jpg --file ../../scripts/data/closing-day2-hero.jpg --content-type image/jpeg --remote
// 開始は prepare → day3 → day2 → swap-on、戻すときは swap-off → revert-day2 → revert-day3。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { box, text } from './step14-price-reserve-sql.mjs';

export const BEFORE = JSON.parse(readFileSync(new URL('./data/closing-20261226-before.json', import.meta.url), 'utf8'));

const HOWTO = 'https://furimauto.com/howto/index.html#mTimeReservation';
const PLAN = 'https://liff.line.me/1660804123-ZfTZnrBV';
const WORKER = 'https://line-harness-prod.furimuato.workers.dev';
const KEYCODE =
  'キーコードの入力がまだの方は、先にこのLINEのメニューの「キーコード発行」を押してください。届いたキーコードを、パソコンのChromeに入れたFurimAutoに入力すると、予約を試せます。';

// 3 コマの絵（TB-6303・84 点）を LINE の上限 1024px に縮めたもの。元は scripts/data/closing-day2-hero.jpg。prepare の前に R2 の同じ名前に置く
const HERO = 'closing-day2-hero-20261227.jpg';

// 文の正本は T4-Brain の departments/furim-auto/2026-12-25-tb6258-current-vs-foundation.md 3 章の「確定」（TB-6475）。写しは data/closing-20261226-final.json
// day3・day2 の見出しの \n は、言葉の途中で折れないように文節で入れた改行（TB-6591）。くろさんに見せた画像と同じ位置で、確定文には無い
export const TEXT = {
  day3: {
    label: '残3日: 値下げの予約を1つ（全員）',
    altText: '今夜、値下げを1つ予約してみませんか',
    header: '無料期間 残り3日',
    title: '今夜、値下げを1つ\n予約してみませんか',
    lead: [
      '寝る前に値下げを予約しておけば、朝は1品ずつ値段を直さずに、出品や発送の準備から始められます。',
      '無料期間は残り3日です。まずは1商品だけ、予約してみてください。もう予約を使っている方は、いつもの予約を続けてください。',
      KEYCODE,
    ],
    cautionTitle: '予約する前に、\n対象を変えてください',
    caution:
      '予約の対象は、最初「処理開始時に出品している全ての商品」になっています。変え忘れると、出品中の商品がすべて値下げされます。値下げしてよい商品を1つチェックしてから、対象を「チェックボックスで選択」に変えてください。',
    closing: ['予約が動くのは、パソコンとChromeを起動し、予約した出品一覧のタブを開いたままにしている間です。スリープ中は動きません。'],
    button: '画面つきで手順を見る',
    uri: HOWTO,
  },
  day2: {
    label: '残2日: 値下げの予約を1商品で（値下げを動かした人以外）',
    altText: '無料期間は残り2日。自動で課金されることはありません',
    header: '無料期間 残り2日',
    title: '値下げの予約は、\n無料期間のうちに\n1商品から試せます',
    lead: [
      '無料期間は残り2日です。終わっても、自動で課金されることはありません。リサーチなどの無料機能は、これからも使えます。',
      '値下げしてよい商品を1つ選び、時刻を決めて予約すると、その時刻にパソコンが値下げを始めます。無料期間が終わる前に、自分の商品でどう動くかを見てみてください。',
      KEYCODE,
    ],
    cautionTitle: '1商品だけにするために',
    caution:
      '何も変えずに予約すると、対象は「処理開始時に出品している全ての商品」のままです。出品中の商品がすべて値下げされます。商品を1つチェックし、対象を「チェックボックスで選択」に変えたことを確かめてから進めてください。',
    closing: ['予約してから値下げが終わるまで、パソコンとChromeは起動したままにしてください。予約した出品一覧のタブも、開いたままにしておきます。スリープ中は動きません。'],
    button: '予約のやり方を見る',
    uri: HOWTO,
    note: '無料期間のあとも有料の機能を続けたい方は、このLINEにそのまま返信してください。',
  },
  swap: {
    altText: '値下げは夜に予約。朝は、出品や発送から',
    header: '無料期間 残り2日',
    title: '値下げは夜に予約。\n朝は、出品や発送から。',
    // alt は絵が出ないときの代わりの文。LINE の Flex の画像には代わりの文を入れる欄が無いので、送る中身には入らない
    image: {
      url: `${WORKER}/images/${HERO}`,
      aspectRatio: '772:1024',
      alt: '夜は値下げを予約、朝は出品や発送の準備から、仕入れの日は家のパソコンが値下げ中',
    },
    lead: [
      'お試しで使った値下げの自動化は、寝る前に予約しておけます。予約は1週間先の分まで、まとめて作れます。1品ずつ値段を直していた時間を、出品や家のことに回せます。',
      '予約が動くのは、パソコンとChromeを起動し、予約した出品一覧のタブを開いたままにしている間です。スリープ中は動きません。品数が多いと、翌日の日中まで値下げが続くことがあります。',
      '無料期間が終わると、予約した値下げも止まります。夜の値下げを続けるには、「値段変更」（値下げの機能）と「自動化処理予約機能」の両方が必要です。',
      'プラン診断でこの2つを選ぶと、月額が分かります。見るだけなら料金はかかりません。無料期間が終わっても、自動で課金されません。',
    ],
    button: '合うプランを見る',
    uri: PLAN,
    note: '申し込まなくても、リサーチなどの無料機能はこれからも使えます。',
  },
};

// 色と字の大きさは、くろさんに見せる画像（TB-6477）に合わせる
const INK = '#17374B';
const ink = (t, extra = {}) => text(t, { color: INK, ...extra });

export function buildBubble(t) {
  const title = ink(t.title, { size: 'lg', weight: 'bold' });
  const rest = [
    ...t.lead.map((l) => ink(l)),
    ...(t.caution
      ? [box([text(t.cautionTitle, { size: '15px', color: '#C4342A', weight: 'bold' }), ink(t.caution)], { spacing: 'sm', backgroundColor: '#FFF1EC', cornerRadius: '8px', paddingAll: '12px' })]
      : []),
    ...(t.closing ?? []).map((l) => ink(l)),
  ];
  return {
    type: 'bubble',
    size: 'mega',
    header: box([ink(t.header, { weight: 'bold' })], { backgroundColor: '#7CC3ED', paddingAll: '12px' }),
    body: t.image
      ? box(
          [
            box([title], { paddingAll: '20px', paddingBottom: 'none' }),
            { type: 'image', url: t.image.url, size: 'full', aspectRatio: t.image.aspectRatio, aspectMode: 'cover' },
            box(rest, { paddingAll: '20px', paddingTop: 'none' }),
          ],
          { paddingAll: 'none' },
        )
      : box([title, ...rest], { paddingAll: '20px' }),
    footer: box(
      [
        { type: 'button', style: 'primary', height: 'sm', color: '#EB4134', action: { type: 'uri', label: t.button, uri: t.uri } },
        ...(t.note ? [ink(t.note, { size: '13px' })] : []),
      ],
      { spacing: 'md' },
    ),
  };
}

const paramsOf = (t) => JSON.stringify({ messages: [{ messageType: 'flex', altText: t.altText, content: JSON.stringify(buildBubble(t)) }] });
const sq = (s) => `'${s.replaceAll("'", "''")}'`;
const NOW = "strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours') || '+09:00'";
const update = (id, from, to) =>
  `UPDATE automation_actions SET params = ${sq(to.params)}, label = ${sq(to.label)}, updated_at = datetime('now')\nWHERE id = ${sq(id)} AND params = ${sq(from.params)};\n`;
const after = (day) => ({ label: TEXT[day].label, params: paramsOf(TEXT[day]) });
const setEnabled = (n) => `UPDATE furim_step_swaps SET enabled = ${n}, updated_at = ${NOW} WHERE step_id = ${sq(BEFORE.day2.id)};\n`;
const testMessage = (t) => JSON.stringify({ messageType: 'flex', content: JSON.stringify({ type: 'flex', altText: t.altText, contents: buildBubble(t) }), trackLinks: false });

export const OPERATIONS = {
  prepare: () => `INSERT INTO furim_step_swaps (step_id, enabled, message_content, updated_at)
VALUES (${sq(BEFORE.day2.id)}, 0, ${sq(JSON.stringify({ type: 'flex', altText: TEXT.swap.altText, contents: buildBubble(TEXT.swap) }))}, ${NOW})
ON CONFLICT (step_id) DO UPDATE SET message_content = excluded.message_content, updated_at = excluded.updated_at;
`,
  day3: () => update(BEFORE.day3.id, BEFORE.day3, after('day3')),
  day2: () => update(BEFORE.day2.id, BEFORE.day2, after('day2')),
  'swap-on': () => setEnabled(1),
  'swap-off': () => setEnabled(0),
  'revert-day3': () => update(BEFORE.day3.id, after('day3'), BEFORE.day3),
  'revert-day2': () => update(BEFORE.day2.id, after('day2'), BEFORE.day2),
  'test-day3': () => testMessage(TEXT.day3),
  'test-day2': () => testMessage(TEXT.day2),
  'test-swap': () => testMessage(TEXT.swap),
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const op = OPERATIONS[process.argv[2]];
  if (!op) throw new Error(`操作名が必要: ${Object.keys(OPERATIONS).join(' / ')}`);
  process.stdout.write(op());
}
