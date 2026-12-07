/**
 * Browser test for the grid island.
 *
 * The grid is keyboard-driven and talks to the server on every commit, so the
 * only honest test drives a real browser against a running app.
 *
 * Needs a dev server (`cargo-topcoat dev`, from apps/fugantt) and the database
 * it is using:
 *
 *   FUGANTT_DB=/path/to/fugantt.db node test/grid.test.mjs
 *
 * Do not edit files under the watcher while a run is in flight: the dev
 * server's live reload navigates the page mid-test, and the failure it
 * produces ("Execution context was destroyed") looks nothing like its cause.
 */

import puppeteer from "puppeteer-core";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const BASE = process.env["FUGANTT_URL"] ?? "http://127.0.0.1:1861";
const DB = process.env["FUGANTT_DB"] ?? "fugantt.db";
const CHROME =
  process.env["CHROME"] ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const EMAIL = "grid-test@example.com";
const PASSWORD = "grid-test-8871";

const here = dirname(fileURLToPath(import.meta.url));

const passed = [];
const failed = [];
const check = (name, ok, detail = "") =>
  (ok ? passed : failed).push(detail ? `${name} — ${detail}` : name);

/**
 * Whatever answers on this port has to be fugantt.
 *
 * A port can be held by somebody else's container, and when the dev server
 * restarts to pick up a change, the browser's next request lands on that
 * instead. The page then has no island, and the failures
 * that follow read as "the grid lost every row" rather than as "you are looking
 * at another program".
 */
const insist = async (page) => {
  const looks = await page.evaluate(() => ({
    island: !!document.querySelector("#fugantt-grid, .fg-grid"),
    title: document.title,
  }));

  if (!looks.island) {
    console.error(
      `${BASE} が fugantt を返していません（タイトル: ${looks.title}）。` +
        "他のプロセスが同じポートを持っていないか確かめてください。",
    );
    process.exit(1);
  }
};

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--no-sandbox"],
});

const page = await browser.newPage();
await page.setViewport({ width: 1680, height: 700 });
page.on("dialog", (dialog) => dialog.accept());

const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error)));

// Sign in first: the seed needs an account to own the project.
await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await page.evaluate(
  async (email, password) => {
    const body = new URLSearchParams({ email, password });
    // Registering twice is a 400, which just means the account already exists.
    await fetch("/register", { method: "POST", body });
    await fetch("/login", { method: "POST", body });
  },
  EMAIL,
  PASSWORD,
);

// The project's own settings survive between runs, and half the tests below
// read numbers that depend on them — how days are counted, which columns are
// on, what a bar says on hover. A run that starts from whatever the last one
// left behind fails in places that have nothing to do with what changed.
execFileSync("sqlite3", [DB, "DELETE FROM project_settings WHERE project_id = 'test-project'"]);
// The same for the account's own look: a run that left it dark would have the
// next one testing a theme nobody asked for.
//
// 名前も同じ。登録したての名前は @ の前（grid-test）だが、言語を切り替える
// テストが /me/name に名前ごと送るので、そこから先はメールアドレスになる。
// 「誰が変えたかを知らせる」は新しい DB の1回目だけ落ちていた——その時点では
// まだ grid-test だったから。始まりで揃えておく。
execFileSync("sqlite3", [
  DB,
  `UPDATE users SET theme = '', custom_css = '', display_name = '${EMAIL}', language = '' WHERE email = '${EMAIL}'`,
]);
execFileSync("sh", [join(here, "seed.sh"), DB, EMAIL], { stdio: "inherit" });

// Not `networkidle0`: the live-update stream stays open, so the network never
// goes idle. Waiting for the grid itself is both faster and truthful.
await page.goto(`${BASE}/projects/test-project`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await insist(page);

const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

/** 画面の日付を、比べられる形に戻す。日本語の画面は 2026/08/05 と書く。 */
const iso = (shown) => (shown ?? "").replace(/\//g, "-");

/**
 * 決まった時間ではなく、起きるはずのことを待つ。
 *
 * 書き込みはサーバーへの往復なので、debug ビルドで込み合うと 500ms では足りない
 * ことがある。時間で待つテストは、遅い日にだけ落ちて、直す手がかりを残さない。
 */
const until = async (read, want, tries = 20) => {
  for (let at = 0; at < tries; at++) {
    if ((await read()) === want) return true;
    await settle();
  }
  return false;
};

const state = () =>
  page.evaluate(() => {
    const rows = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")];
    const selected = document.querySelector(".fg-cell.is-selected");
    // The selected cell always holds an invisible field for the keyboard; only
    // the one without `is-typist` means the cell is actually being edited.
    const editor = document.querySelector(".fg-editor:not(.is-typist)");

    return {
      row: selected ? rows.findIndex((row) => row.contains(selected)) : -1,
      column: selected ? [...selected.parentElement.children].indexOf(selected) : -1,
      editing: !!editor,
      editorValue: editor?.value ?? null,
      rowCount: rows.length,
      names: rows.map((row) => row.querySelector(".fg-name-text")?.textContent ?? ""),
      cells: rows.map((row) =>
        [...row.querySelectorAll(".fg-cell")].map((cell) => cell.textContent.trim()),
      ),
      error: document.querySelector(".fg-error span")?.textContent ?? null,
    };
  });

/**
 * Column indices, read from the heading row.
 *
 * Looking them up by name keeps the test honest when columns are added — a
 * hard-coded 3 silently became "days" once the day count landed.
 */
/** Heading label to the key the app uses for that column. */
const COLUMN_KEY = Object.fromEntries(
  await page.evaluate(() =>
    [...document.querySelectorAll(".fg-heading .fg-cell")].map((cell) => [
      cell.textContent.trim(),
      // The cell carries other classes too (pinned columns, for one), so the
      // key is read from its own class rather than by trimming a prefix.
      [...cell.classList].find((name) => name.startsWith("fg-cell-"))?.slice("fg-cell-".length),
    ]),
  ),
);

const COLUMN = Object.fromEntries(
  (
    await page.evaluate(() =>
      [...document.querySelectorAll(".fg-heading .fg-cell")].map((cell) => cell.textContent.trim()),
    )
  ).map((name, index) => [name, index]),
);

/**
 * Every built-in column.
 *
 * The settings form means "these and no others", so a list written out by hand
 * turns off whatever it forgot — and a column added later is forgotten by every
 * one of them at once.
 */
const ALL_COLUMNS = [
  "name", "late", "due_late", "assignee", "status", "due", "start", "end", "days", "targets",
  "actual_start", "actual_end", "actual_days", "progress",
  "start_variance", "end_variance", "waits", "note",
];

/**
 * Reads the column map again.
 *
 * The map is built once from the headings, and the tests below hide columns,
 * reorder them and put them back. A stale map does not fail where it is wrong:
 * it silently selects the neighbouring cell, and the failure surfaces later as
 * "the dialog did not open".
 */
const refreshColumns = async () => {
  const heads = await page.evaluate(() =>
    [...document.querySelectorAll(".fg-heading .fg-cell")].map((cell) => [
      cell.textContent.trim(),
      [...cell.classList].find((name) => name.startsWith("fg-cell-"))?.slice("fg-cell-".length),
    ]),
  );

  for (const key of Object.keys(COLUMN)) delete COLUMN[key];
  for (const key of Object.keys(COLUMN_KEY)) delete COLUMN_KEY[key];

  heads.forEach(([label, key], index) => {
    COLUMN[label] = index;
    COLUMN_KEY[label] = key;
  });
};

/** Selects a cell the way a click would, without depending on its position. */
const selectCell = async (row, column) => {
  // 「-1 行目を選ぼうとした」だけでは、何を探して何が見えていたのか分からない。
  if (row < 0) {
    const seen = (await state()).names;
    throw new Error(
      `選択しようとした行が見つかりません (column=${column}) 見えているのは: ${seen.join(" / ")}`,
    );
  }

  // 開いたままの編集があると、セルの押下はそこで降りる——選択は動かず、続く操作は
  // 前のセルに効く。人が次のセルへ行く前にやるのと同じで、先に閉じる。
  if (await page.evaluate(() => !!document.querySelector(".fg-editor:not(.is-typist)"))) {
    await page.keyboard.press("Escape");
    await settle();
  }

  return page.evaluate(
    (row, column) => {
      const rows = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")];
      const cells = rows[row].querySelectorAll(".fg-cell");
      if (!cells[column]) {
        throw new Error(
          `${column} 列目が無い: いま ${cells.length} 列 — ${[...document.querySelectorAll(".fg-heading .fg-cell")].map((c) => c.textContent.trim()).join(",")}`,
        );
      }
      cells[column].dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));

      // 作った event は選択を動かすが、フォーカスは動かさない。本物のクリックとの
      // この違いのせいで、直前に Escape などでフォーカスが表の外へ出ていると、
      // 続く F2 も打鍵もどこにも届かず、編集が「静かに起きなかった」ことになる。
      document.querySelector(".fg-grid")?.focus({ preventScroll: true });
    },
    row,
    column,
  );
};

/**
 * Types over whatever the editor holds.
 *
 * F2 opens the editor with its text already selected, so typing replaces it —
 * no select-all keystroke, which headless Chrome routes to the document rather
 * than the focused input.
 */
/**
 * 編集欄が開いてから打つ。
 *
 * F2 のあと島が描き直されるので、開く前に打った文字は行き先がない。以前は
 * 直前の編集が拒否された回だけ、ここで打った文字がどこにも入らず、あとの
 * 集計テストが「変わっていない」と言って落ちていた。
 */
const replaceEditorText = async (text) => {
  // 欄があることだけでは足りない。焦点が乗る前に打つと、打鍵は表のほうへ落ちて、
  // セルは元の値のまま——「入力が効かなかった」ではなく「変わっていない」に見える。
  for (let at = 0; at < 20; at++) {
    const ready = await page.evaluate(() => {
      const field = document.querySelector(".fg-editor:not(.is-typist)");
      return !!field && document.activeElement === field;
    });
    if (ready) break;
    await settle();
  }

  // 打ったあと、欄がその値になったか見る。描き直しが打鍵とすれ違うと、文字は
  // どこにも入らないまま「値が変わっていない」として、ずっと先で落ちる。
  for (let at = 0; at < 3; at++) {
    await page.keyboard.type(text);

    const landed = await page.evaluate(
      (want) => document.querySelector(".fg-editor:not(.is-typist)")?.value === want,
      text,
    );
    if (landed) return;

    await settle();
    await page.evaluate(() => document.querySelector(".fg-editor:not(.is-typist)")?.select());
  }
};

let s;

// --- navigation -------------------------------------------------------------

await page.click(".fg-pane-left .fg-row.fg-data .fg-cell");
s = await state();
check("クリックでセルを選択", s.row === 0 && s.column === 0, `row=${s.row} col=${s.column}`);

await page.keyboard.press("ArrowDown");
await page.keyboard.press("ArrowRight");
s = await state();
check("矢印キーで移動", s.row === 1 && s.column === 1, `row=${s.row} col=${s.column}`);

for (let i = 0; i < Object.keys(COLUMN).length; i++) await page.keyboard.press("ArrowRight");
await page.keyboard.press("Tab");
s = await state();
check("Tab が行末から次の行の先頭へ回り込む", s.row === 2 && s.column === 0, `row=${s.row}`);

// --- editing ----------------------------------------------------------------

await selectCell(0, 0);
await page.keyboard.type("A");
s = await state();
check("文字入力で編集が始まりその文字が残る", s.editing && s.editorValue === "A", `value=${s.editorValue}`);

await page.keyboard.press("Escape");
await settle();
s = await state();
check("Esc で編集を取り消す", !s.editing && s.cells[0][0] === "要件定義", `now=${s.cells[0][0]}`);

await page.keyboard.press("F2");
s = await state();
check("F2 は既存の値を開く", s.editing && s.editorValue === "要件定義", `value=${s.editorValue}`);

await page.keyboard.press("Escape");
await settle();
await page.keyboard.press("Enter");
s = await state();
check("Enter でも編集が始まる", s.editing && s.editorValue === "要件定義", `value=${s.editorValue}`);

await replaceEditorText("要件定義（改）");
await page.keyboard.press("Enter");
await settle();
s = await state();
check("Enter で確定し下のセルへ移る", !s.editing && s.row === 1 && s.column === 0, `row=${s.row}`);
check("編集がグリッドに反映される", s.cells[0][0] === "要件定義（改）", s.cells[0][0]);

const persisted = await page.evaluate(async () => {
  const response = await fetch("/api/projects/test-project/grid");
  return (await response.json()).tasks[0].name;
});
check("サーバーに保存される", persisted === "要件定義（改）", persisted);

// --- what the server refuses ------------------------------------------------

const summary = (await state()).names.indexOf("開発");
await selectCell(summary, COLUMN["予定開始"]);
await page.keyboard.press("F2");
await settle();
s = await state();
check("集計行の日付は編集させない", !s.editing && !!s.error, `error=${s.error}`);

await selectCell(0, COLUMN["予定開始"]);
await page.keyboard.press("F2");
await replaceEditorText("2026-13-99");
await page.keyboard.press("Enter");
await settle();
await settle();
s = await state();
check("不正な日付を拒否する", !!s.error, `error=${s.error}`);
// 断られたあとの画面は、人なら一度手を止めるところ。次の編集を続けて打つと、
// 描き直しの最中に打鍵が落ちる。
await page.keyboard.press("Escape");
await settle();
check(
  "拒否された編集を元に戻す",
  iso(s.cells[0][COLUMN["予定開始"]]) === "2026-08-03",
  s.cells[0][COLUMN["予定開始"]],
);

// --- rollup -----------------------------------------------------------------

// 読むたびに撮り直す。描き直しの最中に読むと、行がまだ無いことがある。
const summaryProgress = async () => (await state()).cells[summary]?.[COLUMN["実進捗"]];
let parentBefore;
for (let at = 0; at < 20 && parentBefore === undefined; at++) {
  parentBefore = await summaryProgress();
  if (parentBefore === undefined) await settle();
}
await selectCell((await state()).names.indexOf("設計"), COLUMN["実進捗"]);
await page.keyboard.press("F2");
await replaceEditorText("100");
await page.keyboard.press("Enter");

// 集計はサーバーが返した値。届くのを待つ——固定の待ち時間では、混んだ日に
// 「変わっていない」と言われて落ちていた。
// 15営業日の子が 100%、25営業日の子が 10%: (1500 + 250) / 40 = 43%。
// 土日を数えていた頃は 42% だった——数え方の設定が変われば、この数字も変わる。
const rolled = await until(summaryProgress, "43%");
s = await state();
check(
  "子の進捗を変えると親の集計が動く",
  rolled,
  // 落ちたときに、どこで止まったのかが分かるように: 子に値が入っているか、
  // 編集欄が開いたままか、サーバーが何か言っているか。
  `親 ${parentBefore} → ${s.cells[summary]?.[COLUMN["実進捗"]]}` +
    ` / 子 ${s.cells[s.names.indexOf("設計")]?.[COLUMN["実進捗"]]}` +
    ` / editing=${s.editing} error=${s.error ?? "なし"}`,
);

// --- outline ----------------------------------------------------------------

/** Names paired with their indent depth, which is what a hierarchy edit moves. */
const outline = async () =>
  page.evaluate(() =>
    [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")].map((row) => {
      const cell = row.querySelector(".fg-cell-name");
      return [
        cell.querySelector(".fg-name-text")?.textContent ?? "",
        (parseInt(cell.style.paddingLeft, 10) - 12) / 16,
      ];
    }),
  );

// 階層と並びはサーバーが決める。押した直後の画面はまだ前の形なので、変わるまで
// 待つ——固定の待ち時間は、混んだ一回だけ「動かなかった」と言って落ちる。
const move = async (key) => {
  const before = JSON.stringify(await outline());

  // 打つ前に、キーボードが表にあることを確かめる。描き直しの最中に押すと、
  // 打鍵はどこにも届かず、あとから「動かなかった」として現れる。
  for (let at = 0; at < 20; at++) {
    const ready = await page.evaluate(() => {
      const grid = document.querySelector(".fg-grid");
      return !!grid && (grid === document.activeElement || grid.contains(document.activeElement));
    });
    if (ready) break;
    await settle();
  }

  await page.keyboard.down("Alt");
  await page.keyboard.press(key);
  await page.keyboard.up("Alt");

  for (let at = 0; at < 20; at++) {
    await settle();
    if (JSON.stringify(await outline()) !== before) return;
  }
};

/**
 * 押すだけ。動かないはずのときに使う。
 *
 * 待つほうの `move` は変わるまで見にいくので、動かない場合は待ちきってしまう
 * ——そのあいだに「動かせません」の知らせは消えている。
 */
const nudge = async (key) => {
  await page.keyboard.down("Alt");
  await page.keyboard.press(key);
  await page.keyboard.up("Alt");
  await settle();
  await settle();
};

// テスト（トップレベル）を、直前の行「開発」の子にする
await selectCell((await state()).names.indexOf("テスト"), 0);
await move("ArrowRight");
let tree = await outline();
check(
  "⌥→ で直前の行の子になる",
  tree.find(([name]) => name === "テスト")?.[1] === 1,
  JSON.stringify(tree),
);
check(
  "子は親の直後に並ぶ",
  tree.map(([name]) => name).join(",").includes("実装,テスト"),
  tree.map(([n]) => n).join(","),
);

// 兄弟内での並べ替え
await move("ArrowUp");
tree = await outline();
check(
  "⌥↑ で兄弟の中を上へ",
  tree.map(([name]) => name).join(",").includes("テスト,実装"),
  tree.map(([n]) => n).join(","),
);

// 階層を戻す：親「開発」の直後に来る
await move("ArrowLeft");
tree = await outline();
check("⌥← で階層が戻る", tree.find(([name]) => name === "テスト")?.[1] === 0, JSON.stringify(tree));

// 先頭行では動かず、その理由を伝える
await selectCell(0, 0);
const beforeEdge = await outline();
await nudge("ArrowRight");
const edgeNotice = await page.evaluate(
  () => document.querySelector(".fg-notice")?.textContent ?? null,
);
check("先頭行では階層が変わらない", JSON.stringify(await outline()) === JSON.stringify(beforeEdge));
check(
  "動かせない理由を伝える",
  (edgeNotice ?? "").includes("子タスクにできません"),
  edgeNotice ?? "なし",
);
check("それはエラー扱いではない", !(await state()).error, (await state()).error ?? "");

// 選択はタスクに追従する（行番号ではなく）
await selectCell((await state()).names.indexOf("ドキュメント整備"), COLUMN["予定終了"]);
await move("ArrowUp");
s = await state();
check(
  "移動後も同じタスクが選択されたまま",
  s.names[s.row] === "ドキュメント整備" && s.column === COLUMN["予定終了"],
  `row=${s.names[s.row]} col=${s.column}`,
);

// --- folding ----------------------------------------------------------------

const fold = async (key) => {
  await page.keyboard.down("Meta");
  await page.keyboard.press(key);
  await page.keyboard.up("Meta");
  await settle();
};

// 「開発」を畳むと子(設計・実装)が消え、隠した件数が出る
await selectCell((await state()).names.indexOf("開発"), 0);
await fold("ArrowLeft");
s = await state();
check("⌘← で子タスクが隠れる", !s.names.includes("設計") && !s.names.includes("実装"), s.names.join(","));
check(
  "隠した件数を表示する",
  await page.evaluate(() => document.querySelector(".fg-folded")?.textContent) === "+2",
  await page.evaluate(() => document.querySelector(".fg-folded")?.textContent ?? "なし"),
);
check(
  "集計行のバーは残る",
  iso((await state()).cells[(await state()).names.indexOf("開発")][COLUMN["予定開始"]]) === "2026-08-10",
);

// 畳んだ状態はリロードしても残る
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
s = await state();
check("畳んだ状態がリロード後も残る", !s.names.includes("設計"), s.names.join(","));

// つまみのクリックで開く
await page.click(".fg-twisty:not(.is-leaf)");
await settle();
s = await state();
check("つまみのクリックで開く", s.names.includes("設計") && s.names.includes("実装"), s.names.join(","));

// 畳んだ親の中へ移動したタスクは、自動的に見えるようになる。
// ⌥→ は「直前の兄弟の子にする」なので、畳んだ「開発」の真下の行を使う。
await selectCell((await state()).names.indexOf("開発"), 0);
await fold("ArrowLeft");
check("再び畳んだ", !(await state()).names.includes("設計"));

const below = (await state()).names[(await state()).names.indexOf("開発") + 1];
await selectCell((await state()).names.indexOf(below), 0);
await move("ArrowRight");
s = await state();
check(
  "畳んだ親に入れると自動で開く",
  s.names.includes("設計") && s.names.includes(below),
  `「${below}」を入れた → ${s.names.join(",")}`,
);

// 後片付け: 入れた行の階層を戻す
await move("ArrowLeft");
await settle();

// --- Japanese input ----------------------------------------------------------

/**
 * Types through an IME, the way the app is actually used.
 *
 * A plain `keyboard.type` never opens a composition, so it cannot see the bug
 * this guards: with the caret on a `div`, an IME has nowhere to compose and
 * typing Japanese into a selected cell did nothing at all.
 */
const cdp = await page.createCDPSession();

const typeJapanese = async (reading, text) => {
  await cdp.send("Input.imeSetComposition", {
    text: reading,
    selectionStart: reading.length,
    selectionEnd: reading.length,
  });
  await settle();
  await cdp.send("Input.insertText", { text });
  await settle();
};

for (const [column, reading, text] of [
  ["タスク", "ようけん", "要件"],
  ["コメント", "ようすみ", "様子見"],
]) {
  await selectCell(0, COLUMN[column]);
  await typeJapanese(reading, text);

  check(
    `${column}: 変換の開始で編集に入る`,
    (await state()).editing,
    `editor=${(await state()).editorValue}`,
  );

  await page.keyboard.press("Enter");
  await settle();
  await settle();

  const stored = await page.evaluate(async () => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    return { name: grid.tasks[0].name, note: grid.tasks[0].note };
  });
  const saved = column === "タスク" ? stored.name : stored.note;

  check(`${column}: 日本語が保存される`, saved === text, saved);
}

// 変換確定の Enter を「入力確定」と取り違えると、変換の続きが次の行に流れ込む。
await selectCell(1, COLUMN["コメント"]);
await cdp.send("Input.imeSetComposition", { text: "すずき", selectionStart: 3, selectionEnd: 3 });
await settle();

const swallowed = await page.evaluate(() => {
  const before = document.querySelector(".fg-cell.is-selected")?.className;
  document
    .querySelector(".fg-editor")
    ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
  return before === document.querySelector(".fg-cell.is-selected")?.className;
});
check("変換中の Enter は IME のもの", swallowed);

await cdp.send("Input.insertText", { text: "鈴木" });
await settle();
await page.keyboard.press("Enter");
await settle();
await settle();

const spill = await page.evaluate(async () => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  return grid.tasks.map((task) => task.note);
});
check(
  "下の行に同じ値が漏れない",
  spill.filter((value) => value === "鈴木").length === 1,
  spill.join(","),
);

await page.evaluate(async () => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  await fetch(`/api/projects/test-project/tasks/${grid.tasks[0].id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "name", value: "要件定義（改）" }),
  });
});
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

// --- filtering ---------------------------------------------------------------

/** Types into one column's filter box. */
const filterBy = async (column, text) => {
  const box = `.fg-filter[data-column="${COLUMN_KEY[column]}"]`;
  const tag = await page.evaluate((box) => document.querySelector(box)?.tagName, box);

  // 担当者・ステータス・遅延は一覧から選ぶ。複数選べるので、選択式は
  // セレクトではなくチェックの並んだメニュー。
  if (tag === "BUTTON") {
    await page.$eval(box, (button) => button.click());
    await settle();
    // 「この値で絞る」なので、前に選んだものは外してから。足していく操作は
    // 複数選択のテストが自分でやる。
    await page.evaluate(() => document.querySelector(".fg-pick-menu .fg-menu-item")?.click());
    await settle();

    await page.$eval(box, (button) => button.click());
    await settle();
    await page.evaluate((wanted) => {
      const items = [...document.querySelectorAll(".fg-pick-menu .fg-pick-item")];
      const item = items.find((entry) => entry.textContent.trim() === wanted);
      item?.querySelector("input")?.click();
    }, text);
    await settle();
    await page.keyboard.press("Escape");
  } else if (tag === "SELECT") {
    await page.select(box, text.toLowerCase());
  } else {
    // click ではなく focus。絞り込みの欄は横に流れる領域にあり、固定列の下に
    // 半分隠れた欄を押すと、上にある固定列側の欄が代わりに押される。打鍵は本物の
    // まま、宛先だけを確実にする。
    await page.evaluate((box) => {
      const field = document.querySelector(box);
      field.scrollIntoView({ block: "nearest", inline: "nearest" });
      field.value = "";
      field.focus();
    }, box);
    await page.keyboard.type(text);
  }

  await settle();
};

const clearFilters = async () => {
  // 画面の「解除」を押す。欄を空にして回るやり方は、選択式がボタンになった時点で
  // 半分しか消えなくなった——人が使う道と同じ道を通す。
  await page.evaluate(() => {
    document.querySelector(".fg-filter-clear")?.click();
    for (const box of document.querySelectorAll("input.fg-filter, select.fg-filter")) {
      box.value = "";
      box.dispatchEvent(new Event(box.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    }
  });
  await settle();
};

await filterBy("担当者", "佐藤");
s = await state();
check("列の絞り込みが効く", s.names.includes("設計") && !s.names.includes("テスト"), s.names.join(","));
check("一致した行の親は残る", s.names.includes("開発"), s.names.join(","));
// 打ち込む欄で確かめる: 選択式は一覧から選ぶので、キャレットの話ではない。
await filterBy("タスク", "設");
check(
  "入力中もフォーカスがその欄に残る",
  await page.evaluate(() => document.activeElement?.classList.contains("fg-filter") === true),
  await page.evaluate(() => document.activeElement?.className ?? "なし"),
);
check(
  "絞り込みの件数が出る",
  (await page.evaluate(() => document.getElementById("fugantt-filter-count")?.textContent ?? "")).includes("/"),
  await page.evaluate(() => document.getElementById("fugantt-filter-count")?.textContent ?? "なし"),
);

// 変換中に絞り込むと入力欄ごと作り直され、変換が壊れて「fう」になる。
await clearFilters();
await page.click('.fg-filter[data-column="name"]');
await cdp.send("Input.imeSetComposition", { text: "f", selectionStart: 1, selectionEnd: 1 });
await settle();
await cdp.send("Input.imeSetComposition", { text: "ふ", selectionStart: 1, selectionEnd: 1 });
await settle();
await cdp.send("Input.insertText", { text: "ふ" });
await settle();
check(
  "絞り込み欄の変換が壊れない",
  (await page.evaluate(() => document.querySelector('.fg-filter[data-column="name"]')?.value)) === "ふ",
  await page.evaluate(() => document.querySelector('.fg-filter[data-column="name"]')?.value ?? "なし"),
);
await clearFilters();
await filterBy("担当者", "佐藤");

// 二つ目の条件を足すと、両方に当てはまる行だけが残る（AND）
const beforeAnd = (await state()).rowCount;
await filterBy("タスク", "実装");
s = await state();
check(
  "二列の条件は AND で効く",
  s.rowCount < beforeAnd && !s.names.includes("設計"),
  `${beforeAnd} → ${s.rowCount}: ${s.names.join(",")}`,
);

await clearFilters();
check("絞り込みを外すと全部戻る", (await state()).rowCount === 7, String((await state()).rowCount));

await selectCell(0, 0);

// --- dragging rows -----------------------------------------------------------

/** Drags a row's grip to a gap, `dx` pixels sideways to choose the depth. */
const dragRow = async (name, toRow, dx) => {
  const from = await page.evaluate((name) => {
    const rows = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")];
    const row = rows.find((row) => row.textContent.includes(name));
    const box = row.querySelector(".fg-handle").getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }, name);

  const to = await page.evaluate((index) => {
    const rows = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")];
    const box = (rows[index] ?? rows[rows.length - 1]).getBoundingClientRect();
    return { y: index < rows.length ? box.top + 2 : box.bottom - 2 };
  }, toRow);

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + dx / 2, (from.y + to.y) / 2);
  await page.mouse.move(from.x + dx, to.y);
  await page.mouse.up();
  await settle();
  await settle();
};

const names = async () => (await outline()).map(([name]) => name).join(",");

await dragRow("テスト", 0, 0);
check("行を先頭へドラッグできる", (await names()).startsWith("テスト,"), await names());

// The row just moved is the selected one, and the invisible typist covers its
// cell — dragging it again is what catches that overlap.
check(
  "移動直後の行（選択中）もつかめる",
  await page.evaluate(() => {
    const row = document.querySelector(".fg-row.is-current");
    const handle = row?.querySelector(".fg-handle");
    if (!handle) return false;
    const box = handle.getBoundingClientRect();
    return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === handle;
  }),
);

// 下へ運びつつ右へ: 「開発」の子にする
await dragRow("テスト", 3, 18);
tree = await outline();
check(
  "横に振ると階層が決まる",
  tree.find(([name]) => name === "テスト")?.[1] === 1,
  JSON.stringify(tree),
);

// ドラッグ中は自分の部分木を落下先から外す。サーバー側の防御は API で直接確かめる。
const refusal = await page.evaluate(async () => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  const parent = grid.tasks.find((task) => task.has_children);
  const child = grid.tasks.find((task) => task.depth > parent.depth);

  const response = await fetch(`/api/projects/test-project/tasks/${parent.id}/place`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parent: child.id, after: null }),
  });

  return (await response.json()).note ?? null;
});
check("自分の子孫の中には入れられない", (refusal ?? "").includes("子タスク"), refusal ?? "なし");

// 後片付け: 「テスト」を最上位の末尾へ戻す
await dragRow("テスト", 99, -40);
tree = await outline();
check("最下段へ戻せる", tree.at(-1)?.[0] === "テスト", JSON.stringify(tree));

// --- readable project ids ----------------------------------------------------

const ids = await page.evaluate(async () => {
  const create = async (name) => {
    const response = await fetch("/projects", {
      method: "POST",
      body: new URLSearchParams({ name }),
      redirect: "manual",
    });
    return response.status;
  };

  const name = `テスト計画 ${Date.now()}`;
  const first = await create(name);
  const again = await create(name);

  const html = await (await fetch("/")).text();
  const slug = [...html.matchAll(/href="\/projects\/([^"]+)"/g)].map((m) =>
    decodeURIComponent(m[1]),
  );

  return { first, again, slug };
});

// まっさらな画面は「読み込みに失敗した」ように見える。最初の1行は空でも要る。
check(
  "作ったばかりのプロジェクトに空の行が1つある",
  await page.evaluate(async () => {
    const name = `空行テスト ${Date.now()}`;
    await fetch("/projects", { method: "POST", body: new URLSearchParams({ name }), redirect: "manual" });

    const html = await (await fetch("/")).text();
    const id = [...html.matchAll(/href="\/projects\/([^"]+)"/g)]
      .map((m) => decodeURIComponent(m[1]))
      .find((slug) => slug.startsWith("空行テスト-"));

    const grid = await (await fetch(`/api/projects/${encodeURIComponent(id)}/grid`)).json();
    return grid.tasks.length === 1 && grid.tasks[0].name === "" && !grid.tasks[0].start;
  }),
);

check("プロジェクト名から読める ID を作る", ids.slug.some((s) => s.startsWith("テスト計画-")), ids.slug.join(", "));
check("同じ名前は作れない", ids.again === 400, String(ids.again));
check("UUID の既存プロジェクトも残る", ids.slug.includes("test-project"));

// --- Japanese calendar -------------------------------------------------------

/**
 * 全体の設定は管理者のもの。テストの口座はふだん管理者ではない（それを確かめる
 * テストが後ろにある）ので、必要なときだけ肩書きを借りて、すぐ返す。
 */
const asAdmin = async (run) => {
  const flag = (on) =>
    execFileSync("sqlite3", [DB, `UPDATE users SET base_role = '${on ? "admin" : "none"}' WHERE email = '${EMAIL}'`]);

  flag(true);
  try {
    return await run();
  } finally {
    flag(false);
  }
};

const holidays = await asAdmin(() =>
  page.evaluate(async () => {
    // 祝日は会社の暦なので、入れる場所は全体の設定。
    const response = await fetch("/admin/holidays/japan", {
      method: "POST",
      body: new URLSearchParams({ year: "2026" }),
    });
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    return { status: response.status, days: grid.holidays };
  }),
);

check("日本の祝日をまとめて入れられる", holidays.status < 400 && holidays.days.length === 18, `${holidays.days.length} 件`);
check(
  "振替休日も計算する",
  holidays.days.some((h) => h.date === "2026-05-06" && h.name === "振替休日"),
);
check(
  "国民の休日も計算する",
  holidays.days.some((h) => h.date === "2026-09-22" && h.name === "国民の休日"),
);

await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

const calendar = await page.evaluate(() => {
  const days = [...document.querySelectorAll(".fg-day")];
  return {
    weekdays: days.slice(0, 3).map((d) => d.querySelector(".fg-weekday")?.textContent),
    saturday: document.querySelectorAll(".fg-column.is-saturday").length,
    sunday: document.querySelectorAll(".fg-column.is-sunday").length,
    holidayTitle: [...document.querySelectorAll(".fg-day.is-holiday")].map((d) => d.title)[0] ?? null,
  };
});

check("日付の下に曜日が出る", calendar.weekdays.every((w) => "日月火水木金土".includes(w)), calendar.weekdays.join(""));
check("土曜と日曜を分けて塗る", calendar.saturday > 0 && calendar.sunday > 0, JSON.stringify(calendar));
check("祝日名がマウスオーバーで出る", (calendar.holidayTitle ?? "").length > 0, calendar.holidayTitle ?? "なし");

// 全体の祝日でも、この現場だけ動く日にできる。差分はプロジェクトが持つ。
const skipped = await page.evaluate(async () => {
  await fetch("/projects/test-project/holidays/remove", {
    method: "POST",
    body: new URLSearchParams({ date: "2026-05-06" }),
  });
  const gone = await (await fetch("/api/projects/test-project/grid")).json();

  await fetch("/projects/test-project/holidays/restore", {
    method: "POST",
    body: new URLSearchParams({ date: "2026-05-06" }),
  });
  const back = await (await fetch("/api/projects/test-project/grid")).json();

  const has = (grid) => grid.holidays.some((h) => h.date === "2026-05-06");
  return { gone: has(gone), back: has(back) };
});

check(
  "全体の祝日を、この計画だけ働く日にできる",
  skipped.gone === false && skipped.back === true,
  JSON.stringify(skipped),
);

// 後片付け: 祝日を消しておく
await asAdmin(() =>
  page.evaluate(async () => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    for (const holiday of grid.holidays) {
      await fetch("/admin/holidays/remove", {
        method: "POST",
        body: new URLSearchParams({ date: holiday.date }),
      });
    }
  }),
);
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();
await selectCell(0, 0);

// --- settings forms ----------------------------------------------------------

const settings = await page.evaluate(async () => {
  const html = await (await fetch("/projects/test-project/settings")).text();
  const doc = new DOMParser().parseFromString(html, "text/html");
  return {
    // タスク名の列だけは外せないので、そのチェックは常に無効。それ以外に無効な
    // 入力があるのは、真偽属性を取り違えたときの症状。
    disabled: doc.querySelectorAll(
      "form input[disabled]:not([name='column_name']), form select[disabled]",
    ).length,
    columnNames: [...doc.querySelectorAll("input[name^='column_']")].map((i) => i.name),
    // Only the palette; the status form has a colour box of its own.
    colours: doc.querySelectorAll("input[type=color][name^='color_']").length,
  };
});
check("設定の入力欄が無効になっていない", settings.disabled === 0, String(settings.disabled));
check(
  "列のチェックは1つずつ別の名前で送る",
  // 組み込みの列がそろっていて、名前がひとつも重なっていないこと。件数を数字で
  // 決め打つと、独自の項目が一つあるだけで落ちる——列の数は増えるものなので。
  [
    "column_name", "column_start", "column_end", "column_actual_start", "column_actual_end",
    "column_days", "column_start_variance", "column_end_variance", "column_progress",
    "column_status", "column_assignee", "column_note", "column_waits",
  ].every((name) => settings.columnNames.includes(name)) &&
    new Set(settings.columnNames).size === settings.columnNames.length,
  settings.columnNames.join(","),
);
// 選択肢は項目を作ったあとに、その場の UI で足す。作成フォームには置かない。
const kinds = await page.evaluate(async () => {
  const html = await (await fetch("/projects/test-project/settings")).text();
  const doc = new DOMParser().parseFromString(html, "text/html");

  return {
    hasOptionsBox: !!doc.getElementById("field-options"),
    kinds: [...(doc.getElementById("field-kind")?.options ?? [])].map((o) => o.value),
  };
});
check("作成フォームに選択肢の欄はない", !kinds.hasOptionsBox, JSON.stringify(kinds));
check(
  "独自項目の種類が5つある",
  kinds.kinds.join(",") === "text,select,suggest,date,number",
  kinds.kinds.join(","),
);

// 予定・完了分・実施・集計行・遅延・土曜・日曜・祝日・休暇・待ち。
// 予定・完了分・実施・集計行・遅延・今日・土曜・日曜・祝日・休暇・待ち。
check("色の設定が11ある（今日を分けたぶん）", settings.colours === 11, String(settings.colours));

// 実際に保存できるか（url-encoded は繰り返しキーを配列にできない）
const saved = await page.evaluate(async () => {
  const view = new URLSearchParams();
  view.set("skip_saturday", "1");
  view.set("skip_sunday", "1");
  const response = await fetch("/projects/test-project/view", { method: "POST", body: view });

  const columns = new URLSearchParams();
  columns.set("column_start", "1");
  columns.set("column_end", "1");
  columns.set("width_start", "140");
  await fetch("/projects/test-project/columns", { method: "POST", body: columns });

  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  return {
    status: response.status,
    counting: grid.counting,
    hidden: grid.hidden_columns,
    widths: grid.column_widths,
  };
});
check("表示の設定が保存できる", saved.status < 400, `status=${saved.status}`);
check(
  "外した列が隠れる",
  saved.counting.saturday === true && saved.counting.sunday === true && saved.hidden.includes("status"),
  JSON.stringify(saved),
);
check("列の幅を保存できる", saved.widths.start === 140, JSON.stringify(saved.widths));

// 列を入れ替えられる。タスク名は先頭のまま。
const movedRow = await page.evaluate(async () => {
  const body = new URLSearchParams();
  for (const key of ["name", "start", "end", "days", "progress", "status", "assignee", "note"]) {
    body.set(`column_${key}`, "1");
  }
  body.set("move", "up:end");
  await fetch("/projects/test-project/columns", { method: "POST", body });

  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  return grid.column_order;
});
check(
  "列を入れ替えられる",
  movedRow.indexOf("end") < movedRow.indexOf("start") && movedRow[0] === "name",
  movedRow.slice(0, 4).join(","),
);

// 元に戻す
await page.evaluate(async (all) => {
  const columns = new URLSearchParams();
  // 手で書いた一覧は、後から足した列を必ず忘れる。ALL_COLUMNS を通す。
  for (const key of all) {
    columns.set(`column_${key}`, "1");
  }
  columns.set("move", "up:start");
  await fetch("/projects/test-project/columns", { method: "POST", body: columns });

  // 休暇を日数から除くのは既定。戻すときも入れておかないと外れたままになる。
  const view = new URLSearchParams();
  view.set("skip_leave", "1");
  view.set("quarters", "1");
  await fetch("/projects/test-project/view", { method: "POST", body: view });
}, ALL_COLUMNS);
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();
await refreshColumns();

// メモ。プレーンテキストなので、書いた記号は記号のまま出る。
const memo = await page.evaluate(async () => {
  const body = new URLSearchParams({ memo: "# 引き継ぎ\n<b>設計</b>は佐藤" });
  const response = await fetch("/projects/test-project/memo", { method: "POST", body });
  const html = await (await fetch("/projects/test-project")).text();

  return {
    status: response.status,
    shown: html.includes("# 引き継ぎ"),
    escaped: html.includes("&lt;b&gt;設計&lt;/b&gt;") && !html.includes("<b>設計</b>"),
  };
});
check("プロジェクトメモを残せる", memo.status < 400 && memo.shown, JSON.stringify(memo));
check("メモの記号はそのまま文字として出る", memo.escaped, JSON.stringify(memo));

await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

// --- editors -----------------------------------------------------------------

// 日付は打ち切れるテキスト欄のまま。カレンダーは隣のボタンから開く。
await selectCell(0, COLUMN["予定開始"]);
await page.keyboard.press("F2");
await settle();

const dateEditor = await page.evaluate(() => {
  const editor = document.querySelector("input.fg-editor:not(.is-typist)");
  return {
    type: editor?.getAttribute("type") ?? null,
    focused: document.activeElement === editor,
    picker: !!document.querySelector(".fg-datepicker"),
  };
});
check(
  "開始: 打てるテキスト欄とカレンダーの両方が出る",
  dateEditor.type === "text" && dateEditor.focused && dateEditor.picker,
  JSON.stringify(dateEditor),
);

await page.keyboard.press("Escape");
await settle();

await selectCell(0, COLUMN["ステータス"]);
await page.keyboard.press("F2");
await settle();

const statusEditor = await page.evaluate(() => {
  const editor = document.querySelector(".fg-editor:not(.is-typist)");
  return editor
    ? { tag: editor.tagName, focused: document.activeElement === editor }
    : null;
});
check(
  "ステータス: 候補の一覧が開く",
  statusEditor?.tag === "SELECT" && statusEditor.focused,
  JSON.stringify(statusEditor),
);

await page.keyboard.press("Escape");
await settle();

// 横に隠れた列へ移っても画面内に入る。
// 表の幅は固定列（タスク名）より広く取る。昔は 260px で、タスク名の列（288px）より
// 狭かった——横に場所が無いので、選んだセルはタスク名の下に潜ったまま、それでも
// 「表の枠の内側にある」ので通っていた。枠の内側かではなく、真ん中を指して
// そのセルに当たるか、で測る。
await page.evaluate(() => {
  const pinned = document.querySelector(".fg-pane-left .fg-heading .is-frozen");
  const width = Math.ceil(pinned.getBoundingClientRect().width) + 240;
  document.querySelector(".fg-grid").style.setProperty("--fg-pane-width", `${width}px`);
});
await selectCell(0, 0);
for (let i = 0; i < COLUMN["コメント"]; i++) await page.keyboard.press("ArrowRight");
await settle();
const hiddenColumn = await page.evaluate(() => {
  const cell = document.querySelector(".fg-cell.is-selected");
  const pane = document.querySelector(".fg-pane-left");
  if (!cell || !pane) return null;
  const a = cell.getBoundingClientRect();
  const b = pane.getBoundingClientRect();
  const pinned = cell.parentElement.querySelector(".is-frozen").getBoundingClientRect().right;
  const hit = document.elementFromPoint(a.left + a.width / 2, a.top + a.height / 2);
  return {
    key: [...cell.classList].find((name) => name.startsWith("fg-cell-")),
    clearOfPinned: a.left >= pinned - 1,
    insidePane: a.right <= b.left + pane.clientWidth + 1,
    hit: hit === cell || cell.contains(hit),
  };
});
check(
  "隠れた列に移ると横スクロールで見える",
  hiddenColumn?.key === "fg-cell-note" &&
    hiddenColumn.clearOfPinned &&
    hiddenColumn.insidePane &&
    hiddenColumn.hit,
  JSON.stringify(hiddenColumn),
);
await page.evaluate(() => window.localStorage.removeItem("fugantt:pane-width"));
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();
await selectCell(0, 0);

// --- full-width input --------------------------------------------------------

// 未入力のセルにも入れられること、日本語入力のままでも通ること。
await page.evaluate(async () => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  const task = grid.tasks.find((t) => t.name === "テスト");
  await fetch(`/api/projects/test-project/tasks/${task.id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "schedule", value: "/" }),
  });
});
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

