//! Whether this process serves a room or one person.
//!
//! Decided once, by whichever executable started, and never by the
//! environment: the one-person mode has no accounts, and nobody should be able
//! to take a shared server's accounts away by setting a variable.

use std::sync::OnceLock;

/// Who this process is for.
pub enum Mode {
    /// Anybody who signs in.
    Server,
    /// The one window that holds `key`, and nothing else.
    Solo { key: String },
}

static SOLO: OnceLock<bool> = OnceLock::new();

/// Records the mode. The first answer stands.
pub(crate) fn remember(mode: &Mode) {
    let _ = SOLO.set(matches!(mode, Mode::Solo { .. }));
}

pub(crate) fn is_solo() -> bool {
    SOLO.get().copied().unwrap_or(false)
}
