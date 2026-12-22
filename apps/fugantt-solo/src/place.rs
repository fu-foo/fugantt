//! Where this app keeps what it keeps.

use std::path::PathBuf;

/// A directory of its own, apart from fugantt's: the two may be running side
/// by side, and one database under two servers is how screens stop agreeing.
pub fn data_dir() -> Option<PathBuf> {
    let home = || std::env::var_os("HOME").map(PathBuf::from);

    let base = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        home().map(|dir| dir.join("Library/Application Support"))
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|| home().map(|dir| dir.join(".local/share")))
    };

    base.map(|dir| dir.join("fugantt-solo"))
}