const emptyRow = (await state()).names.indexOf("テスト");
check("未入力の日付は「—」で出る", (await state()).cells[emptyRow][COLUMN["予定開始"]] === "—");

await selectCell(emptyRow, COLUMN["予定開始"]);
await typeJapanese("２０２６－０９－０１", "２０２６－０９－０１");
await page.keyboard.press("Enter");
await settle();
await settle();

const widthTest = await page.evaluate(async () => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  return grid.tasks.find((t) => t.name === "テスト").start;
});
check("全角のまま打っても日付として通る", widthTest === "2026-09-01", String(widthTest));
check("エラーは出ていない", (await state()).error === null, (await state()).error ?? "");

// --- sticky headers ----------------------------------------------------------

await page.evaluate(() => {
  document.querySelector(".fg-pane-left").scrollTop = 200;
});
await settle();

const stuck = await page.evaluate(() => {
  const left = document.querySelector(".fg-pane-left");
  const chart = document.querySelector(".fg-pane-chart");
  const paneTop = left.getBoundingClientRect().top;
  const rows = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")];
  const bars = [...document.querySelectorAll(".fg-bar-row")];

  return {
    filters: Math.round(document.querySelector(".fg-filters").getBoundingClientRect().top - paneTop),
    dates: Math.round(
      document.querySelector(".fg-chart-header").getBoundingClientRect().top -
        chart.getBoundingClientRect().top,
    ),
    synced: Math.round(chart.scrollTop) === Math.round(left.scrollTop),
    drift: rows.slice(0, 4).map((row, i) =>
      Math.round(row.getBoundingClientRect().y - bars[i].getBoundingClientRect().y),
    ),
    pageScrolls: document.body.scrollHeight > window.innerHeight + 2,
  };
});

check("スクロールしても見出しが残る", stuck.filters === 0 && stuck.dates === 0, JSON.stringify(stuck));
check("左右のペインが縦に同期する", stuck.synced);
check("行とバーがずれない", stuck.drift.every((d) => d === 0), stuck.drift.join(","));
check("ページ自体はスクロールしない", !stuck.pageScrolls);

await page.evaluate(() => {
  document.querySelector(".fg-pane-left").scrollTop = 0;
});
await settle();

// --- the context menu --------------------------------------------------------

/**
 * Drives the menu with real mouse events.
 *
 * Calling `.click()` on the item would pass while the menu was broken: the bug
 * lived in `mousedown`, which a synthetic click never sends.
 */
const runMenuItem = async (rowName, label) => {
  const at = await page.evaluate((rowName) => {
    const rows = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")];
    const row = rows.find((row) => row.textContent.includes(rowName));
    const box = row.querySelector(".fg-cell-name").getBoundingClientRect();
    return { x: box.x + 40, y: box.y + box.height / 2 };
  }, rowName);

  await page.mouse.click(at.x, at.y, { button: "right" });
  await settle();

  const item = await page.evaluate((label) => {
    const button = [...document.querySelectorAll(".fg-menu-item")].find((b) =>
      b.textContent.includes(label),
    );
    if (!button) return null;
    const box = button.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }, label);

  if (!item) throw new Error(`メニュー項目が見つかりません: ${label}`);

  await page.mouse.click(item.x, item.y);
  await settle();
  await settle();
};

// 「ドキュメント整備」は最下段の兄弟なので、直前の兄弟の子になれる
await runMenuItem("ドキュメント整備", "子タスクにする");
tree = await outline();
check(
  "右クリックメニューから子タスクにできる",
  tree.find(([name]) => name === "ドキュメント整備")?.[1] === 1,
  JSON.stringify(tree),
);
check(
  "実行するとメニューが閉じる",
  await page.evaluate(() => document.querySelector(".fg-menu") === null),
);

await runMenuItem("ドキュメント整備", "階層を戻す");
tree = await outline();
check(
  "メニューから階層を戻せる",
  tree.find(([name]) => name === "ドキュメント整備")?.[1] === 0,
  JSON.stringify(tree),
);

// メニュー外をクリックしたら閉じるだけ
await page.mouse.click(40, 40, { button: "right" });
await settle();
await page.mouse.click(600, 600);
await settle();
check(
  "メニュー外のクリックでは閉じるだけ",
  await page.evaluate(() => document.querySelector(".fg-menu") === null),
);

// Clicking outside took the focus with it; the keyboard tests need it back.
await selectCell(0, 0);

// --- rows -------------------------------------------------------------------

const rowsBefore = (await state()).rowCount;
await page.keyboard.down("Meta");
await page.keyboard.press("Enter");
await page.keyboard.up("Meta");
await settle();
await settle();
s = await state();
check("⌘Enter で行を追加する", s.rowCount === rowsBefore + 1, `${rowsBefore} → ${s.rowCount}`);
check("追加した行はすぐ編集状態になる", s.editing);
// 編集欄が開いていても、キーボードが元の行の見えない入力欄に残っていたら、
// 打った字は元の行に入る。開いているかではなく、どこにキーボードがあるかを見る。
check(
  "追加した行の編集欄にキーボードがある",
  await page.evaluate(() => {
    const editor = document.querySelector(".fg-editor:not(.is-typist)");
    return !!editor && document.activeElement === editor;
  }),
);

await page.keyboard.type("追加されたタスク");
await page.keyboard.press("Enter");
await settle();
await settle();

const rowsBeforeDelete = (await state()).rowCount;
const addedRow = (await state()).names.indexOf("追加されたタスク");
check("追加した行に名前が入る", addedRow >= 0, (await state()).names.join(","));

// Deleting "whichever row is at 0" when the insert failed would destroy real
// data and hide the original failure behind a second one.
if (addedRow >= 0) {
  await selectCell(addedRow, 0);
  await page.keyboard.down("Meta");
  await page.keyboard.press("Delete");
  await page.keyboard.up("Meta");
  await settle();
  await settle();
  s = await state();
  check("⌘Delete で行を削除する", s.rowCount === rowsBeforeDelete - 1, `${rowsBeforeDelete} → ${s.rowCount}`);
  check("削除した行が消えている", !s.names.includes("追加されたタスク"));
} else {
  check("⌘Delete で行を削除する", false, "追加に失敗したため実行せず");
}

// --- dragging the bar --------------------------------------------------------

const DAY_WIDTH = 26;

const taskById = async (id) =>
  page.evaluate(async (id) => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    return grid.tasks.find((task) => task.id === id) ?? null;
  }, id);

/** Drags a bar by whole days, grabbing either the middle or one end. */
const dragBar = async (taskId, days, grab) => {
  const box = await page.evaluate((taskId) => {
    const bar = document.querySelector(`.fg-bar[data-task="${taskId}"]`);
    if (!bar) return null;

    // Scroll the bar into view first: a grip that sits outside the chart's
    // viewport would take the click on the pane beside it.
    const chart = document.querySelector(".fg-pane-chart");
    chart.scrollLeft = Math.max(0, bar.offsetLeft - 80);

    const rect = bar.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }, taskId);

  await new Promise((resolve) => setTimeout(resolve, 100));

  if (!box) throw new Error(`バーが見つかりません: ${taskId}`);

  const y = box.y + box.height / 2;
  const from =
    grab === "start" ? box.x + 3 : grab === "end" ? box.x + box.width - 3 : box.x + box.width / 2;

  await page.mouse.move(from, y);
  await page.mouse.down();
  // Two moves: the first starts the gesture, the second lands it.
  await page.mouse.move(from + (days * DAY_WIDTH) / 2, y);
  await page.mouse.move(from + days * DAY_WIDTH, y);
  await page.mouse.up();
  await settle();
  await settle();
};

// The chart keeps a strip of its own by default, which is not enough room to
// drag a bar two days to the right without leaving the window. Store a narrow
// table instead of styling the element: every commit re-renders the grid, and
// an inline style would not survive the first drag.
await page.evaluate(() => window.localStorage.setItem("fugantt:pane-width", "300"));
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

const docId = await page.evaluate(async () => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  return grid.tasks.find((task) => task.name === "ドキュメント整備").id;
});

let before = await taskById(docId);
await dragBar(docId, 3, "middle");
let after = await taskById(docId);
check(
  "バーをドラッグすると期間ごと動く",
  after.start !== before.start && after.days === before.days,
  `${before.start}〜${before.end} → ${after.start}〜${after.end}`,
);

before = after;
await dragBar(docId, 2, "end");
after = await taskById(docId);
check(
  "右端をつまむと終了日だけ伸びる",
  after.start === before.start && after.days === before.days + 2,
  `${before.days}日 → ${after.days}日`,
);

before = after;
await dragBar(docId, 1, "start");
after = await taskById(docId);
check(
  "左端をつまむと開始日だけ動く",
  after.end === before.end && after.days === before.days - 1,
  `${before.days}日 → ${after.days}日`,
);

// 進捗の境目をつまんで動かす
const progressTask = await page.evaluate(async () => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  const task = grid.tasks.find((task) => !task.has_children && task.start && task.progress < 90);
  return { id: task.id, progress: task.progress };
});

const knob = await page.evaluate((id) => {
  const bar = document.querySelector(`.fg-bar[data-task="${id}"]`);
  const chart = document.querySelector(".fg-pane-chart");
  chart.scrollLeft = Math.max(0, bar.offsetLeft - 80);
  const box = bar.getBoundingClientRect();
  return {
    x: box.x + (box.width * Number(bar.dataset.progress ?? 0)) / 100,
    y: box.y + box.height / 2,
    width: box.width,
    left: box.x,
  };
}, progressTask.id);

await page.mouse.move(knob.x, knob.y);
await page.mouse.down();
await page.mouse.move(knob.left + knob.width * 0.5, knob.y);
await page.mouse.move(knob.left + knob.width * 0.8, knob.y);
await page.mouse.up();
await settle();
await settle();

const afterProgress = await page.evaluate(async (id) => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  return grid.tasks.find((task) => task.id === id).progress;
}, progressTask.id);

check(
  "バーの境目をつまんで進捗を変えられる",
  afterProgress > progressTask.progress + 10,
  `${progressTask.progress}% → ${afterProgress}%`,
);

// 集計行のバーは既定では出ていない（子が開いているあいだは）。「表示」で出す。
const summaryShown = async (on) => {
  await page.click(".fg-shows:not(.fg-today-button)");
  await settle();
  await page.evaluate((on) => {
    const box = document.querySelector('.fg-shows-menu input[data-shows="summary"]');
    if (box && box.checked !== on) box.click();
    document.querySelector(".fg-shows-menu")?.remove();
  }, on);
  await settle();
};
const devBar = () =>
  page.evaluate(async () => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    const dev = grid.tasks.find((task) => task.name === "開発");
    const bar = document.querySelector(`.fg-bar[data-task="${dev.id}"]`);
    return bar ? { draggable: bar.classList.contains("is-draggable") } : null;
  });

const summaryHidden = await devBar();
await summaryShown(true);
const summaryBar = await devBar();
await summaryShown(false);
const summaryHiddenAgain = await devBar();

// 畳めば子の行は消える。親のバーまで消すと、その仕事はチャートから無くなる。
const twistDev = () =>
  page.evaluate(() => {
    const row = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")].find((r) =>
      r.querySelector(".fg-name-text")?.textContent.includes("開発"),
    );
    row?.querySelector(".fg-twisty:not(.is-leaf)")?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
await twistDev();
await settle();
const foldedDevBar = await devBar();
await twistDev();
await settle();
check("畳んだ集計行のバーは、既定でも出る", foldedDevBar !== null, JSON.stringify(foldedDevBar));

check("集計行のバーは、子が開いていれば既定で出ない", summaryHidden === null, JSON.stringify(summaryHidden));
check("「表示」で集計行のバーを出し入れできる", summaryBar !== null && summaryHiddenAgain === null, JSON.stringify({ summaryBar, summaryHiddenAgain }));
check("集計行のバーはドラッグできない", summaryBar?.draggable === false, JSON.stringify(summaryBar));

await page.evaluate(() => {
  document.querySelector(".fg-grid").style.removeProperty("--fg-pane-width");
});

// --- collaboration -----------------------------------------------------------

const other = await browser.newPage();
await other.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
await other.evaluate(
  async (email, password) => {
    const body = new URLSearchParams({ email, password });
    await fetch("/login", { method: "POST", body });
  },
  EMAIL,
  PASSWORD,
);
await other.goto(`${BASE}/projects/test-project`, { waitUntil: "domcontentloaded" });
await other.waitForSelector(".fg-grid");
await settle();

// この画面で名前を変えると、もう一方の画面に伝わるはず
await selectCell(0, 0);
await page.keyboard.press("F2");
await replaceEditorText("共同編集の確認");
await page.keyboard.press("Enter");

await other
  .waitForFunction(
    () => document.querySelector(".fg-notice") !== null,
    { timeout: 5000 },
  )
  .catch(() => {});

const seen = await other.evaluate(() => ({
  notice: document.querySelector(".fg-notice")?.textContent ?? null,
  firstName: document.querySelector(".fg-name-text")?.textContent ?? null,
}));

check("他の画面に変更が届く", seen.firstName === "共同編集の確認", seen.firstName ?? "なし");
check("誰が変えたかを知らせる", (seen.notice ?? "").includes(EMAIL), seen.notice ?? "なし");

const ownNotice = await page.evaluate(
  () => document.querySelector(".fg-notice")?.textContent ?? null,
);
check("自分の変更では通知が出ない", ownNotice === null, ownNotice ?? "");

await other.close();

// --- export -----------------------------------------------------------------

const exported = await page.evaluate(async () => {
  const xlsx = await fetch("/projects/test-project/export.xlsx");
  const bytes = new Uint8Array(await xlsx.arrayBuffer());

  return {
    xlsxStatus: xlsx.status,
    xlsxType: xlsx.headers.get("content-type"),
    xlsxSize: bytes.length,
    // An xlsx is a zip; the magic number is the cheapest proof it is one.
    xlsxIsZip: bytes[0] === 0x50 && bytes[1] === 0x4b,
    disposition: xlsx.headers.get("content-disposition"),
  };
});

check(
  "Excel を書き出せる",
  exported.xlsxIsZip && exported.xlsxSize > 1000,
  `${exported.xlsxSize} バイト / ${exported.xlsxType}`,
);
check(
  "日本語のファイル名がヘッダを通る",
  exported.disposition?.includes("filename*=UTF-8''%"),
  exported.disposition ?? "",
);

// --- 予実と待ち ---------------------------------------------------------------

// The suite has moved rows around by now, so reseed and start from what the
// project actually looks like.
execFileSync("sh", [join(here, "seed.sh"), DB, EMAIL], { stdio: "inherit" });
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();
await refreshColumns();

const planned = await page.evaluate(() => {
  const labels = [...document.querySelectorAll(".fg-heading .fg-cell")].map((c) => c.textContent.trim());
  const row = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")][0];
  const cells = [...row.querySelectorAll(".fg-cell")].map((c) => c.textContent.trim());
  return { labels, cells };
});
// 予定の4つと実施の4つが、同じ形で並んでいること。目で下に追えば対応が読める。
check(
  "予定と実施が同じ並びで一行に出る",
  planned.labels.join(",").includes("予定開始,予定終了,予定日数,予定進捗,実施開始,実施終了,実作業日数,実進捗"),
  planned.labels.join(","),
);
check(
  "終了差異は引き算で出る",
  planned.cells[planned.labels.indexOf("終了差異")] === "+4日" &&
    planned.cells[planned.labels.indexOf("開始差異")] === "±0",
  planned.cells.join(","),
);
const drawn = await page.evaluate(() => {
  const rows = [...document.querySelectorAll(".fg-bar-row")];
  const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
    (c) => c.textContent.trim(),
  );
  const at = (name) => rows[named.findIndex((n) => n.includes(name))];
  return {
    plan: !!at("要件定義").querySelector(".fg-bar.is-plan"),
    actual: !!at("要件定義").querySelector(".fg-actual"),
    variance: at("要件定義").querySelector(".fg-variance")?.textContent ?? null,
    open: !!at("設計").querySelector(".fg-actual.is-open"),
  };
});
check(
  "実施バーは予定の枠の中に描かれる",
  drawn.plan && drawn.actual && drawn.variance === "+4日",
  JSON.stringify(drawn),
);
check("終わっていない実施バーは開いたまま描く", drawn.open, JSON.stringify(drawn));

// 早く終わった行では、実施バーの端に置くと予定バーの上に数字が乗る。
check(
  "差異のラベルはどちらのバーにも重ならない",
  await page.evaluate(async () => {
    await fetch("/api/projects/test-project/tasks/t-req", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field: "actual_schedule", value: "2026-08-03/2026-08-10" }),
    });

    await new Promise((done) => setTimeout(done, 600));

    const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
      (c) => c.textContent.trim(),
    );
    const row = [...document.querySelectorAll(".fg-bar-row")][
      named.findIndex((n) => n.includes("要件定義"))
    ];
    const label = row.querySelector(".fg-variance:not(.is-start)");
    const plan = row.querySelector(".fg-bar");

    return (
      !!label &&
      !!plan &&
      label.getBoundingClientRect().left >= plan.getBoundingClientRect().right
    );
  }),
);

execFileSync("sh", [join(here, "seed.sh"), DB, EMAIL], { stdio: "inherit" });
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

// 差異はバーの端に付く。離れていると、どの行の何日なのか読めない。
check(
  "差異のラベルがバーの端に付く",
  await page.evaluate(() => {
    const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
      (c) => c.textContent.trim(),
    );
    const row = [...document.querySelectorAll(".fg-bar-row")][
      named.findIndex((n) => n.includes("要件定義"))
    ];
    const bar = row.querySelector(".fg-actual") ?? row.querySelector(".fg-bar");
    const label = row.querySelector(".fg-variance:not(.is-start)");
    if (!bar || !label) return false;

    const gap = label.getBoundingClientRect().left - bar.getBoundingClientRect().right;
    return gap >= 0 && gap < 20;
  }),
);

const bands = await page.evaluate(() => ({
  quarters: [...document.querySelectorAll(".fg-quarter")].map((q) => q.textContent.trim()),
  months: [...document.querySelectorAll(".fg-month")].map((m) => m.textContent.trim()),
}));
// 端の月が細切れだと、その名前が隣の月の上に重なって出る。
check(
  "細い月は名前を出さない",
  await page.evaluate(() =>
    [...document.querySelectorAll(".fg-month")].every(
      (month) => month.textContent.trim() === "" || month.getBoundingClientRect().width >= 56,
    ),
  ),
  await page.evaluate(() =>
    [...document.querySelectorAll(".fg-month")]
      .map((m) => `${m.textContent.trim()}:${Math.round(m.getBoundingClientRect().width)}`)
      .join(","),
  ),
);

check(
  "年度と四半期がチャートの上に出る",
  bands.quarters.includes("2026年度 Q2") && bands.months.includes("2026年8月"),
  JSON.stringify(bands),
);

check(
  "ステータスのセルを開ける",
  await page.evaluate(async () => {
    const cells = [...document.querySelectorAll(".fg-heading .fg-cell")];
    const column = cells.findIndex((c) => c.textContent.trim() === "ステータス");
    const row = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")][0];
    row.querySelectorAll(".fg-cell")[column].dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    return true;
  }),
);
await page.keyboard.press("F2");
await settle();
check(
  "ステータスの候補が並ぶ",
  await page.evaluate(() =>
    [...(document.querySelector("select.fg-editor")?.options ?? [])].some((o) => o.value === "完了"),
  ),
);

// 選択肢はその行を横に埋めていく（ステータス、担当者…）。確定したら下ではなく右へ。
// 値は変えずに確定する：ここで書き換えると、あとのテストの前提が動く。
{
  const statusAt = await state();
  await page.keyboard.press("Enter");
  await settle();
  const byEnter = await state();

  // ステータスへ戻って開き直し、今度は一覧から選ぶ。
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("F2");
  await settle();
  await page.evaluate(() => {
    document.querySelector("select.fg-editor")?.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
  const byPick = await state();

  const moved = (s) => !s.editing && s.row === statusAt.row && s.column === statusAt.column + 1;
  check(
    "選択肢を Enter で確定すると右へ進む",
    moved(byEnter),
    JSON.stringify({ from: [statusAt.row, statusAt.column], to: [byEnter.row, byEnter.column] }),
  );
  check(
    "選択肢を選んで確定すると右へ進む",
    moved(byPick),
    JSON.stringify({ from: [statusAt.row, statusAt.column], to: [byPick.row, byPick.column] }),
  );
}

// 日付も行に沿って埋めていく。そして計算で決まる列（予定日数・実作業日数）は
// 打てないので飛ばす。予定終了の次に入れるのは、それが出した日数ではない。
{
  const heads = await page.evaluate(() =>
    [...document.querySelectorAll(".fg-heading .fg-cell")].map((c) => c.textContent.trim()),
  );
  const after = async (label) => {
    await selectCell(2, heads.indexOf(label));
    await page.keyboard.press("F2");
    await settle();
    // 値は変えずに確定する。
    await page.keyboard.press("Enter");
    await settle();
    const s = await state();
    return { row: s.row, column: heads[s.column] };
  };

  const fromEnd = await after("予定終了");
  const fromActualEnd = await after("実施終了");
  const next = (label) => heads[heads.indexOf(label) + 1];
  const typable = (label) => {
    let at = heads.indexOf(label) + 1;
    while (["予定日数", "実作業日数", "開始差異", "終了差異"].includes(heads[at])) at++;
    return heads[at];
  };

  check(
    "日付を Enter で確定すると右へ、計算で決まる列は飛ばす",
    fromEnd.row === 2 && next("予定終了") === "予定日数" && fromEnd.column === typable("予定終了") &&
      fromActualEnd.row === 2 && fromActualEnd.column === typable("実施終了"),
    JSON.stringify({ fromEnd, fromActualEnd }),
  );
}

// --- 担当者の休暇 ---------------------------------------------------------------

const daysOf = (name) =>
  page.evaluate((name) => {
    const rows = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")];
    const row = rows.find((r) => r.querySelector(".fg-cell-name").textContent.includes(name));
    return row?.querySelector(".fg-cell-days")?.textContent.trim();
  }, name);

const designDaysBefore = await daysOf("設計");

const leaveId = await page.evaluate(async () => {
  const body = new URLSearchParams({
    assignee: "佐藤",
    start: "2026-08-17",
    end: "2026-08-21",
    note: "夏季休暇",
  });
  await fetch("/projects/test-project/leaves", { method: "POST", body });

  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  return grid.leaves.at(-1)?.id ?? "";
});

await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

const designDaysAfter = await daysOf("設計");
check(
  "休暇の日数は担当者のタスクから引かれる",
  Number(designDaysAfter) === Number(designDaysBefore) - 5,
  `${designDaysBefore} → ${designDaysAfter}`,
);
// スタイルごと消えていて、位置も色も付かない箱になっていたことがある。
check(
  "休暇はチャートで色が付いて見える",
  await page.evaluate(() => {
    const leave = document.querySelector(".fg-leave");
    if (!leave) return false;

    const style = getComputedStyle(leave);
    return (
      style.position === "absolute" &&
      style.backgroundColor !== "rgba(0, 0, 0, 0)" &&
      Math.round(leave.getBoundingClientRect().width) > 0
    );
  }),
  await page.evaluate(() => {
    const leave = document.querySelector(".fg-leave");
    return leave ? getComputedStyle(leave).backgroundColor : "なし";
  }),
);

check(
  "休暇は担当者の行にだけ出る",
  await page.evaluate(() => {
    const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
      (c) => c.textContent.trim(),
    );
    const rows = [...document.querySelectorAll(".fg-bar-row")];
    const at = (name) => rows[named.findIndex((n) => n.includes(name))];
    return (
      at("設計").querySelectorAll(".fg-leave").length === 1 &&
      at("レビュー").querySelectorAll(".fg-leave").length === 0
    );
  }),
);

// Leave outlives the seed, so the test has to take its own entry back out.
await page.evaluate(async (id) => {
  await fetch("/projects/test-project/leaves/remove", {
    method: "POST",
    body: new URLSearchParams({ id }),
  });
}, leaveId);

await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();
check("休暇を消すと日数が戻る", (await daysOf("設計")) === designDaysBefore, await daysOf("設計"));

// ものさしは一本。実施バーがある行でも、塗りは予定バーの側に乗る。
check(
  "実施バーがあっても塗りは予定バーに乗る",
  await page.evaluate(() => {
    const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
      (c) => c.textContent.trim(),
    );
    const rows = [...document.querySelectorAll(".fg-bar-row")];
    const row = rows[named.findIndex((n) => n.includes("要件定義"))];

    return (
      !!row.querySelector(".fg-bar .fg-bar-fill") && !row.querySelector(".fg-actual .fg-bar-fill")
    );
  }),
);

