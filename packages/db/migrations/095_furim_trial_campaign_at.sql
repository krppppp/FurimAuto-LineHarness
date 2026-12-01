-- キーワード「無料お試し1週間<日付>」で体験を付けた日時（TB-3325）。
-- 入っている人は、日付を書き換えたキーワードを送っても体験が付き直さない（applyTrialCampaign）。
-- 過去の体験者の埋め戻しは scripts/sql/tb3325-backfill-trial-campaign-at.sql（別コマンドで流す）。
ALTER TABLE furim_customers ADD COLUMN trial_campaign_at TEXT;
