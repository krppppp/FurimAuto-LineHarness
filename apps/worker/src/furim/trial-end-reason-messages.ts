// お試し終了の翌日に理由を聞く文と、答えごとの返信（TB-6004）。
// 文の正本: Vault departments/marketing/furim-auto/2026-12-25-tb5995-trial-end-reason-line.md。言葉を変えるときは正本から直す

export type TrialEndReason = 'pc' | 'time' | 'price' | 'other';
export type TrialEndReplyVariant = 'pc' | 'pc_started' | 'time' | 'time_used' | 'price' | 'other' | 'paid';

export const TRIAL_END_REASONS: Record<TrialEndReason, string> = {
  pc: 'パソコンの準備ができなかった',
  time: '使う時間がなかった',
  price: '料金が高いと感じた',
  other: '合わなかった・ほかの理由',
};

// 押した文はそのまま本人の吹き出しに残る
export const TRIAL_END_REASON_PREFIX = '【ボタン】続けなかった理由:';
export const TRIAL_END_RETRY_TEXT = '【ボタン】もう1週間試す';

/** 計測リンクの名前（tracked_links.name）と飛び先 */
export const TRIAL_END_LINKS = {
  pc: 'trial_end_reason_pc',
  price: 'trial_end_reason_price',
  time: 'trial_end_reason_time',
} as const;
export const INSTALL_GUIDE_URL = 'https://furimauto.com/howto/install-guide/';

const GRAY = '#555555';
const GREEN = '#06A34A';
const ORANGE = '#E8710A';

type Json = Record<string, unknown>;
const text = (t: string, extra: Json = {}): Json => ({ type: 'text', text: t, size: 'sm', color: '#333333', wrap: true, lineSpacing: '6px', ...extra });
const box = (contents: Json[], extra: Json = {}): Json => ({ type: 'box', layout: 'vertical', contents, ...extra });
const steps = (lines: string[]): Json => box(lines.map((l) => text(l)), { spacing: 'sm' });
const filled = (color: string, action: Json): Json => ({ type: 'button', style: 'primary', height: 'sm', color, action });
const outlined = (color: string, action: Json): Json =>
  box([text(String(action.label), { size: 'md', color, align: 'center' })], { borderWidth: '1px', borderColor: color, cornerRadius: '8px', paddingAll: '9px', action });
const send = (label: string, t: string): Json => ({ type: 'message', label, text: t });
const open = (label: string, uri: string): Json => ({ type: 'uri', label, uri });

function flex(o: { alt: string; color: string; header: string; title: string; body: Array<string | Json>; buttons?: Json[] }): Json {
  return {
    type: 'flex',
    altText: o.alt,
    contents: {
      type: 'bubble',
      size: 'mega',
      header: box([text(o.header, { color: '#FFFFFF', weight: 'bold' })], { backgroundColor: o.color, paddingAll: '12px' }),
      body: box([text(o.title, { size: 'lg', weight: 'bold', color: '#111111' }), ...o.body.map((b) => (typeof b === 'string' ? text(b) : b))], { spacing: 'lg', paddingAll: '20px' }),
      ...(o.buttons ? { footer: box(o.buttons, { spacing: 'sm', paddingAll: '16px', paddingTop: '0px' }) } : {}),
    },
  };
}

export function trialEndQuestionMessage(): Json {
  return flex({
    alt: '無料のお試しが終わりました。続けなかった理由を1つだけ教えてください',
    color: GRAY,
    header: 'FurimAuto｜1問だけのアンケート',
    title: '続けなかった理由を、\n1つ教えてください',
    body: [
      'FurimAuto（フリマート）です。無料のお試し期間が終わりました。お試しいただき、ありがとうございます。',
      'これからの改善のために、有料プランに進まなかった理由を教えてください。いちばん近いものを1つ押すだけで終わります。',
      '押した理由に合わせて、ご案内を1通だけお返しします。押してもお申し込みにはならず、料金もかかりません。',
    ],
    buttons: Object.values(TRIAL_END_REASONS).map((label) => ({ type: 'button', style: 'secondary', height: 'sm', action: send(label, `${TRIAL_END_REASON_PREFIX}${label}`) })),
  });
}