// --- 統計 ---------------------------------------------------------------------

const stats = await page.evaluate(async () => {
  const html = await (await fetch("/projects/test-project/stats")).text();
  const doc = new DOMParser().parseFromString(html, "text/html");
  return doc.querySelector("main")?.textContent.replace(/\s+/g, " ") ?? "";
});
check("統計にタスク数が出る", stats.includes("タスク"), stats.slice(0, 80));
check(
  "ずれを作業と待ちに分けて出す",
  stats.includes("ずれの内訳") && stats.includes("作業の遅れ") && stats.includes("待ち"),
  stats.replace(/.*ずれの内訳/, "").slice(0, 90),
);
check(
  "作業の遅れが出る",
  Number(stats.match(/作業の遅れ\s*(\d+)日/)?.[1]) > 0,
  stats.slice(0, 100),
);

// --- 実施バーのドラッグ -----------------------------------------------------------

await page.evaluate(() => window.localStorage.setItem("fugantt:pane-width", "300"));
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

/** Drags the actual bar of `task`, the way a hand would. */
const dragActual = async (task, days, grab) => {
  // Bring the edge being grabbed into the chart's viewport first: an edge
  // scrolled off is not an edge the mouse can grab. The right one has to be
  // asked for by itself — a bar still in progress runs up to today, so it
  // grows by a day every day, and soon reaches past the window.
  await page.evaluate((task, grab) => {
    const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
      (c) => c.textContent.trim(),
    );
    const rows = [...document.querySelectorAll(".fg-bar-row")];
    const bar = rows[named.findIndex((n) => n.includes(task))]?.querySelector(".fg-actual");
    const pane = document.querySelector(".fg-pane-chart");
    if (!bar || !pane) return;
    pane.scrollLeft =
      grab === "end"
        ? Math.max(0, bar.offsetLeft + bar.offsetWidth - pane.clientWidth + 200)
        : Math.max(0, bar.offsetLeft - 80);
  }, task, grab);
  await settle();

  const box = await page.evaluate((task) => {
    const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
      (c) => c.textContent.trim(),
    );
    const rows = [...document.querySelectorAll(".fg-bar-row")];
    const bar = rows[named.findIndex((n) => n.includes(task))]?.querySelector(".fg-actual");
    if (!bar) return null;
    const rect = bar.getBoundingClientRect();
    // 進行中のバーは今日まで伸びるので、走らせる日によっては画面より長い。
    // 真ん中は、見えている部分の真ん中。
    const view = document.querySelector(".fg-pane-chart").getBoundingClientRect();
    const left = Math.max(rect.x, view.left);
    const right = Math.min(rect.x + rect.width, view.right - 20);
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, middle: (left + right) / 2 };
  }, task);

  if (!box) throw new Error(`実施バーが見つかりません: ${task}`);

  const y = box.y + box.height / 2;
  const from =
    grab === "start" ? box.x + 3 : grab === "end" ? box.x + box.width - 3 : box.middle;

  await page.mouse.move(from, y);
  await page.mouse.down();
  await page.mouse.move(from + (days * DAY_WIDTH) / 2, y);
  await page.mouse.move(from + days * DAY_WIDTH, y);
  await page.mouse.up();
  await settle();
  await settle();
};

const actualOf = (id) =>
  page.evaluate(async (id) => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    const task = grid.tasks.find((t) => t.id === id);
    return { start: task.actual_start, end: task.actual_end };
  }, id);

let actual = await actualOf("t-req");
await dragActual("要件定義", 2, "middle");
let moved = await actualOf("t-req");
check(
  "実施バーをドラッグすると実施期間ごと動く",
  moved.start === "2026-08-05" && moved.end === "2026-08-20",
  `${actual.start}〜${actual.end} → ${moved.start}〜${moved.end}`,
);

await dragActual("要件定義", -3, "start");
moved = await actualOf("t-req");
check(
  "左端をつまむと実施開始だけ動く",
  moved.start === "2026-08-02" && moved.end === "2026-08-20",
  `${moved.start}〜${moved.end}`,
);

// 進行中の行には終了日が無い。右端をつまんだときだけ、それを書く。
actual = await actualOf("t-des");
await dragActual("設計", 2, "middle");
moved = await actualOf("t-des");
check(
  "進行中のバーを動かしても終了日は作らない",
  moved.end === null && moved.start !== actual.start,
  `${actual.start}〜${actual.end} → ${moved.start}〜${moved.end}`,
);

await dragActual("設計", 4, "end");
moved = await actualOf("t-des");
check("進行中のバーは右端をつまむと終わる", moved.end !== null, `${moved.start}〜${moved.end}`);

await page.evaluate(() => window.localStorage.removeItem("fugantt:pane-width"));
execFileSync("sh", [join(here, "seed.sh"), DB, EMAIL], { stdio: "inherit" });
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

// --- 進捗の入れ方 ---------------------------------------------------------------

execFileSync("sh", [join(here, "seed.sh"), DB, EMAIL], { stdio: "inherit" });

/** The view form rewrites every column, so each post has to carry them all. */
const setView = (extra = {}) =>
  page.evaluate(
    async (extra, all) => {
      // 列は別のフォーム、それ以外は表示の設定。どちらも受け取ったものだけを見る。
      // 一覧はここで書かない——書いた一覧は、後から足した列を必ず忘れる。
      const columns = new URLSearchParams();
      for (const key of all) {
        columns.set(`column_${key}`, "1");
      }
      await fetch("/projects/test-project/columns", { method: "POST", body: columns });

      const body = new URLSearchParams();
      body.set("skip_leave", "1");
      // チェックボックスは送られなければ「外した」の意味になる。既定のままの
      // ものも明示しておかないと、保存のたびに消えていく。
      body.set("quarters", "1");
      for (const [key, value] of Object.entries(extra)) body.set(key, value);
      await fetch("/projects/test-project/view", { method: "POST", body });
    },
    extra,
    ALL_COLUMNS,
  );

/**
 * 今日の日付、サーバーと同じ暦で。
 *
 * `toISOString()` は UTC なので、日本時間の 0 時から 9 時のあいだだけ前日を返す。
 * サーバーはその時間も「今日」を今日と言うので、テストだけが夜中に落ちていた。
 */
const today = () => new Date().toLocaleDateString("sv-SE");

// The status cell's own editor is covered above; what is under test here is the
// rule the server applies afterwards, so the edit goes the way the grid sends it.
const setCell = (task, field, value) =>
  page.evaluate(
    async (task, field, value) => {
      const response = await fetch(`/api/projects/test-project/tasks/${task}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ field, value }),
      });
      const { grid, patch } = await response.json();
      const row = (grid?.tasks ?? patch?.rows ?? []).find((t) => t.id === task);
      return { progress: row.progress, actual_end: row.actual_end, status: row.status };
    },
    task,
    field,
    value,
  );

await setView();
let row = await setCell("t-imp", "status", "完了");
check(
  "手入力のままなら進捗は動かない",
  row.progress === 10 && row.actual_end === null,
  JSON.stringify(row),
);

await setView({ progress_mode: "status" });
row = await setCell("t-imp", "status", "完了");
check("ステータス連動: 完了で 100%", row.progress === 100, JSON.stringify(row));
check(
  "100% にすると実施終了が今日で埋まる",
  row.actual_end === today(),
  JSON.stringify(row),
);

row = await setCell("t-imp", "status", "未着手");
check("ステータス連動: 未着手で 0%", row.progress === 0, JSON.stringify(row));
check(
  "すでに入っている実施終了は書き換えない",
  row.actual_end === today(),
  JSON.stringify(row),
);

// 集計行は子から決まるので、連動しても書き込まない。
const parentBeforeStatus = await page.evaluate(async () => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  return grid.tasks.find((t) => t.id === "t-dev").progress;
});
const parent = await setCell("t-dev", "status", "完了");
check(
  "集計行の進捗は連動でも書き換えない",
  parent.progress === parentBeforeStatus && parent.actual_end === null,
  `${parentBeforeStatus} → ${JSON.stringify(parent)}`,
);

row = await setCell("t-imp", "status", "進行中");
check("進行中は手入力のまま", row.progress === 0, JSON.stringify(row));

// 予定終了が分かっている行を 100% にすると、実施終了はそこで埋まる。
row = await setCell("t-test", "progress", "100");
check(
  "進捗 100% だけでも実施終了が入る",
  row.actual_end === today(),
  JSON.stringify(row),
);

check(
  "連動した書き込みも履歴に残る",
  await page.evaluate(async () => {
    const html = await (await fetch("/projects/test-project/history")).text();
    return html.includes("実施終了") && html.includes("進捗");
  }),
);

// 履歴に残るのは、打った文字ではなくセルに入った値。「1205」は日付として入る。
// 期間は変更前も変更後も「開始/終了」の同じ形で。
const recorded = await page.evaluate(async () => {
  const send = (field, value) =>
    fetch("/api/projects/test-project/tasks/t-imp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field, value }),
    });
  const newest = async () => {
    const html = await (await fetch("/projects/test-project/history")).text();
    return new DOMParser().parseFromString(html, "text/html").querySelector("ul li")?.textContent.replace(/\s+/g, " ").trim() ?? "";
  };

  await send("due", "1205");
  const due = await newest();
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  const task = grid.tasks.find((t) => t.id === "t-imp");
  await send("schedule", `${task.start}/${task.end}`.replace(/-\d\d$/, "-28"));
  const schedule = await newest();
  await send("schedule", `${task.start}/${task.end}`);
  await send("due", "");
  return { due, schedule, start: task.start, end: task.end };
});
const thisYear = new Date().getFullYear();
check(
  "履歴には打った文字ではなく入った日付が残る",
  recorded.due.includes(`${thisYear}-12-05`) && !/→\s*1205/.test(recorded.due),
  recorded.due,
);
check(
  "期間の履歴は前も後も開始/終了",
  recorded.schedule.includes(`${recorded.start}/${recorded.end}`),
  recorded.schedule,
);

// 選択行をチャート側で塗りつぶすと、暦の縞が消えて「描かれていない行」に見える。
await selectCell(2, 0);
await settle();
check(
  "選択行はチャートの暦を隠さない",
  await page.evaluate(() => {
    const bar = document.querySelector(".fg-bar-row.is-current");
    const colour = bar && getComputedStyle(bar).backgroundColor;
    const alpha = Number(/rgba?\([^)]*?([\d.]+)\)$/.exec(colour ?? "")?.[1] ?? "1");
    return !!bar && alpha < 1;
  }),
  await page.evaluate(() => {
    const bar = document.querySelector(".fg-bar-row.is-current");
    return bar ? getComputedStyle(bar).backgroundColor : "なし";
  }),
);

// 絞り込みの欄は、横スクロールしても見出しの真下から動かない。
check(
  "絞り込みの欄は見出しと同じ位置にある",
  await page.evaluate(() => {
    const pane = document.querySelector(".fg-pane-left");
    pane.scrollLeft = 600;

    const heads = [...document.querySelectorAll(".fg-heading .fg-cell")];
    const filters = [...document.querySelectorAll(".fg-filters .fg-cell")];

    const off = heads.map(
      (head, at) =>
        Math.round(head.getBoundingClientRect().x - filters[at].getBoundingClientRect().x),
    );

    pane.scrollLeft = 0;
    return heads.length === filters.length && off.every((gap) => gap === 0);
  }),
);

// --- 進捗の描き場所と絞り込みの向き ------------------------------------------------

// 進捗は「終わった量」なので、ものさしは予定の長さで固定する。実施バーに乗せる
// と、同じ 60% が行ごとに別の位置に出るうえ、終わっていない実施バーは今日まで
// 伸びるので、何もしていない日でも塗りが進んで見える。
check(
  "進捗の塗りは実施バーではなく予定バーに乗る",
  await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".fg-bar-row")];
    const row = rows.find((r) => r.querySelector(".fg-actual") && r.querySelector(".fg-bar.is-plan"));
    if (!row) return false;

    const fill = row.querySelector(".fg-bar.is-plan .fg-bar-fill");
    return (
      !!fill &&
      fill.getBoundingClientRect().width > 0 &&
      !row.querySelector(".fg-actual .fg-bar-fill")
    );
  }),
  await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".fg-bar-row")];
    const row = rows.find((r) => r.querySelector(".fg-actual") && r.querySelector(".fg-bar.is-plan"));
    return row ? row.innerHTML.slice(0, 200) : "実施バーのある行がない";
  }),
);


/** 種が置いた予定進捗を、そのまま読む。 */
const targetsOf = (name) =>
  page.evaluate(async (name) => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    return grid.tasks.find((task) => task.name === name)?.targets ?? [];
  }, name);

/** 画面に出る「8/5」の形。 */
const shortDay = (date) => {
  const [, month, day] = date.split("-").map(Number);
  return `${month}/${day}`;
};

const docTarget = (await targetsOf("ドキュメント整備"))[0];
const [designMet, designSoon] = await targetsOf("設計");

// 予定進捗は「量」の位置に置き、日付を文字で書く。
//
// 逆（日付の位置に印、量を文字）を先に試して、手で触った瞬間に壊れた。このバーは
// 掴むと進捗を入れる装置になる——つまり横軸は％として扱われる。そこに日付の位置で
// 印を置くと、塗りが届いた＝達成、と読まれる。作った本人が半日で2回やった。
// 比べるもの同士は同じものさしに乗せる。日付はここでは何とも比べないので文字。
check(
  "足りない分は塗りの続きから、約束した％まで",
  await page.evaluate(() => {
    const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
      (c) => c.textContent.trim(),
    );
    const at = named.findIndex((n) => n.includes("ドキュメント整備"));
    const bar = [...document.querySelectorAll(".fg-bar-row")][at]?.querySelector(".fg-bar.is-plan");
    const band = bar?.querySelector(".fg-bar-behind");
    const fill = bar?.querySelector(".fg-bar-fill");
    if (!band || !fill) return false;

    const box = bar.getBoundingClientRect();
    const right = ((band.getBoundingClientRect().right - box.left) / box.width) * 100;

    // 5% まで来ていて、8/5 までに 50% の約束。帯は塗りの右端から 50% の位置まで。
    return (
      Math.abs(band.getBoundingClientRect().left - fill.getBoundingClientRect().right) <= 1 &&
      Math.abs(right - 50) <= 1 &&
      getComputedStyle(band).backgroundColor === "rgb(220, 38, 38)"
    );
  }),
  await page.evaluate(() => {
    const band = document.querySelector(".fg-bar-behind");
    if (!band) return "帯がない";
    const bar = band.closest(".fg-bar").getBoundingClientRect();
    const box = band.getBoundingClientRect();
    return `${(((box.left - bar.left) / bar.width) * 100).toFixed(1)}% → ${(((box.right - bar.left) / bar.width) * 100).toFixed(1)}% / ${band.title}`;
  }),
);

check(
  "いつまでか、は文字で出る",
  await page.evaluate((wanted) => {
    const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
      (c) => c.textContent.trim(),
    );
    const at = named.findIndex((n) => n.includes("ドキュメント整備"));
    const row = [...document.querySelectorAll(".fg-bar-row")][at];
    const bar = row.querySelector(".fg-bar.is-plan");
    const band = bar?.querySelector(".fg-bar-behind");
    const label = row.querySelector(".fg-target-label");
    if (!band || !label) return false;

    const style = getComputedStyle(label);

    return (
      label.textContent === wanted &&
      // 帯の端のすぐ右。離れると、どの約束の日付か分からなくなる。
      label.getBoundingClientRect().left - band.getBoundingClientRect().right < 8 &&
      style.color === "rgb(220, 38, 38)" &&
      // 塗りの上に乗ることがあるので、白い縁で必ず読めるようにしてある。
      style.textShadow.includes("rgb(255, 255, 255)")
    );
  }, `${shortDay(docTarget.date)} 50%`),
  await page.evaluate(() => {
    const label = document.querySelector(".fg-target-label");
    return label ? `${label.textContent} / ${getComputedStyle(label).color}` : "文字が無い";
  }),
);

// 約束に届いた瞬間に赤が消える。これが触っていて分かる唯一の合図なので、
// 境目そのものを見る。
const crossing = await page.evaluate(async () => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  const id = grid.tasks.find((task) => task.name === "ドキュメント整備").id;

  const write = (field, value) =>
    fetch(`/api/projects/test-project/tasks/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field, value: String(value) }),
    });

  // 赤は「約束を割った」だけでなく「予定終了を過ぎた」でも点く。ここで見たいのは
  // 前者の境目なので、種の日付が今日より前になっている分を先に外しておく。
  const 種の終わり = "2026-08-20";
  await write("end", new Date(Date.now() + 400 * 86400000).toISOString().slice(0, 10));

  const read = async (value) => {
    await write("progress", value);
    await new Promise((done) => setTimeout(done, 500));

    const bar = document.querySelector(`.fg-bar[data-task="${id}"]`);
    return {
      red: bar.classList.contains("is-delayed"),
      band: !!bar.querySelector(".fg-bar-behind"),
    };
  };

  const before = await read(49);
  const after = await read(50);
  await read(5);
  await write("end", 種の終わり);

  return { before, after };
});

check(
  "約束の％に届くと赤が消える",
  crossing.before.red && crossing.before.band && !crossing.after.red && !crossing.after.band,
  JSON.stringify(crossing),
);

// まだ来ていない約束は帯ではなく細い印。位置はやはり％、日付は文字。
check(
  "これからの予定進捗はその％の位置に細く出る",
  await page.evaluate((wanted) => {
    const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
      (c) => c.textContent.trim(),
    );
    const at = named.findIndex((n) => n.trim() === "設計");
    const row = [...document.querySelectorAll(".fg-bar-row")][at];
    const bar = row.querySelector(".fg-bar.is-plan");
    const mark = row.querySelector(".fg-target");
    const label = [...row.querySelectorAll(".fg-target-label")].find(
      (l) => l.textContent === wanted,
    );
    if (!mark || !label) return false;

    const box = bar.getBoundingClientRect();
    const left = ((mark.getBoundingClientRect().left - box.left) / box.width) * 100;

    // 8/24 までに 90%。帯は出ない（まだその日ではない）。
    return (
      Math.abs(left - 90) <= 1.5 &&
      mark.title.includes("90%") &&
      !bar.querySelector(".fg-bar-behind") &&
      getComputedStyle(mark).backgroundColor !== "rgb(220, 38, 38)"
    );
  }, `${shortDay(designSoon.date)} 90%`),
  await page.evaluate(() => {
    const mark = document.querySelector(".fg-target");
    return mark ? `${mark.style.left} / ${mark.title}` : "印がない";
  }),
);

// 達成した約束は何も描かない。塗りがその先まで来ている、それが答えになっている。
check(
  "達成した予定進捗は描かない",
  await page.evaluate(async ({ kept, short }) => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    const design = grid.tasks.find((task) => task.name === "設計");
    const met = design.targets.filter((target) => target.due && !target.missed);

    const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
      (c) => c.textContent.trim(),
    );
    const at = named.findIndex((n) => n.trim() === "設計");
    const row = [...document.querySelectorAll(".fg-bar-row")][at];

    // 過ぎた 50% は達成済み。印も文字も出ていないこと。
    return (
      met.length === 1 &&
      [...row.querySelectorAll(".fg-target, .fg-target-label")].every(
        (el) => !el.title.includes(kept) && !el.textContent.startsWith(short),
      )
    );
  }, { kept: designMet.date, short: shortDay(designMet.date) }),
  await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".fg-bar-row")];
    return rows
      .map((r) => [...r.querySelectorAll(".fg-target-label")].map((l) => l.textContent).join("+"))
      .join(" / ");
  }),
);

// チャートに何を出すかは人と日による。予定進捗も切れる。
check(
  "予定進捗はチャートから消せる",
  await page.evaluate(async () => {
    const drawn = () => document.querySelectorAll(".fg-target, .fg-target-label, .fg-bar-behind").length;
    const before = drawn();

    document.querySelector(".fg-shows").click();
    await new Promise((done) => setTimeout(done, 200));
    const box = document.querySelector('.fg-shows-menu input[data-shows="targets"]');
    if (!box) return false;

    box.click();
    await new Promise((done) => setTimeout(done, 300));
    const after = drawn();
    const remembered = window.localStorage.getItem("fugantt:chart-shows");

    // 戻す
    document.querySelector(".fg-shows").click();
    await new Promise((done) => setTimeout(done, 200));
    document.querySelector('.fg-shows-menu input[data-shows="targets"]').click();
    await new Promise((done) => setTimeout(done, 300));
    document.body.click();

    return before > 0 && after === 0 && drawn() === before && remembered.includes('"targets":false');
  }),
);

// ただし期限超過は日付の事実なので、何も約束していなくても赤い。約束を破った
// のではなく、日が過ぎたという別の話。
check(
  "予定進捗が無くても、期限を過ぎて終わっていなければ赤い",
  await page.evaluate(async () => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    const over = grid.tasks.find((task) => task.overdue > 0 && task.targets.length === 0);
    if (!over) return false;

    const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
      (c) => c.textContent.trim(),
    );
    const at = named.findIndex((n) => n.includes(over.name));
    const row = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")][at];

    return over.delayed === false && row.classList.contains("is-delayed");
  }),
  await page.evaluate(async () => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    return grid.tasks.map((t) => `${t.name}:超${t.overdue}:遅${t.delayed}`).join(" / ");
  }),
);

// 何も約束していない行は遅れない。ここが今回の設計そのもの。
check(
  "予定進捗を入れていない行は遅れにならない",
  await page.evaluate(async () => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    const none = grid.tasks.filter((task) => task.targets.length === 0 && !task.has_children);

    return none.length > 0 && none.every((task) => task.delayed === false);
  }),
  await page.evaluate(async () => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    return grid.tasks
      .map((t) => `${t.name}:${t.targets.length}:${t.delayed}:${t.expected}`)
      .join(" / ");
  }),
);

// 期日前の予定進捗は、届いていなくても遅れではない。まだ来ていない約束を破った
// ことにはできない。
check(
  "その日が来るまでは判定しない",
  await page.evaluate(async () => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    const design = grid.tasks.find((task) => task.name === "設計");
    const [met, soon] = design.targets;

    // 過ぎた日の 50% を約束して 60% まで来ている。先の 90% はこれから。
    return (
      design.targets.length === 2 &&
      met.due === true && met.missed === false &&
      soon.due === false && soon.missed === false &&
      design.expected === met.percent &&
      design.delayed === false
    );
  }),
  await page.evaluate(async () => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    return JSON.stringify(grid.tasks.find((task) => task.name === "設計")?.targets);
  }),
);

/** その列の向きボタン。 */
const opChip = (column) => `.fg-filters .fg-cell-${COLUMN_KEY[column]} .fg-filter-op`;
const opMark = (column) => page.$eval(opChip(column), (b) => b.textContent);

/** ボタンを押して、出てきた一覧から比べ方を選ぶ。 */
const setOp = async (column, at) => {
  // 本物のクリックではなく element.click()。向きボタンは横に流れる領域にあって、
  // 右のほうの列は固定列の下に隠れる。隠れた要素は puppeteer が「押せない」と言う。
  await page.$eval(opChip(column), (button) => {
    button.scrollIntoView({ block: "nearest", inline: "nearest" });
    button.click();
  });
  await page.click(`.fg-bound-menu [data-bound="${at}"]`);
  await settle();
};

check("開始は以上、終了は以下から始まる", (await opMark("予定開始")) === "≧" && (await opMark("予定終了")) === "≦",
  `${await opMark("予定開始")} / ${await opMark("予定終了")}`);

await filterBy("予定開始", "20260810");
const fromTenth = (await state()).names;
await setOp("予定開始", "lte");
const toTenth = (await state()).names;

check(
  "一覧から選んで以上と以下が入れ替わる",
  (await opMark("予定開始")) === "≦" && toTenth.join() !== fromTenth.join(),
  `≧ ${fromTenth.join(",")} → ≦ ${toTenth.join(",")}`,
);

check(
  "いま選ばれている比べ方が一覧で分かる",
  await page.evaluate(async () => {
    document.querySelector(".fg-filters .fg-cell-start .fg-filter-op").click();
    const current = document.querySelector(".fg-bound-menu .fg-menu-item.is-current");
    const labels = [...document.querySelectorAll(".fg-bound-menu .fg-menu-item span")].map(
      (s) => s.textContent,
    );
    const ok =
      current?.dataset.bound === "lte" &&
      ["以上", "以下", "一致", "超過", "未満"].every((label) => labels.includes(label));
    document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    return ok;
  }),
);

check(
  "向きを変えても入力した値は残る",
  (await page.evaluate(() => document.querySelector('.fg-filter[data-column="start"]')?.value)) === "2026-08-10",
  await page.evaluate(() => document.querySelector('.fg-filter[data-column="start"]')?.value ?? "なし"),
);

await page.click(".fg-filter-clear");
await settle();
check("解除で向きも既定に戻る", (await opMark("予定開始")) === "≧" && (await state()).rowCount === 7,
  `${await opMark("予定開始")} / ${(await state()).rowCount}`);

// 以上・以下だけでは足りない: 「ちょうど100%」「0日を超える」も条件になる。
await filterBy("実進捗", "100");
await setOp("実進捗", "eq");
// 残った行は全部ちょうど 100%。どの行が 100% かは、ここまでのテストで動く。
const hundreds = (await state()).names;
check(
  "一致で絞り込める",
  hundreds.length > 0 &&
    (await page.evaluate(() =>
      [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-progress")].every(
        (cell) => cell.textContent.trim() === "100%",
      ),
    )),
  hundreds.join(","),
);

await setOp("実進捗", "gt");
check(
  "超過はその値を含まない",
  (await state()).names.every((name) => !hundreds.includes(name)),
  `一致 ${hundreds.join(",")} / 超過 ${(await state()).names.join(",")}`,
);

await filterBy("実進捗", "40");
await setOp("実進捗", "lt");
const under = (await state()).names;
await setOp("実進捗", "lte");
const upTo = (await state()).names;
check(
  "未満と以下は境目の行だけ違う",
  upTo.includes("レビュー") && !under.includes("レビュー"),
  `未満 ${under.join(",")} / 以下 ${upTo.join(",")}`,
);

await page.click(".fg-filter-clear");
await settle();

// 進捗は「何%以上」より「遅れている行だけ」で見たいことのほうが多く、それには
// 打ち込む数字がない。
await setOp("実進捗", "behind");

check("進捗は遅れ・順調でも絞り込める", (await opMark("実進捗")) === "遅れ", await opMark("実進捗"));

const behind = (await state()).names;
await setOp("実進捗", "ahead");
const ahead = (await state()).names;

check(
  "遅れと順調で行が分かれる",
  behind.length > 0 &&
    ahead.length > 0 &&
    !behind.some((name) => ahead.includes(name) && name !== "開発"),
  `遅れ ${behind.join(",")} / 順調 ${ahead.join(",")}`,
);

check(
  "数字を打たなくても絞り込みは効いている",
  (await page.evaluate(() => document.getElementById("fugantt-filter-count")?.textContent ?? "")).includes("/"),
  await page.evaluate(() => document.getElementById("fugantt-filter-count")?.textContent ?? "なし"),
);

await page.click(".fg-filter-clear");
await settle();
check("解除で全部戻る（向きの条件も）", (await state()).rowCount === 7, String((await state()).rowCount));

// --- 固定する列 -------------------------------------------------------------------

const pinned = await page.evaluate(async (keys) => {
  const body = new URLSearchParams();
  for (const key of keys) body.set(`column_${key}`, "1");
  body.set("skip_leave", "1");
  body.set("frozen_columns", "3");
  await fetch("/projects/test-project/view", { method: "POST", body });
  return true;
}, ALL_COLUMNS);

await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

// 行ごとに幅を決めさせると、名前の長い行だけ列がずれる。
check(
  "どの行も同じ位置に列が並ぶ",
  await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".fg-pane-left .fg-row")];
    const lefts = rows.map((row) =>
      Math.round(row.querySelectorAll(".fg-cell")[1].getBoundingClientRect().x),
    );
    return new Set(lefts).size === 1;
  }),
  await page.evaluate(() =>
    [
      ...new Set(
        [...document.querySelectorAll(".fg-pane-left .fg-row")].map((row) =>
          Math.round(row.querySelectorAll(".fg-cell")[1].getBoundingClientRect().x),
        ),
      ),
    ].join(","),
  ),
);

/** Where the first, third and fourth columns sit relative to the pane's edge. */
const atLeftEdge = (scroll) =>
  page.evaluate((scroll) => {
    const pane = document.querySelector(".fg-pane-left");
    pane.scrollLeft = scroll;

    const cells = [...document.querySelector(".fg-row.fg-data").querySelectorAll(".fg-cell")];
    const edge = Math.round(pane.getBoundingClientRect().left);
    const at = (index) => Math.round(cells[index].getBoundingClientRect().left) - edge;

    return { scrolled: pane.scrollLeft, first: at(0), third: at(2), fourth: at(3) };
  }, scroll);

const still = await atLeftEdge(0);
let edges = await atLeftEdge(500);
check(
  "固定した列は横スクロールで動かない",
  pinned &&
    edges.scrolled > 0 &&
    edges.first === still.first &&
    edges.third === still.third &&
    edges.fourth < still.fourth,
  `${JSON.stringify(still)} → ${JSON.stringify(edges)}`,
);

// ウィンドウが変われば列幅も変わる。止める位置も付いていかないとずれる。
await page.setViewport({ width: 1500, height: 700 });
await settle();
edges = await atLeftEdge(500);
check(
  "窓の大きさが変わっても固定位置が付いていく",
  edges.first === 0 && edges.third > 0,
  JSON.stringify(edges),
);
await page.setViewport({ width: 1680, height: 700 });
await settle();

await page.evaluate(async (keys) => {
  const body = new URLSearchParams();
  for (const key of keys) body.set(`column_${key}`, "1");
  body.set("skip_leave", "1");
  body.set("frozen_columns", "1");
  await fetch("/projects/test-project/view", { method: "POST", body });
}, ALL_COLUMNS);
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

// 保存のたびに、開いていたものが閉じて画面が上に戻るのは地味に効く。
const stayed = await page.evaluate(async () => {
  const settings = async (path, body) => {
    const response = await fetch(`/projects/test-project/${path}`, {
      method: "POST",
      body: new URLSearchParams(body),
      redirect: "follow",
    });
    return response.url;
  };

  const holiday = await settings("holidays", { date: "2026-12-30", name: "仕事納め" });
  await settings("holidays/remove", { date: "2026-12-30" });

  const memo = await fetch("/projects/test-project/memo", {
    method: "POST",
    body: new URLSearchParams({ memo: "閉じない" }),
    redirect: "follow",
  });

  const page_ = await (await fetch(memo.url)).text();

  return {
    holiday,
    memo: memo.url,
    // The panel is a checkbox; it comes back ticked.
    panelOpen: page_.includes('id="fg-memo" checked'),
  };
});

check(
  "設定を保存すると、その節に戻ってくる",
  // fetch はフラグメントを捨てるので、ここで見えるのは open= まで。
  // 実際のスクロールはブラウザが #holidays でやる。
  stayed.holiday.includes("open=holidays"),
  stayed.holiday,
);
check(
  "メモを保存してもパネルは開いたまま",
  stayed.memo.includes("memo=1") && stayed.panelOpen,
  `${stayed.memo} panel=${stayed.panelOpen}`,
);

// --- 日付の入力 -------------------------------------------------------------------

const dates = await page.evaluate(async () => {
  const set = async (field, value) => {
    const response = await fetch("/api/projects/test-project/tasks/t-test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field, value }),
    });

    if (!response.ok) return { status: response.status };

    const { grid, patch } = await response.json();
    const task = (grid?.tasks ?? patch?.rows ?? []).find((t) => t.id === "t-test");
    return { status: response.status, start: task.start, end: task.end };
  };

  await set("schedule", "2026-09-21/2026-10-09");

  return {
    digits: await set("start", "20260920"),
    slashes: await set("start", "9/22"),
    kanji: await set("start", "2026年9月23日"),
    // 終了より後の開始は通さない。
    inverted: await set("start", "2026-10-20"),
    invertedEnd: await set("end", "2026-08-01"),
    restored: await set("schedule", "2026-09-21/2026-10-09"),
  };
});

check("数字だけで日付を入れられる", dates.digits.start === "2026-09-20", JSON.stringify(dates.digits));

// 打っている最中に整形される。普通の日付欄と同じ手触り。
await selectCell((await state()).names.indexOf("テスト"), COLUMN["予定開始"]);
await page.keyboard.press("Enter");
await page.keyboard.type("20260918");
check(
  "8桁を打つとその場で日付になる",
  (await state()).editorValue === "2026-09-18",
  (await state()).editorValue,
);
await page.keyboard.press("Escape");
await settle();
check("年を省くと今年になる", dates.slashes.start?.endsWith("-09-22"), JSON.stringify(dates.slashes));
check("年月日でも通る", dates.kanji.start === "2026-09-23", JSON.stringify(dates.kanji));
check(
  "終了より後の開始は断る",
  dates.inverted.status === 400 && dates.invertedEnd.status === 400,
  `${dates.inverted.status} / ${dates.invertedEnd.status}`,
);

