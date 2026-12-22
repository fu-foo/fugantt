//! The port the window talks to, and why it is the same one every time.
//!
//! The grid keeps column widths, folded rows and the width of its panes in the
//! browser's own storage, and that storage belongs to an address — port
//! included. A new port at every start would be a new, empty screen at every
//! start. So the number is written down and asked for again.

use std::{
    io,
    net::{Ipv4Addr, TcpListener},
    path::Path,
};

const NOTE: &str = "port.txt";

/// Tried when there is no number yet, or it is taken. Below the range systems
/// hand out for outgoing connections, so nothing takes one by accident.
const USUAL: std::ops::Range<u16> = 18610..18640;

/// Takes a port on this machine only, and remembers which.
pub fn bind(dir: &Path) -> io::Result<TcpListener> {
    let note = dir.join(NOTE);
    let last = std::fs::read_to_string(&note)
        .ok()
        .and_then(|text| text.trim().parse::<u16>().ok())
        .filter(|port| *port != 0);

    let listener = last
        .into_iter()
        .chain(USUAL)
        .find_map(|port| TcpListener::bind((Ipv4Addr::LOCALHOST, port)).ok())
        .map_or_else(|| TcpListener::bind((Ipv4Addr::LOCALHOST, 0)), Ok)?;

    let port = listener.local_addr()?.port();
    if last != Some(port) {
        // Not worth failing over: the cost is a column width next time.
        let _ = std::fs::write(&note, port.to_string());
    }

    Ok(listener)
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::net::{Ipv4Addr, TcpListener};

    fn scratch() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("fugantt-solo-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn number(listener: &TcpListener) -> u16 {
        listener.local_addr().unwrap().port()
    }

    #[test]
    fn the_same_port_comes_back() {
        let dir = scratch();
        // One the system picks, so tests side by side do not want the same.
        let first = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let wanted = number(&first);
        drop(first);
        std::fs::write(dir.join(NOTE), wanted.to_string()).unwrap();

        assert_eq!(number(&bind(&dir).unwrap()), wanted);
        assert_eq!(number(&bind(&dir).unwrap()), wanted);
    }

    #[test]
    fn a_taken_port_is_replaced() {
        let dir = scratch();
        let other = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        std::fs::write(dir.join(NOTE), number(&other).to_string()).unwrap();

        let ours = bind(&dir).unwrap();

        assert_ne!(number(&ours), number(&other));
        assert_eq!(
            std::fs::read_to_string(dir.join(NOTE)).unwrap(),
            number(&ours).to_string()
        );
    }

    #[test]
    fn a_broken_note_is_ignored() {
        for note in ["abc", "", "0", "99999"] {
            let dir = scratch();
            std::fs::write(dir.join(NOTE), note).unwrap();
            assert_ne!(number(&bind(&dir).unwrap()), 0, "{note}");
        }
    }

    #[test]
    fn only_this_machine_can_connect() {
        let ours = bind(&scratch()).unwrap();
        assert_eq!(ours.local_addr().unwrap().ip(), Ipv4Addr::LOCALHOST);
    }
}
