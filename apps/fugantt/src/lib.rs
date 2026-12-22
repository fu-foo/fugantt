//! fugantt, as something another program can hold.
//!
//! The `fugantt` executable is a server for a room; `fugantt-solo` is a window
//! for one person. Both are this crate — every page, every route, the database
//! — so there is one place to fix anything.

mod api;
mod app_settings;
mod auth;
mod backup;
mod browser;
pub mod cli;
mod clock;
mod config;
mod daemon;
mod db;
mod guard;
mod history;
mod holidays;
mod i18n;
mod interop;
mod live;
mod mode;
mod notfound;
mod open_access;
mod pages;
mod project;
mod ratelimit;
mod session_cookie;
pub mod solo;
mod static_files;
mod tokens;
mod users;

// The chart's arithmetic lives in its own crate. Named here so the rest of
// the program goes on saying `crate::domain`.
use fu_gantt_core::{domain, sortkey};

pub use mode::Mode;

use std::{error::Error, future::Future, net::TcpListener, path::Path, time::Duration};

use sqlx::SqlitePool;
use topcoat::{
    cookie::RouterBuilderCookieExt,
    router::{Router, RouterBuilderDiscoverExt, RouterService},
    session::{RouterBuilderSessionExt, SessionConfig},
};

/// An open database with everything that runs beside it, ready to be served.
pub struct App {
    pool: SqlitePool,
    hub: live::Hub,
    mode: Mode,
}

/// How long open requests get to finish once the window has closed. Writes
/// take milliseconds; the screen's live connection never finishes by itself.
const CLOSING: Duration = Duration::from_secs(2);

/// Opens the database — creating or migrating it as needed — and starts what
/// keeps it current.
pub async fn open(path: &Path, mode: Mode) -> Result<App, Box<dyn Error>> {
    mode::remember(&mode);
    db::remember(path);
    let pool = db::connect(&path.to_string_lossy()).await?;
    let hub = live::Hub::default();

    // The Japanese holidays for last year, this year and next, kept filled in
    // without anybody having to remember: at start, and then through the day so
    // a server left running over New Year picks up the new year by itself.
    let calendar = pool.clone();
    let calendar_hub = hub.clone();
    tokio::spawn(async move {
        loop {
            match holidays::keep_filled(&calendar, clock::today()).await {
                Ok(true) => {
                    let _ =
                        sqlx::query("UPDATE projects SET revision = revision + 1, updated_at = ?1")
                            .bind(db::now())
                            .execute(&calendar)
                            .await;
                    live::announce_all(&calendar, &calendar_hub, "祝日").await;
                }
                Ok(false) => {}
                Err(error) => eprintln!("祝日を入れられませんでした: {error}"),
            }
            tokio::time::sleep(std::time::Duration::from_secs(6 * 60 * 60)).await;
        }
    });

    Ok(App { pool, hub, mode })
}

impl App {
    pub(crate) fn into_router(self) -> Router {
        let mut router = Router::builder()
            .cookies()
            .sessions(
                SessionConfig::builder()
                    .token_store(session_cookie::SessionCookie::new())
                    .build(),
            )
            .app_context(db::Db(self.pool))
            .app_context(self.hub)
            .app_context(ratelimit::Attempts::default())
            .layer(notfound::NotFound);

        // Inside the guard, so a refusal carries its headers too, and outside
        // everything else.
        if let Mode::Solo { key } = self.mode {
            router = router.layer(solo::Gate { key });
        }

        router
            // Registered last, so it runs outermost: its headers land on the
            // error pages too, and nothing reaches a route before its checks.
            .layer(guard::Guard)
            // Pages, layouts, and routes register themselves at link time.
            .discover()
            .build()
    }

    /// Serves on a port already taken, until `stop` resolves, and closes the
    /// database behind it.
    pub async fn serve_until(
        self,
        listener: TcpListener,
        stop: impl Future<Output = ()>,
    ) -> std::io::Result<()> {
        listener.set_nonblocking(true)?;
        let listener = tokio::net::TcpListener::from_std(listener)?;
        let pool = self.pool.clone();

        let service = RouterService::new(self.into_router()).shutdown_timeout(CLOSING);
        let served = topcoat::serve_until(listener, service, stop).await;

        pool.close().await;
        served
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("fugantt-{}-{name}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A Windows account is as likely to be called this as anything else, and
    /// the database lives under its name.
    #[tokio::test]
    async fn a_japanese_path_with_a_space_opens() {
        let dir = scratch("深川 太郎");
        let path = dir.join("fugantt.db");

        let app = open(&path, Mode::Server).await.unwrap();
        app.pool.close().await;

        assert!(path.is_file());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Yesterday's executable on today's database: it must say no, not guess.
    #[tokio::test]
    async fn a_newer_database_is_left_alone() {
        let dir = scratch("newer");
        let path = dir.join("fugantt.db");

        let app = open(&path, Mode::Server).await.unwrap();
        sqlx::query(
            "INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time)
             VALUES (9999, 'from the future', 1, x'00', 0)",
        )
        .execute(&app.pool)
        .await
        .unwrap();
        app.pool.close().await;

        assert!(open(&path, Mode::Server).await.is_err());

        let raw = SqlitePool::connect(&format!("sqlite://{}", path.display()))
            .await
            .unwrap();
        let (newest,) = sqlx::query_as::<_, (i64,)>("SELECT MAX(version) FROM _sqlx_migrations")
            .fetch_one(&raw)
            .await
            .unwrap();
        raw.close().await;

        assert_eq!(newest, 9999);
        let _ = std::fs::remove_dir_all(dir);
    }
}