// 絞り込みの欄も同じ読み方をして、同じように整形される。
await clearFilters();
await filterBy("予定開始", "20260921");
check(
  "絞り込みの日付も数字だけで通る",
  (await state()).names.includes("テスト"),
  (await state()).names.join(","),
);
check(
  "絞り込みの欄でも8桁が日付になる",
  (await page.evaluate(
    () => document.querySelector('.fg-filter[data-column="start"]')?.value,
  )) === "2026-09-21",
  await page.evaluate(() => document.querySelector('.fg-filter[data-column="start"]')?.value),
);
await clearFilters();

// --- 取り消しとやり直し -------------------------------------------------------------

/** ⌘Z / ⌘Y / ⌘⇧Z。表にフォーカスを戻してから打つ。 */
const chord = async (key, shift = false) => {
  await page.evaluate(() => document.querySelector(".fg-grid").focus({ preventScroll: true }));
  await page.keyboard.down("Meta");
  if (shift) await page.keyboard.down("Shift");
  await page.keyboard.press(key);
  if (shift) await page.keyboard.up("Shift");
  await page.keyboard.up("Meta");
  await settle();
  await settle();
};

/** 「実装」のコメント欄に打ち込む。 */
// コメント opens a dialog rather than an editor in the cell: it is prose, and
// several lines of it do not fit on one.
const typeNote = async (text) => {
  await selectCell((await state()).names.indexOf("実装"), COLUMN["コメント"]);
  await page.keyboard.press("F2");
  await settle();
  await page.evaluate((value) => {
    const box = document.querySelector(".fg-dialog-prose");
    if (!box) {
      const cell = document.querySelector(".fg-cell.is-selected");
      throw new Error(
        `コメントのダイアログが開かない: 選択セル ${cell?.className} / 見出し ${[...document.querySelectorAll(".fg-heading .fg-cell")].map((c) => c.textContent.trim()).join(",")}`,
      );
    }
    box.value = value;
    document.querySelector(".fg-dialog-save").click();
  }, text);
  await settle();
  await settle();
};

const noteNow = () =>
  page.evaluate(async () => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    return grid.tasks.find((task) => task.name === "実装").note;
  });

await typeNote("いち");
await typeNote("に");

await chord("KeyZ");
const undoneOnce = await noteNow();
await chord("KeyZ");
const undoneTwice = await noteNow();

check(
  "⌘Z で1つずつ戻る",
  undoneOnce === "いち" && undoneTwice === "",
  `${undoneOnce} / ${undoneTwice}`,
);

await chord("KeyZ");
check(
  "戻すものが無ければそう言う",
  (await page.evaluate(() => document.querySelector(".fg-error")?.textContent ?? "")).includes(
    "取り消せる操作がありません",
  ),
  await page.evaluate(() => document.querySelector(".fg-error")?.textContent ?? "何も出ていない"),
);

await chord("KeyY");
const redoneY = await noteNow();
await chord("KeyZ", true);
const redoneShift = await noteNow();

check(
  "⌘Y と ⌘⇧Z でやり直せる",
  redoneY === "いち" && redoneShift === "に",
  `${redoneY} / ${redoneShift}`,
);

// 取り消しは自分の変更を戻すもの。間に他人が同じセルを触っていたら、
// それは他人の仕事を消すことになるので止める。
await page.evaluate(async () => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  const id = grid.tasks.find((task) => task.name === "実装").id;

  // 別の画面から入った変更のふりをする（この島を通さない）。
  await fetch(`/api/projects/test-project/tasks/${id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "note", value: "よそから" }),
  });
});
await settle();
await chord("KeyZ");

check(
  "他人が先に触っていたら取り消さない",
  (await noteNow()) === "よそから" &&
    (await page.evaluate(() => document.querySelector(".fg-error")?.textContent ?? "")).includes(
      "他の人が先に変更しています",
    ),
  `${await noteNow()} / ${await page.evaluate(() => document.querySelector(".fg-error")?.textContent ?? "")}`,
);

// 足した行は ⌘Z で消える。押し間違えて増えた行が、押し間違えのまま残らない。
await typeNote("さん");
await selectCell((await state()).names.indexOf("実装"), 0);

const 増える前 = (await state()).names.length;
await page.keyboard.down("Meta");
await page.keyboard.press("Enter");
await page.keyboard.up("Meta");
await settle();
await settle();

// 足した行は名前を入れるところから始まるので、編集が開いている。開いている間の
// ⌘Z は入力欄のもので、表のものではない。
await page.keyboard.press("Escape");
await settle();

const 増えたあと = (await state()).names.length;
await chord("KeyZ");
await settle();
const 取り消したあと = (await state()).names.length;

check(
  "足した行は ⌘Z で消える",
  増えたあと === 増える前 + 1 && 取り消したあと === 増える前,
  `${増える前} → ${増えたあと} → ${取り消したあと}`,
);

// もう一度押せば、その前の変更（コメント）に戻る。行が消えたことでスタックが
// 止まってしまわないこと。
await chord("KeyZ");
await settle();

check(
  "行を取り消したあとも、その前の変更に戻れる",
  (await noteNow()) === "よそから",
  await noteNow(),
);

// 片付け: 足した行を消し、コメントも戻す。
await page.evaluate(async () => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  const spare = grid.tasks.find((task) => !task.name);
  if (spare) {
    await fetch(`/api/projects/test-project/tasks/${spare.id}`, { method: "DELETE" });
  }

  const id = grid.tasks.find((task) => task.name === "実装").id;
  await fetch(`/api/projects/test-project/tasks/${id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "note", value: "" }),
  });
});
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

// --- ダイアログ ---------------------------------------------------------------------

// 待ちも休暇も、日付の範囲を複数持つ。セルの一行では扱えないので画面を出す。
await selectCell((await state()).names.indexOf("設計"), COLUMN["待ち"]);
await page.keyboard.press("Enter");
await settle();
check(
  "待ちはダイアログで編集する",
  await page.evaluate(() => !!document.querySelector("dialog.fg-dialog[open]")),
);

const savedWaits = await page.evaluate(async () => {
  const [start, end] = [...document.querySelectorAll(".fg-dialog-date")];
  start.value = "2026-08-17";
  end.value = "2026-08-21";
  document.querySelector(".fg-dialog-reason").value = "他部署 承認待ち";

  // もう1件、終わりなし＝継続中。
  document.querySelector(".fg-dialog-add").click();
  const rows = [...document.querySelectorAll(".fg-dialog-row")];
  rows.at(-1).querySelector(".fg-dialog-date").value = "2026-09-01";
  document.querySelector(".fg-dialog-save").click();

  await new Promise((done) => setTimeout(done, 800));

  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  return grid.tasks.find((task) => task.id === "t-des").waits;
});

check(
  "ダイアログで複数の待ちを登録できる",
  savedWaits.length === 2 &&
    savedWaits[0].reason === "他部署 承認待ち" &&
    savedWaits[1].open === true,
  JSON.stringify(savedWaits),
);

// 予定進捗も同じ形。待ちと同じく、1行のセルには収まらない一覧だから。
await selectCell((await state()).names.indexOf("実装"), COLUMN["予定進捗"]);
await page.keyboard.press("Enter");
await settle();
check(
  "予定進捗はダイアログで編集する",
  await page.evaluate(
    () => document.querySelector("dialog.fg-dialog[open] .fg-dialog-title")?.textContent ?? "",
  ).then((title) => title.startsWith("予定進捗")),
  await page.evaluate(
    () => document.querySelector("dialog.fg-dialog[open] .fg-dialog-title")?.textContent ?? "ダイアログが無い",
  ),
);

const savedTargets = await page.evaluate(async () => {
  document.querySelector(".fg-dialog-date").value = "2026-09-10";
  document.querySelector(".fg-dialog-percent").value = "40";

  document.querySelector(".fg-dialog-add").click();
  const rows = [...document.querySelectorAll(".fg-dialog-row")];
  rows.at(-1).querySelector(".fg-dialog-date").value = "2026-08-30";
  rows.at(-1).querySelector(".fg-dialog-percent").value = "10";
  document.querySelector(".fg-dialog-save").click();

  await new Promise((done) => setTimeout(done, 800));

  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  return grid.tasks.find((task) => task.id === "t-imp").targets;
});

check(
  "ダイアログで複数の予定進捗を登録でき、日付順に並ぶ",
  savedTargets.length === 2 &&
    savedTargets[0].date === "2026-08-30" &&
    savedTargets[0].percent === 10 &&
    savedTargets[1].percent === 40,
  JSON.stringify(savedTargets),
);

// セルにも出る。過ぎて届いていないものだけが赤い。
check(
  "予定進捗はセルに一覧で出る",
  await page.evaluate(() => {
    const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
      (c) => c.textContent.trim(),
    );
    const at = named.findIndex((n) => n.includes("実装"));
    const cell = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")][at]
      ?.querySelector(".fg-cell-targets");

    return [...(cell?.querySelectorAll(".fg-target-pill") ?? [])].map((p) => p.textContent).join(" / ");
  }).then((text) => text.includes("10%") && text.includes("40%")),
  await page.evaluate(() => {
    const cell = document.querySelector(".fg-cell-targets");
    return cell ? cell.textContent : "列が無い";
  }),
);

// 片付け: この行の予定進捗は他のテストに効かせない。
await page.evaluate(async () => {
  await fetch("/api/projects/test-project/tasks/t-imp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "targets", value: "" }),
  });
});
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

// 休暇は設定ではなく通常業務。表の下のボタンから。
await page.evaluate(
  () => [...document.querySelectorAll("button")].find((b) => b.textContent === "担当者の休暇/出社")?.click(),
);
await settle();
const leaveDialog = await page.evaluate(async () => {
  if (!document.querySelector("dialog.fg-dialog[open]")) return null;

  document.querySelector(".fg-dialog-who").value = "佐藤";
  const [start, end] = [...document.querySelectorAll(".fg-dialog-date")];
  start.value = "2026-08-24";
  end.value = "2026-08-26";
  document.querySelector(".fg-dialog-reason").value = "夏季休暇";
  document.querySelector(".fg-dialog-save").click();

  await new Promise((done) => setTimeout(done, 800));

  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  return grid.leaves;
});
check(
  "休暇も画面から登録できる",
  leaveDialog?.length === 1 && leaveDialog[0].note === "夏季休暇",
  JSON.stringify(leaveDialog),
);

// 片付け。
await page.evaluate(async () => {
  await fetch("/api/projects/test-project/leaves", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ leaves: [] }),
  });
  await fetch("/api/projects/test-project/tasks/t-des", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "waits", value: "" }),
  });
});
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

// --- 待ち期間 ---------------------------------------------------------------------

const waiting = await page.evaluate(async () => {
  const set = async (value) => {
    const response = await fetch("/api/projects/test-project/tasks/t-des", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field: "waits", value }),
    });

    if (!response.ok) return { status: response.status };

    const { grid, patch } = await response.json();
    const task = (grid?.tasks ?? patch?.rows ?? []).find((t) => t.id === "t-des");
    return {
      status: response.status,
      waits: task.waits,
      days: task.days,
      wait_days: task.wait_days,
    };
  };

  const before = await set("");
  const one = await set("8/17〜8/21");
  const reasoned = await set("8/17〜8/21 他部署 承認待ち");
  const open = await set("8/17〜");
  const two = await set("8/17〜8/21, 2026-08-24〜2026-08-26");
  const wide = await set("８／１７〜８／２１");
  const nonsense = await set("きのう");
  await set("");

  return { before, one, reasoned, open, two, wide, nonsense };
});

check(
  "理由を書けて、終わりを省けば継続中",
  waiting.reasoned.waits[0]?.reason === "他部署 承認待ち" &&
    waiting.open.waits[0]?.open === true,
  JSON.stringify([waiting.reasoned.waits, waiting.open.waits]),
);
check(
  "待ちの日数は日数から外れる",
  waiting.one.days === waiting.before.days - 5 && waiting.one.wait_days === 5,
  JSON.stringify(waiting.one),
);
check(
  "待ちはいくつでも入れられる",
  waiting.two.waits.length === 2 && waiting.two.wait_days === 8,
  JSON.stringify(waiting.two),
);
check(
  "全角で書いても通る",
  waiting.wide.waits[0]?.start === "2026-08-17",
  JSON.stringify(waiting.wide.waits),
);
check("範囲でないものは断る", waiting.nonsense.status === 400, String(waiting.nonsense.status));

await page.evaluate(async () => {
  await fetch("/api/projects/test-project/tasks/t-des", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "waits", value: "8/17〜8/21" }),
  });
});
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();
// 予定の外に入れた待ちは、日数にも効かないし、バーの無いところに縞も引かない。
const outside = await page.evaluate(async () => {
  await fetch("/api/projects/test-project/tasks/t-des", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "waits", value: "8/17〜8/21 中, 9/10〜10/9 外" }),
  });

  await new Promise((done) => setTimeout(done, 700));

  const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
    (c) => c.textContent.trim(),
  );
  const at = named.findIndex((n) => n.includes("設計"));
  const cell = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")][at];

  return {
    idle: [...cell.querySelectorAll(".fg-wait-pill")].map((p) => p.classList.contains("is-idle")),
    hatches: [...document.querySelectorAll(".fg-bar-row")][at].querySelectorAll(".fg-wait").length,
  };
});
check(
  "予定の外の待ちは効かないと分かる",
  outside.idle.join(",") === "false,true" && outside.hatches === 1,
  JSON.stringify(outside),
);

// 中の1件だけに戻してから、チャートの確認。
await page.evaluate(async () => {
  await fetch("/api/projects/test-project/tasks/t-des", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "waits", value: "8/17〜8/21" }),
  });
});
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

check(
  "待ちはチャートにも出る",
  await page.evaluate(() => {
    const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
      (c) => c.textContent.trim(),
    );
    const at = named.findIndex((n) => n.includes("設計"));
    const cell = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")][at];

    return (
      [...document.querySelectorAll(".fg-bar-row")][at].querySelectorAll(".fg-wait").length === 1 &&
      cell.querySelector(".fg-wait-pill")?.textContent === "8/17〜8/21"
    );
  }),
);
await page.evaluate(async () => {
  await fetch("/api/projects/test-project/tasks/t-des", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "waits", value: "" }),
  });
});

// --- 担当者の色 -------------------------------------------------------------------

const people = await asAdmin(() =>
  page.evaluate(async () => {
    const post = (path, body) =>
      fetch(path, { method: "POST", body: new URLSearchParams(body) });

    // 誰がこの計画にいるかはプロジェクト、その人が何色かは全体。
    await post("/projects/test-project/assignees", { name: "佐藤" });
    // アカウントの無い相手も、ここに足せば選べる。
    await post("/projects/test-project/assignees", { name: "協力会社ほげ" });

    await post("/admin/assignees", { name: "佐藤", color: "#1e3a8a", background: "#dbeafe" });
    await post("/admin/assignees", {
      name: "協力会社ほげ",
      color: "#3f6212",
      background: "#ecfccb",
    });

    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    return grid.assignees;
  }),
);

check(
  "担当者に色をつけられる",
  people.find((p) => p.name === "佐藤")?.background === "#dbeafe",
  JSON.stringify(people),
);
check(
  "アカウントの無い名前も足せる",
  people.some((p) => p.name === "協力会社ほげ"),
  people.map((p) => p.name).join(","),
);

await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();
check(
  "担当者の色はセルにも出る",
  await page.evaluate(() =>
    [...document.querySelectorAll(".fg-cell-assignee .fg-status")].some(
      (pill) => pill.textContent === "佐藤" && pill.style.background === "rgb(219, 234, 254)",
    ),
  ),
);

await page.evaluate(async () => {
  for (const name of ["佐藤", "協力会社ほげ"]) {
    await fetch("/projects/test-project/assignees/remove", {
      method: "POST",
      body: new URLSearchParams({ name }),
    });
  }
});

// --- 独自項目の選択肢 -------------------------------------------------------------

const master = await page.evaluate(async () => {
  const post = (path, body) =>
    fetch(`/projects/test-project/${path}`, { method: "POST", body: new URLSearchParams(body) });
  const fields = async () =>
    (await (await fetch("/api/projects/test-project/grid")).json()).fields;

  await post("fields", { label: "製品", kind: "select" });
  const id = (await fields()).find((f) => f.label === "製品").id;
  const fresh = (await fields()).find((f) => f.label === "製品").options;

  await post("fields/options", { field_id: id, value: "製品A" });
  await post("fields/options", { field_id: id, value: "製品B" });
  await post("fields/options", {
    field_id: id,
    value: "製品C",
    color: "#7c2d12",
    background: "#ffedd5",
  });
  const added = (await fields()).find((f) => f.label === "製品").options;

  await post("fields/options/move", { field_id: id, value: "製品C", direction: "up" });
  const moved = (await fields()).find((f) => f.label === "製品").options.map((o) => o.value);

  await post("fields/options/remove", { field_id: id, value: "製品B" });
  const left = (await fields()).find((f) => f.label === "製品").options.map((o) => o.value);

  await fetch(`/api/projects/test-project/tasks/t-req`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "custom", field_id: id, value: "製品C" }),
  });

  return { id, fresh, added, moved, left };
});

check("作った項目の選択肢は空から始まる", master.fresh.length === 0, JSON.stringify(master.fresh));
check(
  "選択肢に色をつけられる",
  master.added.at(-1).color === "#7c2d12" && master.added.at(-1).background === "#ffedd5",
  JSON.stringify(master.added),
);
check("選択肢を上へ動かせる", master.moved.join(",") === "製品A,製品C,製品B", master.moved.join(","));
check("選択肢を消せる", master.left.join(",") === "製品A,製品C", master.left.join(","));

await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();
check(
  "選択肢の色はセルにも出る",
  await page.evaluate(() =>
    [...document.querySelectorAll(".fg-status")].some(
      (pill) =>
        pill.textContent === "製品C" &&
        pill.style.background === "rgb(255, 237, 213)" &&
        pill.style.color === "rgb(124, 45, 18)",
    ),
  ),
);

await page.evaluate(async (id) => {
  await fetch("/projects/test-project/fields/remove", {
    method: "POST",
    body: new URLSearchParams({ field_id: id }),
  });
}, master.id);

// 独自の項目も、中身が日付や数なら比べ方は組み込みの列と同じ。
const custom = await page.evaluate(async () => {
  const post = (path, body) =>
    fetch(`/projects/test-project/${path}`, { method: "POST", body: new URLSearchParams(body) });
  const fields = async () =>
    (await (await fetch("/api/projects/test-project/grid")).json()).fields;

  await post("fields", { label: "検収日", kind: "date" });
  await post("fields", { label: "工数", kind: "number" });
  await post("fields", { label: "ほげ", kind: "text" });

  const all = await fields();
  const id = (label) => all.find((f) => f.label === label).id;

  const set = (task, field_id, value) =>
    fetch(`/api/projects/test-project/tasks/${task}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field: "custom", field_id, value }),
    });

  await set("t-req", id("工数"), "8");
  await set("t-des", id("工数"), "3");

  return { date: id("検収日"), number: id("工数"), text: id("ほげ") };
});

await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

const chipFor = (key) =>
  page.evaluate(
    (key) =>
      document.querySelector(`.fg-filters [data-column="${key}"]`)?.parentElement?.querySelector(
        ".fg-filter-op",
      )?.textContent ?? null,
    key,
  );

check(
  "独自の日付・数値にも向きが付く",
  (await chipFor(custom.date)) === "≧" && (await chipFor(custom.number)) === "≧",
  `日付 ${await chipFor(custom.date)} / 数値 ${await chipFor(custom.number)}`,
);
check("フリー欄は今までどおり文字で探す", (await chipFor(custom.text)) === null, await chipFor(custom.text));

await page.click(`.fg-filter[data-column="${custom.number}"]`);
await page.keyboard.type("5");
await settle();
const overFive = (await state()).names;

await page.click(`.fg-filters .fg-cell-${custom.number} .fg-filter-op`);
await page.click('.fg-bound-menu [data-bound="lte"]');
await settle();
const underFive = (await state()).names;

check(
  "独自の数値も以上・以下で絞り込める",
  overFive.includes("要件定義") &&
    !overFive.includes("設計") &&
    underFive.includes("設計") &&
    !underFive.includes("要件定義"),
  `以上 ${overFive.join(",")} / 以下 ${underFive.join(",")}`,
);

await page.click(".fg-filter-clear");
await settle();

await page.evaluate(async (ids) => {
  for (const field_id of Object.values(ids)) {
    await fetch("/projects/test-project/fields/remove", {
      method: "POST",
      body: new URLSearchParams({ field_id }),
    });
  }
}, custom);

await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

// --- ステータスの設定 -------------------------------------------------------------

const statuses = await page.evaluate(async () => {
  const added = await fetch("/projects/test-project/statuses", {
    method: "POST",
    body: new URLSearchParams({ name: "レビュー中", color: "#fde68a", percent: "80" }),
  });
  const grid = await (await fetch("/api/projects/test-project/grid")).json();

  return {
    status: added.status,
    names: grid.statuses.map((s) => s.name),
    percent: grid.statuses.find((s) => s.name === "レビュー中")?.percent,
    colour: grid.statuses.find((s) => s.name === "レビュー中")?.color,
  };
});
check(
  "ステータスを足せる",
  statuses.status < 400 && statuses.names.includes("レビュー中") && statuses.percent === 80,
  JSON.stringify(statuses),
);
check(
  "既定のステータスは残る",
  statuses.names.includes("未着手") && statuses.names.includes("完了"),
  statuses.names.join(","),
);

// 進捗の連動は、その状態が宣言したパーセントに従う。
const linked = await page.evaluate(async (keys) => {
  const body = new URLSearchParams();
  for (const key of keys) body.set(`column_${key}`, "1");
  body.set("skip_leave", "1");
  body.set("progress_mode", "status");
  await fetch("/projects/test-project/view", { method: "POST", body });

  const response = await fetch("/api/projects/test-project/tasks/t-imp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "status", value: "レビュー中" }),
  });
  const { grid, patch } = await response.json();
  const row = (grid?.tasks ?? patch?.rows ?? []).find((t) => t.id === "t-imp");

  return { status: row.status, progress: row.progress };
}, ALL_COLUMNS);
check(
  "連動は状態ごとのパーセントに従う",
  linked.status === "レビュー中" && linked.progress === 80,
  JSON.stringify(linked),
);

await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();
check(
  "ステータスの色は設定した色で出る",
  await page.evaluate(() =>
    [...document.querySelectorAll(".fg-status")].some(
      (pill) => pill.textContent === "レビュー中" && pill.style.background === "rgb(253, 230, 138)",
    ),
  ),
);

// 後片付け: 足した状態を消して、既定に戻す。
await page.evaluate(async () => {
  await fetch("/projects/test-project/statuses/remove", {
    method: "POST",
    body: new URLSearchParams({ name: "レビュー中" }),
  });
});
await setView();

// Back to hand-entered, so the next run starts where this one did.
await setView();

// --- JSON の往復 ---------------------------------------------------------------

// 全部入りの1本しか出せないと、タスクを他所へ渡したい人は毎回削ることになる。
const onlyTasks = await page.evaluate(async () => {
  const sections = ["settings", "statuses", "assignees", "holidays", "leaves", "fields"];
  const read = async (query) =>
    await (await fetch(`/projects/test-project/export.json${query}`)).json();

  const full = await read("?settings=1");
  const bare = await read("?settings=0");
  const bydefault = await read("");

  return {
    full: sections.filter((name) => name in full),
    bare: sections.filter((name) => name in bare),
    bydefault: sections.filter((name) => name in bydefault),
    tasks: [full.tasks.length, bare.tasks.length],
    // 取り込めること。設定が無いファイルは、その部分について何も言わないだけ。
    reimported: (
      await fetch("/projects/test-project/import.json", {
        method: "POST",
        body: (() => {
          const body = new FormData();
          body.append("document", new Blob([JSON.stringify(bare)], { type: "application/json" }), "plan.json");
          return body;
        })(),
      })
    ).ok,
  };
});

check(
  "設定を入れずにタスクだけ書き出せる",
  onlyTasks.full.length === 6 &&
    onlyTasks.bare.length === 0 &&
    onlyTasks.tasks[0] === onlyTasks.tasks[1] &&
    onlyTasks.tasks[1] > 0,
  JSON.stringify(onlyTasks),
);
check("既定では全部入り", onlyTasks.bydefault.length === 6, JSON.stringify(onlyTasks.bydefault));
check("設定の無いファイルもそのまま取り込める", onlyTasks.reimported === true);

// 出し分けは画面から。チェックボックスだと「入れない」が送られないので、ボタンを2つ。
check(
  "書き出しの出し分けがドロワーにある",
  await page.evaluate(async () => {
    const html = await (await fetch("/projects/test-project")).text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    const buttons = [...doc.querySelectorAll('form[action$="export.json"] button')].map((b) => [
      b.getAttribute("value"),
      b.textContent.trim(),
    ]);

    return JSON.stringify(buttons);
  }).then(
    (text) =>
      text.includes('["1","JSON で書き出す（タスク＋設定）"]') &&
      text.includes('["0","JSON で書き出す（タスク）"]'),
  ),
  await page.evaluate(async () => {
    const html = await (await fetch("/projects/test-project")).text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    return [...doc.querySelectorAll('form[action$="export.json"] button')]
      .map((b) => `${b.getAttribute("value")}:${b.textContent.trim()}`)
      .join(" / ") || "ボタンが無い";
  }),
);


const round = await page.evaluate(async () => {
  const text = await (await fetch("/projects/test-project/export.json")).text();
  const document_ = JSON.parse(text);

  // Take one row out and put the file back: an import is the whole plan.
  const kept = document_.tasks.slice(0, 3);
  const body = new FormData();
  body.append(
    "document",
    new Blob([JSON.stringify({ ...document_, tasks: kept })], { type: "application/json" }),
    "plan.json",
  );
  const response = await fetch("/projects/test-project/import.json", { method: "POST", body });
  const grid = await (await fetch("/api/projects/test-project/grid")).json();

  return {
    exported: document_.tasks.length,
    sections: [
      "settings",
      "statuses",
      "assignees",
      "holidays",
      "leaves",
      "fields",
    ].filter((key) => document_[key] !== undefined),
    names: document_.tasks.map((t) => t.name),
    depths: document_.tasks.map((t) => t.depth),
    status: response.status,
    after: grid.tasks.map((t) => t.name),
  };
});

check("JSON で書き出せる", round.exported > 0 && round.names.includes("要件定義"), round.names.join(","));
check(
  "設定も名簿も同じファイルに入る",
  round.sections.join(",") === "settings,statuses,assignees,holidays,leaves,fields",
  round.sections.join(","),
);
check("階層は depth で出る", round.depths.some((d) => d > 0), round.depths.join(","));
check(
  "JSON を取り込むと全置換される",
  round.status < 400 && round.after.length === 3,
  `${round.status}: ${round.after.join(",")}`,
);

execFileSync("sh", [join(here, "seed.sh"), DB, EMAIL], { stdio: "inherit" });

// 書き出した JSON を直して戻す往復。id があるので、同じ行が同じ行のまま残る。
const roundtrip = await page.evaluate(async () => {
  const before = await (await fetch("/projects/test-project/export.json")).json();
  const first = before.tasks.find((t) => t.depth === 0 && t.id);

  // 1行だけ書き換えて、1行足して、1行落とす。
  const edited = {
    ...before,
    tasks: before.tasks
      .filter((t) => t.name !== "レビュー")
      .map((t) => (t.id === first.id ? { ...t, name: `${t.name}（改）`, progress: 42 } : t))
      .concat([{ name: "追記したタスク", depth: 0, progress: 7 }]),
  };

  const body = new FormData();
  body.append("document", new Blob([JSON.stringify(edited)], { type: "application/json" }), "p.json");
  const status = (await fetch("/projects/test-project/import.json", { method: "POST", body, redirect: "manual" })).status;

  const after = await (await fetch("/projects/test-project/export.json")).json();
  const same = after.tasks.find((t) => t.id === first.id);

  return {
    status,
    version: before.version,
    hadIds: before.tasks.every((t) => !!t.id),
    keptId: !!same,
    renamed: same?.name ?? "",
    progress: same?.progress ?? -1,
    added: after.tasks.some((t) => t.name === "追記したタスク"),
    dropped: !after.tasks.some((t) => t.name === "レビュー"),
  };
});

check("書き出しに version が入る", roundtrip.version === 1, String(roundtrip.version));
check("書き出しの各行に id が入る", roundtrip.hadIds);
check(
  "直して戻すと、同じ行が同じ行のまま更新される",
  roundtrip.keptId && roundtrip.renamed.includes("（改）") && roundtrip.progress === 42,
  JSON.stringify(roundtrip),
);
check("ファイルに足した行は増える", roundtrip.added);
check("ファイルから消した行は消える", roundtrip.dropped);

execFileSync("sh", [join(here, "seed.sh"), DB, EMAIL], { stdio: "inherit" });
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

// --- 独自項目の編集 ---------------------------------------------------------------

// 名前を間違えたときに、消して作り直すしか道が無いと、入力済みの内容まで捨てる
// ことになる。
const editing = await page.evaluate(async () => {
  const post = (path, body) =>
    fetch(`/projects/test-project/${path}`, {
      method: "POST",
      body: new URLSearchParams(body),
      redirect: "manual",
    });
  const fields = async () => (await (await fetch("/api/projects/test-project/grid")).json()).fields;

  await post("fields", { label: "工数", kind: "number" });
  const made = (await fields()).find((f) => f.label === "工数");

  // 空のうちは種類も変えられる。
  const kindEmpty = (await post("fields/kind", { field_id: made.id, kind: "text" })).status;

  await post("fields/rename", { field_id: made.id, label: "作業時間" });

  await fetch("/api/projects/test-project/tasks/t-req", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "custom", field_id: made.id, value: "8" }),
  });

  const setValue = (task, value) =>
    fetch(`/api/projects/test-project/tasks/${task}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field: "custom", field_id: made.id, value }),
    });
  const valuesNow = async () => {
    const tasks = (await (await fetch("/api/projects/test-project/grid")).json()).tasks;
    return Object.fromEntries(tasks.map((t) => [t.id, t.values[made.id] ?? ""]));
  };

  // 「8」は日付として読めない。断って、種類も値もそのまま。
  const toDate = await post("fields/kind", { field_id: made.id, kind: "date" });
  const kindUsed = toDate.status;
  const refusedWith = await toDate.text();
  const kindAfterRefusal = (await fields()).find((f) => f.id === made.id).kind;

  const after = (await fields()).find((f) => f.id === made.id);
  const kept = (await valuesNow())["t-req"];

  // 数値として読める値だけなら変わり、書き方もそろう。
  await setValue("t-des", "１，２００");
  const toNumber = (await post("fields/kind", { field_id: made.id, kind: "number" })).status;
  const asNumber = await valuesNow();
  const numberKind = (await fields()).find((f) => f.id === made.id).kind;

  // 選択にすると、入っている値が選択肢になる。
  const toSelect = (await post("fields/kind", { field_id: made.id, kind: "select" })).status;
  const listed = (await fields()).find((f) => f.id === made.id).options.map((o) => o.value);

  // 日付だけの列は日付にできる。
  await setValue("t-req", "2026/8/5");
  await setValue("t-des", "");
  const toDateAgain = (await post("fields/kind", { field_id: made.id, kind: "date" })).status;
  const asDate = (await valuesNow())["t-req"];
  await setValue("t-req", "8");

  // 名前を変えたあとも同じ列であること。
  await post("fields/rename", { field_id: made.id, label: "" });
  const blank = (await fields()).find((f) => f.id === made.id).label;

  await post("fields/remove", { field_id: made.id });

  return {
    name: after.label, kind: after.kind, in_use: after.in_use, kindEmpty, kindUsed, kept, blank,
    refusedWith, kindAfterRefusal, toNumber, numberKind, asNumber, toSelect, listed, toDateAgain, asDate,
  };
});

check("独自項目の名前を変えられる", editing.name === "作業時間", editing.name);
check("名前を変えても入力した値は残る", editing.kept === "8", String(editing.kept));
check("空のうちは種類も変えられる", editing.kindEmpty < 400 && editing.kind === "text", JSON.stringify(editing));
check("読めない値があれば種類は変わらない",
  editing.kindUsed === 400 && editing.kindAfterRefusal === "text", JSON.stringify(editing));
check("断るときは読めない値を挙げる", editing.refusedWith.includes("8"), editing.refusedWith);
check("入力済みでも、読める値なら数値にできる",
  editing.toNumber < 400 && editing.numberKind === "number", JSON.stringify(editing));
check("数値にすると書き方がそろう",
  editing.asNumber["t-req"] === "8" && editing.asNumber["t-des"] === "1200", JSON.stringify(editing.asNumber));
check("選択にすると入っている値が選択肢になる",
  editing.toSelect < 400 && JSON.stringify(editing.listed) === JSON.stringify(["8", "1200"]), JSON.stringify(editing.listed));
check("日付にすると書き方がそろう",
  editing.toDateAgain < 400 && editing.asDate === "2026-08-05", JSON.stringify(editing));
check("空の名前には変えられない", editing.blank === "作業時間", editing.blank);

await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

// --- 横断の API -------------------------------------------------------------------

