//! One person's own settings. In a file of its own: the language it changes is
//! the one every other test reads.

mod common;

use std::sync::LazyLock;

use common::solo::{Solo, start, status};

static APP: LazyLock<Solo> = LazyLock::new(|| start("solo-me", |_| {}));

#[test]
fn the_look_and_language_are_kept() {
    let answer = APP.form("/me/look", "theme=dark&css=");
    assert_eq!(status(&answer), 303, "{answer}");
    assert!(APP.get("/").contains("data-theme=\"dark\""));

    let answer = APP.form("/me/name", "language=en");
    assert_eq!(status(&answer), 303, "{answer}");
    assert!(APP.get("/").contains("lang=\"en\""));
}
