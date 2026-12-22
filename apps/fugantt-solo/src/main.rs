//! fugantt for one person: the same plan, in a window of its own.
//!
//! Everything on the screen is `fugantt`'s. What is here is the window, and
//! what a window has to do that a browser did.

// Without this, Windows opens a black console beside the window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod log;
mod place;
mod port;
mod save;
mod server;

use std::sync::Mutex;

use tauri::{
    AppHandle, Manager, RunEvent, Url, WebviewUrl,
    webview::{DownloadEvent, NewWindowResponse, WebviewWindowBuilder},
};

const NAME: &str = "fugantt solo";
const WINDOW: &str = "main";

/// Taken out when the app closes, because stopping uses it up.
type Server = Mutex<Option<server::Running>>;

fn main() {
    if tauri::webview_version().is_err() {
        complain(
            "画面を出す部品（Microsoft Edge WebView2）が入っていません。\n\
             次のページから入れて、もう一度開いてください。\n\n\
             https://developer.microsoft.com/microsoft-edge/webview2/",
        );
        let _ = tauri_plugin_opener::open_url(
            "https://developer.microsoft.com/microsoft-edge/webview2/",
            None::<&str>,
        );
        return;
    }

    let app = tauri::Builder::default()
        // First, so a second start hands over to the first one here, before
        // anything below has touched the database.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window(WINDOW) {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .setup(|app| {
            if let Err(message) = open(app.handle()) {
                log::line(&message);
                complain(&message);
                std::process::exit(1);
            }
            Ok(())
        })
        .build(tauri::generate_context!());

    let app = match app {
        Ok(app) => app,
        Err(error) => {
            complain(&format!("起動できませんでした。\n\n{error}"));
            std::process::exit(1);
        }
    };

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            let running = app
                .state::<Server>()
                .lock()
                .ok()
                .and_then(|mut held| held.take());
            if let Some(running) = running
                && !running.stop()
            {
                log::line("期限までに終わらない処理を残して閉じました");
            }
        }
    });
}

/// Starts the server and shows its first page.
fn open(app: &AppHandle) -> Result<(), String> {
    let dir = place::data_dir().ok_or("データを置く場所が分かりませんでした。")?;
    std::fs::create_dir_all(&dir).map_err(|error| {
        format!(
            "データを置く場所を作れませんでした。\n\n{}\n\n{error}",
            dir.display()
        )
    })?;
    log::open(&dir);
    log::line(concat!("fugantt solo ", env!("CARGO_PKG_VERSION")));

    let running = server::start(&dir)?;
    let port = running.port;
    let key = running.key.clone();
    let first = format!(
        "http://127.0.0.1:{port}{}",
        fugantt::solo::enter_path(&running.key)
    );
    app.manage::<Server>(Mutex::new(Some(running)));

    let first = Url::parse(&first).map_err(|error| error.to_string())?;
    let (going, asked, sent) = (app.clone(), app.clone(), app.clone());
    let (key_for_asked, key_for_sent) = (key.clone(), key.clone());
    WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::External(first))
        .title(NAME)
        .inner_size(1280.0, 800.0)
        .zoom_hotkeys_enabled(true)
        // Tauri's own takes the drop away from the page, and with it dropping a
        // file onto the import and restore fields.
        .disable_drag_drop_handler()
        .data_directory(dir.join("webview"))
        .on_navigation(move |url| {
            match leads(url, port) {
                Way::Here => return true,
                Way::Save => save::offer(&going, url.clone(), key.clone()),
                Way::Outside => outside(url),
            }
            false
        })
        // Nothing should get this far; if a new kind of export does, it is
        // still saved rather than lost.
        .on_download(move |_, event| {
            if let DownloadEvent::Requested { url, .. } = event
                && stays(&url, port)
            {
                save::offer(&sent, url, key_for_sent.clone());
            }
            false
        })
        // Ctrl+click and its like. There is one window, so that is where our
        // own pages open.
        .on_new_window(move |url, _| {
            match leads(&url, port) {
                Way::Here => {
                    // Not from inside the web view's own event.
                    let app = asked.clone();
                    std::thread::spawn(move || {
                        if let Some(window) = app.get_webview_window(WINDOW) {
                            let _ = window.navigate(url);
                        }
                    });
                }
                Way::Save => save::offer(&asked, url, key_for_asked.clone()),
                Way::Outside => outside(&url),
            }
            NewWindowResponse::Deny
        })
        .build()
        .map_err(|error| format!("窓を開けませんでした。\n\n{error}"))?;

    Ok(())
}