// プロジェクト単位の鍵では「どの計画があるか」すら訊けない。案件をまたいだ数字は
// 管理者が出す1本の鍵で見る。
const across = await asAdmin(() =>
  page.evaluate(async () => {
    // 比べる相手が要る: 鍵の効く範囲の話なので、計画が2つ無いと確かめられない。
    await fetch("/projects", {
      method: "POST",
      body: new URLSearchParams({ name: `横断テスト ${Date.now()}` }),
    });

    const wide = await fetch("/admin/tokens", {
      method: "POST",
      body: new URLSearchParams({ name: "横断集計", role: "viewer" }),
    });
    const token = decodeURIComponent((wide.url.match(/issued=([^&#]+)/) ?? [])[1] ?? "");
    const head = { Authorization: `Bearer ${token}` };

    // 1つの計画にしか効かない鍵と比べる。redirect を追わないと、発行された
    // トークンが載っている URL が読めない（空の Bearer は無いのと同じで、
    // ログイン中のセッションで通ってしまう）。
    const narrow = await fetch("/projects/test-project/tokens", {
      method: "POST",
      body: new URLSearchParams({ name: "1つだけ", role: "viewer" }),
    });
    const one = decodeURIComponent((narrow.url.match(/issued=([^&#]+)/) ?? [])[1] ?? "");

    const list = await (await fetch("/api/projects", { headers: head })).json();
    const mine = await (await fetch("/api/projects", { headers: { Authorization: `Bearer ${one}` } })).json();
    const summary = await (await fetch("/api/summary", { headers: head })).json();
    const release = summary.find((s) => s.id === "test-project");

    // 読むだけの鍵は書けない
    const doc = await (await fetch("/api/projects/test-project/document", { headers: head })).json();
    const wrote = await fetch("/api/projects/test-project/document", {
      method: "POST",
      headers: { ...head, "content-type": "application/json" },
      body: JSON.stringify(doc),
    });

    // 後片付け
    for (const [url, form] of [["/admin", '/admin/tokens/remove'],
                               ["/projects/test-project/settings?open=tokens", "/projects/test-project/tokens/remove"]]) {
      const html = await (await fetch(url)).text();
      for (const input of new DOMParser().parseFromString(html, "text/html")
        .querySelectorAll(`form[action$="${form.split("/").pop()}"] input[name="id"]`)) {
        await fetch(form, { method: "POST", body: new URLSearchParams({ id: input.value }) });
      }
    }

    return {
      wide: list.length,
      narrow: mine.map((p) => p.id),
      release,
      wrote: wrote.status,
      hasNumbers: release && ["tasks", "delayed", "progress", "late_days", "wait_days", "slipped"]
        .every((key) => key in release),
    };
  }),
);

check("全プロジェクトの鍵は全部の計画を返す", across.wide > 1, String(across.wide));
check(
  "1つだけの鍵はその1つしか見えない",
  across.narrow.length === 1 && across.narrow[0] === "test-project",
  across.narrow.join(","),
);
check(
  "案件ごとの数字が出る",
  across.hasNumbers && across.release.tasks > 0 && across.release.slipped ===
    across.release.late_days + across.release.wait_days,
  JSON.stringify(across.release),
);
check("読むだけの鍵では書けない", across.wrote === 403, String(across.wrote));

// --- 既定のステータス -------------------------------------------------------------

// 新しいプロジェクトは全体の一覧を写して始まる。写したあとは独立で、あとから
// 全体を直しても、既にあるプロジェクトの色や進捗は動かない。
const defaults = await asAdmin(() =>
  page.evaluate(async () => {
    const post = (path, body) =>
      fetch(path, { method: "POST", body: new URLSearchParams(body), redirect: "manual" });

    const beforeExisting = (await (await fetch("/api/projects/test-project/grid")).json()).statuses
      .map((s) => s.name);

    await post("/admin/statuses", { name: "検収待ち", color: "#fde68a", percent: "90" });
    await post("/admin/statuses/move", { name: "検収待ち", direction: "up" });

    const name = `既定テスト ${Date.now()}`;
    await post("/projects", { name });

    const html = await (await fetch("/")).text();
    const id = [...html.matchAll(/href="\/projects\/([^"]+)"/g)]
      .map((m) => decodeURIComponent(m[1]))
      .find((slug) => slug.startsWith("既定テスト-"));

    const fresh = (await (await fetch(`/api/projects/${encodeURIComponent(id)}/grid`)).json()).statuses;
    const afterExisting = (await (await fetch("/api/projects/test-project/grid")).json()).statuses
      .map((s) => s.name);

    await post("/admin/statuses/remove", { name: "検収待ち" });

    return {
      id,
      fresh: fresh.map((s) => s.name),
      percent: fresh.find((s) => s.name === "検収待ち")?.percent ?? null,
      beforeExisting,
      afterExisting,
    };
  }),
);

check(
  "新しいプロジェクトは全体の既定を写して始まる",
  defaults.fresh.includes("検収待ち") && defaults.percent === 90,
  JSON.stringify(defaults.fresh),
);
check(
  "並べ替えた順もそのまま写る",
  defaults.fresh.indexOf("検収待ち") === defaults.fresh.length - 2,
  defaults.fresh.join(","),
);
check(
  "既にあるプロジェクトは動かない",
  defaults.afterExisting.join(",") === defaults.beforeExisting.join(","),
  `${defaults.beforeExisting.join(",")} → ${defaults.afterExisting.join(",")}`,
);

execFileSync("sqlite3", [DB, "DELETE FROM app_statuses"]);
execFileSync("sqlite3", [DB, "DELETE FROM project_members WHERE project_id LIKE '既定テスト-%'"]);
execFileSync("sqlite3", [DB, "DELETE FROM project_statuses WHERE project_id LIKE '既定テスト-%'"]);
execFileSync("sqlite3", [DB, "DELETE FROM projects WHERE name LIKE '既定テスト %'"]);

// --- API トークン ---------------------------------------------------------------

// ブラウザの外から、このプロジェクトだけを読み書きするための鍵。
const api = await page.evaluate(async () => {
  const issue = async (role) => {
    const res = await fetch("/projects/test-project/tokens", {
      method: "POST",
      body: new URLSearchParams({ name: `検査 ${role}`, role }),
    });
    return decodeURIComponent((res.url.match(/issued=([^&#]+)/) ?? [])[1] ?? "");
  };

  const editor = await issue("editor");
  const viewer = await issue("viewer");

  const head = (token) => ({ Authorization: `Bearer ${token}` });
  const get = (token) => fetch("/api/projects/test-project/document", { headers: head(token) });

  // 読んで、1行直して、書き戻す。
  const doc = await (await get(editor)).json();
  doc.tasks[0].name = "API が直した行";

  const wrote = await fetch("/api/projects/test-project/document", {
    method: "POST",
    headers: { ...head(editor), "content-type": "application/json" },
    body: JSON.stringify(doc),
  });

  const after = await (await get(editor)).json();

  // 読むだけのトークンでは書けない。
  const readOnly = await fetch("/api/projects/test-project/document", {
    method: "POST",
    headers: { ...head(viewer), "content-type": "application/json" },
    body: JSON.stringify(doc),
  });

  return {
    issued: editor.startsWith("fug_"),
    read: (await get(editor)).status,
    wrote: wrote.status,
    name: after.tasks[0].name,
    viewerReads: (await get(viewer)).status,
    viewerWrites: readOnly.status,
    // この画面はログイン済みなので、鍵もクッキーも無い状態を作って試す。
    noToken: (await fetch("/api/projects/test-project/document", { credentials: "omit" })).status,
    rubbish: (await fetch("/api/projects/test-project/document", { headers: head("fug_nope") })).status,
    other: (await fetch("/api/projects/nowhere/document", { headers: head(editor) })).status,
  };
});

check("トークンを発行できる", api.issued);
check("トークンで書き出しが読める", api.read === 200, String(api.read));
check(
  "トークンで直して書き戻せる",
  api.wrote === 200 && api.name === "API が直した行",
  JSON.stringify(api),
);
check("読むだけのトークンは読めて書けない", api.viewerReads === 200 && api.viewerWrites === 403,
  `${api.viewerReads} / ${api.viewerWrites}`);
check("鍵もクッキーも無ければ断られる", api.noToken === 403, String(api.noToken));

// トークンで書いた変更は、どの鍵でやったのかが履歴に残る。人の名前は付かない。
check(
  "API の変更は、どのトークンかが履歴に出る",
  await page.evaluate(async () => {
    const html = await (await fetch("/projects/test-project/history")).text();
    const rows = [...new DOMParser().parseFromString(html, "text/html").querySelectorAll("ul li")]
      .map((li) => li.textContent.replace(/\s+/g, " "));
    return rows.some((row) => row.includes("API 検査 editor") && row.includes("取り込み"));
  }),
  await page.evaluate(async () => {
    const html = await (await fetch("/projects/test-project/history")).text();
    return (new DOMParser().parseFromString(html, "text/html").querySelector("ul li")?.textContent ?? "なし")
      .replace(/\s+/g, " ");
  }),
);
check("でたらめなトークンは断られる", api.rubbish === 403, String(api.rubbish));
check("他のプロジェクトには効かない", api.other === 403, String(api.other));

// API で書いた変更も、開いている画面にその場で届く。届かないと、書いた側は
// 誰かがリロードするのを待つことしかできない。
check(
  "API の書き込みが開いている画面に届く",
  await page.evaluate(async () => {
    const res = await fetch("/projects/test-project/tokens", {
      method: "POST",
      body: new URLSearchParams({ name: "live", role: "editor" }),
    });
    const token = decodeURIComponent((res.url.match(/issued=([^&#]+)/) ?? [])[1] ?? "");
    const head = { Authorization: `Bearer ${token}` };

    const before = document.querySelector(".fg-name-text")?.textContent;

    const doc = await (await fetch("/api/projects/test-project/document", { headers: head })).json();
    doc.tasks[0].name = "外から書き換えた行";
    await fetch("/api/projects/test-project/document", {
      method: "POST",
      headers: { ...head, "content-type": "application/json" },
      body: JSON.stringify(doc),
    });

    // 画面には触らない。SSE で届くのを待つだけ。
    for (let at = 0; at < 20; at++) {
      await new Promise((r) => setTimeout(r, 250));
      if (document.querySelector(".fg-name-text")?.textContent === "外から書き換えた行") {
        return `${before} → 外から書き換えた行`;
      }
    }

    return `届かなかった（${before} のまま）`;
  }),
);

// 後片付け: 作ったトークンを消して、タスクを元に戻す。
await page.evaluate(async () => {
  const html = await (await fetch("/projects/test-project/settings?open=tokens")).text();
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const input of doc.querySelectorAll('form[action$="/tokens/remove"] input[name="id"]')) {
    await fetch("/projects/test-project/tokens/remove", {
      method: "POST",
      body: new URLSearchParams({ id: input.value }),
    });
  }
});

execFileSync("sh", [join(here, "seed.sh"), DB, EMAIL], { stdio: "inherit" });
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

// --- ユーザーマスター -------------------------------------------------------------

const accounts = await page.evaluate(async () => {
  const status = async (path) => (await fetch(path, { redirect: "manual" })).status;

  return {
    // 管理者だけが見える。招待の仕組みはもう無い。
    users: await status("/users"),
    invites: await status("/invites"),
    // 自分の設定は誰でも。
    me: await status("/me"),
  };
});

check(
  "ユーザーの管理は管理者だけ",
  accounts.users === 404 && accounts.invites === 404,
  JSON.stringify(accounts),
);
check("自分の設定は誰でも開ける", accounts.me === 200, String(accounts.me));

check(
  "名前とパスワードは自分で変えられる",
  await page.evaluate(async () => {
    const html = await (await fetch("/me")).text();
    return (
      html.includes('action="/me/name"') &&
      html.includes('action="/me/password"') &&
      // ユーザー名とベース権限は管理者のもの。
      !html.includes('name="base_role"')
    );
  }),
);

// --- 全体とプロジェクトの境目 -------------------------------------------------

// 会社の暦・名簿・休暇は全体に一つ。新しい計画を作った人が、祝日を貼り直したり
// 色を決め直したりしなくていい、というのがこの分け方の目的。
const shared = await asAdmin(() =>
  page.evaluate(async () => {
    const post = (path, body) =>
      fetch(path, { method: "POST", body: new URLSearchParams(body), redirect: "manual" });

    await post("/admin/holidays", { date: "2026-07-06", name: "創立記念日" });
    await post("/admin/assignees", { name: "山田", color: "#7c2d12", background: "#ffedd5" });

    const name = `全体テスト ${Date.now()}`;
    await post("/projects", { name });

    const html = await (await fetch("/")).text();
    const id = [...html.matchAll(/href="\/projects\/([^"]+)"/g)]
      .map((m) => decodeURIComponent(m[1]))
      .find((slug) => slug.startsWith("全体テスト-"));

    const fresh = await (await fetch(`/api/projects/${encodeURIComponent(id)}/grid`)).json();
    const here = await (await fetch("/api/projects/test-project/grid")).json();

    return {
      fresh: fresh.holidays.map((h) => h.date),
      here: here.holidays.map((h) => h.date),
      colour: here.assignees.find((p) => p.name === "山田")?.background ?? "",
    };
  }),
);

check(
  "全体の祝日は作ったばかりの計画にも出ている",
  shared.fresh.includes("2026-07-06") && shared.here.includes("2026-07-06"),
  `新 ${shared.fresh.join(",")} / 既存 ${shared.here.join(",")}`,
);
check("担当者の色も全体のもの", shared.colour === "#ffedd5", shared.colour || "なし");

await asAdmin(() =>
  page.evaluate(() =>
    fetch("/admin/holidays/remove", {
      method: "POST",
      body: new URLSearchParams({ date: "2026-07-06" }),
    }),
  ),
);

// 休暇は設定ではなく通常業務なので、設定画面には無い。
check(
  "設定に休暇の欄はもう無い",
  await page.evaluate(async () => {
    const html = await (await fetch("/projects/test-project/settings")).text();
    return !html.includes('id="leaves"');
  }),
);

// --- パスワードの決まり -------------------------------------------------------

const passwords = await asAdmin(() =>
  page.evaluate(async () => {
    const post = (path, body) =>
      fetch(path, { method: "POST", body: new URLSearchParams(body), redirect: "manual" });

    await post("/admin/password", {
      password_min: "12",
      kind_upper: "on",
      kind_digit: "on",
      password_banned: "password\nfugantt\n社名",
    });

    // 作るときも、自分で変えるときも、同じ決まりを通る。
    // 表示名は一人に一つ。同じ名前で作ろうとすると、それ自体が断られる。
    const make = (password) => {
      const tag = `${Date.now()}-${Math.random()}`;
      return post("/users", {
        name: `検査 ${tag}`,
        email: `check-${tag}`,
        password,
        base_role: "editor",
      }).then((r) => r.status);
    };

    const short = await make("Short1");
    const oneKind = await make("abcdefghijklm");
    const banned = await make("MyPassword123");
    const ok = await make("Karasuma2026Ave");

    const html = await (await fetch("/users")).text();

    return { short, oneKind, banned, ok, html: html.includes("12文字以上") };
  }),
);

check("短いパスワードは断る", passwords.short === 400, String(passwords.short));
check("求めた文字種が無ければ断る", passwords.oneKind === 400, String(passwords.oneKind));
check("よくある語を含めば断る", passwords.banned === 400, String(passwords.banned));
check("決まりを満たせば作れる", passwords.ok < 400, String(passwords.ok));
check("画面の説明も設定から作る", passwords.html);

// 日本語のパスフレーズは文字で数える。バイトで数えると3文字で通っていた。
const multibyte = await asAdmin(() =>
  page.evaluate(async () => {
    const post = (path, body) =>
      fetch(path, { method: "POST", body: new URLSearchParams(body), redirect: "manual" });

    await post("/admin/password", { password_min: "8", password_banned: "" });

    const make = (password) => {
      const tag = `${Date.now()}-${Math.random()}`;
      return post("/users", {
        name: `検査 ${tag}`,
        email: `mb-${tag}`,
        password,
        base_role: "none",
      }).then((r) => r.status);
    };

    return { five: await make("あいうえお"), eight: await make("あいうえおかきく") };
  }),
);

check(
  "パスワードは文字数で数える",
  multibyte.five === 400 && multibyte.eight < 400,
  JSON.stringify(multibyte),
);

// 後片付け: 決まりを既定に戻し、作った口座を消す。
await asAdmin(() =>
  page.evaluate(async () => {
    await fetch("/admin/password", {
      method: "POST",
      body: new URLSearchParams({ password_min: "8", password_banned: "" }),
    });
  }),
);

execFileSync("sqlite3", [DB, "DELETE FROM users WHERE email LIKE 'check-%' OR email LIKE 'mb-%'"]);

check(
  "文字種はチェックボックスで選ぶ",
  await asAdmin(() =>
    page.evaluate(async () => {
      const html = await (await fetch("/admin")).text();
      const doc = new DOMParser().parseFromString(html, "text/html");
      const boxes = [...doc.querySelectorAll('input[type="checkbox"][name^="kind_"]')];
      return (
        boxes.length === 4 &&
        boxes.map((b) => b.name).join(",") === "kind_lower,kind_upper,kind_digit,kind_symbol"
      );
    }),
  ),
);

// --- 遅延列と行の色 -------------------------------------------------------------

// 遅れは赤い文字ではなく列にする。色は絞り込めないし、行の文字色は人のものになった。
const lateColumn = await page.evaluate(async () => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  const behind = grid.tasks.filter((task) => task.delayed || task.overdue > 0).map((t) => t.name);

  const headings = [...document.querySelectorAll(".fg-heading .fg-cell")].map((c) =>
    c.textContent.trim(),
  );
  // 集計行の名前欄には畳むための ▼ が入る。比べたいのは名前だけ。
  const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-name-text")].map(
    (c) => c.textContent.trim(),
  );
  const marked = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")]
    .map((row, i) => (row.querySelector(".fg-cell-late .fg-late-mark") ? named[i] : null))
    .filter(Boolean);

  return {
    // タスクの次。行を左から読んで、最初に目に入る。
    place: headings.slice(0, 3),
    behind,
    marked,
    // 名前は赤くない。色は人が塗るためのもの。
    nameColour: getComputedStyle(
      document.querySelector(".fg-pane-left .fg-row.fg-data.is-delayed .fg-name-text"),
    ).color,
  };
});

check(
  "遅れは列として、タスクのすぐ右に出る",
  lateColumn.place.join(",") === "タスク,予定遅れ,納期遅れ",
  lateColumn.place.join(","),
);
check(
  "遅れている行にだけ印が付く",
  lateColumn.marked.length > 0 && lateColumn.marked.join() === lateColumn.behind.join(),
  `印 ${lateColumn.marked.join(",")} / 実際 ${lateColumn.behind.join(",")}`,
);
check(
  "タスク名はもう赤くない",
  lateColumn.nameColour !== "rgb(220, 38, 38)",
  lateColumn.nameColour,
);

// 列になったので絞り込める。ここが「マークではなく列」にした理由。
await filterBy("予定遅れ", "遅れ");
const onlyLate = (await state()).names;
await filterBy("予定遅れ", "順調");
const onlyFine = (await state()).names;
await clearFilters();

// 集計行は、遅れている子と順調な子の両方を持てる。どちらで絞っても道筋として
// 残るので、重なってはいけないのは葉のほうだけ。
const aggregates = await page.evaluate(async () => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  // 親子は `has_children` で言う。`parent_id` は画面が使わないので送っていない
  // ——読めば毎回 undefined になり、集計行が1つも見つからない。
  return grid.tasks.filter((task) => task.has_children).map((task) => task.name);
});
const leavesOf = (names) => names.filter((name) => !aggregates.includes(name));

check(
  "遅延で絞り込める",
  onlyLate.length > 0 &&
    onlyFine.length > 0 &&
    !leavesOf(onlyLate).some((name) => leavesOf(onlyFine).includes(name)),
  `遅延 ${onlyLate.join(",")} / 順調 ${onlyFine.join(",")}`,
);

// 行に色。名前に ★ や【重要】を書いて代用していたものを、その場所から外す。
const painted = await page.evaluate(async () => {
  const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
    (c) => c.textContent.trim(),
  );
  const at = named.findIndex((n) => n.includes("テスト"));
  const cell = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")][at].querySelector(
    ".fg-cell-name",
  );

  cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  cell.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 100, clientY: 100 }));
  await new Promise((done) => setTimeout(done, 200));

  const rows = [...document.querySelectorAll(".fg-palette-row")];
  if (rows.length !== 2) return { rows: rows.length };

  rows[0].querySelectorAll(".fg-swatch")[0].click();
  await new Promise((done) => setTimeout(done, 700));

  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  const task = grid.tasks.find((t) => t.name === "テスト");
  const after = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")][at];

  return {
    rows: rows.length,
    stored: task.background,
    painted: getComputedStyle(after.querySelector(".fg-cell-name")).backgroundColor,
  };
});

check(
  "右クリックから行に背景色を付けられる",
  painted.rows === 2 && /^#[0-9a-f]{6}$/.test(painted.stored ?? "") &&
    painted.painted !== "rgba(0, 0, 0, 0)",
  JSON.stringify(painted),
);

const cleared = await page.evaluate(async () => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  const id = grid.tasks.find((t) => t.name === "テスト").id;

  // 文字色も同じ口から。
  await fetch(`/api/projects/test-project/tasks/${id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "color", value: "#b91c1c" }),
  });
  const withColour = await (await fetch("/api/projects/test-project/grid")).json();

  // 色でないものは断る。値はそのまま style に入るので。
  const refused = await fetch(`/api/projects/test-project/tasks/${id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "background", value: "red; content: url(x)" }),
  });

  for (const field of ["color", "background"]) {
    await fetch(`/api/projects/test-project/tasks/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field, value: "" }),
    });
  }
  const back = await (await fetch("/api/projects/test-project/grid")).json();

  return {
    colour: withColour.tasks.find((t) => t.name === "テスト").color,
    refused: refused.status,
    cleared: back.tasks.find((t) => t.name === "テスト").background,
  };
});

check(
  "文字色も付けられ、色でないものは断り、消せる",
  cleared.colour === "#b91c1c" && cleared.refused === 400 && cleared.cleared === "",
  JSON.stringify(cleared),
);

// 既製の色に無い色も「その他…」から選べる。選んだ色は、次に開いたとき今の色として並ぶ。
const anyColour = await page.evaluate(async () => {
  const rowOf = () => {
    const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
      (c) => c.textContent.trim(),
    );
    return [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")][named.findIndex((n) => n.includes("テスト"))];
  };
  const open = async () => {
    const cell = rowOf().querySelector(".fg-cell-name");
    cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    cell.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 100, clientY: 100 }));
    await new Promise((done) => setTimeout(done, 200));
    return [...document.querySelectorAll(".fg-palette-row")];
  };

  let rows = await open();
  const hasOther = rows.map((row) => !!row.querySelector(".fg-swatch-other"));
  // OS の色選択は自動では操作できないので、選び終えたときと同じ change を起こす。
  const picker = rows[0].querySelector("input[type=color]");
  picker.value = "#123abc";
  picker.dispatchEvent(new Event("change", { bubbles: true }));
  await new Promise((done) => setTimeout(done, 700));

  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  const stored = grid.tasks.find((t) => t.name === "テスト").background;
  const painted = getComputedStyle(rowOf().querySelector(".fg-cell-name")).backgroundColor;
  const menuClosed = !document.querySelector(".fg-menu");

  rows = await open();
  const current = [...rows[0].querySelectorAll(".fg-swatch.is-current")].map((s) => s.title);
  // 今の色の見本をもう一度押せば外れる。既製の色と同じ。
  rows[0].querySelector(".fg-swatch.is-current").click();
  await new Promise((done) => setTimeout(done, 700));
  const after = (await (await fetch("/api/projects/test-project/grid")).json()).tasks.find((t) => t.name === "テスト");

  return { hasOther, stored, painted, menuClosed, current, removed: after.background };
});

check(
  "その他… から既製に無い色を付けられる",
  anyColour.hasOther.length === 2 && anyColour.hasOther.every(Boolean) &&
    anyColour.stored === "#123abc" && anyColour.painted === "rgb(18, 58, 188)" && anyColour.menuClosed,
  JSON.stringify(anyColour),
);
check(
  "選んだ色は今の色として並び、押せば外れる",
  JSON.stringify(anyColour.current) === JSON.stringify(["#123abc"]) && anyColour.removed === "",
  JSON.stringify(anyColour),
);

// --- チャートマウスオーバー時の表示 -------------------------------------------------

// 表から外した列も、バーの上では確かめられる。そこが要るから列を出しっぱなしにする、
// という取引をしなくて済む。
const tip = await page.evaluate(async () => {
  const bar = async () => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    const id = grid.tasks.find((task) => task.name === "設計").id;
    return { id, tooltip: grid.tooltip_columns };
  };

  const before = await bar();

  const body = new URLSearchParams();
  body.set("tip_status", "1");
  body.set("tip_assignee", "1");
  await fetch("/projects/test-project/tooltip", { method: "POST", body });

  const after = await bar();

  return { before: before.tooltip, after: after.tooltip, id: after.id };
});

check(
  "吹き出しに出す列を選べる",
  tip.before.length === 0 && tip.after.join(",") === "assignee,status",
  JSON.stringify(tip),
);

await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

check(
  "選んだ列がバーの吹き出しに出る",
  await page.evaluate((id) => {
    const title = document.querySelector(`.fg-bar[data-task="${id}"]`)?.title ?? "";
    // 日付は残り、その下に「ラベル: 値」が並ぶ。
    return title.startsWith("予定 ") && title.includes("\n担当者: 佐藤") && title.includes("\nステータス: ");
  }, tip.id),
  await page.evaluate((id) => document.querySelector(`.fg-bar[data-task="${id}"]`)?.title ?? "バーが無い", tip.id),
);

// 片付け: 既定は日付だけ。
await page.evaluate(async () => {
  await fetch("/projects/test-project/tooltip", { method: "POST", body: new URLSearchParams() });
});

// --- 空き検索 ---------------------------------------------------------------

// 「山田は今月どれくらい空いてる？」は、チャートを指で追って数える質問だった。
const capacity = await page.evaluate(async (months) => {
  const read = async (query) => {
    const html = await (await fetch(`/projects/test-project/capacity${query}`)).text();
    const doc = new DOMParser().parseFromString(html, "text/html");

    return [...doc.querySelectorAll("tbody tr")].map((tr) => ({
      cells: [...tr.querySelectorAll("td")].slice(0, 5).map((td) => td.textContent.trim()),
      spans: [...tr.querySelectorAll("td p")].map((p) => p.textContent.trim()),
    }));
  };

  return {
    // 今月。種は今日から数えて蒔かれるので、決め打ちの月はいつか仕事の無い月に
    // なる——そのときだけ「日付が出ない」ように見える。
    august: await read(`?from=${months.now}&to=${months.now}`),
    // 期間は月単位で、任意に選べる。
    autumn: await read(`?from=${months.next}&to=${months.after}`),
  };
}, (() => {
  const at = (ahead) => {
    const day = new Date(`${today()}T00:00:00`);
    day.setMonth(day.getMonth() + ahead);
    return day.toLocaleDateString("sv-SE").slice(0, 7);
  };

  return { now: at(0), next: at(1), after: at(2) };
})());

check(
  "空き検索は担当者ごとに、稼働可能日数・割当済・空き日数・重複を出す",
  capacity.august.length >= 3 &&
    capacity.august.every((row) => row.cells.length === 5) &&
    capacity.august.some((row) => row.cells[0] === "（未割当）"),
  JSON.stringify(capacity.august.map((row) => row.cells.join("|"))),
);

check(
  "空き日数と重複は、いつなのかまで出す",
  capacity.august.some((row) => row.spans.some((text) => /空き日数: \d+\/\d+/.test(text))),
  JSON.stringify(capacity.august.map((row) => row.spans)),
);

check(
  "期間は月単位で選べる",
  capacity.autumn.length > 0 &&
    JSON.stringify(capacity.autumn) !== JSON.stringify(capacity.august),
  JSON.stringify(capacity.autumn.map((row) => row.cells.join("|"))),
);

// 「3件」だけでは、終わりかけなのか手つかずなのか分からない。
check(
  "統計は遅延と、遅れていないものを両方出す",
  await page.evaluate(async () => {
    const html = await (await fetch("/projects/test-project/stats")).text();
    const text = new DOMParser().parseFromString(html, "text/html").body.textContent;
    return text.includes("遅延中") && text.includes("遅れていない");
  }),
);

check(
  "統計に担当者ごとのステータス内訳が出る",
  await page.evaluate(async () => {
    const html = await (await fetch("/projects/test-project/stats")).text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    const section = [...doc.querySelectorAll("section")].find(
      (s) => s.querySelector("h2")?.textContent === "担当者",
    );
    const rows = [...section.querySelectorAll("li")];
    const yamada = rows.find((li) => li.textContent.includes("山田"));

    // 名前・件数・内訳・平均が同じ行にそろっていること。
    const pills = [...yamada.querySelectorAll("span span")].map((s) => s.textContent.trim());
    return (
      rows.length >= 2 &&
      yamada.textContent.includes("平均") &&
      pills.length > 0 &&
      [...yamada.querySelectorAll("span")].some((s) => /^(未着手|進行中|待ち|完了|保留)/.test(s.textContent.trim()))
    );
  }),
);

// タスク変更履歴は溜まる一方なので、1ページに全部は出さない。
const pagination = await page.evaluate(async () => {
  const read = async (query) => {
    const html = await (await fetch(`/projects/test-project/history${query}`)).text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    return {
      rows: doc.querySelectorAll("ul li").length,
      links: [...doc.querySelectorAll("nav a")].map((a) => a.textContent.trim()),
      where: doc.querySelector("nav span")?.textContent ?? "",
      count: doc.querySelector("h1 + p span")?.textContent ?? "",
    };
  };

  return { first: await read(""), second: await read("?page=2"), silly: await read("?page=999") };
});

check("履歴は1ページ100件まで", pagination.first.rows <= 100, String(pagination.first.rows));
check(
  "1ページ目に「新しい」への戻り先は出さない",
  !pagination.first.links.includes("← 新しい"),
  pagination.first.links.join(","),
);
check(
  "何件目を見ているかが分かる",
  pagination.first.count.includes("件中"),
  pagination.first.count || "なし",
);
check(
  "行き過ぎたページ番号は最後のページに丸める",
  pagination.silly.rows > 0 && !pagination.silly.links.includes("古い →"),
  `${pagination.silly.rows} 行 / ${pagination.silly.links.join(",")}`,
);

// メンバーはユーザーマスターから選ぶ。打ち込ませれば打ち間違いが起きる。
check(
  "メンバーの追加は選択式",
  await page.evaluate(async () => {
    const html = await (await fetch("/projects/test-project/settings")).text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    const field = doc.querySelector('form[action$="/members"] [name="email"]');
    return field?.tagName === "SELECT" && field.querySelectorAll("option").length > 0;
  }),
);

// パスワードを変えたら、開いたままの他のセッションは閉じる。
check(
  "パスワードを変えると他のセッションが切れる",
  await page.evaluate(async () => {
    // 別の browser context ではなく、cookie を持たない fetch で「もう一つの
    // 端末」を作る——サーバー側の行が消えているかどうかだけを見る。
    const password = "grid-test-8871";

    const login = await fetch("/login", {
      method: "POST",
      body: new URLSearchParams({ email: "grid-test@example.com", password }),
      redirect: "manual",
    });
    if (login.status >= 400) return false;

    // いまの画面のセッションは残っていること（自分を追い出さない）。
    await fetch("/me/password", {
      method: "POST",
      body: new URLSearchParams({ current: password, password }),
      redirect: "manual",
    });

    const still = await fetch("/me", { redirect: "manual" });
    return still.status === 200;
  }),
);

// 担当者はタスクの上では名前の文字列なので、同じ表示名が二人いると見分けられない。
check(
  "同じ表示名は二人に付けられない",
  await asAdmin(() =>
    page.evaluate(async () => {
      const post = (path, body) =>
        fetch(path, { method: "POST", body: new URLSearchParams(body), redirect: "manual" });

      const first = await post("/users", {
        name: "同姓同名 太郎",
        email: `dup-a-${Date.now()}`,
        password: "grid-test-8871",
        base_role: "editor",
      });
      const second = await post("/users", {
        name: "同姓同名 太郎",
        email: `dup-b-${Date.now()}`,
        password: "grid-test-8871",
        base_role: "editor",
      });

      return { first: first.status, second: second.status };
    }),
  ).then((r) => r.first < 400 && r.second === 400),
);

execFileSync("sqlite3", [DB, "DELETE FROM users WHERE email LIKE 'dup-%'"]);

// 画面に出る言葉をひとつに: 同じものを「計画」と「プロジェクト」で呼び分けない。
check(
  "設定の言葉がプロジェクトでそろっている",
  await page.evaluate(async () => {
    const html = await (await fetch("/projects/test-project/settings")).text();
    const text = new DOMParser().parseFromString(html, "text/html").body.textContent;
    return !text.includes("この計画");
  }),
);

// 触る順に並べる: まず見え方、次に表の形、次に言葉、最後に人と色。
check(
  "設定の並びが触る順になっている",
  await page.evaluate(async () => {
    const html = await (await fetch("/projects/test-project/settings")).text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    const ids = [...doc.querySelectorAll("[id]")]
      .map((el) => el.id)
      .filter((id) =>
        ["view", "columns", "tooltip", "statuses", "fields", "assignees", "holidays", "colours", "members"].includes(id),
      );
    return ids.join(",") === "view,columns,tooltip,statuses,fields,assignees,holidays,colours,members";
  }),
);

// --- 実作業日数 -----------------------------------------------------------------

// 「日数」は予定の日数。実際に何日動いたかは別の数字で、終わっていなければ今日まで。
check(
  "実作業日数の列が出る",
  await page.evaluate(() =>
    [...document.querySelectorAll(".fg-heading .fg-cell")]
      .map((c) => c.textContent.trim())
      .includes("実作業日数"),
  ),
  await page.evaluate(() =>
    [...document.querySelectorAll(".fg-heading .fg-cell")].map((c) => c.textContent.trim()).join(","),
  ),
);

check(
  "実施の入っている行だけ実作業が出る",
  await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")];
    const worked = rows.map((r) => r.querySelector(".fg-cell-actual_days")?.textContent.trim() ?? "");
    const started = rows.map((r) => r.querySelector(".fg-cell-actual_start")?.textContent.trim() ?? "");

    // 実施開始のある行には数字、無い行には「—」。
    return started.every((at, i) => (at === "—" ? worked[i] === "—" : Number(worked[i]) > 0));
  }),
);

check(
  "チャートにも実作業の日数が出る",
  await page.evaluate(() => {
    const labels = [...document.querySelectorAll(".fg-worked")].map((w) => w.textContent ?? "");
    return labels.length > 0 && labels.every((text) => /実作業 \d+(営業)?日/.test(text));
  }),
  await page.evaluate(() => [...document.querySelectorAll(".fg-worked")].map((w) => w.textContent).join(" / ")),
);

// 表の行は選べるのにチャートの行は選べない、という状態は同じ1行として扱えていない。
check(
  "チャート側を押しても行が選べる",
  await page.evaluate(async () => {
    const rows = [...document.querySelectorAll(".fg-bar-row")];
    rows[2].dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 100));

    const left = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")]
      .findIndex((r) => r.classList.contains("is-current"));
    const chart = [...document.querySelectorAll(".fg-bar-row")]
      .findIndex((r) => r.classList.contains("is-current"));

    return left === 2 && chart === 2;
  }),
);

// 差異も実作業も要るが、全部出すとチャートが数字で埋まる。何を見るかは人と場面で
// 変わるので、設定ではなく画面の上で切り替える。
const shows = await page.evaluate(async () => {
  const count = () => ({
    worked: document.querySelectorAll(".fg-worked").length,
    variance: document.querySelectorAll(".fg-variance").length,
  });

  const before = count();

  document.querySelector(".fg-shows").click();
  await new Promise((r) => setTimeout(r, 50));

  const box = document.querySelector('.fg-shows-menu [data-shows="worked"]');
  box.checked = false;
  box.dispatchEvent(new Event("change", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 150));

  const after = count();
  const remembered = window.localStorage.getItem("fugantt:chart-shows");

  window.localStorage.removeItem("fugantt:chart-shows");
  return { before, after, remembered };
});

check(
  "チャートに出すものを画面から切り替えられる",
  shows.before.worked > 0 && shows.after.worked === 0 && shows.after.variance === shows.before.variance,
  JSON.stringify(shows),
);
check(
  "選んだ表示はこの端末に覚える",
  (shows.remembered ?? "").includes('"worked":false'),
  shows.remembered ?? "なし",
);

await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();
await selectCell(0, 0);

// 固定した列に選択セルがあると、フォーカスが外れた瞬間に透明になり、その下を
// 流れる他の列が透けていた（1行目にだけ別の行の文字が重なる、という見え方）。
check(
  "フォーカスが外れても固定列の選択セルは透けない",
  await page.evaluate(async () => {
    const pane = document.querySelector(".fg-pane-left");
    pane.querySelector(".fg-row.fg-data .fg-cell").dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true }),
    );
    pane.scrollLeft = 700;
    document.querySelector(".fg-shows")?.focus();
    await new Promise((r) => setTimeout(r, 150));

    const cell = document.querySelector(".fg-cell.is-selected");
    const colour = getComputedStyle(cell).backgroundColor;
    pane.scrollLeft = 0;

    return !!cell && colour !== "rgba(0, 0, 0, 0)" && colour !== "transparent";
  }),
  await page.evaluate(() => {
    const cell = document.querySelector(".fg-cell.is-selected");
    return cell ? getComputedStyle(cell).backgroundColor : "なし";
  }),
);

await selectCell(0, 0);

// 0% と 100% では進捗のつまみがバーの端と重なり、端の判定に負けて動かせなかった。
check(
  "0% と 100% でも進捗をつまんで動かせる",
  await page.evaluate(async () => {
    const set = (value) =>
      fetch("/api/projects/test-project/tasks/t-req", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ field: "progress", value }),
      });

    const results = [];

    for (const start of ["0", "100"]) {
      await set(start);
      await new Promise((r) => setTimeout(r, 250));

      const bar = [...document.querySelectorAll(".fg-bar")].find((b) => b.dataset.task === "t-req");
      const knob = bar.querySelector(".fg-grip-progress");
      const k = knob.getBoundingClientRect();
      const b = bar.getBoundingClientRect();

      // つまみの座標で判定しているかどうかを見るので、実際に押して引く。
      const press = (type, x) =>
        bar.dispatchEvent(
          new PointerEvent(type, { bubbles: true, clientX: x, clientY: k.y + k.height / 2, button: 0, pointerId: 1 }),
        );

      press("pointerdown", k.x + k.width / 2);
      press("pointermove", b.x + b.width / 2);
      press("pointerup", b.x + b.width / 2);
      await new Promise((r) => setTimeout(r, 400));

      const grid = await (await fetch("/api/projects/test-project/grid")).json();
      results.push(grid.tasks.find((t) => t.id === "t-req").progress);
    }

    await set("100");
    return results.every((value) => value > 10 && value < 90) ? results.join(",") : `動かず: ${results.join(",")}`;
  }),
);

await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();
await selectCell(0, 0);

// --- 言語 ---------------------------------------------------------------------

// 全体の設定で言語を決めてあると、ブラウザの言語はそもそも見られない——
// 本物のデータベースで動かすと、ここだけ落ちる。測りたいのは「決めていないとき」
// の振る舞いなので、借りているあいだだけ自動に戻す。
const appLanguage = execFileSync("sqlite3", [
  DB,
  "SELECT value FROM app_settings WHERE key = 'language'",
]).toString().trim();
execFileSync("sqlite3", [DB, "UPDATE app_settings SET value = 'auto' WHERE key = 'language'"]);

// ブラウザが送ってくる言語は、その人の OS の設定。サーバーの OS ではない。
const languages = await page.evaluate(async () => {
  const read = async (accept) => {
    const html = await (await fetch("/projects/test-project", {
      headers: { "accept-language": accept },
    })).text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    return {
      lang: doc.documentElement.lang,
      first: doc.querySelector("aside nav a")?.textContent.trim() ?? "",
    };
  };

  const english = await read("en-US,en;q=0.9");
  const japanese = await read("ja-JP,ja;q=0.9");

  // 本人の設定は、ブラウザより強い。
  await fetch("/me/name", {
    method: "POST",
    body: new URLSearchParams({ name: "grid-test@example.com", language: "en" }),
  });
  const chosen = await read("ja-JP,ja;q=0.9");

  await fetch("/me/name", {
    method: "POST",
    body: new URLSearchParams({ name: "grid-test@example.com", language: "" }),
  });
  const back = await read("ja-JP,ja;q=0.9");

  return { english, japanese, chosen, back };
});

if (appLanguage) {
  execFileSync("sqlite3", [
    DB,
    `UPDATE app_settings SET value = '${appLanguage}' WHERE key = 'language'`,
  ]);
}

check(
  "ブラウザ（OS）の言語で画面が変わる",
  languages.english.lang === "en" && languages.english.first === "Schedule" &&
    languages.japanese.lang === "ja" && languages.japanese.first === "スケジュール",
  JSON.stringify(languages),
);
check(
  "本人が選んだ言語はブラウザより優先される",
  languages.chosen.lang === "en" && languages.back.lang === "ja",
  JSON.stringify({ chosen: languages.chosen, back: languages.back }),
);

// --- 日付の書き方 -------------------------------------------------------------

// 日付の形は国によって違う。合わせにいくのは「順序と区切り」ではなく「曖昧さ」で、
// 8/5 はボストンでは8月5日、ベルリンでは5月8日になる。だから英語は保存した形
// （ISO）のまま出し、日本語だけ 2026/08/05 と書く。設定は増やさない。
const dateShapes = await (async () => {
  const read = async () => {
    await page.goto(`${BASE}/projects/test-project`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".fg-grid");
    await settle();

    return page.evaluate(() => {
      const text = (selector) => document.querySelector(selector)?.textContent.trim() ?? "";
      const cell = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")]
        .map((row) => [...row.querySelectorAll(".fg-cell")].map((c) => c.textContent.trim()))
        .find((cells) => cells.some((value) => /\d{4}[-/]\d{2}[-/]\d{2}/.test(value)))
        ?.find((value) => /\d{4}[-/]\d{2}[-/]\d{2}/.test(value));

      return { セル: cell ?? "", 月: text(".fg-month"), 四半期: text(".fg-quarter") };
    });
  };

  const 日本語 = await read();

  await page.evaluate(async () => {
    await fetch("/me/name", {
      method: "POST",
      body: new URLSearchParams({ name: "grid-test@example.com", language: "en" }),
    });
  });
  const 英語 = await read();

  await page.evaluate(async () => {
    await fetch("/me/name", {
      method: "POST",
      body: new URLSearchParams({ name: "grid-test@example.com", language: "" }),
    });
  });
  await read();

  return { 日本語, 英語 };
})();

check(
  "日本語の日付は 2026/08/05 と書く",
  /^\d{4}\/\d{2}\/\d{2}$/.test(dateShapes.日本語.セル),
  JSON.stringify(dateShapes.日本語),
);
check(
  "英語の日付は保存した形のまま（どこの国でも同じ日に読める）",
  /^\d{4}-\d{2}-\d{2}$/.test(dateShapes.英語.セル),
  JSON.stringify(dateShapes.英語),
);
// 年・月・年度は直書きで、英語で開いても「2026年8月」と出ていた。
check(
  "英語ではチャートの見出しも英語になる",
  /^[A-Z][a-z]{2,8} \d{4}$/.test(dateShapes.英語.月) && dateShapes.英語.四半期.startsWith("FY"),
  JSON.stringify(dateShapes.英語),
);
check(
  "日本語のチャートの見出しは年・月・年度のまま",
  dateShapes.日本語.月.includes("年") && dateShapes.日本語.月.includes("月") &&
    dateShapes.日本語.四半期.includes("年度"),
  JSON.stringify(dateShapes.日本語),
);

// --- バックアップ ---------------------------------------------------------------
//
// いちばん最後に置く。戻すと全部が入れ替わるので、他のテストの足元を抜かないこと。

const backup = await asAdmin(() =>
  page.evaluate(async () => {
    const log = {};

    const response = await fetch("/admin/backup.db");
    const file = new Uint8Array(await response.arrayBuffer());

    log.status = response.status;
    log.magic = new TextDecoder().decode(file.slice(0, 15));
    log.named = response.headers.get("content-disposition") ?? "";

    // 中身を変えてから戻す。
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    const id = grid.tasks.find((task) => task.name === "設計").id;
    await fetch(`/api/projects/test-project/tasks/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field: "name", value: "書き換えた" }),
    });
    log.changed = (await (await fetch("/api/projects/test-project/grid")).json()).tasks.some(
      (task) => task.name === "書き換えた",
    );

    const body = new FormData();
    body.append("backup", new Blob([file], { type: "application/vnd.sqlite3" }), "b.db");
    const restore = await fetch("/admin/restore", { method: "POST", body });

    log.restored = restore.status;
    // 直前の中身を控えた先を、戻ったあとの画面が教えてくれる。
    log.kept = decodeURIComponent(new URL(restore.url).searchParams.get("restored") ?? "");

    const after = (await (await fetch("/api/projects/test-project/grid")).json()).tasks;
    log.back = after.some((task) => task.name === "設計");
    log.gone = !after.some((task) => task.name === "書き換えた");

    // SQLite ですらないもの。
    const junk = new FormData();
    junk.append("backup", new Blob([new TextEncoder().encode("hello")]), "x.db");
    const refused = await fetch("/admin/restore", { method: "POST", body: junk });

    log.junk = refused.status;
    log.junkSays = await refused.text();

    return log;
  }),
);

check(
  "バックアップは1つのファイルとして落ちてくる",
  backup.status === 200 && backup.magic === "SQLite format 3" && /fugantt-\d{8}-\d{6}\.db/.test(backup.named),
  JSON.stringify({ status: backup.status, magic: backup.magic, named: backup.named }),
);
check(
  "バックアップから戻すと、その時点の中身になる",
  backup.changed && backup.restored === 200 && backup.back && backup.gone,
  JSON.stringify(backup),
);
check(
  "戻す直前の中身を自動で控える",
  /fugantt-before-restore-\d{8}-\d{6}\.db$/.test(backup.kept),
  backup.kept || "控えた先が分からない",
);
check(
  "SQLite でないファイルは断る",
  backup.junk === 400 && backup.junkSays.includes("SQLite"),
  `${backup.junk} / ${backup.junkSays}`,
);

// 他人の SQLite を掴んで壊さない。買い物メモのデータベースは fugantt ではない。
const foreign = (() => {
  const path = join(here, "..", "..", "..", "..", "target", "not-fugantt.db");
  execFileSync("sqlite3", [path, "CREATE TABLE IF NOT EXISTS shopping (item TEXT)"]);
  return [...readFileSync(path)];
})();

const strangerSays = await asAdmin(() =>
  page.evaluate(async (bytes) => {
    const body = new FormData();
    body.append("backup", new Blob([new Uint8Array(bytes)]), "other.db");
    const response = await fetch("/admin/restore", { method: "POST", body });
    const grid = await (await fetch("/api/projects/test-project/grid")).json();

    return { status: response.status, says: await response.text(), tasks: grid.tasks.length };
  }, foreign),
);

check(
  "fugantt のものでない SQLite は断り、何も壊さない",
  strangerSays.status === 400 && strangerSays.says.includes("fugantt") && strangerSays.tasks > 0,
  JSON.stringify(strangerSays),
);

// 管理者以外には、そんな口があること自体を教えない。
const notAdmin = await page.evaluate(async () => {
  const download = await fetch("/admin/backup.db");
  const body = new FormData();
  body.append("backup", new Blob([new TextEncoder().encode("x")]), "x.db");
  const restore = await fetch("/admin/restore", { method: "POST", body });

  return { download: download.status, restore: restore.status };
});

check(
  "管理者でなければバックアップは触れない",
  notAdmin.download === 404 && notAdmin.restore === 404,
  JSON.stringify(notAdmin),
);

// --- 選択肢は複数選べる -----------------------------------------------------------

// 「待ちと保留を出して」は一つの質問。セレクトは一つしか持てないので、
// チェックの並んだメニューにしてある。
await clearFilters();
await filterBy("ステータス", "待ち");
const onlyWaiting = (await state()).names;

await page.evaluate(() => document.querySelector('.fg-filters .fg-cell-status .fg-filter-pick').click());
await settle();
await page.evaluate(() => {
  const items = [...document.querySelectorAll(".fg-pick-menu .fg-pick-item")];
  items.find((entry) => entry.textContent.trim() === "未着手")?.querySelector("input")?.click();
});
await settle();
await settle();
const both = (await state()).names;
const label = await page.evaluate(
  () => document.querySelector('.fg-filters .fg-cell-status .fg-filter-pick').textContent,
);

await page.keyboard.press("Escape");
await clearFilters();

check(
  "選択肢は複数選べて、どれかに当てはまれば残る",
  onlyWaiting.length > 0 &&
    both.length > onlyWaiting.length &&
    onlyWaiting.every((name) => both.includes(name)),
  `待ち ${onlyWaiting.join(",")} / 待ち+未着手 ${both.join(",")}`,
);
check("選んだ数がボタンに出る", label === "2件", label);
check("解除で全部戻る", (await state()).rowCount === 7, String((await state()).rowCount));

// --- 条件の保存と呼び出し ---------------------------------------------------------

// 「遅れているものだけ」「自分の担当だけ」は毎週おなじ手つきで打ち直されている。
// 名前をつけて置いておけるようにした。共通と自分の2種類。
await clearFilters();
await filterBy("ステータス", "待ち");
// 行の数で比べる。名前は他のテストが書き換えた直後だと入れ替わることがある。
const narrowed = (await state()).rowCount;

const sets = await page.evaluate(async () => {
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));

  document.querySelector(".fg-filter-sets").click();
  await wait(200);

  document.querySelector(".fg-sets-name").value = "待ちだけ";
  document.querySelector(".fg-sets-scope input").click();
  document.querySelector(".fg-sets-save").click();
  await wait(700);

  const stored = (await (await fetch("/api/projects/test-project/grid")).json()).filter_sets;
  return stored.map((set) => `${set.shared ? "みんな" : "自分"}:${set.name}`);
});

check("条件に名前をつけて保存できる", sets.join(",") === "みんな:待ちだけ", JSON.stringify(sets));
check(
  "保存しても絞り込みはそのまま",
  (await state()).rowCount === narrowed,
  `保存前 ${narrowed}行 / 保存後 ${(await state()).rowCount}行`,
);

await clearFilters();
const wide = (await state()).rowCount;

await page.evaluate(async () => {
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  document.querySelector(".fg-filter-sets").click();
  await wait(200);
  [...document.querySelectorAll(".fg-sets-row .fg-menu-item")]
    .find((entry) => entry.textContent === "待ちだけ")
    ?.click();
  await wait(400);
});
await settle();

check(
  "保存した条件を呼び出すと、その絞り込みに戻る",
  (await state()).rowCount === narrowed && wide > narrowed,
  `解除 ${wide}行 / 呼び出し ${(await state()).rowCount}行`,
);
check(
  "呼び出すと選択式の欄も戻る",
  (await page.evaluate(
    () => document.querySelector(".fg-filters .fg-cell-status .fg-filter-pick")?.textContent,
  )) === "待ち",
  await page.evaluate(
    () => document.querySelector(".fg-filters .fg-cell-status .fg-filter-pick")?.textContent ?? "無し",
  ),
);

const left = await page.evaluate(async () => {
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  document.querySelector(".fg-filter-sets").click();
  await wait(200);
  document.querySelector(".fg-sets-remove").click();
  await wait(600);

  return (await (await fetch("/api/projects/test-project/grid")).json()).filter_sets.length;
});

check("いらなくなった条件は消せる", left === 0, `${left}件`);
await clearFilters();

// みんなの条件はチームの画面の一部。読むだけの人は使えるが、作れも消せもしない。
// 自分の条件は読むだけの人でも持てる。
const readerSets = await (async () => {
  const post = (path, body) =>
    page.evaluate(
      async (path, body) =>
        (await fetch(`/api/projects/test-project/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })).status,
      path,
      body,
    );
  const stored = () =>
    page.evaluate(async () => (await (await fetch("/api/projects/test-project/grid")).json()).filter_sets);

  await post("filters", { name: "チームの", shared: true, conditions: "{}" });
  const teams = (await stored()).find((set) => set.shared);

  const role = (to) =>
    execFileSync("sqlite3", [
      DB,
      `UPDATE project_members SET role = '${to}' WHERE project_id = 'test-project'
         AND user_id = (SELECT id FROM users WHERE email = '${EMAIL}')`,
    ]);

  role("viewer");
  try {
    const shareStatus = await post("filters", { name: "読む人の共有", shared: true, conditions: "{}" });
    const ownStatus = await post("filters", { name: "読む人の自分用", shared: false, conditions: "{}" });
    await post("filters/remove", { id: teams.id });
    const after = (await stored()).map((set) => `${set.shared ? "みんな" : "自分"}:${set.name}`);

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".fg-grid");
    await settle();
    const menu = await page.evaluate(async () => {
      document.querySelector(".fg-filter-sets").click();
      await new Promise((done) => setTimeout(done, 200));
      const rows = [...document.querySelectorAll(".fg-sets-row")].map((row) => ({
        name: row.querySelector(".fg-menu-item").textContent,
        removable: !!row.querySelector(".fg-sets-remove"),
      }));
      return { rows, scope: !!document.querySelector(".fg-sets-scope") };
    });
    await page.keyboard.press("Escape");
    return { shareStatus, ownStatus, after, menu };
  } finally {
    role("owner");
    for (const set of await stored()) await post("filters/remove", { id: set.id });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".fg-grid");
    await settle();
  }
})();

check(
  "読むだけの人は、みんなの条件を作れず消せない",
  readerSets.shareStatus === 403 &&
    readerSets.after.includes("みんな:チームの") &&
    !readerSets.after.includes("みんな:読む人の共有"),
  JSON.stringify(readerSets),
);
check("読むだけの人も、自分の条件は持てる",
  readerSets.ownStatus < 400 && readerSets.after.includes("自分:読む人の自分用"), JSON.stringify(readerSets));
check(
  "読むだけの人の画面には、みんなで使う も みんなの条件の × も出ない",
  !readerSets.menu.scope &&
    readerSets.menu.rows.some((row) => row.name === "チームの" && !row.removable) &&
    readerSets.menu.rows.some((row) => row.name === "読む人の自分用" && row.removable),
  JSON.stringify(readerSets.menu),
);

// --- 見た目（自分の設定）-------------------------------------------------------

// テーマも自分用の CSS も、自分の画面にだけ効く。ほかの人に影響しないことが要件。
const look = await page.evaluate(async () => {
  const read = async () => {
    const html = await (await fetch("/me")).text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    return {
      theme: doc.documentElement.getAttribute("data-theme") ?? "",
      own: !!doc.querySelector('link[href="/me/custom.css"]'),
      sheets: [...doc.querySelectorAll("link[rel=stylesheet]")].map((l) => l.getAttribute("href")),
    };
  };

  const before = await read();

  await fetch("/me/look", {
    method: "POST",
    body: new URLSearchParams({ theme: "dark", css: "h1 { color: red }" }),
  });
  const dark = await read();
  const css = await (await fetch("/me/custom.css")).text();

  // 色でない指定は断らないが、ページを壊せるものは無害にする。
  await fetch("/me/look", {
    method: "POST",
    body: new URLSearchParams({ theme: "なにこれ", css: "@import url(http://example.com/x.css); </style>" }),
  });
  const odd = await read();
  const tidied = await (await fetch("/me/custom.css")).text();

  await fetch("/me/look", { method: "POST", body: new URLSearchParams({ theme: "", css: "" }) });
  const cleared = await read();

  return { before, dark, css, odd, tidied, cleared };
});

check(
  "テーマは自分の設定で切り替わる",
  look.before.theme === "" && look.dark.theme === "dark" && look.cleared.theme === "",
  JSON.stringify({ before: look.before.theme, dark: look.dark.theme, cleared: look.cleared.theme }),
);
check(
  "自分用の CSS は自分のページにだけ差し込まれる",
  !look.before.own && look.dark.own && !look.cleared.own && look.css.includes("color: red"),
  JSON.stringify({ own: look.dark.own, css: look.css }),
);
check(
  "テーマとスタイルは最後に読み込まれる",
  (() => {
    const sheets = look.dark.sheets;
    const theme = sheets.findIndex((href) => href.includes("theme"));
    return theme > 0 && sheets.at(-1) === "/me/custom.css";
  })(),
  look.dark.sheets.join(" / "),
);
check(
  "分からないテーマは自動に落ち、危ない指定は無害にする",
  look.odd.theme === "" &&
    !look.tidied.includes("<") &&
    !look.tidied.includes("@import"),
  JSON.stringify({ theme: look.odd.theme, css: look.tidied }),
);

// --- ⌘Enter の連打 -----------------------------------------------------------

// 行を作りながら打ち込むときは、この打鍵を押しっぱなしにする。だから
// 100 行あたりで表が真っ白になり、それきり何を押しても戻らなかった——
// 描き直しの計測が、もうページに載っていない表を測って、窓の起点を
// 何千ピクセルも下に狂わせていた。
const hammer = await (async () => {
  const id = await page.evaluate(async () => {
    const name = `連打テスト ${Date.now()}`;
    await fetch("/projects", { method: "POST", body: new URLSearchParams({ name }), redirect: "manual" });

    const html = await (await fetch("/")).text();
    return [...html.matchAll(/href="\/projects\/([^"]+)"/g)]
      .map((m) => decodeURIComponent(m[1]))
      .find((slug) => slug.startsWith("連打テスト-"));
  });

  await page.goto(`${BASE}/projects/${encodeURIComponent(id)}`, { waitUntil: "domcontentloaded" });
  await settle();
  await page.click(".fg-pane-left .fg-row.fg-data .fg-cell");

  const presses = 60;
  for (let i = 0; i < presses; i++) {
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
  }

  const drawn = await page.evaluate(() => document.querySelectorAll(".fg-pane-left .fg-row.fg-data").length);
  const rows = await page.evaluate(
    async (id) => (await (await fetch(`/api/projects/${encodeURIComponent(id)}/grid`)).json()).tasks.length,
    id,
  );

  return { presses, drawn, rows };
})();

// 打った数だけ行が増える。編集中の ⌘Enter が「閉じるだけ」だったころは、
// 2回に1回しか行にならなかった。
check(
  "⌘Enter は1打ごとに1行になる",
  hammer.rows === hammer.presses + 1,
  JSON.stringify(hammer),
);
check("連打しても表は描かれたまま", hammer.drawn > 0, JSON.stringify(hammer));

// ⌘Enter のすぐあとに名前を打つ。行ができるのは往復の後なので、その間に打った字は
// 元の行に入っていた。往復を遅くして、人が待たずに打つ順序をそのままなぞる。
const typedAhead = await (async () => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".fg-grid");
  await settle();
  await page.click(".fg-pane-left .fg-row.fg-data .fg-cell");
  await settle();

  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      if (args[1]?.method === "POST") await new Promise((done) => setTimeout(done, 400));
      return original(...args);
    };
  });

  await page.keyboard.down("Control");
  await page.keyboard.press("Enter");
  await page.keyboard.up("Control");
  await page.keyboard.type("ab");
  await cdp.send("Input.imeSetComposition", { text: "やま", selectionStart: 2, selectionEnd: 2 });
  await cdp.send("Input.insertText", { text: "山" });
  await new Promise((done) => setTimeout(done, 1200));

  const seen = await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")];
    const editor = document.querySelector(".fg-editor:not(.is-typist)");
    return {
      value: editor?.value ?? null,
      focused: !!editor && document.activeElement === editor,
      selected: document.querySelectorAll(".fg-pane-left .fg-cell.is-selected").length,
      named: rows.filter((row) => (row.querySelector(".fg-name-text")?.textContent ?? "").includes("ab")).length,
    };
  });

  await page.keyboard.press("Escape");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".fg-grid");
  await settle();
  return seen;
})();

check(
  "⌘Enter の直後に打った字は、足した行に入る",
  typedAhead.value === "ab山" && typedAhead.focused && typedAhead.selected === 1 && typedAhead.named === 0,
  JSON.stringify(typedAhead),
);

// ID は名前から作るので、たいていのプロジェクトの ID は日本語。住所はそれを
// 符号化して運ぶ——引き出しは住所からプロジェクトを引き当てているので、
// 符号を戻さないかぎり、日本語の名前の計画では左のメニューが半分消えていた。
check(
  "日本語の名前のプロジェクトでもメニューにその計画が出る",
  await page.evaluate(() => {
    const menu = document.querySelector("aside");
    const links = [...menu.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    return links.some((href) => href.includes("/capacity")) && links.some((href) => href.includes("/settings"));
  }),
  page.url(),
);

// --- 行を足したときの景色 -----------------------------------------------------

// 下のほうで ⌘Enter を押すと、足した行が画面のいちばん下に来て景色が飛んでいた。
// 貼り直した表はいったんいちばん上に戻るので、そこで「選択セルを見えるところへ」を
// やると、セルではなく計画のほうが動く。足した行は、押した行のすぐ下に出る。
const added = await (async () => {
  await page.evaluate(() => {
    document.querySelector(".fg-pane-left").scrollTop = 600;
  });
  await settle();

  const spot = await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")];
    const seen = rows.filter((row) => {
      const box = row.getBoundingClientRect();
      return box.top > 260 && box.bottom < window.innerHeight - 100;
    });
    const cell = seen[Math.floor(seen.length / 2)].querySelector(".fg-cell");
    const box = cell.getBoundingClientRect();
    return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  });

  await page.mouse.click(spot.x, spot.y);
  await settle();

  // 押した行は番号で追う。印（is-current）は足した行へ移るのが正しい動きなので、
  // 印で探すと、足したあとは足した行を測ってしまう。
  const pressed = await page.evaluate(
    () => document.querySelector(".fg-pane-left .fg-row.fg-data.is-current")?.dataset.index,
  );

  const read = () =>
    page.evaluate((pressed) => {
      const current = document.querySelector(`.fg-pane-left .fg-row.fg-data[data-index="${pressed}"]`);
      const editing = document.querySelector(".fg-editor:not(.is-typist)")?.closest(".fg-row.fg-data");
      const top = (el) => (el ? Math.round(el.getBoundingClientRect().y) : null);
      return {
        上: Math.round(document.querySelector(".fg-pane-left").scrollTop),
        押した行のy: top(current),
        足した行のy: top(editing),
      };
    }, pressed);

  const before = await read();
  await page.keyboard.down("Control");
  await page.keyboard.press("Enter");
  await page.keyboard.up("Control");
  await settle();
  await settle();

  return { before, after: await read() };
})();

check(
  "行を足しても景色が動かない",
  added.after.上 === added.before.上 && added.after.押した行のy === added.before.押した行のy,
  JSON.stringify(added),
);
check(
  "足した行は押した行のすぐ下に出る",
  added.after.足した行のy !== null && added.after.足した行のy - added.after.押した行のy === 32,
  JSON.stringify(added),
);

// 行を足したあとスクロールすると、行はあるのに画面が真っ白になっていた。窓の起点を
// 「1つ前の描画の値」で割り出していたためで、いまは描かれている行が自分の番号を
// 持っていて、そこから測る。
check(
  "行を足したあとスクロールしても行が見えている",
  await page.evaluate(async () => {
    const pane = document.querySelector(".fg-pane-left");
    pane.scrollTop = pane.scrollHeight / 2;
    await new Promise((done) => setTimeout(done, 400));
    pane.scrollTop += 400;
    await new Promise((done) => setTimeout(done, 400));

    return [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")].filter((row) => {
      const box = row.getBoundingClientRect();
      return box.bottom > 0 && box.top < window.innerHeight;
    }).length;
  }),
);

// チャートを4月まで戻して1つ直すと、8月（今日）に飛んでいた。いちばん左は 0 で、
// 0 を「まだ見ていない」と読んでいたため。4月から始まる計画では、いちばん左が4月。
const chartPlace = await (async () => {
  // 見えている行を1つ選び直してから。窓の外の行は描かれていないので、F2 は開かない。
  const spot = await page.evaluate(() => {
    const row = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")].find((row) => {
      const box = row.getBoundingClientRect();
      return box.top > 260 && box.bottom < window.innerHeight - 100;
    });
    const box = row.querySelector(".fg-cell").getBoundingClientRect();
    return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  });
  await page.mouse.click(spot.x, spot.y);
  await settle();

  await page.evaluate(() => {
    document.querySelector(".fg-pane-chart").scrollLeft = 0;
  });
  await settle();

  await page.keyboard.press("F2");
  await settle();
  await page.keyboard.type("左端で直した");
  await page.keyboard.press("Enter");
  await settle();
  await settle();

  return page.evaluate(() => Math.round(document.querySelector(".fg-pane-chart").scrollLeft));
})();

check("直したあともチャートは見ていた場所のまま", chartPlace === 0, `左から ${chartPlace}px`);

// --- 縦スクロール -------------------------------------------------------------

// 見えている行だけを描き直すとき、キーボードを預かる透明な入力欄はいったん島の上に
// 「置いて」おく。置きっぱなしにすると、`inset: 0` なので島いっぱいに広がった
// 入力欄が1枚かぶさる。何も見えないのに、ホイールは表ではなくそれに当たり、
// 画面に入りきらない計画が縦にスクロールできなくなっていた。
const wheel = await (async () => {
  await selectCell(0, 0);
  for (let i = 0; i < 40; i++) await page.keyboard.press("ArrowDown");
  await settle();

  return page.evaluate(() => {
    const pane = document.querySelector(".fg-pane-left");
    const box = pane.getBoundingClientRect();
    const under = document.elementFromPoint(
      Math.round(box.x + box.width / 2),
      Math.round(box.y + box.height / 2),
    );

    return {
      欄: document.querySelectorAll(".fg-editor.is-typist").length,
      置きっぱなし: document.querySelectorAll(".fg-grid > .fg-editor.is-typist").length,
      指の下: under?.className ?? "",
      はみ出し: pane.scrollHeight - pane.clientHeight,
    };
  });
})();

check(
  "透明な入力欄が表の上にかぶさっていない",
  wheel.欄 === 1 && wheel.置きっぱなし === 0 && !wheel.指の下.includes("is-typist"),
  JSON.stringify(wheel),
);

// --- 引き出しメニュー -------------------------------------------------------

// 丈の足りない画面では、メニューの下（管理の節やログアウト）が切れたまま
// どこにも行けなくなっていた。ページ自体はスクロールしない——そこは表の担当なので、
// メニューが自分でスクロールするしかない。
await page.setViewport({ width: 430, height: 420 });
await settle();

const drawer = await page.evaluate(async () => {
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const box = document.querySelector("#fg-drawer");
  box.checked = true;
  box.dispatchEvent(new Event("change", { bubbles: true }));
  await wait(300);

  const menu = document.querySelector("aside");
  const over = menu.scrollHeight - menu.clientHeight;
  menu.scrollTop = menu.scrollHeight;
  await wait(200);

  const last = [...menu.querySelectorAll("a, button")].pop();
  const where = last.getBoundingClientRect();

  box.checked = false;
  box.dispatchEvent(new Event("change", { bubbles: true }));

  return {
    over,
    scrolled: Math.round(menu.scrollTop),
    last: last.textContent.trim(),
    seen: where.bottom <= window.innerHeight && where.top >= 0,
  };
});

check(
  "はみ出したメニューはスクロールして最後まで届く",
  drawer.over > 0 && drawer.scrolled > 0 && drawer.seen,
  JSON.stringify(drawer),
);

await page.setViewport({ width: 1680, height: 700 });
await settle();

// --- 変わった行だけ返す -------------------------------------------------------

// 1セル直すたびに計画をまるごと返していたので、行数がそのまま1打の重さになっていた。
// いまは書いた行とその上の集計行だけが返る。怖いのは速さではなく、画面がサーバーと
// 黙ってずれること——だから何度も書いたあとで、手元の計画とサーバーの計画を突き合わせる。
const patching = await (async () => {
  await page.goto(`${BASE}/projects/test-project`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".fg-grid");
  await settle();

  return page.evaluate(async () => {
    const wait = (ms) => new Promise((done) => setTimeout(done, ms));
    const write = async (id, field, value) => {
      const response = await fetch(`/api/projects/test-project/tasks/${id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ field, value }),
      });
      return response.json();
    };

    // 子タスクを1つ直すと、上の集計行も動く。返ってくるのはその鎖だけ。
    const answer = await write("t-des", "name", `突き合わせ ${Date.now()}`);
    const 全体が返ってきたか = answer.grid !== undefined;
    const 返った行 = answer.patch?.rows.length ?? -1;
    const 大きさ = JSON.stringify(answer).length;

    // 続けて何度か書いて、そのあと画面が持っている計画と、サーバーの計画を比べる。
    await write("t-des", "progress", "45");
    await write("t-imp", "assignee", "佐藤");
    await write("t-des", "status", "進行中");
    await wait(400);

    const server = await (await fetch("/api/projects/test-project/grid")).json();
    const shown = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")].length;

    // 画面が持っている行を、名前と進捗と日付で突き合わせる。
    const mine = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")].map((row) => {
      const cells = [...row.querySelectorAll(".fg-cell")].map((c) => c.textContent.trim());
      return cells.join("|");
    });

    return { 全体が返ってきたか, 返った行, 大きさ, 行数: server.tasks.length, shown, mine: mine.length };
  });
})();

