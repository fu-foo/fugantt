//! A backup from a fugantt that had people in it, opened by one person.
//!
//! In a file of its own because a restore replaces everything, for every test
//! sharing the app.

mod common;

use std::path::Path;

use common::solo::{json, start, status};

/// Hands one of the fixture's plans to an account of its own.
async fn give_to_yamada(path: &Path) {
    let pool = sqlx::SqlitePool::connect(&format!("sqlite://{}", path.display()))
        .await
        .unwrap();
    for statement in [
        "INSERT INTO users (id, email, password_hash, created_at, display_name, base_role)
         VALUES ('yamada', 'yamada', 'x', 0, '山田花子', 'editor')",
        "UPDATE projects SET owner_id = 'yamada' WHERE id = 'golden'",
        "UPDATE project_members SET user_id = 'yamada' WHERE project_id = 'golden'",
        "DELETE FROM users WHERE id = 'shared-account'
            AND NOT EXISTS (SELECT 1 FROM projects WHERE owner_id = 'shared-account')",
    ] {
        sqlx::query(statement).execute(&pool).await.unwrap();
    }
    pool.close().await;
}

#[test]
fn everything_in_it_can_be_seen_and_changed() {
    let app = start("solo-restore", |_| {});
    let backup = app.dir.join("backup.db");
    std::fs::copy(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/v1.db"),
        &backup,
    )
    .unwrap();
    tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(give_to_yamada(&backup));

    let mut body = b"--edge\r\nContent-Disposition: form-data; name=\"backup\"; filename=\"b.db\"\r\nContent-Type: application/octet-stream\r\n\r\n".to_vec();
    body.extend(std::fs::read(&backup).unwrap());
    body.extend(b"\r\n--edge--\r\n");
    let answer = app.send_bytes(
        "POST",
        "/admin/restore",
        &["Content-Type: multipart/form-data; boundary=edge"],
        &body,
    );
    assert_eq!(status(&answer), 303, "{answer}");

    let list = app.get("/");
    assert_eq!(status(&list), 200);
    assert!(list.contains("リリース計画") && list.contains("空の計画"));

    let made = app.json("/api/projects/golden/tasks", "{}");
    assert_eq!(status(&made), 200, "{made}");

    let grid = json(&app.get("/api/projects/golden/grid"));
    let names: Vec<_> = grid["assignees"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|it| it["name"].as_str())
        .collect();
    assert!(names.contains(&"山田花子"), "{names:?}");
}
