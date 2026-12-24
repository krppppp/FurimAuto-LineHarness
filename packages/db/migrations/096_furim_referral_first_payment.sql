-- 紹介した会員のクーポンを「紹介された人が初めて 0 円より多く払ったとき」に付ける（TB-5625）。
-- 成立時は reward_pending_* に予定のクーポンだけを書き、支払いが確認できたら reward_coupon_* に移す。
-- reward_granted_ref は初めての支払いの ID（付かないときも入る）。reward_hold_reason は付けていない理由（limit / no_plan / same_card）。
-- 既存の行は reward_pending_* と reward_hold_reason が NULL のまま＝今までの約束（reward_coupon_*）で動く。取り消し済みの行も NULL なので復活しない。
ALTER TABLE furim_referrals ADD COLUMN reward_pending_coupon_name TEXT;
ALTER TABLE furim_referrals ADD COLUMN reward_pending_coupon_id TEXT;
ALTER TABLE furim_referrals ADD COLUMN reward_granted_at TEXT;
ALTER TABLE furim_referrals ADD COLUMN reward_granted_ref TEXT;
ALTER TABLE furim_referrals ADD COLUMN reward_hold_reason TEXT;
ALTER TABLE furim_referrals ADD COLUMN reward_notified_at TEXT;
