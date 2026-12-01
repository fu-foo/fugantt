//! Making a copy of the database, and putting one back.
//!
//! `sqlite3 fugantt.db "VACUUM INTO …"` is in the README, and it is the right
//! command for whoever already knows what a shell is. Everyone else is running
//! one executable that they were told needs nothing else, and telling them
//! their data is only safe if they learn another tool takes the promise back.
//!
//! `VACUUM INTO` rather than copying the file: with WAL on, the file on disk is
//! only part of the database, and a copy of it is a plausible-looking ruin.

use std::path::{Path, PathBuf};

use sqlx::{Connection, Executor, Row, SqlitePool};
use topcoat::{Result, context::Cx, router::error::bad_request};

use crate::db;

/// Every SQLite file starts with this, so a wrong file can be turned away
/// before it is written anywhere.
const MAGIC: &[u8] = b"SQLite format 3\0";

/// The tables that must be there for this to be one of ours.
///
/// All of these have existed since the first migration, so an old backup still
/// passes — which is the point, since an old backup is the one you reach for.
/// `_sqlx_migrations` is in the list because it says how far the file has been
/// brought: without it, migrating would try to create tables that are already
/// there and fail with something nobody can act on.
const OURS: [&str; 4] = ["projects", "tasks", "users", "_sqlx_migrations"];

/// A consistent copy of the database, as bytes to hand to a browser.
pub async fn snapshot(cx: &Cx) -> Result<Vec<u8>> {
    let path = scratch("fugantt-backup");

    copy_into(db::pool(cx), &path).await?;
    let bytes = std::fs::read(&path).map_err(|error| bad_request(error.to_string()))?;
    let _ = std::fs::remove_file(&path);

    Ok(bytes)
}

/// Replaces everything in the live database with the contents of `bytes`.
///
/// Returns where the previous contents were put. Somebody restoring a backup
/// is having a bad enough day without the tool making the old state
/// unreachable the moment they act — and "restore the wrong file" is a mistake
/// that happens precisely when people are in a hurry.
pub async fn restore(cx: &Cx, bytes: &[u8], l: crate::i18n::Lang) -> Result<PathBuf> {
    if !bytes.starts_with(MAGIC) {
        return Err(bad_request(l.t("SQLite のファイルではありません。")).into());
    }

    let incoming = scratch("fugantt-restore");
    std::fs::write(&incoming, bytes).map_err(|error| bad_request(error.to_string()))?;

    let caller_session = topcoat::session::token_hash(cx)
        .await?
        .map(|hash| hash.to_vec());
    let result = replace_with(db::pool(cx), &incoming, caller_session.as_deref(), l).await;

    // The upload is a copy of a copy; nothing is lost by clearing it away, and
    // leaving whole databases in the temporary directory is its own problem.
    let _ = std::fs::remove_file(&incoming);
    for extra in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{extra}", incoming.display()));
    }

    result
}

async fn replace_with(
    pool: &SqlitePool,
    incoming: &Path,
    caller_session: Option<&[u8]>,
    l: crate::i18n::Lang,
) -> Result<PathBuf> {
    // Opened and checked before anything is touched. `db::connect` would create
    // and migrate whatever it was pointed at, which would turn a wrong file
    // into an empty valid one and restore *that*.
    let source = SqlitePool::connect(&format!("sqlite://{}", incoming.display()))
        .await
        .map_err(|_| bad_request(l.t("ファイルを開けませんでした。")))?;

    for table in OURS {
        let (found,) = sqlx::query_as::<_, (i64,)>(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        )
        .bind(table)
        .fetch_one(&source)
        .await
        .map_err(|error| bad_request(error.to_string()))?;

        if found == 0 {
            source.close().await;
            return Err(bad_request(l.t("fugantt のバックアップではありません。")).into());
        }
    }

    // Brought up to date, so a backup from an older version can still be put
    // back. This is the whole reason the file is opened rather than swapped in:
    // the copy has to match the schema the running code expects.
    sqlx::migrate!()
        .run(&source)
        .await
        .map_err(|error| bad_request(error.to_string()))?;
    source.close().await;

    let kept = beside_the_database(&format!(
        "fugantt-before-restore-{}.db",
        jiff::Zoned::now().strftime("%Y%m%d-%H%M%S")
    ));
    copy_into(pool, &kept).await?;

    let mut connection = pool
        .acquire()
        .await
        .map_err(|error| bad_request(error.to_string()))?;

    // Rows arrive in whatever order the tables are listed, and half of them
    // point at each other. The check is off for the swap and on again after —
    // outside the transaction, because SQLite ignores the pragma inside one.
    connection
        .execute("PRAGMA foreign_keys = OFF")
        .await
        .map_err(|error| bad_request(error.to_string()))?;

    let outcome = swap(&mut connection, incoming, caller_session, l).await;

    let _ = connection.execute("DETACH DATABASE incoming").await;
    let _ = connection.execute("PRAGMA foreign_keys = ON").await;

    outcome?;

    Ok(kept)
}