/** link は計測リンク（無ければ飛び先そのもの）を返す */
export function trialEndReplyMessage(variant: TrialEndReplyVariant, link: (key: keyof typeof TRIAL_END_LINKS) => string): Json {
  const retry = filled(GREEN, send('もう1週間、無料で試す', TRIAL_END_RETRY_TEXT));
  const guide = open('画面つきの手順を見る', link('pc'));
  switch (variant) {
    case 'pc':
      return flex({
        alt: 'もう1週間、無料で試せます。準備の手順もご案内します',
        color: GREEN,
        header: 'FurimAuto｜パソコンの準備',
        title: '準備は、\nこの順番で進めてください',
        body: [
          '教えていただき、ありがとうございます。有料の自動化機能を、もう1週間無料で試せます。パソコンを使えるときに、次の順番で進めてください。',
          steps(['1. 下の「もう1週間、無料で試す」を押す', '2. LINEのメニューから、キーコードを発行する', '3. パソコンのChromeに、拡張機能「FurimAuto」を追加する', '4. 拡張機能にキーコードを入れて「認証」を押す']),
          '無料の1週間は、手順1のボタンを押した時から始まります。カードの登録はいりません。',
        ],
        buttons: [retry, outlined(GREEN, guide)],
      });
    case 'pc_started':
      return flex({
        alt: '準備の手順のご案内です',
        color: GREEN,
        header: 'FurimAuto｜パソコンの準備',
        title: '準備は3つだけです',
        body: [
          '教えていただき、ありがとうございます。無料の1週間は、もう始まっています。パソコンを使えるときに、次の順番で進めてください。',
          steps(['1. LINEのメニューから、キーコードを発行する', '2. パソコンのChromeに、拡張機能「FurimAuto」を追加する', '3. 拡張機能にキーコードを入れて「認証」を押す']),
        ],
        buttons: [filled(GREEN, guide)],
      });
    case 'time':
      return flex({
        alt: 'もう1週間、無料で試せます',
        color: GREEN,
        header: 'FurimAuto｜もう1週間無料',
        title: '値下げを1商品だけ\n試しませんか',
        body: [
          '教えていただき、ありがとうございます。有料の自動化機能を、もう1週間無料で試せます。',
          'まずは1商品だけ、値下げを試してみてください。商品の編集画面を開いて価格を打ち直す作業を、FurimAutoが代わりに進めます。',
          'ボタンを押した時から1週間なので、パソコンを使えるときに押してください。カードの登録はいりません。',
        ],
        buttons: [retry],
      });
    case 'time_used':
      return flex({
        alt: '自動化処理の予約のご案内です',
        color: ORANGE,
        header: 'FurimAuto｜予約の使い方',
        title: '1週間分を、\nまとめて予約できます',
        body: [
          '教えていただき、ありがとうございます。毎日の操作に時間が取れないときは、有料プランの「自動化処理の予約」が使えます。',
          '1週間分をまとめて予約しておくと、日々の実行操作はいりません。予約を作ったら、画面の緑のボタンを押して待機状態にします。待機状態にした後は、パソコンをスリープさせず、出品一覧のタブを開いたままにしてください。',
          '予約の機能を入れたときの月額は、下のボタンから確かめられます。見るだけでは、お申し込みになりません。',
        ],
        buttons: [filled(ORANGE, open('機能を選んで料金を見る', link('time')))],
      });
    case 'price':
      return flex({
        alt: '使う機能だけを選んだときの料金です',
        color: ORANGE,
        header: 'FurimAuto｜料金のご案内',
        title: '使う機能だけを選べます',
        body: [
          '教えていただき、ありがとうございます。FurimAutoでは、使う機能だけを1つから選べます。',
          'たとえばメルカリの場合、「コメント投稿」だけなら月980円、「値段変更」だけなら月1,980円です。',
          '機能を選ぶと、その場で月額が出ます。見るだけでは、お申し込みになりません。',
          '※税抜き表示',
        ],
        buttons: [filled(ORANGE, open('機能を選んで料金を見る', link('price')))],
      });
    case 'other':
      return flex({
        alt: '続けなかった理由を、ひとことで教えてください',
        color: GRAY,
        header: 'FurimAuto｜ご意見',
        title: 'ひとことで教えてください',
        body: [
          '教えていただき、ありがとうございます。',
          '合わなかったところやほかの理由を、このトークにひとことで送ってください。「設定が難しかった」のような短い言葉で大丈夫です。',
          'いただいた声は、これからの改善に使います。書かずに閉じていただいてもかまいません。',
        ],
      });
    case 'paid':
      return { type: 'text', text: 'いつもFurimAutoをご利用いただき、ありがとうございます。\n\nいただいた回答は、これからの改善に使います。' };
  }
}
