-- お試しが終わった翌日 19:00 に「続けなかった理由」を 1 問だけ聞く（TB-6004・furim/trial-end-reason.ts）。
-- 止める・始めるは furim_trial_end_survey の 1 行だけ（0=止める）。
-- start_on（JST の YYYY-MM-DD）より前にお試しが終わった人には送らない。NULL の間は enabled=1 でも送らない。
CREATE TABLE IF NOT EXISTS furim_trial_end_survey (
  id       INTEGER PRIMARY KEY CHECK (id = 1),
  enabled  INTEGER NOT NULL DEFAULT 0,
  start_on TEXT
);
INSERT OR IGNORE INTO furim_trial_end_survey (id, enabled, start_on) VALUES (1, 0, NULL);

-- 1 人 1 行。送る前に作り、送れたら sent_at が入る。sent_at が入った行だけが「届いた人」
CREATE TABLE IF NOT EXISTS furim_trial_end_reasons (
  line_user_id      TEXT PRIMARY KEY,
  friend_id         TEXT NOT NULL,
  trial_end_at      TEXT,
  claimed_at        TEXT NOT NULL,
  sent_at           TEXT,
  rejected_at       TEXT,   -- LINE に断られた（4xx）。もう送らない
  first_reason      TEXT,   -- pc / time / price / other
  first_answered_at TEXT,
  reason            TEXT,   -- 最後の答え（これを正とする）
  answered_at       TEXT,
  reply_variant     TEXT,   -- pc / pc_started / time / time_used / price / other / paid
  reason_text       TEXT,
  reason_text_at    TEXT,
  trial_pressed_at  TEXT,   -- 「もう1週間、無料で試す」を最初に押した
  trial_granted_at  TEXT    -- 無料が付いた
);
