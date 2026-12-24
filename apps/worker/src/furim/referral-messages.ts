// 紹介した会員への通知（TB-5625）。文面は仮。配信文担当の案（TB-5626）が決まったらここだけ差し替える
import type { RewardApplyStatus } from './referral-reward.js';

export function referralEnteredText(introducedName: string, couponName: string | null): string {
  const head = `【お友達の${introducedName}様があなたの友達紹介コードを入力しました】\n\n`;
  if (!couponName) return `${head}数多くのご紹介のご協力、誠に感謝いたします。`;
  return (
    `${head}クーポンはまだ付いていません。\nお友達が月額プランに登録し、\n初めてのお支払いが完了すると、\n` +
    `${couponName}が1枚付きます。\n（クーポンは最大10枚まで）\n\n付いたときに、あらためてお知らせします。`
  );
}

const WHEN_USED: Record<RewardApplyStatus, string> = {
  applied: '次回のお支払いで自動で使われます。',
  queued: '先に付いているクーポンから順に、\nこれからのお支払いで自動で使われます。',
  annual: '年払いの期間が終わり、\n月払いに戻ったあとのお支払いで\n自動で使われます。',
  no_subscription: '月額プランをご利用中のお支払いで\n自動で使われます。',
  none: 'これからのお支払いで自動で使われます。',
};

export function referralRewardedText(introducedName: string, couponName: string, status: RewardApplyStatus): string {
  return `【紹介クーポンが付きました】\n\nお友達の${introducedName}様の\n初めてのお支払いが完了しました。\n\n${couponName}を1枚付けました。\n${WHEN_USED[status]}`;
}
