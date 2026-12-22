//! The app for one person, asked the way its window asks — and the way
//! anything else on the machine would.

mod common;

use std::sync::LazyLock;

use common::solo::{KEY, Solo, header, json, start, status};
use fugantt::solo::{COOKIE, enter_path, is_download};

/// What the account behind everything is called. Nobody should ever read it.
const NOBODY: [&str; 2] = ["みんな", "共有アカウント"];

static APP: LazyLock<Solo> = LazyLock::new(|| start("solo", |_| {}));

#[test]
fn nothing_answers_without_the_cookie() {
    let page = APP.get("/");
    let sheet = page
        .split('"')
        .find(|part| part.starts_with("/static/"))
        .expect("静的ファイルの URL が無い");

    for path in ["/", "/api/projects", "/admin/backup.db", sheet] {
        assert_eq!(status(&APP.send_bare("GET", path, &[])), 403, "{path}");
    }

    let token = APP.send_bare("GET", "/api/projects", &["Authorization: Bearer fug_x"]);
    assert_eq!(status(&token), 403);

    let wrong = format!("Cookie: {COOKIE}=00000000000000000000000000000000");
    assert_eq!(status(&APP.send_bare("GET", "/", &[&wrong])), 403);
}

#[test]
fn the_key_becomes_a_cookie() {
    let answer = APP.send_bare("GET", &enter_path(KEY), &[]);

    assert_eq!(status(&answer), 303, "{answer}");
    assert_eq!(header(&answer, "location").as_deref(), Some("/"));

    let cookie = header(&answer, "set-cookie").expect("クッキーが無い");
    assert!(cookie.starts_with(&format!("{COOKIE}={KEY};")), "{cookie}");
    for part in ["HttpOnly", "SameSite=Strict", "Path=/"] {
        assert!(cookie.contains(part), "{cookie}");
    }
}

#[test]
fn a_wrong_key_opens_nothing() {
    for path in [
        enter_path("wrong"),
        enter_path(""),
        "/solo/enter".to_owned(),
    ] {
        let answer = APP.send_bare("GET", &path, &[]);
        assert_eq!(status(&answer), 403, "{path}");
        assert_eq!(header(&answer, "set-cookie"), None, "{path}");
    }
}

#[test]
fn the_window_needs_no_account() {
    let page = APP.get("/");

    assert_eq!(status(&page), 200, "{page}");
    assert!(!page.contains("認証なし"), "帯が出ている");
}

#[test]
fn a_change_from_another_port_is_refused() {
    let answer = APP.send(
        "POST",
        "/projects",
        &[
            "Content-Type: application/x-www-form-urlencoded",
            "Sec-Fetch-Site: same-site",
        ],
        "name=x",
    );

    assert_eq!(status(&answer), 403);
}

/// The window saves these itself, so it has to recognise every one.
#[test]
fn every_download_is_known() {
    let project = APP.project("downloads");

    for (path, query) in [
        (format!("{project}/export.xlsx"), ""),
        (format!("{project}/export.json"), "?settings=1"),
        (format!("{project}/export.json"), "?settings=0"),
        ("/admin/backup.db".to_owned(), ""),
    ] {
        let answer = APP.get(&format!("{path}{query}"));
        assert_eq!(status(&answer), 200, "{path}");
        assert!(
            header(&answer, "content-disposition").is_some_and(|it| it.starts_with("attachment")),
            "{path}"
        );
        assert!(is_download(&path), "{path}");
    }

    for path in [&project, &format!("{project}/import.json"), "/", "/admin"] {
        assert!(!is_download(path), "{path}");
    }
}

/// Adds a task and gives it a name and an assignee.
fn task(project: &str, name: &str, assignee: &str) {
    let api = format!("/api{project}");
    let made = APP.json(&format!("{api}/tasks"), "{}");
    assert_eq!(status(&made), 200, "{made}");

    let grid = json(&APP.get(&format!("{api}/grid")));
    let id = grid["tasks"].as_array().unwrap().last().unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    for (field, value) in [("name", name), ("assignee", assignee)] {
        let edit = serde_json::json!({ "field": field, "value": value }).to_string();
        let answer = APP.json(&format!("{api}/tasks/{id}"), &edit);
        assert_eq!(status(&answer), 200, "{answer}");
    }
}