/// The swap itself: one transaction, so a failure leaves the plan as it was.
async fn swap(
    connection: &mut sqlx::SqliteConnection,
    incoming: &Path,
    caller_session: Option<&[u8]>,
    l: crate::i18n::Lang,
) -> Result<()> {
    let attach = format!("ATTACH DATABASE '{}' AS incoming", quote(incoming));
    connection
        .execute(attach.as_str())
        .await
        .map_err(|error| bad_request(error.to_string()))?;

    let tables: Vec<String> = sqlx::query(
        "SELECT name FROM main.sqlite_master
          WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_sqlx_migrations'
          ORDER BY name",
    )
    .fetch_all(&mut *connection)
    .await
    .map_err(|error| bad_request(error.to_string()))?
    .into_iter()
    .map(|row| row.get::<String, _>("name"))
    .collect();

    let mut transaction = connection
        .begin()
        .await
        .map_err(|error| bad_request(error.to_string()))?;

    // Open screens hold the revision each project was at before the restore,
    // and ignore any announcement at or below it. Advancing past the highest
    // revision seen so far guarantees every open browser refetches at once.
    let (floor,): (i64,) = sqlx::query_as("SELECT COALESCE(MAX(revision), 0) FROM main.projects")
        .fetch_one(&mut *transaction)
        .await
        .map_err(|error| bad_request(error.to_string()))?;

    let prior_projects: std::collections::HashSet<String> =
        sqlx::query_as::<_, (String,)>("SELECT id FROM main.projects")
            .fetch_all(&mut *transaction)
            .await
            .map_err(|error| bad_request(error.to_string()))?
            .into_iter()
            .map(|(id,)| id)
            .collect();

    let live_tokens: std::collections::HashSet<Vec<u8>> =
        sqlx::query_as::<_, (Vec<u8>,)>("SELECT token_hash FROM main.api_tokens")
            .fetch_all(&mut *transaction)
            .await
            .map_err(|error| bad_request(error.to_string()))?
            .into_iter()
            .map(|(hash,)| hash)
            .collect();

    let prior_passwords: std::collections::HashMap<String, String> =
        sqlx::query_as::<_, (String, String)>("SELECT id, password_hash FROM main.users")
            .fetch_all(&mut *transaction)
            .await
            .map_err(|error| bad_request(error.to_string()))?
            .into_iter()
            .collect();

    // A brand-new installation (at most the single bootstrap admin, no projects
    // and no tokens) is migrating from a backup rather than rolling back a live
    // server, so it keeps whatever API tokens the backup carried.
    let fresh_install =
        prior_projects.is_empty() && live_tokens.is_empty() && prior_passwords.len() <= 1;

    for table in &tables {
        // Browser sessions belong to who is signed into this server right now,
        // never to whoever happened to be signed in when the backup was made.
        if table == "sessions" {
            continue;
        }

        transaction
            .execute(format!("DELETE FROM main.\"{table}\"").as_str())
            .await
            .map_err(|error| bad_request(error.to_string()))?;

        // A table the backup does not have is simply left empty: an older file
        // knows nothing about a feature added since, and that is not an error.
        let exists = sqlx::query_as::<_, (i64,)>(
            "SELECT COUNT(*) FROM incoming.sqlite_master WHERE type = 'table' AND name = ?1",
        )
        .bind(table)
        .fetch_one(&mut *transaction)
        .await
        .map_err(|error| bad_request(error.to_string()))?;

        if exists.0 == 0 {
            continue;
        }

        // Named columns present in both schemas rather than `SELECT *`: both
        // files have been through the same migrations, but a column added by one
        // and rebuilt by another can leave the order different, and lining up
        // 予定開始 with 進捗 is the kind of failure that looks like data.
        let columns: Vec<String> = sqlx::query(
            "SELECT m.name FROM pragma_table_info(?1, 'main') AS m
              WHERE m.name IN (SELECT name FROM pragma_table_info(?1, 'incoming'))",
        )
        .bind(table)
        .fetch_all(&mut *transaction)
        .await
        .map_err(|error| bad_request(error.to_string()))?
        .into_iter()
        .map(|row| row.get::<String, _>("name"))
        .collect();

        if columns.is_empty() {
            continue;
        }

        let list = columns
            .iter()
            .map(|name| format!("\"{name}\""))
            .collect::<Vec<_>>()
            .join(", ");

        transaction
            .execute(
                format!(
                    "INSERT INTO main.\"{table}\" ({list}) SELECT {list} FROM incoming.\"{table}\""
                )
                .as_str(),
            )
            .await
            .map_err(|error| bad_request(error.to_string()))?;
    }

    sqlx::query("UPDATE main.projects SET revision = MAX(revision, ?1) + 1")
        .bind(floor)
        .execute(&mut *transaction)
        .await
        .map_err(|error| bad_request(error.to_string()))?;

    // An API token has no expiry: revoking it deletes its row. On a live server
    // being rolled back, a token that had already been deleted from a surviving
    // project (or a deleted installation-wide token) stays deleted instead of
    // coming back to life from an older backup.
    if !fresh_install {
        let restored_tokens: Vec<(String, Option<String>, Vec<u8>)> =
            sqlx::query_as("SELECT id, project_id, token_hash FROM main.api_tokens")
                .fetch_all(&mut *transaction)
                .await
                .map_err(|error| bad_request(error.to_string()))?;

        for (id, project_id, hash) in restored_tokens {
            let project_survived = project_id
                .as_deref()
                .is_none_or(|pid| prior_projects.contains(pid));
            if project_survived && !live_tokens.contains(&hash) {
                sqlx::query("DELETE FROM main.api_tokens WHERE id = ?1")
                    .bind(&id)
                    .execute(&mut *transaction)
                    .await
                    .map_err(|error| bad_request(error.to_string()))?;
            }
        }
    }

    // Drop sessions for accounts that no longer exist in the restored table or
    // have expired, and for accounts whose password hash moved under them
    // (keeping the session that performed the restore so the confirmation page
    // can still render).
    sqlx::query(
        "DELETE FROM main.sessions
          WHERE expires_at <= ?1
             OR user_id NOT IN (SELECT id FROM main.users)",
    )
    .bind(db::now())
    .execute(&mut *transaction)
    .await
    .map_err(|error| bad_request(error.to_string()))?;

    let restored_users: Vec<(String, String)> =
        sqlx::query_as("SELECT id, password_hash FROM main.users")
            .fetch_all(&mut *transaction)
            .await
            .map_err(|error| bad_request(error.to_string()))?;

    for (user_id, hash) in restored_users {
        if prior_passwords.get(&user_id) != Some(&hash) {
            match caller_session {
                Some(keep) => {
                    sqlx::query(
                        "DELETE FROM main.sessions WHERE user_id = ?1 AND token_hash <> ?2",
                    )
                    .bind(&user_id)
                    .bind(keep)
                    .execute(&mut *transaction)
                    .await
                    .map_err(|error| bad_request(error.to_string()))?;
                }
                None => {
                    sqlx::query("DELETE FROM main.sessions WHERE user_id = ?1")
                        .bind(&user_id)
                        .execute(&mut *transaction)
                        .await
                        .map_err(|error| bad_request(error.to_string()))?;
                }
            }
        }
    }

    // `foreign_keys` had to be off while rows arrived out of order; verify the
    // finished state before committing so broken references never land.
    let broken = sqlx::query("PRAGMA main.foreign_key_check")
        .fetch_all(&mut *transaction)
        .await
        .map_err(|error| bad_request(error.to_string()))?;
    if !broken.is_empty() {
        return Err(bad_request(l.t("バックアップの整合性が壊れています。")).into());
    }

    transaction
        .commit()
        .await
        .map_err(|error| bad_request(error.to_string()))?;

    Ok(())
}