/// What following a link comes to.
#[derive(Debug, PartialEq, Eq)]
enum Way {
    Here,
    Save,
    Outside,
}

fn leads(url: &Url, port: u16) -> Way {
    if !stays(url, port) {
        Way::Outside
    } else if fugantt::solo::is_download(url.path()) {
        Way::Save
    } else {
        Way::Here
    }
}

/// Whether an address is a page of this app.
fn stays(url: &Url, port: u16) -> bool {
    url.as_str() == "about:blank"
        || (url.scheme() == "http"
            && url.host_str() == Some("127.0.0.1")
            && url.port() == Some(port))
}

/// Hands a link to the person's own browser. Anything that is not a web page
/// goes nowhere.
fn outside(url: &Url) {
    if matches!(url.scheme(), "http" | "https")
        && let Err(error) = tauri_plugin_opener::open_url(url.as_str(), None::<&str>)
    {
        log::line(&format!("リンクを開けませんでした: {error}"));
    }
}

/// Says what went wrong where there is no window to say it in.
fn complain(message: &str) {
    rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Error)
        .set_title(NAME)
        .set_description(message)
        .show();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// It replaces `window.confirm` with one that answers later. The pages ask
    /// and act on the answer in the same breath, so every "delete this?" would
    /// be a yes: a project was deleted unasked before this was written down.
    #[test]
    fn nothing_here_answers_for_the_person() {
        let ours = include_str!("../Cargo.toml");
        assert!(
            !ours
                .lines()
                .any(|line| line.starts_with("tauri-plugin-dialog"))
        );
    }

    /// One release, one number: they are the same program.
    #[test]
    fn both_programs_have_the_same_version() {
        let theirs = include_str!("../../fugantt/Cargo.toml")
            .lines()
            .find_map(|line| line.strip_prefix("version = "))
            .unwrap();

        assert_eq!(theirs.trim_matches('"'), env!("CARGO_PKG_VERSION"));
    }

    /// Ctrl+click asks for a new window. On a page of ours that must not end in
    /// the person's browser, which has no key and gets a refusal.
    #[test]
    fn every_address_has_one_place_to_go() {
        let leads = |url: &str| leads(&Url::parse(url).unwrap(), 18610);

        assert_eq!(leads("http://127.0.0.1:18610/projects/x"), Way::Here);
        assert_eq!(
            leads("http://127.0.0.1:18610/projects/x/export.json?settings=1"),
            Way::Save
        );
        assert_eq!(leads("http://127.0.0.1:18610/admin/backup.db"), Way::Save);
        assert_eq!(leads("https://example.com/admin/backup.db"), Way::Outside);
    }

    #[test]
    fn only_our_own_pages_stay_in_the_window() {
        let stays = |url: &str| stays(&Url::parse(url).unwrap(), 18610);

        assert!(stays("http://127.0.0.1:18610/projects/x"));
        assert!(stays("about:blank"));
        assert!(!stays("http://127.0.0.1:18611/"));
        assert!(!stays("https://127.0.0.1:18610/"));
        assert!(!stays("http://127.0.0.1:18610@example.com/"));
        assert!(!stays("http://example.com:18610/"));
        assert!(!stays("file:///etc/passwd"));
    }
}
