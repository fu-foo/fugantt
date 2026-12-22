# fugantt solo Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** fugantt の機能を1人で使う、ブラウザの要らない Windows アプリ `fugantt-solo.exe` を、二重メンテなしで足す。

**Architecture:** `apps/fugantt` を lib＋薄い bin に分け、起動時に Server / Solo のモードを1つ決める。新しい `apps/fugantt-solo` は lib を同じプロセスで動かし、`127.0.0.1` の画面を Tauri の窓に映す。Solo の要求は起動ごとの合言葉のクッキーで守る。

**Tech Stack:** Rust 2024、Topcoat 0.5、SQLite（sqlx 0.8）、Tauri 2.13、tauri-plugin-single-instance 2.5、tauri-plugin-dialog 2.9、tauri-plugin-opener 2.7、ureq 3、rfd

**Spec:** `docs/superpowers/specs/2026-12-22-fugantt-solo-design.md`

## Global Constraints

- **基準は `origin/main`（v1.4.4、`c555cc9`）。** 手元の `main` は12コミット古い。作業はそこから切った `fugantt-solo` ブランチの worktree で行い、設計書と計画書もそこへ入れる
- 画面・API・DB・計算の写しを作らない。`apps/fugantt-solo` に SQL も HTML も置かない
- 今の fugantt の挙動、データの場所、設定は変えない。`tests/golden/` は更新しない（`UPDATE_GOLDEN` を使わない）
- マイグレーションを足さない
- Tauri は 2 系。3 系（alpha）は使わない
- Solo は `fugantt.ini`・`FUGANTT_*`・`HOST`・`PORT` を設定として読まない（テスト用の `FUGANTT_TODAY` だけは例外）
- 待ち受けは `127.0.0.1` だけ
- 新しい画面の文言は `l.t(…)` を通し、`src/i18n/en.rs` に英語を足す
- コードのコメントは英語、コミットの件名は英語の命令形（既存に合わせる）
- push、workflow の実行、タグ、`scoop-bucket` への変更は、**そのつど利用者の了承を得てから**

## Review Focus

1. 複数人で使っていた fugantt のバックアップを Solo に戻す → 全プロジェクトが見えて編集できる（Task 6）
2. Windows のユーザー名が「深川 太郎」のように日本語・空白入り → DB が開き、控えも作れる（Task 2）
3. プロジェクト名に `/` や `:` が入っている → 使えない文字を `_` にした名前で保存できる（Task 4）
4. 覚えたポートが塞がっている、控えのファイルが壊れている → 別のポートで起動する（Task 3）
5. 新しい版で使った DB を古い exe で開く → 中身を変えずにエラーを出す（Task 2）

## ファイルの分担

| ファイル | 役目 |
|---|---|
| `apps/fugantt/src/lib.rs` | モジュール宣言、`Mode`、`open`、`App` |
| `apps/fugantt/src/cli.rs` | いまの `main.rs` の中身（引数、`--make-admin`、サーバー起動） |
| `apps/fugantt/src/main.rs` | `fugantt::cli::main()` を呼ぶだけ |
| `apps/fugantt/src/mode.rs` | 決まったモードの保持 |
| `apps/fugantt/src/solo.rs` | 合言葉の検査、閉じる URL、ダウンロードの URL |
| `apps/fugantt/tests/common/solo.rs` | Solo を同じプロセスで立てるテスト用の道具 |
| `apps/fugantt-solo/src/main.rs` | Tauri の組み立て、起動と終了 |
| `apps/fugantt-solo/src/port.rs` | ポートを選んで覚える |
| `apps/fugantt-solo/src/place.rs` | データの置き場所 |
| `apps/fugantt-solo/src/save.rs` | 書き出しの保存 |
| `apps/fugantt-solo/src/log.rs` | ログ1ファイル |

---

### Task 1: fugantt を lib と薄い bin に分ける

**Files:**
- Create: `apps/fugantt/src/lib.rs`, `apps/fugantt/src/cli.rs`
- Modify: `apps/fugantt/src/main.rs`
- Test: 既存の `apps/fugantt/tests/*`

