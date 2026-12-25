-- お試し終了の翌日に理由を聞く LINE の数（TB-6004）。読み取りだけ。検証用の行（sent_at なし）は入らない。
-- delivered 届いた人 / answered 答えた人 / reason_* 最後の答え / wrote_text ひとことを書いた人
-- trial_pressed 無料を押した人 / trial_granted 無料が付いた人 / price_viewed 料金を見た人
-- paid_14d 届いてから 14 日以内に初めて払った人 / blocked 今ブロックしている人
SELECT COUNT(*) AS delivered,
       COUNT(r.first_answered_at) AS answered,
       COUNT(CASE WHEN r.reason = 'pc' THEN 1 END) AS reason_pc,
       COUNT(CASE WHEN r.reason = 'time' THEN 1 END) AS reason_time,
       COUNT(CASE WHEN r.reason = 'price' THEN 1 END) AS reason_price,
       COUNT(CASE WHEN r.reason = 'other' THEN 1 END) AS reason_other,
       COUNT(r.reason_text) AS wrote_text,
       COUNT(r.trial_pressed_at) AS trial_pressed,
       COUNT(r.trial_granted_at) AS trial_granted,
       COUNT(CASE WHEN EXISTS (
         SELECT 1 FROM link_clicks k JOIN tracked_links l ON l.id = k.tracked_link_id
         WHERE k.friend_id = r.friend_id AND l.name IN ('trial_end_reason_price', 'trial_end_reason_time')
       ) THEN 1 END) AS price_viewed,
       COUNT(CASE WHEN EXISTS (
         SELECT 1 FROM furim_payments p
         WHERE p.line_user_id = r.line_user_id AND p.billing_reason = 'subscription_create' AND p.actual_paid_amount > 0
           AND julianday(p.paid_at) BETWEEN julianday(r.sent_at) AND julianday(r.sent_at) + 14
       ) THEN 1 END) AS paid_14d,
       COUNT(CASE WHEN f.is_following = 0 THEN 1 END) AS blocked
FROM furim_trial_end_reasons r
LEFT JOIN friends f ON f.id = r.friend_id
WHERE r.sent_at IS NOT NULL;
