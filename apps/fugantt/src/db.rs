use std::{
    error::Error,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use sqlx::{
    SqlitePool,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
};
use topcoat::context::{Cx, app_context};

/// The connection pool, registered as app context so every handler shares it.
pub struct Db(pub SqlitePool);

pub fn pool(cx: &Cx) -> &SqlitePool {
    &app_context::<Db>(cx).0
}

/// Opens the database, creating and migrating it when needed.
pub async fn connect(path: &str) -> Result<SqlitePool, Box<dyn Error>> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        // WAL keeps readers off the single writer's back.
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(5));

    let pool = SqlitePoolOptions::new()
        .max_connections(8)
        .connect_with(options)
        .await?;

    let migrator = sqlx::migrate!();
    keep_a_copy_before_migrating(&pool, path, &migrator).await?;
    migrator.run(&pool).await?;
    ensure_an_admin(&pool).await?;

    Ok(pool)
}

/// Copies the database aside when this version is about to change its shape.
///
/// An update is swapping the executable, and the migrations run on their own
/// with no way back to the old version. "Take a backup first" was left to the
/// person, and the one time it matters is the time it was forgotten. So it is
/// taken here, next to the database, as `fugantt-before-<version>-<when>.db` —
/// the same kind of file the backup screen makes, so the same screen restores it.
///
/// Only when there is a migration still to run on a database that already has
/// some: a new database has nothing to lose, and an ordinary restart changes
/// nothing. The copies are never removed; there is one per update that changed
/// something, and which ones to keep is the owner's call.
///
/// If the copy cannot be made, nothing is migrated: that is exactly the update
/// the copy was for.
async fn keep_a_copy_before_migrating(
    pool: &SqlitePool,
    path: &str,
    migrator: &sqlx::migrate::Migrator,
) -> Result<(), Box<dyn Error>> {
    let (tracked,) = sqlx::query_as::<_, (i64,)>(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = '_sqlx_migrations'",
    )
    .fetch_one(pool)
    .await?;

    if tracked == 0 {
        return Ok(());
    }

    let applied: Vec<(i64,)> = sqlx::query_as("SELECT version FROM _sqlx_migrations")
        .fetch_all(pool)
        .await?;

    if applied.is_empty() {
        return Ok(());
    }

    let pending = migrator
        .iter()
        .filter(|migration| !migration.migration_type.is_down_migration())
        .any(|migration| {
            !applied
                .iter()
                .any(|(version,)| *version == migration.version)
        });

    if !pending {
        return Ok(());
    }

    let name = format!(
        "fugantt-before-{}-{}.db",
        env!("CARGO_PKG_VERSION"),
        jiff::Zoned::now().strftime("%Y%m%d-%H%M%S")
    );
    let copy = match std::path::Path::new(path).parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.join(name),
        _ => std::path::PathBuf::from(name),
    };

    sqlx::query(&format!(
        "VACUUM INTO '{}'",
        copy.display().to_string().replace('\'', "''")
    ))
    .execute(pool)
    .await
    .map_err(|error| {
        format!(
            "更新の前のコピーを作れなかったので、データベースは変えずに止めました（{}）: {error}",
            copy.display()
        )
    })?;

    println!("更新の前のコピー: {}", copy.display());

    Ok(())
}

/// Warns when the installation has nobody in it.
///
/// The register form is open while the users table is empty — that is how the
/// first administrator gets in — and a window nobody knows about is the kind
/// that stays open.
async fn ensure_an_admin(pool: &SqlitePool) -> Result<(), Box<dyn Error>> {
    let (admins,) =
        sqlx::query_as::<_, (i64,)>("SELECT COUNT(*) FROM users WHERE base_role = 'admin'")
            .fetch_one(pool)
            .await?;

    if admins == 0 {
        eprintln!(
            "管理者がいません。/login で最初のアカウントを作ってください（作った人が管理者になります）。"
        );
    }

    Ok(())
}

/// The current time as unix seconds, the encoding every timestamp column uses.
pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

