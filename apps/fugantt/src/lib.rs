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
mod notfound;
mod open_access;
mod pages;
mod project;
mod ratelimit;
mod session_cookie;
mod static_files;
mod tokens;
mod users;

// The chart's arithmetic lives in its own crate. Named here so the rest of
// the program goes on saying `crate::domain`.
use fu_gantt_core::{domain, sortkey};

use std::{error::Error, path::Path};

use sqlx::SqlitePool;
use topcoat::{
    cookie::RouterBuilderCookieExt,
    router::{Router, RouterBuilderDiscoverExt},
    session::{RouterBuilderSessionExt, SessionConfig},
};

/// An open database with everything that runs beside it, ready to be served.
pub struct App {
    pool: SqlitePool,
    hub: live::Hub,
}

/// Opens the database — creating or migrating it as needed — and starts what
/// keeps it current.
pub async fn open(path: &Path) -> Result<App, Box<dyn Error>> {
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

    Ok(App { pool, hub })
}

impl App {
    pub(crate) fn into_router(self) -> Router {
        Router::builder()
            .cookies()
            .sessions(
                SessionConfig::builder()
                    .token_store(session_cookie::SessionCookie::new())
                    .build(),
            )
            .app_context(db::Db(self.pool))
            .app_context(self.hub)
            .app_context(ratelimit::Attempts::default())
            .layer(notfound::NotFound)
            // Registered last, so it runs outermost: its headers land on the
            // error pages too, and nothing reaches a route before its checks.
            .layer(guard::Guard)
            // Pages, layouts, and routes register themselves at link time.
            .discover()
            .build()
    }
}
