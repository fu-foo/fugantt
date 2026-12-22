//! The app for one person, asked the way its window asks — and the way
//! anything else on the machine would.

mod common;

use std::sync::LazyLock;

use common::solo::{KEY, Solo, header, start, status};
use fugantt::solo::{COOKIE, enter_path, is_download};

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
