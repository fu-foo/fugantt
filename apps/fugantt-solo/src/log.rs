//! One file beside the database, for the day something goes wrong: there is no
//! console to have scrolled past.

use std::{fs::OpenOptions, io::Write, path::Path, sync::OnceLock};

/// Started over past this. Nobody reads the far end of a log like this one.
const ENOUGH: u64 = 1024 * 1024;

static FILE: OnceLock<std::path::PathBuf> = OnceLock::new();

/// Names the file, and has panics written to it too.
pub fn open(dir: &Path) {
    let path = dir.join("fugantt-solo.log");
    if std::fs::metadata(&path).is_ok_and(|file| file.len() > ENOUGH) {
        let _ = std::fs::remove_file(&path);
    }
    let _ = FILE.set(path);

    let usual = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic| {
        line(&panic.to_string());
        usual(panic);
    }));
}

pub fn line(text: &str) {
    let Some(path) = FILE.get() else { return };

    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let now = jiff::Zoned::now().strftime("%Y-%m-%d %H:%M:%S");
        let _ = writeln!(file, "{now} {text}");
    }
}
