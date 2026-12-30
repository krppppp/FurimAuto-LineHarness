-- キーコード未受領の人への返事に「キーコードを受け取る」を 1 人 1 回だけ付けた記録（TB-7068）。
-- 動かす・止めるは account_settings（line_account_id='system'・key='furim_keycode_nudge'）の value。'1' のときだけ付ける。行が無ければ止まっている。
-- sent_at が入った行だけが届いた人。
CREATE TABLE IF NOT EXISTS furim_keycode_nudges (
  friend_id  TEXT PRIMARY KEY,
  button     TEXT NOT NULL,   -- 付けたボタン（例: プラン診断 / アンケート回答）
  decided_at TEXT NOT NULL,
  sent_at    TEXT
);