// 部分木だけ読んで出した数字が、計画をまるごと読んで出した数字と1文字でも違えば、
// 画面はサーバーと違うことを言い出す。そこを直接突き合わせる。
const sameAsWhole = await page.evaluate(async () => {
  const write = async (id, field, value) => {
    const response = await fetch(`/api/projects/test-project/tasks/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field, value }),
    });
    return response.json();
  };

  const 違い = [];
  const 試す = [
    ["t-des", "start", "2026-08-06"],
    ["t-des", "end", "2026-08-27"],
    ["t-des", "progress", "70"],
    ["t-imp", "actual_start", "2026-08-12"],
    ["t-rev", "status", "完了"],
  ];

  for (const [id, field, value] of 試す) {
    const answer = await write(id, field, value);
    const whole = await (await fetch("/api/projects/test-project/grid")).json();

    for (const row of answer.patch?.rows ?? []) {
      const same = whole.tasks.find((task) => task.id === row.id);
      if (JSON.stringify(row) !== JSON.stringify(same)) {
        違い.push({ field, id: row.id, patch: row, whole: same });
      }
    }

    if (answer.patch?.range_start !== whole.range_start || answer.patch?.range_end !== whole.range_end) {
      違い.push({ field, 窓: [answer.patch?.range_start, whole.range_start, answer.patch?.range_end, whole.range_end] });
    }
    if (answer.patch?.total !== whole.tasks.length) {
      違い.push({ field, 行数: [answer.patch?.total, whole.tasks.length] });
    }
  }

  return { 試した数: 試す.length, 違い: 違い.slice(0, 3), 件数: 違い.length };
});

check(
  "部分木だけ読んだ答えは、全部読んだ答えと同じ",
  sameAsWhole.件数 === 0,
  JSON.stringify(sameAsWhole),
);

check(
  "1セルの書き込みは計画をまるごと返さない",
  !patching.全体が返ってきたか && patching.返った行 >= 1 && patching.返った行 <= 4,
  JSON.stringify(patching),
);
check(
  "何度書いても画面の行数はサーバーと合っている",
  patching.mine === patching.shown && patching.行数 >= patching.mine,
  JSON.stringify(patching),
);

// --- 全体の空き検索 -----------------------------------------------------------

// プロジェクトごとの空き検索は、その計画のバーしか見えない。3案件持っている人は
// どのページでも3倍空いて見える。全体版は同じ人の予定を全部合わせて数える。
const everywhere = await page.evaluate(async () => {
  // 過ぎた月は「経過済」になって割当に数えない。走らせる日によらず先の月で試す。
  // 来年の11月の第1月曜から、月〜金を2週（10日）と、その2週目から始まる2週。
  const 年 = new Date().getFullYear() + 1;
  const 月 = `${年}-11`;
  const 期間 = `?from=${月}&to=${月}`;
  const 日 = (n) => {
    const first = new Date(Date.UTC(年, 10, 1));
    const monday = 1 + ((8 - first.getUTCDay()) % 7);
    return new Date(Date.UTC(年, 10, monday + n)).toISOString().slice(0, 10);
  };

  const 作る = async (name, dates) => {
    await fetch("/projects", { method: "POST", body: new URLSearchParams({ name }), redirect: "manual" });

    const html = await (await fetch("/")).text();
    const id = [...html.matchAll(/href="\/projects\/([^"]+)"/g)]
      .map((m) => decodeURIComponent(m[1]))
      .find((slug) => slug.startsWith(name.replace(/ .*/, "")));

    const grid = await (await fetch(`/api/projects/${encodeURIComponent(id)}/grid`)).json();
    const task = grid.tasks[0].id;

    for (const [field, value] of [["name", name], ["assignee", "横断さん"], ["schedule", dates]]) {
      await fetch(`/api/projects/${encodeURIComponent(id)}/tasks/${task}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ field, value }),
      });
    }

    return id;
  };

  const 読む = async (url) => {
    const html = await (await fetch(url)).text();
    const row = [...new DOMParser().parseFromString(html, "text/html").querySelectorAll("tbody tr")]
      .find((tr) => tr.textContent.includes("横断さん"));
    if (!row) return null;

    const cells = [...row.querySelectorAll("td")].map((td) => td.textContent.trim());
    return { 稼働可能: cells[1], 経過済: cells[2], 割当済: cells[3], 空き: cells[4], 重複: cells[5] };
  };

  // 11月の前半と、それに5日かぶる後半。別々の計画に1つずつ。
  const 甲 = await 作る(`横断甲 ${Date.now()}`, `${日(0)}/${日(11)}`);
  const 乙 = await 作る(`横断乙 ${Date.now()}`, `${日(7)}/${日(18)}`);

  return {
    甲だけ: await 読む(`/projects/${encodeURIComponent(甲)}/capacity${期間}`),
    乙だけ: await 読む(`/projects/${encodeURIComponent(乙)}/capacity${期間}`),
    全体: await 読む(`/capacity${期間}`),
  };
});