**Interfaces:**
- Produces: `fugantt::cli::main() -> Result<(), Box<dyn Error>>`
- Produces: `fugantt::open(db: &Path) -> Result<App, Box<dyn Error>>`（async。Task 2 で引数が増える）
- Produces: `App::into_router(self) -> Router`（`pub(crate)`）

- [ ] **Step 1:** 変更前に `cargo test --workspace` を通し、件数を控える。期待: 失敗 0
- [ ] **Step 2:** `git mv apps/fugantt/src/main.rs apps/fugantt/src/cli.rs`。`mod` の宣言と `use fu_gantt_core::{domain, sortkey};` は `lib.rs` に移す。公開するのは `cli`、`open`、`App` だけ。新しい `main.rs` は `fugantt::cli::main()` を呼ぶだけにする
- [ ] **Step 3:** `serve` から次を `open` に移す: `db::remember`、`db::connect`、`Hub` の作成、祝日を入れる `tokio::spawn`。ルーターの組み立ては `into_router` に移す。`cli.rs` は引き続き `topcoat::start(router)` を呼び、起動時に出す行の内容と順序、`AddrInUse` の案内を変えない
- [ ] **Step 4:** `cargo test --workspace && cargo clippy --workspace --all-targets -- -D warnings && cargo fmt --check`。期待: Step 1 と同じ件数で失敗 0。golden が通ることが、lib からページと API が登録されている証拠になる。登録が落ちる場合は先に進まず、設計に戻って相談する
- [ ] **Step 5:** `cargo build --release -p fugantt` の実行ファイルでも `/login` が 200、`/api/projects` が未認証の応答になることを確かめる（release のリンクで登録が落ちないことの確認）
- [ ] **Step 6:** Commit: `Make the program a library with a thin executable`

### Task 2: Solo モードと合言葉

**Files:**
- Create: `apps/fugantt/src/mode.rs`, `apps/fugantt/src/solo.rs`, `apps/fugantt/tests/common/solo.rs`, `apps/fugantt/tests/solo.rs`
- Modify: `apps/fugantt/src/lib.rs`, `apps/fugantt/src/cli.rs`, `apps/fugantt/src/open_access.rs`, `apps/fugantt/src/auth.rs`

**Interfaces:**
- Consumes: Task 1 の `open`、`App`
- Produces:
  - `pub enum Mode { Server, Solo { key: String } }`
  - `pub async fn open(db: &Path, mode: Mode) -> Result<App, Box<dyn Error>>`
  - `pub async fn App::serve_until(self, listener: std::net::TcpListener, stop: impl Future<Output = ()>) -> std::io::Result<()>`
  - `pub fn solo::enter_path(key: &str) -> String` → `/solo/enter?key=<key>`
  - `pub const solo::COOKIE: &str = "fugantt_solo"`
  - `pub(crate) fn mode::is_solo() -> bool`
  - テスト用 `common::solo::start(name: &str) -> Solo`（`port`、`key`、`dir`、`send(method, path, headers, body) -> String`。`send` は合言葉のクッキーを付け、`send_bare` は付けない）

モードと `db::file()` はプロセスに1つなので、Solo のテストは1ファイルにつきサーバー1つ（`LazyLock`）を共有し、テストごとに別のプロジェクトを作る。

- [ ] **Step 1:** `tests/solo.rs` に失敗するテストを書く

```rust
fn nothing_answers_without_the_cookie()
// "/", "/api/projects", static_files の1つを send_bare → すべて 403
// "Authorization: Bearer fug_x" だけを付けた "/api/projects" → 403
fn the_key_becomes_a_cookie()
// send_bare GET enter_path(key) → 303, "location: /",
// set-cookie が "fugantt_solo=" で始まり HttpOnly, SameSite=Strict, Path=/ を含む
fn a_wrong_key_opens_nothing()          // 403、set-cookie なし
fn the_window_needs_no_account()        // send GET "/" → 200。"/login" へ飛ばない。「認証なし」を含まない
fn a_change_from_another_port_is_refused()
// クッキー付き POST "/projects"、Sec-Fetch-Site: same-site → 403
```