/// Converts a session expiry into the same encoding.
pub fn unix_seconds(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

/// The database this process is using, remembered as it was resolved.
///
/// Backups are written next to it, and by then the answer must be the same one
/// the pool was opened with — not whatever `path()` would say now.
static FILE: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

/// Records the file `connect` was pointed at.
pub fn remember(path: &std::path::Path) {
    let _ = FILE.set(path.to_path_buf());
}

pub fn file() -> std::path::PathBuf {
    FILE.get().cloned().unwrap_or_else(path)
}

/// Where the database file is, and why.
///
/// Three answers in order, because the wrong one loses somebody's data:
///
/// 1. `FUGANTT_DB`, when it is set. Docker and Fly set it, so nothing below
///    can move a deployed database.
/// 2. `fugantt.db` in the working directory, when one is already there. This
///    used to be the only answer, and replacing the executable must never
///    leave a person staring at an empty schedule with their plan still on
///    disk a metre away.
/// 3. The per-user data directory, for a fresh install. A tool on `PATH` gets
///    run from wherever the prompt happens to be, and a database per prompt is
///    a database nobody can find twice.
pub fn path() -> std::path::PathBuf {
    if let Ok(chosen) = std::env::var("FUGANTT_DB") {
        return chosen.into();
    }

    let beside_me = std::path::PathBuf::from(FILE_NAME);
    if beside_me.exists() {
        return beside_me;
    }

    match data_dir() {
        Some(dir) => {
            // A directory that cannot be made is not a place to put a database;
            // fall back rather than fail, and say where it went.
            if std::fs::create_dir_all(&dir).is_ok() {
                dir.join(FILE_NAME)
            } else {
                beside_me
            }
        }
        None => beside_me,
    }
}

const FILE_NAME: &str = "fugantt.db";

/// The per-user place for application data, by the platform's own convention.
pub fn data_dir() -> Option<std::path::PathBuf> {
    let home = || std::env::var_os("HOME").map(std::path::PathBuf::from);

    if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA")
            .map(std::path::PathBuf::from)
            .map(|dir| dir.join("fugantt"))
    } else if cfg!(target_os = "macos") {
        home().map(|dir| dir.join("Library/Application Support/fugantt"))
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(std::path::PathBuf::from)
            .or_else(|| home().map(|dir| dir.join(".local/share")))
            .map(|dir| dir.join("fugantt"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn copies_in(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
        let mut found: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|entry| entry.ok().map(|entry| entry.path()))
            .filter(|path| {
                path.file_name()
                    .is_some_and(|name| name.to_string_lossy().starts_with("fugantt-before-"))
            })
            .collect();
        found.sort();
        found
    }

    /// A copy is made only when an update is about to change an existing
    /// database: not for a new one, and not on an ordinary restart.
    #[tokio::test]
    async fn a_copy_is_kept_only_before_a_migration() {
        let dir = std::env::temp_dir().join(format!("fugantt-before-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let live = dir.join(FILE_NAME);
        let live = live.to_string_lossy();

        let pool = connect(&live).await.unwrap();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, created_at, base_role)
             VALUES ('u1', 'a@example.com', '', 0, 'admin')",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert!(
            copies_in(&dir).is_empty(),
            "a new database has nothing to lose"
        );

        pool.close().await;
        let pool = connect(&live).await.unwrap();
        assert!(copies_in(&dir).is_empty(), "a restart changes nothing");

        // As if this database were written by the version before the newest
        // migration.
        let migrator = sqlx::migrate!();
        let newest = migrator.iter().map(|m| m.version).max().unwrap();
        sqlx::query("DELETE FROM _sqlx_migrations WHERE version = ?1")
            .bind(newest)
            .execute(&pool)
            .await
            .unwrap();
        keep_a_copy_before_migrating(&pool, &live, &migrator)
            .await
            .unwrap();

        let copies = copies_in(&dir);
        assert_eq!(copies.len(), 1, "{copies:?}");
        let name = copies[0]
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(
            name.starts_with(&format!("fugantt-before-{}-", env!("CARGO_PKG_VERSION"))),
            "{name}"
        );

        // The copy is the database as it was, and readable on its own.
        let copy = sqlx::SqlitePool::connect(&format!("sqlite://{}", copies[0].display()))
            .await
            .unwrap();
        let (users,) = sqlx::query_as::<_, (i64,)>("SELECT COUNT(*) FROM users")
            .fetch_one(&copy)
            .await
            .unwrap();
        assert_eq!(users, 1);

        copy.close().await;
        pool.close().await;
        std::fs::remove_dir_all(&dir).ok();
    }

    /// An explicit setting wins, because Docker and Fly set it and a default
    /// that could move a deployed database is not a default at all.
    #[test]
    fn the_environment_has_the_last_word() {
        temporarily("FUGANTT_DB", Some("/srv/plans.db"), || {
            assert_eq!(path(), std::path::PathBuf::from("/srv/plans.db"));
        });
    }

    /// A database already sitting in the working directory is the one in use,
    /// whatever the default has since become. Replacing the executable must not
    /// hand somebody an empty schedule with their plan still on disk.
    #[test]
    fn a_database_already_here_keeps_being_the_one() {
        let dir = std::env::temp_dir().join(format!("fugantt-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(FILE_NAME), b"").unwrap();

        // Serialised with the other environment tests by the same lock.
        temporarily("FUGANTT_DB", None, || {
            let here = std::env::current_dir().unwrap();
            std::env::set_current_dir(&dir).unwrap();
            let found = path();
            std::env::set_current_dir(here).unwrap();

            assert_eq!(found, std::path::PathBuf::from(FILE_NAME));
        });

        std::fs::remove_dir_all(&dir).ok();
    }

    /// A fresh install lands in the platform's own place for user data. A tool
    /// on `PATH` is run from wherever the prompt happens to be, and a database
    /// per prompt is a database nobody finds twice.
    #[test]
    fn a_fresh_install_uses_the_user_data_directory() {
        let dir = data_dir().expect("この環境には HOME か LOCALAPPDATA がある");

        assert!(dir.ends_with("fugantt"), "{}", dir.display());
        assert!(dir.is_absolute(), "{}", dir.display());
    }

    /// Environment variables are process-wide, so the tests that lean on them
    /// take turns.
    fn temporarily(key: &str, value: Option<&str>, run: impl FnOnce()) {
        use std::sync::{Mutex, OnceLock};
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();

        let guard = LOCK.get_or_init(|| Mutex::new(())).lock();
        let restore = std::env::var(key).ok();

        // SAFETY: single-threaded within the lock above; nothing else in this
        // binary reads the environment while a test holds it.
        unsafe {
            match value {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }

        run();

        unsafe {
            match restore {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }

        drop(guard);
    }
}