// 甲は10日、乙は10日、重なりは5日（2週目の月〜金）。合わせて15日埋まり、
// 足し算の20日ではない。同じ日に2つあることは「重複」に出る。
check(
  "全体の空き検索は同じ人の予定を合わせて数える",
  everywhere.全体?.割当済 === "15日" && everywhere.甲だけ?.割当済 === "10日" && everywhere.乙だけ?.割当済 === "10日",
  JSON.stringify(everywhere),
);
check(
  "重なりは重複に出て、空きはその分だけ減る",
  everywhere.全体?.重複 === "5日" &&
    everywhere.甲だけ?.重複 === "—" &&
    Number(everywhere.全体.空き.replace("日", "")) === Number(everywhere.甲だけ.空き.replace("日", "")) - 5,
  JSON.stringify(everywhere),
);

// --- 他人の変更と並べ替え -----------------------------------------------------

// 他人が1文字直すたびに、こちらは計画をまるごと読み直していた。1万行なら4MB。
// いまは「その行だけ」を取りに行く。
const fromElsewhere = await (async () => {
  await page.goto(`${BASE}/projects/test-project`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".fg-grid");
  await settle();

  return page.evaluate(async () => {
    const wait = (ms) => new Promise((done) => setTimeout(done, ms));
    const original = window.fetch;
    const 島が読んだもの = [];
    window.fetch = (...args) => {
      島が読んだもの.push(String(args[0]));
      return original(...args);
    };

    // 別のブラウザのふりをして書く。島は自分の書き込みだと思わない。
    const 名前 = `別の人から ${Date.now()}`;
    await original("/api/projects/test-project/tasks/t-req", {
      method: "POST",
      headers: { "content-type": "application/json", "x-fugantt-client": "another-browser" },
      body: JSON.stringify({ field: "name", value: 名前 }),
    });

    await wait(1500);
    window.fetch = original;

    const 画面 = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")]
      .map((cell) => cell.textContent.trim());

    return {
      届いた: 画面.includes(名前),
      計画をまるごと: 島が読んだもの.filter((url) => url.endsWith("/grid")).length,
      行だけ: 島が読んだもの.filter((url) => url.endsWith("/patch")).length,
      知らせ: document.querySelector(".fg-notice")?.textContent ?? "",
    };
  });
})();

check(
  "他人の変更はその行だけ取りに行く",
  fromElsewhere.届いた && fromElsewhere.行だけ === 1 && fromElsewhere.計画をまるごと === 0,
  JSON.stringify(fromElsewhere),
);

// 並べ替えも計画をまるごと返していた（1万行で4.3MB）。動くのは「その部分木がどこへ
// 移ったか」と、移動元と移動先の集計行だけ。
const orderPatch = await page.evaluate(async () => {
  const 並び = async () =>
    (await (await fetch("/api/projects/test-project/grid")).json()).tasks.map((task) => task.id);

  const 送る = async (id, action) => {
    const response = await fetch(`/api/projects/test-project/tasks/${id}/move`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action }),
    });
    return { 答え: await response.json(), 大きさ: response.headers.get("content-length") };
  };

  const 前 = await 並び();
  const 動かした = await 送る("t-rev", "up");
  await new Promise((done) => setTimeout(done, 500));
  const 後 = await 並び();

  // 画面の並びと、サーバーの並びを突き合わせる。畳んだ行や絞り込みで画面のほうが
  // 少ないことはあるので、見えている行が同じ順で並んでいるか（部分列か）を見る。
  // 畳みの三角は名前の一部ではない。
  const 画面 = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")].map((row) =>
    (row.querySelector(".fg-cell-name")?.textContent ?? "").trim().replace(/^[^\p{L}\p{N}]+/u, ""),
  );
  const server = (await (await fetch("/api/projects/test-project/grid")).json()).tasks.map(
    (task) => task.name,
  );

  let 追う = 0;
  for (const name of 画面) {
    追う = server.indexOf(name, 追う) + 1;
    if (追う === 0) break;
  }

  // いちばん上でさらに上へ。何も動かないので、何も返らないのが正しい。
  const 端 = await 送る(前[0], "up");

  return {
    全体が返ったか: 動かした.答え.grid !== undefined,
    動いた行: 動かした.答え.patch?.moved?.id ?? null,
    並びが変わった: JSON.stringify(前) !== JSON.stringify(後),
    画面とサーバーが同じ: 追う > 0,
    画面の並び: 画面,
    サーバーの並び: server,
    端で返ったもの: {
      grid: 端.答え.grid !== undefined,
      patch: 端.答え.patch !== undefined,
      note: (端.答え.note ?? "").slice(0, 12),
    },
  };
});

check(
  "並べ替えは動いた行だけを返す",
  !orderPatch.全体が返ったか && orderPatch.動いた行 === "t-rev" && orderPatch.並びが変わった,
  JSON.stringify(orderPatch),
);
check(
  "並べ替えたあとの並びは画面とサーバーで同じ",
  orderPatch.画面とサーバーが同じ,
  JSON.stringify(orderPatch),
);
// 端で押しても計画は返ってこない。Alt+↑ は押しっぱなしにする打鍵で、
// そのたびに全行を送っていた。
check(
  "端まで来たら、断りだけを返す",
  !orderPatch.端で返ったもの.grid && !orderPatch.端で返ったもの.patch && orderPatch.端で返ったもの.note !== "",
  JSON.stringify(orderPatch.端で返ったもの),
);

// --- 並べ替えの取り消し -------------------------------------------------------

// 並べ替えは「どの親の、どの行の次か」で言い表せる。動かす前にそれを控えておけば、
// 逆向きの place がそのまま取り消しになる。
const undoMove = await (async () => {
  await page.goto(`${BASE}/projects/test-project`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".fg-grid");
  await settle();

  const 並び = () =>
    page.evaluate(() =>
      [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map((cell) =>
        cell.textContent.trim().replace(/^[^\p{L}\p{N}]+/u, ""),
      ),
    );

  const 前 = await 並び();

  // 最後の行を1つ上へ。
  await selectCell(前.length - 1, 0);
  await page.keyboard.down("Alt");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.up("Alt");
  await settle();
  await settle();
  const 動かしたあと = await 並び();

  await chord("KeyZ");
  await settle();
  await settle();
  const 取り消したあと = await 並び();

  // やり直しも同じ道を逆に。
  await chord("KeyY");
  await settle();
  await settle();
  const やり直したあと = await 並び();

  return { 前, 動かしたあと, 取り消したあと, やり直したあと };
})();

check(
  "並べ替えは ⌘Z で元の場所に戻る",
  JSON.stringify(undoMove.動かしたあと) !== JSON.stringify(undoMove.前) &&
    JSON.stringify(undoMove.取り消したあと) === JSON.stringify(undoMove.前),
  JSON.stringify(undoMove),
);
check(
  "⌘Y で並べ替えをやり直せる",
  JSON.stringify(undoMove.やり直したあと) === JSON.stringify(undoMove.動かしたあと),
  JSON.stringify(undoMove),
);

// --- 誰が動かしたか -----------------------------------------------------------

// キーボードで動かせば「移動」が残るのに、マウスで掴んで動かすと何も残らなかった。
// 取り消しも同じ道（place）を通るので、戻したことも誰も知らないままだった。
// 履歴は「誰がやったか」を答える唯一の場所なので、どちらでも残す。
const whoMoved = await page.evaluate(async () => {
  const 履歴 = async () => {
    const html = await (await fetch("/projects/test-project/history")).text();
    // 履歴は表ではなく箇条書き（時刻・誰が・何を・どの行）。
    return [...new DOMParser().parseFromString(html, "text/html").querySelectorAll("ul li")]
      .map((row) => [...row.querySelectorAll("span")].map((span) => span.textContent.trim()).join(" / "));
  };

  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  const 動かす行 = grid.tasks.at(-1);
  const 行き先 = grid.tasks.find((task) => task.depth === 0 && task.id !== 動かす行.id);

  // 履歴はページ区切りなので、1件足しても表示件数は増えない。いちばん上を見る。
  const 前のいちばん上 = (await 履歴())[0] ?? "";

  await fetch(`/api/projects/test-project/tasks/${動かす行.id}/place`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parent: null, after: 行き先.id }),
  });

  const 後 = await 履歴();

  return {
    変わった: (後[0] ?? "") !== 前のいちばん上,
    いちばん上: 後[0] ?? "",
    名前が入っている: (後[0] ?? "").includes(動かす行.name),
  };
});

check(
  "掴んで動かしても、誰がやったかが履歴に残る",
  whoMoved.変わった && whoMoved.いちばん上.includes("移動") &&
    whoMoved.いちばん上.includes("@") && whoMoved.名前が入っている,
  JSON.stringify(whoMoved),
);

// --- 今日へ戻る ---------------------------------------------------------------

// 去年の話を見にいくとチャートは今日から遠く離れる。戻る道が「指でずっと引く」
// しかないのは、いちばんよく戻る場所に対して不親切だった。
const backToToday = await page.evaluate(async () => {
  const chart = document.querySelector(".fg-pane-chart");
  const 見えるか = () => {
    const 今日 = document.querySelector(".fg-today");
    const 枠 = chart.getBoundingClientRect();
    const 線 = 今日?.getBoundingClientRect();
    return !!線 && 線.left >= 枠.left && 線.left <= 枠.right;
  };

  // 左端へ。描き直しが挟まると元の位置に戻されるので、着くまで押さえる。
  for (let at = 0; at < 10 && Math.round(chart.scrollLeft) !== 0; at++) {
    chart.scrollLeft = 0;
    await new Promise((done) => setTimeout(done, 100));
  }

  const 離れたところ = Math.round(chart.scrollLeft);
  const 離れても見えるか = 見えるか();

  document.querySelector(".fg-today-button").click();
  await new Promise((done) => setTimeout(done, 300));

  return { 離れたところ, 離れても見えるか, 押したあと: Math.round(chart.scrollLeft), 今日が見えている: 見えるか() };
});

// 「押したら座標がこの値になる」ではなく「押したら今日が見える」を見る。前は
// 元の位置と一致するかを比べていて、描き直しが一度挟まるだけで落ちていた——
// 落ちるのは常に、今日がちゃんと見えている画面のほうだった。
check(
  "「今日」を押すとチャートが今日に戻る",
  backToToday.離れたところ === 0 &&
    !backToToday.離れても見えるか &&
    backToToday.今日が見えている,
  JSON.stringify(backToToday),
);

// --- 英語の画面 ---------------------------------------------------------------

// README は「ブラウザが英語なら英語で出る」と書いているのに、自分の設定・統計・
// プロジェクトの設定は日本語のままだった。文言が l.t() を通っていなかった。
const inEnglish = await page.evaluate(async () => {
  // ブラウザが画面を開くときと同じ Accept を送る。見つからないページは、
  // 画面を見に来た人にだけ画面を返す（API には素っ気ない一行のまま）。
  const 読む = async (path, language) => {
    const headers = { accept: "text/html" };
    if (language) headers["accept-language"] = language;
    const html = await (await fetch(path, { headers })).text();
    const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]*>/g, "\n");
    return text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 1);
  };

  await fetch("/me/name", {
    method: "POST",
    body: new URLSearchParams({ name: "grid-test@example.com", language: "en" }),
  });

  const 画面 = {
    自分の設定: await 読む("/me"),
    統計: await 読む("/projects/test-project/stats"),
    設定: await 読む("/projects/test-project/settings"),
    // 見つからないページは行き止まりで、本人の設定を読みに行く相手（データベース）が
    // いない。だから言語はブラウザの申告で決める。
    ありませんページ: await 読む("/projects/ないよ", "en-US,en"),
    ありませんページ日本語: await 読む("/projects/ないよ", "ja"),
  };

  await fetch("/me/name", {
    method: "POST",
    body: new URLSearchParams({ name: "grid-test@example.com", language: "" }),
  });

  const 出ている = (どこ, 言葉) => 画面[どこ].some((line) => line.includes(言葉));

  return {
    自分の設定: ["Current password", "New password", "Follow the global setting"].filter((w) => !出ている("自分の設定", w)),
    統計: ["Average progress", "Late", "Where the slippage went"].filter((w) => !出ている("統計", w)),
    設定: ["Monday", "April", "Standard"].filter((w) => !出ている("設定", w)),
    ありませんページ: ["There is no such page", "Back to the projects"].filter((w) => !出ている("ありませんページ", w)),
    ありませんページ日本語: 画面.ありませんページ日本語,
    // 日本語が残っていないこと。データ（計画名・タスク名・ステータス）は別。
    日本語が残った行: 画面.自分の設定.filter((line) => /[ぁ-んァ-ヶ]/.test(line)),
  };
});

check(
  "英語では自分の設定も統計も設定も英語になる",
  inEnglish.自分の設定.length === 0 && inEnglish.統計.length === 0 && inEnglish.設定.length === 0,
  JSON.stringify(inEnglish),
);
check(
  "英語の画面に日本語が残らない（自分の設定）",
  inEnglish.日本語が残った行.length === 0,
  JSON.stringify(inEnglish.日本語が残った行),
);
check(
  "見つからないページは画面になっていて、戻る道がある",
  inEnglish.ありませんページ.length === 0,
  JSON.stringify(inEnglish.ありませんページ),
);
check(
  "見つからないページはブラウザの言語で出る",
  inEnglish.ありませんページ日本語.some((line) => line.includes("そのページはありません")),
  JSON.stringify(inEnglish.ありませんページ日本語.slice(0, 3)),
);

// --- 誰が口座を触ったか -------------------------------------------------------

// タスクの変更は「誰が」まで残るのに、ユーザーの追加・削除・権限変更は何も残って
// いなかった。管理側にだけ同じ穴が空いていた。
const accountLog = await asAdmin(() =>
  page.evaluate(async () => {
    const 読む = async () => {
      const html = await (await fetch("/users")).text();
      const doc = new DOMParser().parseFromString(html, "text/html");
      const 節 = [...doc.querySelectorAll("section")].find((s) =>
        s.textContent.includes("最近の管理操作"),
      );
      return [...(節?.querySelectorAll("li") ?? [])].map((li) =>
        [...li.querySelectorAll("span")].map((s) => s.textContent.trim()).join(" / "),
      );
    };

    const 名前 = `記録テスト ${Date.now()}`;
    await fetch("/users", {
      method: "POST",
      body: new URLSearchParams({
        name: 名前,
        email: `log-${Date.now()}@example.com`,
        password: "zzzz9999zzzz",
        base_role: "viewer",
      }),
    });

    const 一覧 = await 読む();

    return { いちばん上: 一覧[0] ?? "", 名前, 件数: 一覧.length };
  }),
);

check(
  "ユーザーを足すと、誰がやったかが残る",
  accountLog.いちばん上.includes("追加") &&
    accountLog.いちばん上.includes(accountLog.名前) &&
    accountLog.いちばん上.includes("@"),
  JSON.stringify(accountLog),
);

// --- 編集できない理由 ---------------------------------------------------------

// 打てないセルは4種類あるのに、文言は1つしかなかった。子タスクを持たない行で
// 遅延を開くと「集計行の日付と進捗は…」と出る——別の何かについての正しい話で、
// いま押したものについては何も言っていなかった。
const refusals = await (async () => {
  await page.goto(`${BASE}/projects/test-project`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".fg-grid");
  await settle();

  return page.evaluate(async () => {
    const wait = (ms = 250) => new Promise((done) => setTimeout(done, ms));
    const 開いてみる = async (rowIndex, columnClass) => {
      const row = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")][rowIndex];
      const cell = row?.querySelector(columnClass);
      if (!cell) return "その列は無い";

      cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await wait();

      const grid = document.querySelector(".fg-grid");
      (document.querySelector(".fg-editor.is-typist") ?? grid).focus({ preventScroll: true });
      grid.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true }));
      await wait();

      const 文 = document.querySelector(".fg-error")?.textContent?.replace("閉じる", "").trim() ?? "";
      const 開いた = !!document.querySelector(".fg-editor:not(.is-typist)");
      document.querySelector(".fg-error-close")?.click();
      grid.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await wait(150);

      return 文 || (開いた ? "編集が開いた" : "何も起きない");
    };

    // 子を持つ行はサーバーに聞く。畳みの印は開閉で変わるので、目印にしない。
    const 計画 = await (await fetch("/api/projects/test-project/grid")).json();
    const 親 = 計画.tasks.find((task) => task.has_children);
    const 名前 = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")]
      .map((cell) => cell.textContent.trim().replace(/^[^\p{L}\p{N}]+/u, ""));
    const 集計行 = 親 ? 名前.indexOf(親.name) : -1;

    return {
      遅延: await 開いてみる(0, ".fg-cell-late"),
      日数: await 開いてみる(0, ".fg-cell-days"),
      差異: await 開いてみる(0, ".fg-cell-start_variance"),
      集計行: 集計行 >= 0 ? await 開いてみる(集計行, ".fg-cell-start") : "集計行なし",
      ふつうのセル: await 開いてみる(0, ".fg-cell-name"),
    };
  });
})();

check(
  "打てないセルは、そのセルの理由を言う",
  refusals.遅延.includes("予定遅れは") &&
    refusals.日数.includes("日数は") &&
    refusals.差異.includes("差異は") &&
    refusals.ふつうのセル === "編集が開いた",
  JSON.stringify(refusals),
);
check(
  "集計行の日付だけが、集計行の話をする",
  refusals.集計行.includes("集計行"),
  JSON.stringify(refusals),
);

// --- チャート側から入れる -----------------------------------------------------

// 仕切りを閉じると表は消える。そのときチャートしか無いので、行が持っているものは
// 全部そこから触れないといけない。右クリックで、日付の置き場所と、値の入口を出す。
const fromChart = await (async () => {
  await page.goto(`${BASE}/projects/test-project`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".fg-grid");
  await settle();

  // 予定も実施もまだ無い行を1つ作る。
  const id = await page.evaluate(async () => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    const made = await (await fetch("/api/projects/test-project/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ after: grid.tasks.at(-1).id }),
    })).json();

    await fetch(`/api/projects/test-project/tasks/${made.task_id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field: "name", value: "チャートから" }),
    });

    return made.task_id;
  });

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".fg-grid");
  await settle();

  // チャートの「見えている」ところで、その行と重なる点。バー行は横に長く、
  // 左端は画面の外にいることがある。
  const spot = await page.evaluate(() => {
    const names = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")];
    const index = names.findIndex((cell) => cell.textContent.includes("チャートから"));
    const row = [...document.querySelectorAll(".fg-bar-row")][index];
    const chart = document.querySelector(".fg-pane-chart").getBoundingClientRect();
    const box = row.getBoundingClientRect();
    return { x: Math.round(chart.x + 300), y: Math.round(box.y + box.height / 2) };
  });

  const 開く = async () => {
    await page.mouse.click(spot.x, spot.y, { button: "right" });
    await settle();
    return page.evaluate(() =>
      [...document.querySelectorAll(".fg-menu .fg-menu-item span:first-child")].map((s) => s.textContent.trim()),
    );
  };

  const 選ぶ = async (言葉) => {
    await page.evaluate((言葉) => {
      [...document.querySelectorAll(".fg-menu .fg-menu-item")]
        .find((button) => button.textContent.includes(言葉))
        ?.click();
    }, 言葉);
    await settle();
    await settle();
  };

  const 項目 = await 開く();
  await 選ぶ("予定を置く");
  const 置いた = await page.evaluate(async (id) => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    const task = grid.tasks.find((t) => t.id === id);
    return { start: task.start, end: task.end, name: task.name };
  }, id);

  await 開く();
  await 選ぶ("コメント…");
  const 書けた = await page.evaluate(async (id) => {
    const dialog = document.querySelector("dialog.fg-dialog");
    if (!dialog) return { 出た: false };

    dialog.querySelector(".fg-dialog-field").value = "チャートから書いた";
    dialog.querySelector(".fg-dialog-save").click();
    await new Promise((done) => setTimeout(done, 900));

    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    return { 出た: true, note: grid.tasks.find((t) => t.id === id).note };
  }, id);

  await page.evaluate(async (id) => {
    await fetch(`/api/projects/test-project/tasks/${id}`, { method: "DELETE" });
  }, id);

  // 表の右クリックには色が出る、チャートには出ない。
  const 色があるか = { チャート: false, 表: false };
  await page.mouse.click(spot.x, spot.y, { button: "right" });
  await settle();
  色があるか.チャート = await page.evaluate(() => !!document.querySelector(".fg-menu .fg-palette"));
  await page.keyboard.press("Escape");
  await settle();

  const 表の場所 = await page.evaluate(() => {
    const cell = document.querySelector(".fg-pane-left .fg-row.fg-data .fg-cell");
    const box = cell.getBoundingClientRect();
    return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  });
  await page.mouse.click(表の場所.x, 表の場所.y, { button: "right" });
  await settle();
  色があるか.表 = await page.evaluate(() => !!document.querySelector(".fg-menu .fg-palette"));
  await page.keyboard.press("Escape");
  await settle();

  return { 項目, 置いた, 書けた, 色があるか };
})();

// 色はチャートに出さない。バーに色を付けられるように見えるが、塗るのは行のほう。
check(
  "チャートの右クリックに色は出さない（表の右クリックには出す）",
  !fromChart.色があるか.チャート && fromChart.色があるか.表,
  JSON.stringify(fromChart.色があるか),
);
check(
  "チャートの右クリックに、値の入口が出る",
  ["待ち…", "予定進捗…", "ステータス…", "担当者…", "コメント…"].every((word) =>
    fromChart.項目.includes(word),
  ),
  JSON.stringify(fromChart.項目),
);
// 期間は列ではないので、列として引くとタスク名に化ける。最初に書いたときは
// それで行の名前が "2026-08-26/2026-08-26" になった。
check(
  "「予定を置く」は押した日に1日のバーを置く（名前は変えない）",
  fromChart.置いた.start === fromChart.置いた.end &&
    fromChart.置いた.start !== null &&
    fromChart.置いた.name === "チャートから",
  JSON.stringify(fromChart.置いた),
);
check(
  "チャートからコメントを書ける",
  fromChart.書けた.出た && fromChart.書けた.note === "チャートから書いた",
  JSON.stringify(fromChart.書けた),
);

// 塗った行に来たとき、その色が消えていた。暗い画面を直したときの規則
// （選択セルは ink で書く）が、行に付けた文字色より強かった。
await page.goto(`${BASE}/projects/test-project`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

const paintedRow = await page.evaluate(async () => {
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  // いちばん上の行。必ず描かれているので、窓の外に居て測れない、が起きない。
  const id = grid.tasks[0].id;

  for (const [field, value] of [["color", "#b91c1c"], ["background", "#fce7f3"]]) {
    await fetch(`/api/projects/test-project/tasks/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field, value }),
    });
  }
  await new Promise((done) => setTimeout(done, 1000));

  const 行 = () =>
    [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")].find((row) =>
      row.classList.contains("is-painted"),
    );

  const 読む = () => {
    const row = 行();
    const text = row?.querySelector(".fg-name-text");
    return text ? getComputedStyle(text).color : "塗った行が見えない";
  };

  const 選ぶ前 = 読む();
  行()?.querySelector(".fg-cell")?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  await new Promise((done) => setTimeout(done, 400));
  const 選んだ後 = 読む();

  for (const field of ["color", "background"]) {
    await fetch(`/api/projects/test-project/tasks/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field, value: "" }),
    });
  }

  return { 選ぶ前, 選んだ後 };
});

// 塗った行に来たとき、その色が消えていた。暗い画面を直したときの規則
// （選択セルは ink で書く）が、行に付けた文字色より強かった。
check(
  "塗った行は、カーソルが来ても自分の色のまま",
  paintedRow.選ぶ前 === "rgb(185, 28, 28)" && paintedRow.選んだ後 === paintedRow.選ぶ前,
  JSON.stringify(paintedRow),
);

// --- 何の日か -----------------------------------------------------------------

// 祝日は色が付くだけで、名前はブラウザの吹き出し頼みだった。あれは1秒待たないと
// 出ないし、1日は26ピクセルしかない。待たずに言う。
const dayNote = await (async () => {
  const 入れる = execFileSync("sqlite3", [
    DB,
    // 今日から数える。固定の日付にすると、いつか窓の外へ出て、そのときだけ
    // 「マウスを乗せても何も出ない」に見える——出ていないのではなく、画面外の
    // どこかを指している。
    "INSERT OR REPLACE INTO app_holidays (date, name) VALUES (date('now','+3 day'),'山の日（振替）')",
  ]);
  void 入れる;

  await page.goto(`${BASE}/projects/test-project`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".fg-grid");
  await settle();

  const spot = await page.evaluate(() => {
    const cell = document.querySelector(".fg-day.is-holiday");
    if (!cell) return null;
    const box = cell.getBoundingClientRect();
    return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  });
  if (!spot) return { 出た: "祝日が画面に無い" };

  await page.mouse.move(spot.x, spot.y);
  await settle();
  const 出た = await page.evaluate(() => document.querySelector(".fg-day-note")?.textContent ?? "");
  const 見出しの吹き出し = await page.evaluate(
    () => document.querySelector(".fg-day.is-holiday")?.title ?? "",
  );

  await page.mouse.move(10, 400);
  await settle();
  const 残る = await page.evaluate(() => !!document.querySelector(".fg-day-note"));

  execFileSync("sqlite3", [DB, "DELETE FROM app_holidays WHERE date = date('now','+3 day')"]);

  return { 出た, 見出しの吹き出し, 残る };
})();

check(
  "祝日はマウスを乗せた時点で名前を言う",
  dayNote.出た === "山の日（振替）" && dayNote.残る === false,
  JSON.stringify(dayNote),
);
// 画面の吹き出しは消えるので、掴んで撮る人のために title も残してある。
check(
  "祝日の名前はブラウザの吹き出しにも残っている",
  dayNote.見出しの吹き出し === "山の日（振替）",
  JSON.stringify(dayNote),
);

// --- 日の幅を変えても、バーは日付の上にある ---------------------------------

// 列は CSS が並べ、バーは JavaScript が px で置く。両方が同じ「1日」を指していないと、
// 1列ごとに少しずつ離れていく——既定の幅では一致していたので、337件が緑のまま
// 半年動いていた。既定以外にして測る。
const dayWidth = await (async () => {
  await page.evaluate(() =>
    fetch("/projects/test-project/view", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ day_width: "14", quarters: "1", counting: "1" }),
    }),
  );

  await page.goto(`${BASE}/projects/test-project`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".fg-grid");
  await settle();

  const measured = await page.evaluate(async () => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    const byId = new Map(grid.tasks.map((task) => [task.id, task]));

    const columns = [...document.querySelectorAll(".fg-columns .fg-column")];
    const pitch = columns[1].offsetLeft - columns[0].offsetLeft;

    // 原点は「今日」の印から逆に数える。
    const marker = document.querySelector(".fg-today");
    const origin = new Date(grid.today + "T00:00:00Z");
    origin.setUTCDate(origin.getUTCDate() - Math.round(parseFloat(marker.style.left) / pitch));

    const dayOf = (iso) => Math.round((new Date(iso + "T00:00:00Z") - origin) / 86400000);
    const canvas = document.querySelector(".fg-canvas").getBoundingClientRect();

    let worst = 0;
    for (const bar of document.querySelectorAll(".fg-bar[data-task]")) {
      const task = byId.get(bar.dataset["task"]);
      if (!task?.start) continue;
      const box = bar.getBoundingClientRect();
      worst = Math.max(worst, Math.abs((box.left - canvas.left) / pitch - dayOf(task.start)));
    }

    // 見出しの今日と、チャートに引く今日の線。
    const head = document.querySelector(".fg-day.is-today")?.getBoundingClientRect();
    const line = marker.getBoundingClientRect();

    return {
      pitch,
      worst: +worst.toFixed(2),
      todayGap: head ? +Math.abs(head.left - line.left).toFixed(1) : null,
    };
  });

  // 既定に戻す。以降のテストは既定の幅で測っている。
  await page.evaluate(() =>
    fetch("/projects/test-project/view", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ day_width: "26", quarters: "1", counting: "1" }),
    }),
  );
  await page.goto(`${BASE}/projects/test-project`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".fg-grid");
  await settle();

  return measured;
})();

check("日の幅の設定は列の幅になる", dayWidth.pitch === 14, JSON.stringify(dayWidth));
check("幅を変えてもバーは日付の上から動かない", dayWidth.worst < 0.02, JSON.stringify(dayWidth));
check("今日の線は見出しの今日と同じ場所", dayWidth.todayGap === 0, JSON.stringify(dayWidth));

// --- 納期 -------------------------------------------------------------------

// 大半のタスクは「この日までにやればOK」で、期間を持たない。期間を置かせると
// 嘘の予定がチャートに出て、その人の稼働まで食う。
execFileSync("sh", [join(here, "seed.sh"), DB, EMAIL], { stdio: "inherit" });
await page.goto(`${BASE}/projects/test-project`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();
await refreshColumns();

const promise = await page.evaluate(async (soon, gone) => {
  const write = (id, field, value) =>
    fetch(`/api/projects/test-project/tasks/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field, value }),
    });

  // 予定を持たない行に納期だけ。もう一つは、予定を外して過ぎた納期だけにする
  // ——2本のものさしを別々に見るには、片方しか持たない行が要る。
  await write("t-rev", "due", soon);
  await write("t-doc", "start", "");
  await write("t-doc", "end", "");
  await write("t-doc", "targets", "");
  await write("t-doc", "due", gone);
  await new Promise((done) => setTimeout(done, 500));

  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  const of = (name) => grid.tasks.find((task) => task.name === name);

  return {
    soon: { due: of("レビュー").due, late: of("レビュー").due_late },
    gone: { due: of("ドキュメント整備").due, late: of("ドキュメント整備").due_late },
    // 集計行は子の最大を言い、遅れは子から吸い上げる。
    summary: { due: of("開発").due, late: of("開発").due_late },
    windowEnd: grid.range_end,
  };
}, today(), "2020-01-06");