- [ ] **Step 2:** `cargo test -p fugantt --test solo` が、コンパイルエラーで落ちることを見る
- [ ] **Step 3:** `mode.rs` を実装する。`OnceLock` に一度だけ入れ、未設定は Server とみなす。`cli.rs` は `Mode::Server` を渡す。環境変数から Solo にする道は作らない
- [ ] **Step 4:** `solo::Gate`（Topcoat の `Layer`）を実装し、Solo のときだけ `NotFound` と `Guard` の間に登録する。`Guard` は最後（いちばん外側）のまま。鍵は、長さを見たあと全バイトの XOR を足し合わせて比べる（違う位置で時間が変わらないように）。`Secure` は付けない
- [ ] **Step 5:** `open_access::enabled()` を Solo でも true にする。Solo のときは `open_access::check` を通さず、帯（`pages.rs`）も出さない。Solo の `shared_user` は `language`・`theme`・`custom_css` を DB の行から読む。Server の認証なしモードは今の値（空）のまま
- [ ] **Step 6:** `serve_until` を実装する。`listener` を non-blocking にして tokio に渡し、`shutdown_timeout` は2秒、終わったら pool を閉じる。画面は `/live` を開きっぱなしにするので、期限が無いと閉じるのが遅くなる
- [ ] **Step 7:** `lib.rs` の単体テストを足す

```rust
async fn a_japanese_path_with_a_space_opens()   // scratch/"深川 太郎"/fugantt.db → Ok、ファイルがある
async fn a_newer_database_is_left_alone()
// 開いて閉じる → _sqlx_migrations に version 9999 の行を足す → open が Err。
// 行数と tasks の中身が変わっていない
```

- [ ] **Step 8:** `cargo test --workspace`。期待: すべて通る。Commit: `Add a mode for one person, reached only by its own window`

### Task 3: 窓を開く

**Files:**
- Create: `apps/fugantt-solo/{Cargo.toml,build.rs,tauri.conf.json}`, `apps/fugantt-solo/icons/`, `apps/fugantt-solo/src/{main,port,place,log}.rs`
- Modify: `Cargo.toml`（members と `default-members`。後者は `fugantt-solo` を除く）, `Cargo.lock`

**Interfaces:**
- Consumes: `fugantt::{open, Mode, App::serve_until, solo::enter_path}`
- Produces:
  - `port::bind(dir: &Path) -> io::Result<std::net::TcpListener>`
  - `place::data_dir() -> Option<PathBuf>`
  - `log::line(text: &str)`
  - Tauri の state `Running { port: u16, key: String }`

- [ ] **Step 1:** `port.rs` の失敗するテストを書く

```rust
fn the_same_port_comes_back()          // bind → drop → bind で同じ番号
fn a_taken_port_is_replaced()          // 控えの番号を別の listener が占有 → 別の番号で Ok、控えも更新
fn a_broken_note_is_ignored()          // port.txt が "abc" → Ok
fn only_this_machine_can_connect()     // local_addr().ip() == 127.0.0.1
```

- [ ] **Step 2:** `port::bind` を実装する。順番は、`port.txt` の番号 → 18610〜18639 → OS 任せ（0）。取れた番号を `port.txt` に書く。OS 任せの番号は次回ほかに取られやすいので最後にする
- [ ] **Step 3:** `place::data_dir()`。Windows は `%LOCALAPPDATA%\fugantt-solo`、macOS は `~/Library/Application Support/fugantt-solo`。DB は `fugantt.db`、ログは `fugantt-solo.log`。WebView のデータは同じ場所の `webview`。ログは起動時に 1MB を超えていたら空にする
- [ ] **Step 4:** `tauri.conf.json`: `productName` は `fugantt solo`、`identifier` は `io.github.fu-foo.fugantt-solo`、`app.windows` は `[]`、`withGlobalTauri` は false。capability のファイルは作らない（画面に Tauri の機能を渡さないため）。`Cargo.toml` の `tauri` は `custom-protocol` を有効にする。アイコンは `apps/fugantt/assets/favicon.svg` から `npx @tauri-apps/cli@2 icon` で作ってコミットする
- [ ] **Step 5:** `main.rs` を組み立てる
  - release の Windows では `windows_subsystem = "windows"`
  - 最初に `tauri::webview_version()` を見て、無ければ `rfd` のダイアログで `https://developer.microsoft.com/microsoft-edge/webview2/` を案内して終わる
  - single-instance の plugin を**最初に**登録する。2回目の起動では、今の窓の最小化を戻して前に出す。`setup` はそのあとに動くので、DB を二重に開かない
  - `setup` で、専用スレッドの tokio ランタイムから `open` → `port::bind` → `serve_until` を動かす。`open` の結果を待ち、失敗したら DB の絶対パスとエラーをダイアログに出して終わる
  - 鍵は `uuid` v4 を2つつないで作る。窓は `http://127.0.0.1:<port>` + `enter_path(&key)`、1280×800、`zoom_hotkeys_enabled(true)`、題名 `fugantt solo`
  - `on_navigation` は自分の origin と `about:blank` だけを通す。ほかの `http(s)` は opener で既定のブラウザに渡し、窓は動かさない。`on_new_window` も同じ扱いで、新しい窓は作らない
  - `RunEvent::Exit` で終了の合図を送り、スレッドの終わりを最長5秒待つ
