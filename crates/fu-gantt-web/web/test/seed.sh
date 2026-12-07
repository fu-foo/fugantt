#!/bin/sh
# Rebuilds a known project so the grid test starts from the same state every
# run. Task ids and sort keys are fixed on purpose.
#
#   ./seed.sh <database> <owner email>

set -e

DB="${1:?usage: seed.sh <database> <owner email>}"
EMAIL="${2:?usage: seed.sh <database> <owner email>}"

USER_ID=$(sqlite3 "$DB" "SELECT id FROM users WHERE email = '$EMAIL'")

if [ -z "$USER_ID" ]; then
  echo "seed: no account for $EMAIL" >&2
  exit 1
fi

sqlite3 "$DB" <<SQL
-- The sqlite3 CLI leaves foreign keys off, so cascades do not fire here. That
-- is relied on for test-project: it is deleted and made again under the same
-- id, and its settings, fields and statuses carry over to the new one. What the
-- throwaway projects leave behind is cleared at the end of this script.
DELETE FROM tasks WHERE project_id = 'test-project';
DELETE FROM project_members WHERE project_id = 'test-project';
DELETE FROM projects WHERE id = 'test-project';

-- 会社の暦は全体に一つあり、プロジェクトを作り直しても残る。休みが1日あるだけで
-- 日数が変わり、日数で重みを付けている集計まで変わるので、種を蒔き直すときは
-- ここも空にする。前の実行が途中で落ちた日にだけ落ちるテスト、の正体だった。
-- 走らせるたびに増えていく使い捨てのプロジェクト。名前で作った ID なので、
-- 名前で片付けられる。
DELETE FROM project_members WHERE project_id IN
  (SELECT id FROM projects WHERE name LIKE 'テスト計画 %' OR name LIKE '全体テスト %' OR name LIKE '既定テスト %' OR name LIKE '空行テスト %' OR name LIKE '連打テスト %' OR name LIKE '横断甲 %' OR name LIKE '横断乙 %' OR name LIKE '横断テスト %');
DELETE FROM project_statuses WHERE project_id IN
  (SELECT id FROM projects WHERE name LIKE 'テスト計画 %' OR name LIKE '全体テスト %' OR name LIKE '既定テスト %' OR name LIKE '空行テスト %' OR name LIKE '連打テスト %' OR name LIKE '横断甲 %' OR name LIKE '横断乙 %' OR name LIKE '横断テスト %');
DELETE FROM projects WHERE name LIKE 'テスト計画 %' OR name LIKE '全体テスト %' OR name LIKE '既定テスト %' OR name LIKE '空行テスト %' OR name LIKE '連打テスト %' OR name LIKE '横断甲 %' OR name LIKE '横断乙 %' OR name LIKE '横断テスト %' OR name LIKE '負荷テスト %';

DELETE FROM leaves;
DELETE FROM app_holidays;
DELETE FROM project_holidays WHERE project_id = 'test-project';

INSERT INTO projects (id, name, owner_id, revision, created_at, updated_at)
  VALUES ('test-project', 'リリース計画', '$USER_ID', 0, strftime('%s','now'), strftime('%s','now'));

INSERT INTO project_members (project_id, user_id, role)
  VALUES ('test-project', '$USER_ID', 'owner');

-- 要件定義 finished four days past its plan, and 設計 is sitting in a wait, so
-- the plan/actual bars and the delay breakdown have something to show.
-- 待ちは1本の文字列（1行が「開始/終了: 理由」）。昔はここに wait_reason・wait_target・
-- wait_start・wait_until の4列があり、種もそこに書いていた——が、その4列はとうに
-- 読まれておらず、この計画に待ちは実は1つも無かった。掃除で数字を動かさないよう、
-- 無いまま揃える。待ちが要るテストは自分で入れている（ステータスの「待ち」は別の話）。
INSERT INTO tasks (id, project_id, parent_id, sort_key, name, start_date, end_date,
                   actual_start, actual_end, status, waits,
                   progress, assignee, updated_at) VALUES
  ('t-req',  'test-project', NULL,    'n', '要件定義',        '2026-08-03', '2026-08-14',
   '2026-08-03', '2026-08-18', '完了',   '',                                    100, '山田', strftime('%s','now')),
  ('t-dev',  'test-project', NULL,    'o', '開発',            NULL,         NULL,
   NULL,         NULL,         '未着手', '',                                      0, '',     strftime('%s','now')),
  ('t-des',  'test-project', 't-dev', 'n', '設計',            '2026-08-10', '2026-08-28',
   '2026-08-12', NULL,         '待ち',   '',                                     60, '佐藤', strftime('%s','now')),
  ('t-imp',  'test-project', 't-dev', 'o', '実装',            '2026-08-24', '2026-09-25',
   NULL,         NULL,         '未着手', '',                                     10, '佐藤', strftime('%s','now')),
  ('t-test', 'test-project', NULL,    'p', 'テスト',          '2026-09-21', '2026-10-09',
   NULL,         NULL,         '未着手', '',                                      0, '山田', strftime('%s','now')),
  ('t-doc',  'test-project', NULL,    'q', 'ドキュメント整備', '2026-08-01', '2026-08-20',
   NULL,         NULL,         '進行中', '',                                      5, '',     strftime('%s','now')),
  ('t-rev',  'test-project', NULL,    'r', 'レビュー',        '2026-07-27', '2026-08-06',
   '2026-07-27', NULL,         '待ち',   '',                                     40, '山田', strftime('%s','now'));

-- 予定進捗. Nothing is behind unless the plan itself said what it wanted by
-- when, so the fixture has to say it: one promise kept, one missed, one still
-- to come, and rows that promised nothing at all.
--
-- 日付は今日から数える。ここだけは固定の暦にできない——「まだ来ていない約束」は
-- カレンダーが進めば来てしまい、走らせた日によってテストが落ちる。
UPDATE tasks SET targets = date('now','-10 day') || '/100' WHERE id = 't-req';
UPDATE tasks SET targets = date('now','-12 day') || '/50' || char(10)
                        || date('now','+30 day') || '/90' WHERE id = 't-des';
UPDATE tasks SET targets = date('now','-19 day') || '/50' WHERE id = 't-doc';
SQL

# Rows the throwaway projects above left behind, now that nothing points at
# them. A database holding them is one /admin/restore rightly refuses as
# inconsistent, which read as "restoring a backup is broken". Repeated, since
# clearing a task can leave its own values pointing at nothing.
for _ in 1 2 3 4 5; do
  ORPHANS=$(sqlite3 "$DB" "PRAGMA foreign_key_check" |
    awk -F'|' '$2 != "" { printf "DELETE FROM \"%s\" WHERE rowid = %s;\n", $1, $2 }')
  [ -z "$ORPHANS" ] && break
  printf '%s\n' "$ORPHANS" | sqlite3 "$DB"
done