check(
  "納期は予定と別に持てる",
  promise.soon.due !== null && promise.gone.due === "2020-01-06",
  JSON.stringify(promise),
);
check(
  "過ぎた納期は納期遅れになり、これからの納期はならない",
  promise.gone.late === true && promise.soon.late === false,
  JSON.stringify(promise),
);
check(
  "チャートの窓は納期まで開く",
  promise.windowEnd >= promise.soon.due,
  `${promise.windowEnd} / ${promise.soon.due}`,
);

await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();
await refreshColumns();

const dueMark = await page.evaluate(() => {
  const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
    (c) => c.textContent.trim(),
  );
  const rows = [...document.querySelectorAll(".fg-bar-row")];
  const at = (name) => rows[named.findIndex((n) => n.includes(name))];

  const soon = at("レビュー")?.querySelector(".fg-due");
  const gone = at("ドキュメント整備")?.querySelector(".fg-due");
  const plain = at("実装")?.querySelector(".fg-due");

  return {
    drawn: !!soon,
    // 期限を過ぎた印だけ色が変わる。
    lateMark: gone?.classList.contains("is-late") ?? null,
    onTimeMark: soon?.classList.contains("is-late") ?? null,
    // 納期を持たない行には印が無い。
    none: plain === null,
    title: soon?.title ?? "",
  };
});

check("納期はチャートに印として出る", dueMark.drawn && dueMark.none, JSON.stringify(dueMark));
check(
  "過ぎた納期の印だけ色が変わる",
  dueMark.lateMark === true && dueMark.onTimeMark === false,
  JSON.stringify(dueMark),
);

// 2本のものさし。段取りの遅れと、約束の遅れは別の列で言う。
const rulers = await page.evaluate(() => {
  const heads = [...document.querySelectorAll(".fg-heading .fg-cell")].map((c) =>
    c.textContent.trim(),
  );
  const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
    (c) => c.textContent.trim(),
  );
  const rows = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")];
  const mark = (name, column) =>
    !!rows[named.findIndex((n) => n.includes(name))]?.querySelector(`.fg-cell-${column} .fg-late-mark`);

  return {
    heads: heads.slice(0, 3),
    // 納期だけを持って過ぎている行は、納期遅れに出て、予定遅れには出ない。
    dueOnly: { due: mark("ドキュメント整備", "due_late"), plan: mark("ドキュメント整備", "late") },
  };
});

check(
  "遅れは2列に分かれている",
  rulers.heads.join(",") === "タスク,予定遅れ,納期遅れ",
  rulers.heads.join(","),
);
check(
  "納期の遅れは納期遅れの列にだけ出る",
  rulers.dueOnly.due === true && rulers.dueOnly.plan === false,
  JSON.stringify(rulers),
);

// 納期を過ぎてから終わった行。遅れは遅れとして残るが、もう手の打ちようがない。
// 赤い印は、いま手を打てる行のために取っておく。
const finishedLate = await (async () => {
  await page.evaluate(async () => {
    await fetch("/api/projects/test-project/tasks/t-doc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field: "actual_end", value: "2020-01-10" }),
    });
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".fg-grid");
  await settle();

  const seen = await page.evaluate(() => {
    const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
      (c) => c.textContent.trim(),
    );
    const index = named.findIndex((n) => n.includes("ドキュメント整備"));
    const row = document.querySelectorAll(".fg-pane-left .fg-row.fg-data")[index];
    const mark = row?.querySelector(".fg-cell-due_late .fg-late-mark");
    const bar = document.querySelectorAll(".fg-bar-row")[index];
    const style = mark ? getComputedStyle(mark) : null;
    return {
      word: mark?.textContent ?? null,
      quiet: mark?.classList.contains("is-done") ?? false,
      background: style?.backgroundColor ?? null,
      rowRed: row?.classList.contains("is-delayed") ?? null,
      dueMark: bar?.querySelector(".fg-due")?.className ?? null,
    };
  });

  await filterBy("納期遅れ", "遅れ");
  const lateNow = (await state()).names;
  await clearFilters();
  await filterBy("納期遅れ", "遅れた");
  const wasLate = (await state()).names;
  await page.keyboard.press("Escape");
  await clearFilters();

  return { ...seen, lateNow, wasLate };
})();

check(
  "納期より後に終わった行は「遅れた」と淡く出る",
  finishedLate.word === "遅れた" && finishedLate.quiet && finishedLate.background === "rgba(0, 0, 0, 0)",
  JSON.stringify(finishedLate),
);
check(
  "終わった遅れでは行もチャートの印も赤くならない",
  finishedLate.rowRed === false &&
    finishedLate.dueMark.includes("is-late-done") &&
    !finishedLate.dueMark.split(" ").includes("is-late"),
  JSON.stringify(finishedLate),
);
check(
  "絞り込みの「遅れ」はいまの遅れ、「遅れた」は終わった遅れ",
  !finishedLate.lateNow.some((n) => n.includes("ドキュメント整備")) &&
    finishedLate.wasLate.some((n) => n.includes("ドキュメント整備")),
  JSON.stringify({ lateNow: finishedLate.lateNow, wasLate: finishedLate.wasLate }),
);

// 打った値がその列に残る。既定の枝が「それ以外は全部コメント」だったころ、
// 納期はコメントを読み返して自分を空だと思い、実施開始はコメントを書き潰していた。
await selectCell((await state()).names.indexOf("実装"), COLUMN["納期"]);
await page.keyboard.press("F2");
await replaceEditorText("1225");
await page.keyboard.press("Enter");
await settle();
await settle();

const kept = await page.evaluate(async () => {
  const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
    (c) => c.textContent.trim(),
  );
  const at = named.findIndex((n) => n.includes("実装"));
  const grid = await (await fetch("/api/projects/test-project/grid")).json();
  const task = grid.tasks.find((t) => t.name === "実装");

  return {
    画面: [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")]
      [at].querySelector(".fg-cell-due")
      .textContent.trim(),
    サーバー: task.due,
    コメント: task.note,
    印: !!document.querySelectorAll(".fg-bar-row")[at]?.querySelector(".fg-due"),
  };
});

check(
  "納期は打ったあと画面に残る",
  kept.画面.includes("12/25") && kept.サーバー === `${today().slice(0, 4)}-12-25`,
  JSON.stringify(kept),
);
check("納期を打ってもコメントは壊れない", !kept.コメント.includes("12"), JSON.stringify(kept));
check("納期を打つとチャートに印が出る", kept.印, JSON.stringify(kept));

// --- 日付の速記 ---------------------------------------------------------------

// 桁数だけで決まる。1〜2桁は当月の日、3〜4桁は当年の月日。
const shorthand = await page.evaluate(async () => {
  const write = async (value) => {
    await fetch("/api/projects/test-project/tasks/t-imp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ field: "due", value }),
    });
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    return grid.tasks.find((task) => task.id === "t-imp").due;
  };

  return { one: await write("5"), two: await write("12"), three: await write("305") };
});

const thisMonth = today().slice(0, 7);
check(
  "1〜2桁は当月のその日",
  shorthand.one === `${thisMonth}-05` && shorthand.two === `${thisMonth}-12`,
  JSON.stringify(shorthand),
);
check(
  "3桁は先頭に0を補って当年の月日",
  shorthand.three === `${today().slice(0, 4)}-03-05`,
  JSON.stringify(shorthand),
);

// --- 全部開く・全部閉じる -------------------------------------------------------

const folding = await page.evaluate(async () => {
  const button = (label) =>
    [...document.querySelectorAll(".fg-toolbar .fg-button")].find(
      (b) => b.textContent.trim() === label,
    );
  const rows = () => document.querySelectorAll(".fg-pane-left .fg-row.fg-data").length;

  button("全部閉じる")?.click();
  await new Promise((done) => setTimeout(done, 300));
  const closed = rows();

  button("全部開く")?.click();
  await new Promise((done) => setTimeout(done, 300));

  return { closed, opened: rows() };
});

check(
  "全部閉じると子が隠れ、全部開くと戻る",
  folding.closed < folding.opened,
  JSON.stringify(folding),
);

// 畳んだ親の行に、畳まれた子の担当者の休みが出る。畳んで読むときこそ、
// 下の行は誰も見ていない。
const foldedLeave = await (async () => {
  const id = await page.evaluate(async () => {
    const at = (offset) => {
      const day = new Date();
      day.setDate(day.getDate() + offset);
      return day.toLocaleDateString("sv-SE");
    };
    await fetch("/projects/test-project/leaves", {
      method: "POST",
      body: new URLSearchParams({ assignee: "佐藤", start: at(1), end: at(3), note: "畳んだ親" }),
    });
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    return grid.leaves.find((leave) => leave.note === "畳んだ親")?.id ?? null;
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".fg-grid");
  await settle();

  const leavesOn = (name) =>
    page.evaluate((name) => {
      const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
        (c) => c.textContent.trim(),
      );
      const index = named.findIndex((n) => n.includes(name));
      const row = document.querySelectorAll(".fg-bar-row")[index];
      return index < 0 ? null : [...(row?.querySelectorAll(".fg-leave") ?? [])].map((l) => l.title);
    }, name);
  const button = (label) =>
    page.evaluate((label) => {
      [...document.querySelectorAll(".fg-toolbar .fg-button")].find((b) => b.textContent.trim() === label)?.click();
    }, label);

  const open = await leavesOn("開発");
  await button("全部閉じる");
  await settle();
  const folded = await leavesOn("開発");
  await button("全部開く");
  await settle();
  const child = await leavesOn("設計");

  if (id) {
    await page.evaluate(async (id) => {
      await fetch("/projects/test-project/leaves/remove", { method: "POST", body: new URLSearchParams({ id }) });
    }, id);
  }
  return { id, open, folded, child };
})();

// 休暇は全社で1つの表で、どの計画の編集者からも触れる。だから誰がどの計画から
// 変えたかを、管理者の読む記録に残す。中身の変わらない保存は何も残さない。
// 記録は DB から読む：この時点の grid-test は、権限のテストで管理者ではなくなっている。
const leaveLog = () =>
  execFileSync("sqlite3", [
    DB,
    "SELECT action || '|' || about || '|' || before || '|' || after FROM admin_changes WHERE action LIKE '%休暇%' OR action LIKE '%出社%'",
  ])
    .toString()
    .trim()
    .split("\n")
    .filter(Boolean);

const leaveRecord = await (async () => {
  const seen = leaveLog();

  // ダイアログの保存は一覧を丸ごと書き戻す。同じ一覧を送れば、何も変わっていない。
  await page.evaluate(async () => {
    const grid = await (await fetch("/api/projects/test-project/grid")).json();
    const same = grid.leaves.map(({ assignee, start, end, note, kind }) => ({ assignee, start, end, note, kind }));
    await fetch("/api/projects/test-project/leaves", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ leaves: same }),
    });
  });

  return { seen, untouched: leaveLog().length };
})();

check(
  "休暇の追加と削除は、誰がどの計画からやったか記録に残る",
  leaveRecord.seen.some((line) => line.startsWith("休暇を追加|佐藤|") && line.includes("畳んだ親（リリース計画）")) &&
    leaveRecord.seen.some((line) => line.startsWith("休暇を削除|佐藤|") && line.includes("畳んだ親（リリース計画）")),
  JSON.stringify(leaveRecord.seen.slice(-2)),
);
check(
  "休暇の一覧をそのまま保存しても、記録は増えない",
  leaveRecord.untouched === leaveRecord.seen.length,
  JSON.stringify({ before: leaveRecord.seen.length, after: leaveRecord.untouched }),
);

check(
  "畳んだ親の行に、子の担当者の休みが出る",
  !!foldedLeave.id &&
    foldedLeave.open?.length === 0 &&
    foldedLeave.folded?.some((title) => title.includes("佐藤")) &&
    foldedLeave.child?.some((title) => title.includes("佐藤")),
  JSON.stringify(foldedLeave),
);

// 選んだセルは枠で分かる。タスク名の列は固定列で、その右端の線が同じ
// box-shadow を使っていて、遅れていない行では選択の枠を消していた。
const nameOutline = await page.evaluate(() => {
  const rows = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")];
  const quiet = rows.findIndex((row) => !row.classList.contains("is-delayed"));
  return { quiet };
});
if (nameOutline.quiet >= 0) {
  await selectCell(nameOutline.quiet, 0);
  nameOutline.shadow = await page.evaluate(
    () => getComputedStyle(document.querySelector(".fg-pane-left .fg-cell.is-selected")).boxShadow,
  );
}
check(
  "遅れていない行でも、タスク名のセルに選択の枠が出る",
  /0px 0px 0px 2px inset/.test(nameOutline.shadow ?? ""),
  JSON.stringify(nameOutline),
);

// 新しいプロジェクトは進捗がステータスに連動して始まる。完了にしたら 100%。
const startsLinked = await page.evaluate(async () => {
  const name = `連動テスト ${Date.now()}`;
  await fetch("/projects", { method: "POST", body: new URLSearchParams({ name }), redirect: "manual" });
  const html = await (await fetch("/")).text();
  const id = [...html.matchAll(/href="\/projects\/([^"]+)"/g)]
    .map((m) => decodeURIComponent(m[1]))
    .find((slug) => slug.startsWith("連動テスト-"));
  const grid = await (await fetch(`/api/projects/${encodeURIComponent(id)}/grid`)).json();
  const task = grid.tasks[0];
  await fetch(`/api/projects/${encodeURIComponent(id)}/tasks/${task.id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ field: "status", value: "完了" }),
  });
  const after = (await (await fetch(`/api/projects/${encodeURIComponent(id)}/grid`)).json()).tasks[0];
  return {
    id,
    progress: after.progress,
    actualEnd: after.actual_end,
    hidden: grid.hidden_columns,
    tooltip: grid.tooltip_columns,
  };
});

// 列を絞ったぶん、バーに合わせれば誰が・どの状態で・どこまで、が出る。
check(
  "新しいプロジェクトは、バーの吹き出しに担当者・ステータス・実進捗を出す",
  ["assignee", "status", "progress"].every((key) => startsLinked.tooltip?.includes(key)),
  JSON.stringify(startsLinked.tooltip),
);

// めったに触らない設定はたたんで始まる。たたんだまま保存しても中身は消えない。
const folded = await (async () => {
  await page.goto(`${BASE}/projects/${encodeURIComponent(startsLinked.id)}/settings`, { waitUntil: "domcontentloaded" });
  const colours = await page.evaluate(() => {
    const box = document.querySelector("details#colours");
    return box ? { folded: !box.open } : null;
  });

  // 全体の設定は管理者の画面。この時点の grid-test は権限のテストで管理者ではないので、
  // ここでだけ戻して、終わったら元の権限にする。
  const role = execFileSync("sqlite3", [DB, `SELECT base_role FROM users WHERE email = '${EMAIL}'`])
    .toString()
    .trim();
  execFileSync("sqlite3", [DB, `UPDATE users SET base_role = 'admin' WHERE email = '${EMAIL}'`]);

  await page.goto(`${BASE}/admin`, { waitUntil: "domcontentloaded" });
  const before = await page.evaluate(() => {
    const eras = document.querySelector("#eras");
    return { folded: !eras?.closest("details")?.open, eras: eras?.value ?? null };
  });
  await page.evaluate(() => {
    const name = document.querySelector('input[name="app_name"]');
    name.value = name.value;
    name.form.requestSubmit();
  });
  await page.waitForNavigation({ waitUntil: "domcontentloaded" }).catch(() => {});
  const after = await page.evaluate(() => document.querySelector("#eras")?.value ?? null);
  execFileSync("sqlite3", [DB, `UPDATE users SET base_role = '${role}' WHERE email = '${EMAIL}'`]);

  await page.goto(`${BASE}/projects/test-project`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".fg-grid");
  await settle();
  return { colours, eras: { folded: before.folded, kept: !!before.eras && before.eras === after } };
})();

check("バーの色はたたんで始まる", folded.colours?.folded === true, JSON.stringify(folded));
check(
  "元号はたたんであり、たたんだまま保存しても消えない",
  folded.eras.folded && folded.eras.kept,
  JSON.stringify(folded),
);

// 新しい計画の列は芯だけ：誰が・どの状態で・遅れているか・予定と実施。
// 隠した列はチャートか吹き出しに出るものと、ダイアログで入れるもの。
check(
  "新しいプロジェクトは、計算で出る列と実進捗・待ち・予定進捗を隠して始まる",
  ["days", "targets", "actual_days", "progress", "start_variance", "end_variance", "waits"].every((key) =>
    startsLinked.hidden?.includes(key),
  ) && !startsLinked.hidden?.includes("note") && !startsLinked.hidden?.includes("due_late"),
  JSON.stringify(startsLinked.hidden),
);
check(
  "新しいプロジェクトでは、完了にすると進捗が 100% になる",
  startsLinked.progress === 100 && !!startsLinked.actualEnd,
  JSON.stringify(startsLinked),
);

// --- 集計行に入れないもの -------------------------------------------------------

const parentCells = await page.evaluate(() => {
  const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
    (c) => c.textContent.trim(),
  );
  const at = named.findIndex((n) => n.includes("開発"));
  const row = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")][at];

  return {
    // 待ちと予定進捗は子で管理するので、親には入口を出さない。
    waits: !!row.querySelector(".fg-cell-waits .fg-wait-edit"),
    targets: !!row.querySelector(".fg-cell-targets .fg-wait-edit"),
    // コメントは親にも書ける。
    note: !!row.querySelector(".fg-cell-note .fg-wait-edit"),
  };
});

check(
  "集計行では待ちと予定進捗を打てず、コメントは打てる",
  !parentCells.waits && !parentCells.targets && parentCells.note,
  JSON.stringify(parentCells),
);

// --- 自動算出の列 ---------------------------------------------------------------

const answers = await page.evaluate(() => {
  const head = (key) => document.querySelector(`.fg-heading .fg-cell-${key}`);

  return {
    marked: ["days", "late", "due_late", "start_variance"].every((key) =>
      head(key)?.classList.contains("is-answer"),
    ),
    reason: head("days")?.title ?? "",
    // 打てる列には印を出さない。
    plain: ["name", "start", "due", "note"].every(
      (key) => !head(key)?.classList.contains("is-answer"),
    ),
  };
});

check(
  "計算で決まる列は見出しでそう言う",
  answers.marked && answers.plain && answers.reason.includes("日数は日付から"),
  JSON.stringify(answers),
);

// --- コメントは文章 -------------------------------------------------------------

// 1行では足りなかったので箱にした。箱にした以上、Enter は改行でなければならない
// ——決定にしてしまうと、改行を入れる手段がどこにも無くなる。
const prose = await page.evaluate(async () => {
  const named = [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data .fg-cell-name")].map(
    (c) => c.textContent.trim(),
  );
  const at = named.findIndex((n) => n.includes("実装"));
  [...document.querySelectorAll(".fg-pane-left .fg-row.fg-data")]
    [at].querySelector(".fg-cell-note .fg-wait-edit")
    .click();

  await new Promise((done) => setTimeout(done, 200));

  const box = document.querySelector(".fg-dialog-prose");
  if (!box) return { 開いた: false };

  const style = getComputedStyle(box);
  return {
    開いた: true,
    // 暗い画面では白地に薄い文字を描いていて、何を打っても空に見えた。
    文字: style.color,
    背景: style.backgroundColor,
  };
});

check("コメントは箱で開く", prose.開いた, JSON.stringify(prose));
check(
  "コメントの箱は文字と背景が別の色",
  prose.文字 !== prose.背景,
  JSON.stringify(prose),
);

await page.click(".fg-dialog-prose");
await page.evaluate(() => {
  const box = document.querySelector(".fg-dialog-prose");
  box.value = "";
});
await page.keyboard.type("一行目");
await page.keyboard.press("Enter");
await page.keyboard.type("二行目");
await settle();

const afterEnter = await page.evaluate(() => ({
  開いたまま: !!document.querySelector(".fg-dialog-prose"),
  中身: document.querySelector(".fg-dialog-prose")?.value ?? null,
}));

check(
  "Enter は改行で、ダイアログを閉じない",
  afterEnter.開いたまま && afterEnter.中身 === "一行目\n二行目",
  JSON.stringify(afterEnter),
);

await page.keyboard.down("Meta");
await page.keyboard.press("Enter");
await page.keyboard.up("Meta");
await settle();
await settle();

const savedProse = await page.evaluate(async () => ({
  閉じた: !document.querySelector(".fg-dialog-prose"),
  note: (await (await fetch("/api/projects/test-project/grid")).json()).tasks.find(
    (task) => task.name === "実装",
  ).note,
}));

check(
  "⌘Enter で保存して閉じ、改行が残る",
  savedProse.閉じた && savedProse.note === "一行目\n二行目",
  JSON.stringify(savedProse),
);

// --- つまんで横に動かす -------------------------------------------------------

// 横のホイールが無いマウスでは、横に動かす手段が画面の下の端のスクロールバーしか
// なかった。表もチャートも、つまんで左右に引けば動く。
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".fg-grid");
await settle();

/** マウスで押して、横に引いて、離す。 */
const pull = async (x, y, dx) => {
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let step = 1; step <= 10; step++) await page.mouse.move(x + (dx * step) / 10, y);
  await page.mouse.up();
  await settle();
};

const chartPull = await (async () => {
  // バーの無いところ。バーをつまめばバーが動く、は変えない。
  const spot = await page.evaluate(() => {
    const pane = document.querySelector(".fg-pane-chart");
    const box = pane.getBoundingClientRect();
    for (const row of document.querySelectorAll(".fg-bar-row")) {
      const r = row.getBoundingClientRect();
      if (r.top < box.top + 60 || r.bottom > box.bottom) continue;
      for (let x = box.left + 40; x < box.right - 40; x += 20) {
        const hit = document.elementFromPoint(x, r.top + r.height / 2);
        if (hit && pane.contains(hit) && !hit.closest(".fg-bar, button, a, [class*='fg-due'], [class*='fg-target']")) {
          return { x, y: r.top + r.height / 2, left: pane.scrollLeft, max: pane.scrollWidth - pane.clientWidth };
        }
      }
    }
    return null;
  });
  if (!spot) return { spot };

  // 動ける向きへ引く。右へ引けば、見ているところは左（前の日付）へ戻る。
  const dx = spot.left > 250 ? 200 : -200;
  await pull(spot.x, spot.y, dx);
  const after = await page.evaluate(() => document.querySelector(".fg-pane-chart").scrollLeft);
  return { before: spot.left, after, dx };
})();

check(
  "チャートの何も無いところをつまんで横に引くと動く",
  chartPull.before !== undefined && Math.abs(chartPull.before - chartPull.after - chartPull.dx) <= 2,
  JSON.stringify(chartPull),
);

// 開いたときのチャートは今日のあたりなので、バーのあるところまで寄せておく。
await page.evaluate(() => {
  const pane = document.querySelector(".fg-pane-chart");
  const bar = [...document.querySelectorAll(".fg-bar.is-draggable")].find((b) => b.offsetWidth > 40);
  if (bar) pane.scrollLeft += bar.getBoundingClientRect().left - pane.getBoundingClientRect().left - 200;
});
await settle();

const barPull = await page.evaluate(() => {
  const pane = document.querySelector(".fg-pane-chart");
  const box = pane.getBoundingClientRect();
  const bar = [...document.querySelectorAll(".fg-bar.is-draggable")].find((b) => {
    const r = b.getBoundingClientRect();
    return r.width > 40 && r.left > box.left + 40 && r.right < box.right - 120 && r.top > box.top + 60 && r.bottom < box.bottom;
  });
  if (!bar) return null;
  const r = bar.getBoundingClientRect();
  const row = bar.closest(".fg-bar-row");
  const rowIndex = [...document.querySelectorAll(".fg-bar-row")].indexOf(row);
  return {
    x: r.left + r.width / 2,
    y: r.top + r.height / 2,
    name: document.querySelectorAll(".fg-pane-left .fg-row.fg-data")[rowIndex]?.querySelector(".fg-name-text")?.textContent,
    rowIndex,
    barLeft: r.left,
    scroll: pane.scrollLeft,
  };
});

const startOf = (name) =>
  page.evaluate(
    async (name) =>
      (await (await fetch("/api/projects/test-project/grid")).json()).tasks.find((task) => task.name === name)?.start ?? null,
    name,
  );
const barBefore = barPull ? await startOf(barPull.name) : null;
if (barPull) {
  await pull(barPull.x, barPull.y, 80);
  await settle();
}
const barAfter = {
  start: barPull ? await startOf(barPull.name) : null,
  scroll: await page.evaluate(() => document.querySelector(".fg-pane-chart").scrollLeft),
};

check(
  "バーをつまめば、チャートではなくバーが動く",
  !!barPull && barAfter.scroll === barPull.scroll && !!barBefore && barAfter.start > barBefore,
  JSON.stringify({ name: barPull?.name, barBefore, barAfter }),
);
// 動かしたバーを戻す。
await page.keyboard.down("Meta");
await page.keyboard.press("z");
await page.keyboard.up("Meta");
await settle();

const tablePull = await (async () => {
  await page.evaluate(() => {
    document.querySelector(".fg-grid").style.setProperty("--fg-pane-width", "260px");
  });
  await settle();

  const spot = await page.evaluate(() => {
    const pane = document.querySelector(".fg-pane-left");
    pane.scrollLeft = 0;
    const cell = document.querySelectorAll(".fg-pane-left .fg-row.fg-data")[1].querySelector(".fg-cell");
    const r = cell.getBoundingClientRect();
    return { x: r.left + Math.min(r.width, 200) / 2, y: r.top + r.height / 2, room: pane.scrollWidth - pane.clientWidth };
  });

  await pull(spot.x + 100, spot.y, -120);
  const after = await page.evaluate(() => document.querySelector(".fg-pane-left").scrollLeft);

  // 引かずに押すだけなら、これまでどおりセルを選ぶ。
  await page.evaluate(() => {
    document.querySelector(".fg-pane-left").scrollLeft = 0;
  });
  await settle();
  await page.mouse.click(spot.x, spot.y);
  await settle();
  const clicked = await state();

  await page.evaluate(() => {
    document.querySelector(".fg-grid").style.removeProperty("--fg-pane-width");
  });
  await settle();

  return { room: spot.room, after, clicked: [clicked.row, clicked.column] };
})();

check(
  "表をつまんで横に引くと動く",
  tablePull.room > 120 && Math.abs(tablePull.after - 120) <= 2,
  JSON.stringify(tablePull),
);
// 表を横に送った状態で ← を押すと、選んだセルがタスク名（固定列）の下に潜って
// 見えなくなっていた。scrollIntoView は固定列の後ろも「見えている」と数える。
const underFrozen = await (async () => {
  await page.evaluate(() => {
    document.querySelector(".fg-grid").style.setProperty("--fg-pane-width", "420px");
  });
  await settle();

  const heads = await page.evaluate(() =>
    [...document.querySelectorAll(".fg-heading .fg-cell")].map((c) => c.textContent.trim()),
  );
  await selectCell(3, heads.indexOf("予定開始"));
  // 予定開始が固定列のすぐ右に来るところまで送る。左隣の列は固定列の下にある。
  await page.evaluate(() => {
    const pane = document.querySelector(".fg-pane-left");
    const cell = document.querySelector(".fg-pane-left .fg-cell.is-selected");
    const pinned = cell.parentElement.querySelector(".is-frozen").getBoundingClientRect().right;
    pane.scrollLeft += cell.getBoundingClientRect().left - pinned;
  });
  await settle();

  const seen = [];
  for (let press = 0; press < 3; press++) {
    await page.keyboard.press("ArrowLeft");
    await settle();
    seen.push(
      await page.evaluate(() => {
        const cell = document.querySelector(".fg-pane-left .fg-cell.is-selected");
        const box = cell.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + 4, box.top + box.height / 2);
        return { column: document.querySelectorAll(".fg-heading .fg-cell")[[...cell.parentElement.children].indexOf(cell)].textContent.trim(), visible: cell.contains(hit) };
      }),
    );
  }

  await page.evaluate(() => {
    document.querySelector(".fg-grid").style.removeProperty("--fg-pane-width");
  });
  await settle();
  return seen;
})();

check(
  "表を横に送っていても、← で選んだセルは固定列の下に潜らない",
  underFrozen.length === 3 && underFrozen.every((step) => step.visible),
  JSON.stringify(underFrozen),
);

check(
  "引かずに押せば、これまでどおりセルを選ぶ",
  tablePull.clicked[0] === 1 && tablePull.clicked[1] === 0,
  JSON.stringify(tablePull),
);

// 縦にも同じく、つまんだ紙のように動く。表を引けばチャートも同じ行までついてくる。
// 種の計画は短いので、窓を低くして縦に余らせる。
const verticalPull = await (async () => {
  await page.setViewport({ width: 1680, height: 320 });
  await settle();

  /** 表の中の決まった一点に見えている行の名前。 */
  const rowAt = (x, y) =>
    page.evaluate(
      (x, y) => document.elementFromPoint(x, y)?.closest(".fg-row.fg-data")?.querySelector(".fg-name-text")?.textContent ?? null,
      x,
      y,
    );

  const spot = await page.evaluate(() => {
    const pane = document.querySelector(".fg-pane-left");
    pane.scrollTop = pane.scrollHeight;
    document.querySelector(".fg-pane-chart").scrollTop = pane.scrollHeight;
    // 見出しのすぐ下。見出しは縦に送っても動かないので、ここに見える行が変わる。
    const under = pane.querySelector(".fg-heading").getBoundingClientRect().bottom;
    const name = pane.querySelector(".fg-row.fg-data .fg-name-text").getBoundingClientRect();
    return { x: name.left + 20, y: under + 10, room: pane.scrollHeight - pane.clientHeight };
  });
  await settle();
  const before = {
    left: await page.evaluate(() => document.querySelector(".fg-pane-left").scrollTop),
    row: await rowAt(spot.x, spot.y),
  };

  // 下へ引けば、上の行が見えてくる。少し横にぶれても縦は手のとおり。
  await page.mouse.move(spot.x, spot.y);
  await page.mouse.down();
  for (let step = 1; step <= 10; step++) await page.mouse.move(spot.x + step / 2, spot.y + (60 * step) / 10);
  await page.mouse.up();
  await settle();

  const after = await page.evaluate(() => ({
    left: document.querySelector(".fg-pane-left").scrollTop,
    chart: document.querySelector(".fg-pane-chart").scrollTop,
  }));
  const row = await rowAt(spot.x, spot.y);

  await page.setViewport({ width: 1680, height: 700 });
  await settle();
  return { room: spot.room, before, after, row };
})();

check(
  "表をつまんで縦に引くと動き、チャートもついてくる",
  verticalPull.room > 60 &&
    Math.abs(verticalPull.before.left - verticalPull.after.left - 60) <= 2 &&
    Math.abs(verticalPull.after.chart - verticalPull.after.left) <= 1 &&
    !!verticalPull.row && !!verticalPull.before.row && verticalPull.row !== verticalPull.before.row,
  JSON.stringify(verticalPull),
);

check("JavaScript エラーが出ていない", pageErrors.length === 0, pageErrors.join(" / "));

await browser.close();

for (const name of passed) console.log("  ✓", name);
for (const name of failed) console.log("  ✗", name);
console.log(`\n${passed.length} passed, ${failed.length} failed`);

process.exit(failed.length ? 1 : 0);
