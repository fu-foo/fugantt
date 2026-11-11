//! What a row picks up when it is marked finished, and what a tab is called.

mod common;

use common::Server;

const OPEN: (&str, &str) = ("FUGANTT_NO_AUTH", "yes-everyone-on-this-network-can-edit");
const TODAY: (&str, &str) = ("FUGANTT_TODAY", "2026-11-11");
const JSON: &str = "Content-Type: application/json";

fn status(response: &str) -> u16 {
    response
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse().ok())
        .expect("ステータスが読めない")
}

/// Adds a row and gives back its id.
fn add_row(server: &Server) -> String {
    let added = server.send("POST", "/api/projects/alpha/tasks", &[JSON], "{}");
    assert_eq!(status(&added), 200, "{added}");
    added
        .split("\"task_id\":\"")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .unwrap_or_else(|| panic!("行の id が返らない: {added}"))
        .to_owned()
}

fn edit(server: &Server, task: &str, field: &str, value: &str) {
    let sent = server.send(
        "POST",
        &format!("/api/projects/alpha/tasks/{task}"),
        &[JSON],
        &format!(r#"{{"field":"{field}","value":"{value}"}}"#),
    );
    assert_eq!(status(&sent), 200, "{sent}");
}

/// The row's actual start and end, as the grid gives them.
fn actual(server: &Server, task: &str) -> (String, String) {
    let (code, body) = server.body("/api/projects/alpha/grid");
    assert_eq!(code, 200);

    let row = body
        .split(&format!("\"id\":\"{task}\""))
        .nth(1)
        .expect("行が無い");
    let field = |name: &str| {
        let rest = row.split(&format!("\"{name}\":")).nth(1).unwrap();
        rest.split([',', '}'])
            .next()
            .unwrap()
            .trim_matches('"')
            .to_owned()
    };
    (field("actual_start"), field("actual_end"))
}

#[test]
fn finishing_a_row_that_never_started_starts_it_today() {
    let server = Server::start("finishing", &[OPEN, TODAY]);
    let made = server.send("POST", "/api/projects", &[JSON], r#"{"name":"alpha"}"#);
    assert_eq!(status(&made), 200, "{made}");

    // Nothing entered: both days become today.
    let bare = add_row(&server);
    edit(&server, &bare, "progress", "100");
    assert_eq!(
        actual(&server, &bare),
        ("2026-11-11".into(), "2026-11-11".into())
    );

    // A start already there is left alone.
    let started = add_row(&server);
    edit(&server, &started, "actual_start", "2026-11-02");
    edit(&server, &started, "progress", "100");
    assert_eq!(
        actual(&server, &started),
        ("2026-11-02".into(), "2026-11-11".into())
    );

    // An end somebody typed in is theirs: no start appears after it.
    let ended = add_row(&server);
    edit(&server, &ended, "actual_end", "2026-11-05");
    edit(&server, &ended, "progress", "100");
    assert_eq!(
        actual(&server, &ended),
        ("null".into(), "2026-11-05".into())
    );
}

#[test]
fn a_project_tab_carries_the_project_name() {
    let server = Server::start("finishing-title", &[OPEN]);
    let made = server.send("POST", "/api/projects", &[JSON], r#"{"name":"alpha"}"#);
    assert_eq!(status(&made), 200, "{made}");

    let (_, page) = server.body("/projects/alpha");
    assert!(page.contains("<title>alpha - fugantt</title>"), "{page}");

    let (_, home) = server.body("/");
    assert!(home.contains("<title>fugantt</title>"));
}
