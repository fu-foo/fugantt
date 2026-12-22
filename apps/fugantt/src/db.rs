use std::{
    error::Error,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use sqlx::{
    SqlitePool,
    migrate::{MigrateError, Migration, Migrator},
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

    keep_a_copy_before_migrating(&pool, path, &migrator()).await?;
    migrate(&pool).await?;
    ensure_an_admin(&pool).await?;

    Ok(pool)
}

/// The migrations, with LF whatever the checkout they were built from had.
///
/// Their checksums are written into every database, and a database moves
/// between systems. Git on Windows hands out CRLF unless told otherwise, so the
/// Windows builds up to 1.4.4 and all the others could not open each other's.
fn migrator() -> Migrator {
    let mut migrator = sqlx::migrate!();

    if migrator.iter().any(|one| one.sql.contains("\r\n")) {
        for one in migrator.migrations.to_mut() {
            *one = with_sql(one, one.sql.replace("\r\n", "\n"));
        }
    }

    migrator
}

/// The same migration under other text, and so under another checksum.
fn with_sql(migration: &Migration, sql: String) -> Migration {
    Migration::new(
        migration.version,
        migration.description.clone(),
        migration.migration_type,
        sql.into(),
        migration.no_tx,
    )
}

/// Brings a database up to this version, wherever it was made.
pub async fn migrate(pool: &SqlitePool) -> Result<(), MigrateError> {
    let migrator = migrator();
    let settled = settled_checksums(pool, &migrator).await?;

    if !settled.is_empty() {
        let mut transaction = pool.begin().await?;
        for (version, checksum) in settled {
            sqlx::query("UPDATE _sqlx_migrations SET checksum = ?1 WHERE version = ?2")
                .bind(checksum)
                .bind(version)
                .execute(&mut *transaction)
                .await?;
        }
        transaction.commit().await?;
    }

    migrator.run(pool).await
}

/// The checksums to put right: those of the very same SQL with CRLF.
///
/// Nothing when any other row is off — a migration that really differs, or one
/// from a newer version. That database is refused, and is not to be touched.
async fn settled_checksums(
    pool: &SqlitePool,
    migrator: &Migrator,
) -> Result<Vec<(i64, Vec<u8>)>, sqlx::Error> {
    let (tracked,) = sqlx::query_as::<_, (i64,)>(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = '_sqlx_migrations'",
    )
    .fetch_one(pool)
    .await?;
    if tracked == 0 {
        return Ok(Vec::new());
    }

    let applied: Vec<(i64, Vec<u8>)> =
        sqlx::query_as("SELECT version, checksum FROM _sqlx_migrations")
            .fetch_all(pool)
            .await?;

    let mut settled = Vec::new();
    for (version, checksum) in applied {
        let Some(ours) = migrator.iter().find(|one| one.version == version) else {
            return Ok(Vec::new());
        };
        if *ours.checksum == *checksum {
            continue;
        }
        if *with_sql(ours, ours.sql.replace('\n', "\r\n")).checksum != *checksum {
            return Ok(Vec::new());
        }
        settled.push((version, ours.checksum.to_vec()));
    }

    Ok(settled)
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
/// some, or its checksums are to be put right, after which the version that
/// made it can no longer open it: a new database has nothing to lose, and an ordinary restart changes
/// nothing. The copies are never removed; there is one per update that changed
/// something, and which ones to keep is the owner's call.
///
/// If the copy cannot be made, nothing is migrated: that is exactly the update
/// the copy was for.
async fn keep_a_copy_before_migrating(
    pool: &SqlitePool,
    path: &str,
    migrator: &Migrator,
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

    if !pending && settled_checksums(pool, migrator).await?.is_empty() {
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

/// Gives a database the checksums a Windows build up to 1.4.4 wrote.
#[cfg(test)]
async fn as_an_older_windows_build_left_it(pool: &SqlitePool) {
    for migration in migrator().iter() {
        let theirs = with_sql(migration, migration.sql.replace('\n', "\r\n"));
        sqlx::query("UPDATE _sqlx_migrations SET checksum = ?1 WHERE version = ?2")
            .bind(theirs.checksum.to_vec())
            .bind(migration.version)
            .execute(pool)
            .await
            .unwrap();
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
        let migrator = migrator();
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

    /// Everything the ledger of migrations says, as it is on disk.
    async fn ledger(pool: &SqlitePool) -> Vec<(i64, Vec<u8>)> {
        sqlx::query_as("SELECT version, checksum FROM _sqlx_migrations ORDER BY version")
            .fetch_all(pool)
            .await
            .unwrap()
    }

    /// The Windows builds up to 1.4.4 carried the migrations with CRLF, and so
    /// do the checksums in every database they made. Those are people's plans.
    #[tokio::test]
    async fn a_database_from_an_older_windows_build_opens() {
        let dir = std::env::temp_dir().join(format!("fugantt-crlf-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let live = dir.join(FILE_NAME);
        let live = live.to_string_lossy();

        let pool = connect(&live).await.unwrap();
        let ours = ledger(&pool).await;
        as_an_older_windows_build_left_it(&pool).await;
        let theirs = ledger(&pool).await;
        assert!(ours.iter().zip(&theirs).all(|(a, b)| a != b));
        pool.close().await;

        let pool = connect(&live).await.unwrap();
        assert_eq!(ledger(&pool).await, ours);
        pool.close().await;

        // The old program cannot open it any more, so it is kept as it was.
        let copies = copies_in(&dir);
        assert_eq!(copies.len(), 1, "{copies:?}");
        let copy = SqlitePool::connect(&format!("sqlite://{}", copies[0].display()))
            .await
            .unwrap();
        assert_eq!(ledger(&copy).await, theirs);
        copy.close().await;

        // Once is enough.
        connect(&live).await.unwrap().close().await;
        assert_eq!(copies_in(&dir).len(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Only the line endings are forgiven. One migration that really differs
    /// means this is not the database it looks like, and none of it is touched.
    #[tokio::test]
    async fn a_migration_that_really_differs_is_still_refused() {
        let dir = std::env::temp_dir().join(format!("fugantt-differs-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let live = dir.join(FILE_NAME);
        let live = live.to_string_lossy();

        let pool = connect(&live).await.unwrap();
        as_an_older_windows_build_left_it(&pool).await;
        sqlx::query("UPDATE _sqlx_migrations SET checksum = x'00' WHERE version = 3")
            .execute(&pool)
            .await
            .unwrap();
        let before = ledger(&pool).await;

        assert!(connect(&live).await.is_err());
        assert_eq!(ledger(&pool).await, before);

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