/// `VACUUM INTO`, which is the only copy of a WAL database worth keeping.
async fn copy_into(pool: &SqlitePool, path: &Path) -> Result<()> {
    // A leftover from a previous attempt would make this fail; the file is ours
    // either way, named after this installation and this second.
    let _ = std::fs::remove_file(path);

    sqlx::query(&format!("VACUUM INTO '{}'", quote(path)))
        .execute(pool)
        .await
        .map_err(|error| bad_request(error.to_string()))?;

    Ok(())
}

/// A path SQLite will read as one string. Only the quote needs doubling.
fn quote(path: &Path) -> String {
    path.display().to_string().replace('\'', "''")
}

/// Somewhere to put a file that is on its way somewhere else.
fn scratch(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!("{name}-{}.db", uuid::Uuid::new_v4()))
}

/// Next to the live database, which is the one place we know is writable and
/// the one place somebody will think to look.
fn beside_the_database(name: &str) -> PathBuf {
    match db::file().parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.join(name),
        _ => PathBuf::from(name),
    }
}

/// What to call the file a person is about to download.
pub fn filename() -> String {
    format!(
        "fugantt-{}.db",
        jiff::Zoned::now().strftime("%Y%m%d-%H%M%S")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn restore_advances_revisions_and_keeps_revocations() {
        let live_path = scratch("test-live");
        let snap_path = scratch("test-snap");
        let pool = db::connect(&live_path.to_string_lossy()).await.unwrap();

        sqlx::query(
            "INSERT INTO users (id, email, password_hash, created_at, base_role)
             VALUES ('u1', 'admin', 'hash-v1', 1, 'admin'),
                    ('u2', 'member', 'member-v1', 1, 'editor')",
        )
        .execute(&pool)
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO projects (id, name, owner_id, created_at, updated_at, revision)
             VALUES ('p1', '計画', 'u1', 1, 1, 5)",
        )
        .execute(&pool)
        .await
        .unwrap();

        let far_future = db::now() + 86_400;
        sqlx::query(
            "INSERT INTO sessions (token_hash, user_id, expires_at)
             VALUES (?1, 'u1', ?3), (?2, 'u2', ?3)",
        )
        .bind(b"admin-session".as_slice())
        .bind(b"old-member-session".as_slice())
        .bind(far_future)
        .execute(&pool)
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO api_tokens (id, project_id, name, role, token_hash, created_at)
             VALUES ('tok-keep', 'p1', 'keep', 'viewer', ?1, 1),
                    ('tok-leaked', 'p1', 'leaked', 'editor', ?2, 1),
                    ('tok-wide-leaked', NULL, 'wide', 'editor', ?3, 1)",
        )
        .bind(b"hash-keep".as_slice())
        .bind(b"hash-leaked".as_slice())
        .bind(b"hash-wide-leaked".as_slice())
        .execute(&pool)
        .await
        .unwrap();

        // Take a backup at revision 5 while the leaked tokens and member session exist.
        copy_into(&pool, &snap_path).await.unwrap();

        // Advance the live database: bump revision to 20, revoke the leaked tokens,
        // log out `old-member-session`, and rotate u2's password with a newer session.
        sqlx::query("UPDATE projects SET revision = 20 WHERE id = 'p1'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM api_tokens WHERE id IN ('tok-leaked', 'tok-wide-leaked')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM sessions WHERE token_hash = ?1")
            .bind(b"old-member-session".as_slice())
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE users SET password_hash = 'member-v2' WHERE id = 'u2'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?1, 'u2', ?2)")
            .bind(b"new-member-session".as_slice())
            .bind(far_future)
            .execute(&pool)
            .await
            .unwrap();

        let mut conn = pool.acquire().await.unwrap();
        conn.execute("PRAGMA foreign_keys = OFF").await.unwrap();
        let outcome = swap(
            &mut conn,
            &snap_path,
            Some(b"admin-session".as_slice()),
            crate::i18n::Lang::Ja,
        )
        .await;
        let _ = conn.execute("DETACH DATABASE incoming").await;
        let _ = conn.execute("PRAGMA foreign_keys = ON").await;
        drop(conn);
        outcome.unwrap();

        // Revision moves strictly past 20 (to 21), never back to 5.
        let (revision,): (i64,) = sqlx::query_as("SELECT revision FROM projects WHERE id = 'p1'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(revision, 21);

        // Only the unrevoked token survives; neither deleted token resurrects.
        let tokens: Vec<(String,)> = sqlx::query_as("SELECT id FROM api_tokens ORDER BY id")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(tokens, vec![("tok-keep".to_owned(),)]);

        // Neither the logged-out session from the backup nor u2's post-rotation
        // session (whose password hash rolled back) remains; admin's caller session stays.
        let sessions: Vec<(Vec<u8>,)> = sqlx::query_as("SELECT token_hash FROM sessions")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(sessions, vec![(b"admin-session".to_vec(),)]);

        pool.close().await;
        let _ = std::fs::remove_file(&live_path);
        let _ = std::fs::remove_file(&snap_path);
    }

    #[tokio::test]
    async fn restore_refuses_broken_foreign_keys() {
        let live_path = scratch("test-fk-live");
        let bad_path = scratch("test-fk-bad");
        let pool = db::connect(&live_path.to_string_lossy()).await.unwrap();

        sqlx::query(
            "INSERT INTO users (id, email, password_hash, created_at, base_role)
             VALUES ('u1', 'admin', 'hash', 1, 'admin')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO projects (id, name, owner_id, created_at, updated_at, revision)
             VALUES ('p1', '無傷の計画', 'u1', 1, 1, 3)",
        )
        .execute(&pool)
        .await
        .unwrap();

        copy_into(&pool, &bad_path).await.unwrap();

        // Corrupt the snapshot with an orphan task pointing at a non-existent project.
        let corrupt = SqlitePool::connect(&format!("sqlite://{}", bad_path.display()))
            .await
            .unwrap();
        let mut bad_conn = corrupt.acquire().await.unwrap();
        bad_conn.execute("PRAGMA foreign_keys = OFF").await.unwrap();
        sqlx::query(
            "INSERT INTO tasks (id, project_id, sort_key, name, updated_at)
             VALUES ('orphan', 'missing-project', 'n', '孤児', 1)",
        )
        .execute(&mut *bad_conn)
        .await
        .unwrap();
        drop(bad_conn);
        corrupt.close().await;

        let mut conn = pool.acquire().await.unwrap();
        conn.execute("PRAGMA foreign_keys = OFF").await.unwrap();
        let result = swap(&mut conn, &bad_path, None, crate::i18n::Lang::Ja).await;
        let _ = conn.execute("DETACH DATABASE incoming").await;
        let _ = conn.execute("PRAGMA foreign_keys = ON").await;
        drop(conn);
        assert!(result.is_err());

        // The live project is untouched.
        let (name,): (String,) = sqlx::query_as("SELECT name FROM projects WHERE id = 'p1'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(name, "無傷の計画");

        pool.close().await;
        let _ = std::fs::remove_file(&live_path);
        let _ = std::fs::remove_file(&bad_path);
    }
}