- [ ] **Step 6:** origin の判定を `fn stays(url: &Url, port: u16) -> bool` に切り出して試す

```rust
assert!(stays("http://127.0.0.1:18610/projects/x", 18610));
assert!(!stays("http://127.0.0.1:18611/", 18610));
assert!(!stays("http://127.0.0.1:18610@example.com/", 18610));
assert!(!stays("file:///etc/passwd", 18610));
```

- [ ] **Step 7:** `cargo test -p fugantt-solo` を通し、Mac で `cargo run -p fugantt-solo`。一覧が出る、プロジェクトを作ってタスクを打てる、もう一度起動しても窓は1つ、閉じるとプロセスが消える、開き直してデータと列の幅が残る、を確かめる
- [ ] **Step 8:** Commit: `Open the plan in a window of its own`

### Task 4: 名前を付けて保存

**Files:**
- Create: `apps/fugantt-solo/src/save.rs`
- Modify: `apps/fugantt/src/solo.rs`, `apps/fugantt/tests/solo.rs`, `apps/fugantt-solo/src/main.rs`

**Interfaces:**
- Consumes: `Running { port, key }`、`fugantt::solo::COOKIE`
- Produces:
  - `pub fn fugantt::solo::is_download(path: &str) -> bool`
  - `save::offer(app: &AppHandle, url: Url)`
  - `save::file_name(content_disposition: &str) -> String`

WebView のダウンロード処理の中でダイアログを出すと、窓が固まるおそれがある。そこで `on_navigation` で書き出しの URL を止め、別スレッドで本体から受け取って保存する。

- [ ] **Step 1:** `tests/solo.rs` に足す

```rust
fn every_download_is_known()
// /projects/{id}/export.xlsx, /projects/{id}/export.json?settings=1, /admin/backup.db
// → それぞれ 200 と content-disposition: attachment、is_download(path) == true
// "/projects/{id}", "/projects/{id}/import.json" → is_download == false
```

- [ ] **Step 2:** `save.rs` の単体テストを書く

```rust
assert_eq!(file_name("attachment; filename=\"fugantt.db\""), "fugantt.db");
assert_eq!(file_name("attachment; filename*=UTF-8''%E8%A8%88%E7%94%BB.xlsx"), "計画.xlsx");
assert_eq!(file_name("attachment; filename*=UTF-8''A%2FB%3AC.json"), "A_B_C.json");
assert_eq!(file_name("attachment"), "fugantt");
```

- [ ] **Step 3:** 2つを実装する。`file_name` は `\ / : * ? " < > |` と制御文字を `_` にする
- [ ] **Step 4:** `save::offer` を実装する。別スレッドで、`ureq` にクッキーを付けて GET（本文の上限は 1GB）→ 200 以外ならダイアログ → plugin-dialog の `blocking_save_file` で場所を選ぶ → 書く。取り消しなら何もしない。書く途中で失敗しても元のファイルを壊さないよう、同じフォルダの一時ファイルに書いてから置き換える。失敗はダイアログとログに出す
- [ ] **Step 5:** `on_navigation` で `is_download` なら `offer` を呼んで false を返す。取りこぼしに備え、`on_download` の `Requested` でも `offer` を呼んで false を返す
- [ ] **Step 6:** `cargo test -p fugantt -p fugantt-solo`。Mac で3種類を保存し、開けること、取り消し、上書き、書けないフォルダを確かめる。Commit: `Ask where to save an export`

