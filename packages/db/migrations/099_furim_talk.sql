-- お試し 9 日目であまり動かしていない人を 1 対 1 の 30 分に 1 回だけ誘い、予約を受ける（TB-6407・furim/talk.ts）。
-- 誘いは、ステップ配信の 9 日後 9:00 の通（step_order 15）を送る直前に入れ替える（furim/step-swap.ts）。どちらを送ったかは furim_step_swap_sends。
-- 止める・始めるは furim_talk_settings.enabled の 1 か所（0=止める）。止めると今の通に戻り、新しい予約も止まる。入っている予約の取り消しと前日の知らせは続く。
-- meet_url が空の間は、enabled=1 でも止まっている。message_content が空・壊れているときは今の通を送る。
CREATE TABLE IF NOT EXISTS furim_talk_settings (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  enabled         INTEGER NOT NULL DEFAULT 0,
  meet_url        TEXT,
  message_content TEXT,                         -- 誘いの Flex {"type":"flex","altText":…,"contents":…}
  slots           TEXT NOT NULL DEFAULT '[{"dow":1,"time":"20:00"},{"dow":4,"time":"20:00"}]', -- dow: 0=日〜6=土・JST
  closed_dates    TEXT NOT NULL DEFAULT '[]',   -- 休む日 ["2027-02-11"]
  monthly_cap     INTEGER NOT NULL DEFAULT 8 CHECK (monthly_cap BETWEEN 0 AND 8),
  max_runs        INTEGER NOT NULL DEFAULT 2,   -- 一括の自動化がこの回数以下の人を誘う
  allow_reserved  INTEGER NOT NULL DEFAULT 1,   -- 1=予約からの実行があった人も誘う / 0=誘わない
  window_from_day INTEGER NOT NULL DEFAULT 10,  -- 選べる枠の範囲（友だち追加の何日後から何日後まで）
  window_to_day   INTEGER NOT NULL DEFAULT 13,
  close_hour      INTEGER NOT NULL DEFAULT 12   -- 予約の締切（当日のこの時刻まで）
);
INSERT OR IGNORE INTO furim_talk_settings (id) VALUES (1);

-- 1 人 1 行。誘うと決めたときに作る。届いたかは furim_step_swap_sends（variant='swap'・sent_at あり）で見る。届いた人だけが予約できる
CREATE TABLE IF NOT EXISTS furim_talk_invites (
  no                 INTEGER PRIMARY KEY AUTOINCREMENT, -- 記録ではこの番号で呼ぶ
  line_user_id       TEXT NOT NULL UNIQUE,
  friend_id          TEXT NOT NULL,
  friend_scenario_id TEXT NOT NULL,
  step_id            TEXT NOT NULL,
  window_from        TEXT NOT NULL,   -- 選べる枠の範囲。YYYY-MM-DD（JST）
  window_to          TEXT NOT NULL,
  decided_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS furim_talk_bookings (
  id                  TEXT PRIMARY KEY,
  invite_no           INTEGER NOT NULL,
  starts_at           TEXT NOT NULL,   -- YYYY-MM-DDTHH:MM:00+09:00
  status              TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','cancelled','attended','no_show')),
  booked_at           TEXT NOT NULL,
  cancelled_at        TEXT,
  talked_at           TEXT,            -- 話し始めた日時
  reminder_attempt_ms INTEGER,
  reminded_at         TEXT
);
-- 1 枠 1 人・1 人 1 予約。取り消した行は数えない
CREATE UNIQUE INDEX IF NOT EXISTS idx_furim_talk_bookings_slot ON furim_talk_bookings (starts_at) WHERE status <> 'cancelled';
CREATE UNIQUE INDEX IF NOT EXISTS idx_furim_talk_bookings_invite ON furim_talk_bookings (invite_no) WHERE status <> 'cancelled';
