//! A backup from a fugantt that had people in it, opened by one person.
//!
//! In a file of its own because a restore replaces everything, for every test
//! sharing the app.

mod common;

use std::path::Path;

use common::solo::{Solo, json, start, status};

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
        // A team that began without sign-in and later turned it on has this
        // account still, and will have shut it out.
        "INSERT INTO users (id, email, password_hash, created_at, base_role)
         VALUES ('shared-account', '共有アカウント', '', 0, 'none')
         ON CONFLICT (id) DO UPDATE SET base_role = 'none'",
        "UPDATE project_members SET role = 'viewer' WHERE user_id = 'shared-account'",
    ] {
        sqlx::query(statement).execute(&pool).await.unwrap();
    }
    pool.close().await;
}

/// Makes it one from a Windows build up to 1.4.4, whose migrations had CRLF,
/// and renames a plan so that it can be told from the first.
async fn as_from_an_older_windows(path: &Path) {
    let pool = sqlx::SqlitePool::connect(&format!("sqlite://{}", path.display()))
        .await
        .unwrap();
    for ours in sqlx::migrate!().iter() {
        let sql = ours.sql.replace("\r\n", "\n").replace('\n', "\r\n");
        let theirs = sqlx::migrate::Migration::new(
            ours.version,
            ours.description.clone(),
            ours.migration_type,
            sql.into(),
            ours.no_tx,
        );
        sqlx::query("UPDATE _sqlx_migrations SET checksum = ?1 WHERE version = ?2")
            .bind(theirs.checksum.to_vec())
            .bind(ours.version)
            .execute(&pool)
            .await
            .unwrap();
    }
    sqlx::query("UPDATE projects SET name = 'Windowsの計画' WHERE id = 'empty'")
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;
}

fn restore(app: &Solo, backup: &Path) {
    let mut body = b"--edge\r\nContent-Disposition: form-data; name=\"backup\"; filename=\"b.db\"\r\nContent-Type: application/octet-stream\r\n\r\n".to_vec();
    body.extend(std::fs::read(backup).unwrap());
    body.extend(b"\r\n--edge--\r\n");
    let answer = app.send_bytes(
        "POST",
        "/admin/restore",
        &["Content-Type: multipart/form-data; boundary=edge"],
        &body,
    );
    assert_eq!(status(&answer), 303, "{answer}");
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

    restore(&app, &backup);

    let list = app.get("/");
    assert_eq!(status(&list), 200);
    assert!(list.contains("リリース計画") && list.contains("空の計画"));

    for project in ["golden", "empty"] {
        let made = app.json(&format!("/api/projects/{project}/tasks"), "{}");
        assert_eq!(status(&made), 200, "{project}: {made}");
    }
    assert_eq!(status(&app.get("/admin")), 200, "戻す画面まで無くなった");

    let grid = json(&app.get("/api/projects/golden/grid"));
    let names: Vec<_> = grid["assignees"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|it| it["name"].as_str())
        .collect();
    assert!(names.contains(&"山田花子"), "{names:?}");

    tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(as_from_an_older_windows(&backup));
    restore(&app, &backup);
    assert!(app.get("/").contains("Windowsの計画"));
}
