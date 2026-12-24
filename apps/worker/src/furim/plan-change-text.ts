// プラン変更（その日に切り替わるもの）の支払いの文。確認の画面・申込メッセージ・完了の返事で同じ額を同じ意味に書く（TB-5828）

/** amountDueNow: 確定した日に請求される額（税込）。carryOver: 少額のため次回の請求に回る差額（税込） */
export type TodayCharge = { amountDueNow: number; carryOver?: number };

const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;

export function applyMessageLine({ amountDueNow, carryOver }: TodayCharge): string {
  if (amountDueNow > 0) return `本日のお支払い ${yen(amountDueNow)}（残り期間の日割り差額・税込）`;
  if (carryOver) return `本日のお支払いなし（日割り差額 ${yen(carryOver)}・税込は次回のお支払いに加わります）`;
  return '本日のお支払いなし（変更が完了すると、すぐに新しい内容に切り替わります）';
}

export function confirmText(charge: TodayCharge, nextTotal: number): string {
  const today =
    charge.amountDueNow > 0
      ? [`本日のお支払い（残り期間の日割り差額・税込）: ${yen(charge.amountDueNow)}`]
      : [
          '本日のお支払いはありません。',
          ...(charge.carryOver ? [`日割り差額 ${yen(charge.carryOver)}（税込）は、次回のお支払いに加わります。`] : []),
          '変更が完了すると、すぐに新しい内容に切り替わります。',
        ];
  return [...today, `新しい月額（次回更新から・税抜）: ${yen(nextTotal)}`, '', 'この内容でプラン変更を実行しますか？'].join('\n');
}

export function doneText({ amountDueNow, carryOver }: TodayCharge): string {
  const today =
    amountDueNow > 0
      ? `本日、残り期間の日割り差額 ${yen(amountDueNow)}（税込）をご登録のカードに請求いたします。`
      : carryOver
        ? `本日のお支払いはありません。残り期間の日割り差額 ${yen(carryOver)}（税込）は、次回のお支払いに加わります。`
        : '本日のお支払いはありません。';
  return `${today}次回更新日からは新しい月額でのご請求となります。請求日は変わりません。`;
}