#[test]
fn closed_pages_are_not_there() {
    let project = APP.project("closed");

    for path in ["/login", "/users"] {
        assert_eq!(status(&APP.get(path)), 404, "{path}");
    }

    for path in [
        "/register",
        "/login",
        "/logout",
        "/users",
        "/users/update",
        "/users/remove",
        "/me/password",
        "/admin/password",
        "/admin/tokens",
        "/admin/tokens/remove",
        &format!("{project}/members"),
        &format!("{project}/members/remove"),
        &format!("{project}/tokens"),
        &format!("{project}/tokens/remove"),
    ] {
        assert_eq!(status(&APP.form(path, "name=x")), 404, "{path}");
    }
}

#[test]
fn the_screens_do_not_mention_them() {
    let project = APP.project("screens");

    for path in [
        "/",
        "/me",
        "/admin",
        &project,
        &format!("{project}/settings"),
        &format!("{project}/stats"),
        &format!("{project}/capacity"),
        "/capacity",
    ] {
        // The one place it is a word rather than a name: how to move on to a
        // fugantt for everybody.
        let page = APP.get(path).replace("みんなで使う fugantt", "");
        assert_eq!(status(&page), 200, "{path}");

        for word in [
            "ブラウザに合わせる",
            "ブラウザの言語",
            "href=\"/users\"",
            "action=\"/logout\"",
            "action=\"/me/password\"",
            "id=\"password\"",
            "id=\"members\"",
            "id=\"tokens\"",
        ]
        .iter()
        .chain(&NOBODY)
        {
            assert!(!page.contains(word), "{path} に {word} がある");
        }
    }

    assert!(
        APP.get("/")
            .contains(concat!("fugantt solo ", env!("CARGO_PKG_VERSION")))
    );
}

#[test]
fn nobody_is_invented_as_an_assignee() {
    let project = APP.project("assignees");
    let names = || {
        let grid = json(&APP.get(&format!("/api{project}/grid")));
        grid["assignees"]
            .as_array()
            .unwrap()
            .iter()
            .map(|it| it["name"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };

    assert_eq!(names(), Vec::<String>::new());

    task(&project, "設計", "田中");
    assert_eq!(names(), ["田中"]);
    assert!(APP.get(&format!("{project}/capacity")).contains("田中"));
}

#[test]
fn the_history_does_not_say_who() {
    let project = APP.project("history");
    task(&project, "見積もり", "");

    let page = APP.get(&format!("{project}/history"));

    assert!(page.contains("見積もり"), "{page}");
    for name in NOBODY {
        assert!(!page.contains(name), "{name}");
    }
}

/// The one way across that leaves nobody locked out has to be said where the
/// other one is offered.
#[test]
fn the_backup_says_how_to_move() {
    let page = APP.get("/admin");

    assert!(page.contains("プロジェクトごとの「JSON で書き出す」を使ってください"));
    assert!(!page.contains("アカウントとパスワードも復元されます"));
}

/// Out of this app and into a fugantt for everybody, the real executable.
#[test]
fn a_plan_moves_as_json() {
    let project = APP.project("moving");
    task(&project, "設計", "田中");
    task(&project, "実装", "佐藤");
    let sent = json(&APP.get(&format!("{project}/export.json?settings=1")));

    let everybody = common::Server::start(
        "solo-moves",
        &[("FUGANTT_NO_AUTH", "yes-everyone-on-this-network-can-edit")],
    );
    let made = everybody.send(
        "POST",
        "/projects",
        &["Content-Type: application/x-www-form-urlencoded"],
        "name=here",
    );
    let there = header(&made, "location").unwrap();
    let answer = everybody.send(
        "POST",
        &format!("/api{there}/document"),
        &["Content-Type: application/json"],
        &sent.to_string(),
    );
    assert_eq!(status(&answer), 200, "{answer}");

    let (_, came) = everybody.body(&format!("/api{there}/document"));
    let came: serde_json::Value = serde_json::from_str(&came).unwrap();
    let rows = |document: &serde_json::Value| {
        document["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|task| (task["name"].clone(), task["assignee"].clone()))
            .collect::<Vec<_>>()
    };
    assert_eq!(rows(&came), rows(&sent));
    assert!(rows(&came).contains(&("設計".into(), "田中".into())));
}

/// Told to the grid, which draws its own menus: nobody to share a view with.
#[test]
fn the_grid_knows_there_is_one_person() {
    let project = APP.project("alone");
    assert!(APP.get(&project).contains("data-alone=\"1\""));
}