### Task 5: Windows でのビルドと最初の実機確認

ここまでで成り立たない点があれば、画面の作り込み（Task 6）の前に設計へ戻る。

**Files:**
- Modify: `.github/workflows/ci.yml`, `.github/workflows/release.yml`

- [ ] **Step 1:** `ci.yml`: Ubuntu の clippy と test に `--exclude fugantt-solo` を足す。`windows-latest` のジョブを足し、`cargo clippy -p fugantt-solo --all-targets -- -D warnings`、`cargo test -p fugantt-solo`、`cargo test -p fugantt --test solo` を走らせる
- [ ] **Step 2:** `release.yml`: `solo` ジョブを足す（`windows-latest`、`x86_64-pc-windows-msvc`、`needs` と `if` は `build` と同じ）。`fugantt-solo.exe` と `LICENSE`・`NOTICE`・`README.md`・`README.en.md` を `fugantt-solo-windows-x86_64.zip` に入れる。タグのときはリリースに添付し、手動実行のときは `actions/upload-artifact` で渡す。既存のジョブは変えない
- [ ] **Step 3:** Commit: `Build and check the desktop app on Windows`
- [ ] **Step 4:** 利用者の了承を得てブランチを push し、`release` を手動実行する。期待: `solo` が成功し、zip を落とせる
- [ ] **Step 5:** 利用者に Windows 実機で確かめてもらう
  - ダウンロードした zip から、最初のタスクを打つまで。コンソールが出ない
  - 日本語入力、Ctrl+Enter、Ctrl+Z、バーのドラッグ
  - Excel・JSON・バックアップの保存、JSON の取り込み（ファイル選択と確認ダイアログ）
  - 2回目に開いても窓は1つ。閉じたあとタスクマネージャーに残らない
  - 列の幅が開き直しても残る

### Task 6: 1人用の画面

**Files:**
- Modify: `apps/fugantt/src/solo.rs`, `src/pages.rs`, `src/pages/{users,admin,settings,history}.rs`, `src/project.rs`, `src/api.rs`, `src/config.rs`, `src/i18n/en.rs`
- Test: `apps/fugantt/tests/solo.rs`, Create: `apps/fugantt/tests/solo_restore.rs`

**Interfaces:**
- Consumes: `mode::is_solo()`、`notfound::page`
- Produces: `pub(crate) fn solo::is_closed(path: &str) -> bool`、`pub(crate) fn open_access::hide_shared() -> &'static str`

- [ ] **Step 1:** 失敗するテストを書く

```rust
fn closed_pages_are_not_there()
// GET /login /users、POST /register /logout /users /users/update /users/remove
// /me/password /admin/password /admin/tokens /admin/tokens/remove
// /projects/{id}/members /projects/{id}/members/remove
// /projects/{id}/tokens /projects/{id}/tokens/remove → すべて 404
fn the_screens_do_not_mention_them()
// "/", "/me", "/admin", "/projects/{id}/settings" に
// href="/users"、action="/logout"、id="password"、id="members"、id="tokens"、「みんな」、「共有アカウント」が無い
fn nobody_is_invented_as_an_assignee()
// 作ったばかりのプロジェクトの /api/projects/{id}/grid の assignees が空。
// 担当者「田中」を入れると「田中」だけ。/capacity と /projects/{id}/capacity に「みんな」「共有アカウント」が無い
fn the_look_and_language_are_kept()
// POST /me/look theme=dark → "/" に data-theme="dark"。POST /me/name language=en → "/" に lang="en"
fn the_history_does_not_say_who()       // タスクを1つ直す → 履歴に変更があり「みんな」が無い
fn the_backup_says_how_to_move()        // /admin に下の文言がある
fn a_plan_moves_as_json()
// 書き出した JSON を別のプロジェクトに取り込む → /document の tasks が、名前・日付・担当者とも一致
```

`solo_restore.rs`: 別の利用者が持つプロジェクトを含む `tests/fixtures/v1.db` の写し（テスト内で `users` と `project_members` に実在の利用者「山田」を足し、`golden` の持ち主を差し替える）を `/admin/restore` で戻す。`/` に全プロジェクトが出て、`golden` にタスクを足せて（200）、担当者の候補に「山田」がいる。

