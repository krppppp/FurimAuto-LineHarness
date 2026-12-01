-- TB-3325: 過去にキーワード「無料お試し1週間」で体験が付いた人に trial_campaign_at を入れる。
-- 本番の messages_log.created_at は +09:00 付き（2026-12-14 の本番実行で二重に付いたため直した）。
-- 根拠は送った返事「キャンペーン参加完了」（messages_log・outgoing）。最初に付いた時刻を入れる。
UPDATE furim_customers
SET trial_campaign_at = (
  SELECT CASE WHEN MIN(m.created_at) LIKE '%+09:00' THEN MIN(m.created_at) ELSE MIN(m.created_at) || '+09:00' END
  FROM messages_log m JOIN friends f ON f.id = m.friend_id
  WHERE f.line_user_id = furim_customers.line_user_id
    AND m.direction = 'outgoing'
    AND m.content LIKE '%キャンペーン参加完了%'
)
WHERE trial_campaign_at IS NULL
  AND EXISTS (
    SELECT 1 FROM messages_log m JOIN friends f ON f.id = m.friend_id
    WHERE f.line_user_id = furim_customers.line_user_id
      AND m.direction = 'outgoing'
      AND m.content LIKE '%キャンペーン参加完了%'
  );
