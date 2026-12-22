//! Exports: asked for on the page, saved where the person says.
//!
//! Not left to the web view's own downloads. Those want an answer from inside
//! an event of its own, where a dialog can lock the window up — and the three
//! platforms disagree about which files are downloads at all. So the window
//! refuses to go to an export's address, and this fetches it instead.

use std::{
    io::{self, Write},
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};

use tauri::{AppHandle, Manager, Url};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

/// The largest thing there is to save is the whole database.
const LARGEST: u64 = 1024 * 1024 * 1024;

/// One at a time: a second press while the dialog is up is a double click.
static BUSY: AtomicBool = AtomicBool::new(false);

struct Export {
    name: String,
    bytes: Vec<u8>,
}

/// Fetches an export and asks where to put it. Returns at once.
pub fn offer(app: &AppHandle, url: Url, key: String) {
    if BUSY.swap(true, Ordering::AcqRel) {
        return;
    }

    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(message) = ask(&app, &url, &key) {
            crate::log::line(&message);
            app.dialog()
                .message(message)
                .title(crate::NAME)
                .kind(MessageDialogKind::Error)
                .blocking_show();
        }
        BUSY.store(false, Ordering::Release);
    });
}

fn ask(app: &AppHandle, url: &Url, key: &str) -> Result<(), String> {
    let file = fetch(url.as_str(), key)?;

    let mut dialog = app.dialog().file().set_file_name(&file.name);
    if let Some((_, kind)) = file.name.rsplit_once('.') {
        dialog = dialog.add_filter(kind.to_uppercase(), &[kind]);
    }
    if let Some(window) = app.get_webview_window(crate::WINDOW) {
        dialog = dialog.set_parent(&window);
    }

    // Closed without choosing is an answer too.
    let Some(chosen) = dialog.blocking_save_file() else {
        return Ok(());
    };
    let path = chosen
        .into_path()
        .map_err(|error| format!("保存できませんでした。\n\n{error}"))?;

    write(&path, &file.bytes)
        .map_err(|error| format!("保存できませんでした。\n\n{}\n\n{error}", path.display()))
}

fn fetch(url: &str, key: &str) -> Result<Export, String> {
    let failed = |error: ureq::Error| format!("書き出せませんでした。\n\n{error}");

    // No proxy: an office's settings would send even this machine's own
    // address out through it.
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .build()
        .into();

    let mut answer = agent
        .get(url)
        .header("Cookie", format!("{}={key}", fugantt::solo::COOKIE))
        .call()
        .map_err(failed)?;

    if answer.status() != 200 {
        return Err(format!("書き出せませんでした（{}）。", answer.status()));
    }

    let name = file_name(
        answer
            .headers()
            .get("content-disposition")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default(),
    );
    let bytes = answer
        .body_mut()
        .with_config()
        .limit(LARGEST)
        .read_to_vec()
        .map_err(failed)?;

    Ok(Export { name, bytes })
}

/// The name in a `Content-Disposition`, made into one Windows will accept.
fn file_name(header: &str) -> String {
    let parts = || header.split(';').map(str::trim);
    let name = parts()
        .find_map(|part| part.strip_prefix("filename*=UTF-8''"))
        .map(decode)
        .or_else(|| {
            parts()
                .find_map(|part| part.strip_prefix("filename="))
                .map(|name| name.trim_matches('"').to_owned())
        })
        .unwrap_or_default();

    let name: String = name
        .chars()
        .map(|letter| {
            if letter.is_control() || r#"\/:*?"<>|"#.contains(letter) {
                '_'
            } else {
                letter
            }
        })
        .collect();

    if name.trim().is_empty() {
        "fugantt".to_owned()
    } else {
        name
    }
}

fn decode(text: &str) -> String {
    let mut bytes = Vec::new();
    let mut rest = text.as_bytes();

    while let [first, after @ ..] = rest {
        let hex = (*first == b'%')
            .then(|| after.get(..2))
            .flatten()
            .and_then(|pair| std::str::from_utf8(pair).ok())
            .and_then(|pair| u8::from_str_radix(pair, 16).ok());

        match hex {
            Some(byte) => {
                bytes.push(byte);
                rest = &after[2..];
            }
            None => {
                bytes.push(*first);
                rest = after;
            }
        }
    }

    String::from_utf8_lossy(&bytes).into_owned()
}

/// Writes beside the target and then takes its place, so a full disk halfway
/// through does not cost the file that was there.
fn write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut beside = path.as_os_str().to_owned();
    beside.push(".part");
    let beside = Path::new(&beside);

    let written = std::fs::File::create(beside)
        .and_then(|mut file| file.write_all(bytes).and_then(|()| file.sync_all()))
        .and_then(|()| std::fs::rename(beside, path));

    if written.is_err() {
        let _ = std::fs::remove_file(beside);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_file_is_called_what_the_server_calls_it() {
        for (header, name) in [
            ("attachment; filename=\"fugantt.db\"", "fugantt.db"),
            (
                "attachment; filename*=UTF-8''%E8%A8%88%E7%94%BB.xlsx",
                "計画.xlsx",
            ),
            ("attachment; filename*=UTF-8''A%2FB%3AC.json", "A_B_C.json"),
            ("attachment; filename*=UTF-8''%0A%3F%2A.json", "___.json"),
            ("attachment", "fugantt"),
        ] {
            assert_eq!(file_name(header), name, "{header}");
        }
    }

    /// The real server, a real project name, and the bytes on the disk.
    #[test]
    fn a_backup_arrives_whole() {
        let dir = std::env::temp_dir().join(format!("fugantt-solo-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let running = crate::server::start(&dir).unwrap();
        let url = |path: &str| format!("http://127.0.0.1:{}{path}", running.port);

        let file = fetch(&url("/admin/backup.db"), &running.key).unwrap();
        assert!(file.name.ends_with(".db"), "{}", file.name);
        assert!(file.bytes.starts_with(b"SQLite format 3"));

        assert!(fetch(&url("/projects/none/export.xlsx"), &running.key).is_err());
        assert!(fetch(&url("/admin/backup.db"), "wrong").is_err());

        let target = dir.join("控え.db");
        std::fs::write(&target, "old").unwrap();
        write(&target, &file.bytes).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), file.bytes);

        running.stop();
    }

    /// Saving over last week's file must not cost last week's file.
    #[test]
    fn a_failed_write_leaves_nothing_behind() {
        let dir = std::env::temp_dir().join(format!("fugantt-solo-{}", uuid::Uuid::new_v4()));
        let target = dir.join("taken");
        std::fs::create_dir_all(target.join("full")).unwrap();

        assert!(write(&target, b"new").is_err());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    }
}