- [ ] **Step 2:** `is_closed` を実装し、`Gate` で合言葉の検査のあとに `notfound::page` の 404 を返す
- [ ] **Step 3:** Solo のとき、次を出さない: ドロワーの「ユーザー」とログアウト、ヘッダーの利用者名、`/admin` の `#password` と `#tokens`、設定の `#members` と `#tokens`、履歴の `change.actor`。`/me` は名前の欄、説明文（ユーザー名とベース権限）、外観の「ほかの人には見えません」、パスワードを出さない。`POST /me/name` は Solo では言語だけを保存する（`name` は `#[serde(default)]`。Server では空の名前を今までどおり断る）
- [ ] **Step 4:** 担当者を `project_members` から集める4か所（`project.rs` の `assignees_everywhere`・`assignees`・`leaves`、`api.rs` の `LEAVE_SCOPE`）に `hide_shared()` を挟む。返すのは Solo で ` AND users.id <> 'shared-account'`、Server では空文字。空き検索もこれらを通ることを確かめる
- [ ] **Step 5:** 左下の版は、Solo では `fugantt solo <版>` にする。バックアップの欄には、Solo のときだけ次を出し、アカウント復元の注意は出さない

> みんなで使う fugantt に移すときは、バックアップではなく、プロジェクトごとの「JSON で書き出す」を使ってください。バックアップを復元すると、ログインできるアカウントが無い状態になります。

- [ ] **Step 6:** `cargo test --workspace --exclude fugantt-solo` と clippy。期待: golden を含めてすべて通る。Commit: `Show one person only what one person needs`

### Task 7: 説明を書く

**Files:**
- Modify: `README.md`, `README.en.md`, `docs/reference.md`, `docs/reference.en.md`

- [ ] **Step 1:** README の「入れる」の先頭に、**1人なら fugantt solo、みんなでなら fugantt** という選び方を書く。solo については、zip を展開して開くだけであること、「WindowsによってPCが保護されました」の進め方、WebView2 が要ること、更新は差し替えか Scoop であること、JSON での引っ越し（変更履歴は移らない）を書く
- [ ] **Step 2:** リファレンスに、データの場所、ログ、読まない設定、無い機能（ログイン・LAN・API トークン）を書く。README の「リポジトリの構成」に `apps/fugantt-solo` を足し、開発の節に `cargo run -p fugantt-solo` を足す
- [ ] **Step 3:** 日本語版と英語版の内容が揃っていることを見て、Commit: `Say which of the two to pick`

### Task 8: 公開

**Files:**
- Modify: `apps/fugantt/Cargo.toml`, `apps/fugantt-solo/Cargo.toml`, `apps/fugantt-solo/tauri.conf.json`, `Cargo.lock`（すべて `1.5.0`）
- 別リポジトリ `fu-foo/scoop-bucket`: Create `bucket/fugantt-solo.json`

- [ ] **Step 1:** 署名を買うかどうかを利用者に決めてもらう（設計書の「公開前に決める」）。買わなければこのまま進む
- [ ] **Step 2:** 3つの版が同じことを確かめるテストを `apps/fugantt-solo` に足す（`env!("CARGO_PKG_VERSION")`、`tauri.conf.json` の `version`、`../fugantt/Cargo.toml` の `version`）。版を上げ、Commit: `Cut 1.5.0`
- [ ] **Step 3:** ブランチの全テストを通し、Task 5 の実機確認を最終ビルドでもう一度頼む
- [ ] **Step 4:** 利用者の了承を得て `main` に入れ、`v1.5.0` のタグを push する。期待: これまでの4つに `fugantt-solo-windows-x86_64.zip` が加わる
- [ ] **Step 5:** 利用者の了承を得て、Scoop の manifest を足す。既存の `bucket/fugantt.json` と同じ形で、`url`・`extract_dir`・`autoupdate` を `fugantt-solo-windows-x86_64` に、`hash` は公開された zip の SHA-256 に、`bin` の代わりに `"shortcuts": [["fugantt-solo.exe", "fugantt solo"]]` とする。Windows で `scoop install fugantt-solo` が通ることを確かめてもらう
