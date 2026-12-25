// 紹介した会員への通知と「アンバサダー制度」の案内文（TB-5625・文案は TB-5626・TB-5661）
import type { RewardApplyStatus } from './referral-reward.js';
import type { ReferralArrival, RewardHoldReason } from './referral-store.js';

/** 「アンバサダー3000円引きクーポン」→「3,000円引きクーポン」 */
function couponLabel(couponName: string): string {
  const yen = couponName.match(/(\d+)円引き/)?.[1];
  return yen ? `${Number(yen).toLocaleString('en-US')}円引きクーポン` : couponName;
}

const LIMIT_REACHED = '割引クーポンは、これまでに上限の10枚まで付いています。';
const NO_PLAN = '今回の紹介では、割引クーポンは付きません。お友達が登録した時点で、あなたが月額プラン（年払いを含む）をご利用中の場合が対象です。';

/** ① お友達が登録したとき */
export function referralEnteredText(introducedName: string, reward: { couponName: string } | { hold: 'limit' | 'no_plan' }): string {
  const head = `お友達の${introducedName}様が、あなたの紹介で登録しました。ご紹介ありがとうございます。\n\n`;
  if ('hold' in reward) return head + (reward.hold === 'limit' ? `${LIMIT_REACHED}今回の紹介では増えません。` : NO_PLAN);
  return (
    `${head}割引クーポンは、まだ付いていません。お友達が月額プランに入り、初めてお支払いをしたときに、${couponLabel(reward.couponName)}が1枚付きます。\n\n` +
    '登録や無料のお試しだけでは付きません。あなたと同じカードでのお支払いも対象外です。付くのは最大10枚です。\n\n' +
    '付いたら、このLINEでお知らせします。'
  );
}

const paidHead = (introducedName: string) => `お友達の${introducedName}様の初めてのお支払いが完了しました。ご紹介ありがとうございます。\n\n`;

const WHEN_USED: Record<RewardApplyStatus, string> = {
  applied: '次回のお支払いで、自動で値引きされます。お手続きはいりません。\n\n次回の支払額は、リッチメニューの月額会員ページで確認できます。',
  queued: '先に付いたクーポンがあるため、今回の分はそのあとのお支払いで使われます。使えるのは、1回のお支払いに1枚です。',
  annual: 'いまは年払いをご利用中のため、月払いに戻ったあとのお支払いで使われます。',
  no_subscription: 'いまは、次回のお支払いの予定がありません。月額プランを再開したあとのお支払いで使われます。',
};

/** ② お友達が初めてお支払いをして、クーポンが付いたとき */
export function referralRewardedText(introducedName: string, couponName: string, status: RewardApplyStatus): string {
  return `${paidHead(introducedName)}${couponLabel(couponName)}が1枚付きました。\n\n${WHEN_USED[status]}`;
}

const HELD: Record<RewardHoldReason, string> = {
  limit: `${LIMIT_REACHED}今回の分は付きません。`,
  no_plan: NO_PLAN,
  same_card: 'お友達のお支払いに、あなたと同じカードが使われたため、今回の紹介では割引クーポンは付きません。',
};

/** ② お友達が初めてお支払いをしたが、クーポンが付かないとき */
export function referralHeldText(introducedName: string, reason: RewardHoldReason): string {
  return paidHead(introducedName) + HELD[reason];
}

/** リッチメニュー「アンバサダー制度」の文。切り替えの前後で変わる 2 か所 */
export function ambassadorGuide(firstPayment: boolean): { benefits: string; howTo: string } {
  return firstPayment
    ? {
        benefits: '・お友達：登録すると、無料お試し期間＋1週間と初月50%OFFクーポン\n・あなた：お友達が初めてお支払いをすると、割引クーポン1枚（最大10枚）',
        howTo: 'お友達がURLをタップして友だち追加すると、あなたの紹介として登録されます。あなたのクーポンは、お友達が初めてお支払いをしたときに付きます。',
      }
    : {
        benefits: '・あなた：ご加入プランに応じた割引クーポン（最大10枚）\n・お友達：無料お試し期間＋1週間＆初月50%OFFクーポン',
        howTo: 'お友達がURLをタップ→友だち追加するだけで自動で紐付き、紹介が成立します✨',
      };
}

/** 契約直後の LINE のカードの文（TB-6399 の文書 copy 1 章）。memberBenefit は切り替えの前後で変わる */
export const REFERRAL_INVITE = {
  altText: 'お友達に送れる、あなた専用の紹介URLです',
  title: 'FurimAutoをお友達に紹介できます',
  lead: 'メルカリの値下げやコメントに時間を取られているお友達へ、紹介文とあなた専用のURLを送れます。\n\nスマホで「お友達に転送する」を押すと、送り先を選ぶ画面が開きます。',
  friendLabel: 'お友達の特典',
  friendBenefit: '無料お試しが14日間から3週間に延びます。月額プランの初月は半額です。',
  memberLabel: 'あなたの特典',
  memberBenefitOnRegister: 'お友達がそのURLから友だち追加すると、クーポンが1枚付きます。1回分の月額料金が500〜5,000円引きになり、額はあなたのプランの月額で決まります。付くのは最大10枚です。',
  memberBenefitFirstPayment: 'お友達がそのURLから友だち追加し、月額プランの初めてのお支払いをすると、クーポンが1枚付きます。1回分の月額料金が500〜5,000円引きになり、額はあなたのプランの月額で決まります。付くのは最大10枚です。',
  note: 'すでに月額プランをご利用中のお友達は、特典の対象外です。くわしくはリッチメニューの「アンバサダー制度」をご覧ください。',
  // 紹介URLを作れなかったときの文。本番 D1 の content にも同じ文を入れる（scripts/sql/tb6405-referral-invite-apply.sql）
  fallback: 'FurimAutoをお友達に紹介すると、お友達にもあなたにも特典があります。\n\nあなた専用の紹介URLは、リッチメニューの「アンバサダー制度」から受け取れます。',
};

/** 紹介が成立したときの通知の下に足す 1 文（同 2 章） */
export const REFERRAL_NEXT_LINE = 'ほかのお友達にも、あなた専用の紹介URLを送れます。';

/** 会員が「お友達に転送する」で送る文（TB-5974 の文書 copy 2 章） */
export function referralShareText(refUrl: string): string {
  return (
    'メルカリの値下げやコメントを自動化できる「FurimAuto」を紹介します。\n\n' +
    '下のURLから公式LINEを友だち追加すると、無料お試しが14日間から3週間に延びます。月額プランの初月も半額になります。使うには、パソコンのChromeが必要です。\n\n' +
    `${refUrl}\n\n` +
    '※紹介した私にも特典があります。'
  );
}

/** 紹介が成立したとき、紹介された人に送る文。1 行目だけ、コードを送った人と紹介URLから来た人で変える */
export function referralConfirmedText(via: 'code' | 'url'): string {
  const head = via === 'code' ? '友達紹介コードの確認が取れました😆' : 'お友達からの紹介を確認しました😆';
  return `${head}\n\n無料試用期間を1週間追加して、友達登録から3週間ご利用いただけます。\n\n更に月額プランにご登録の際に、初月の利用料が半額になるクーポンを付与させていただきました♪\n\nそれではキーコードを発行して、3週間存分に使いまわして売り上げUPさせてください⭐️`;
}

const SURVEY_THANKS = 'お友達からのご紹介で登録してくださり、ありがとうございます。\n\n';

const SURVEY_REFERRAL: Record<ReferralArrival, string | null> = {
  applied: `${SURVEY_THANKS}紹介の特典は、もう付いています。無料お試しは3週間、月額プランの初月は半額です。\n\n紹介コードを送る必要はありません。メニューの「キーコード発行」から始められます。`,
  pending: `${SURVEY_THANKS}紹介の特典は、自動で付きます。付いたら、このLINEでお知らせします。\n\n紹介コードを送る必要はありません。`,
  not_eligible: null,
  none: `📣お友達からの紹介で登録してくれたお客様へ\n\nFurimAutoへようこそ🙇\n\nご紹介いただいたお友達から紹介コードをいただいていましたらこのLINEトークルームにコピペしてお送りください！\n\n以下のようにカッコで囲まれたテキストを何もいじることなく\n'そのまま'コピーして送信してください！\n\n【キーワード】友達紹介コード:XXXXXXXXXXXX\n\nそれだけで\n✅無料期間は3週間に延長\n✅初回月額料金半額クーポン付与`,
};

/** アンケートで「紹介」と答えた人への案内。null は送らない（特典を約束できない） */
export function surveyReferralText(arrival: ReferralArrival): string | null {
  return SURVEY_REFERRAL[arrival];
}
