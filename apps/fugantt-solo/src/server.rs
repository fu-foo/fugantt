//! fugantt itself, on a thread of its own behind the window.

use std::{path::Path, sync::mpsc, time::Duration};

use fugantt::Mode;
use tokio::sync::oneshot;

/// Longer than the server gives its own open requests.
const PATIENCE: Duration = Duration::from_secs(5);

pub struct Running {
    pub port: u16,
    pub key: String,
    stop: oneshot::Sender<()>,
    stopped: mpsc::Receiver<()>,
}

/// Opens the plan kept in `dir` and serves it to whoever holds the key.
///
/// The error is a message for a person, with the file it is about.
pub fn start(dir: &Path) -> Result<Running, String> {
    let db = dir.join("fugantt.db");
    let place = dir.to_path_buf();
    let key = new_key();
    let mode = Mode::Solo { key: key.clone() };

    let (ready, answer) = mpsc::channel();
    let (stop, stopping) = oneshot::channel();
    let (done, stopped) = mpsc::channel();

    std::thread::spawn(move || {
        let failed = |what: &str, error: &dyn std::fmt::Display| {
            Err(format!("{what}\n\n{}\n\n{error}", db.display()))
        };

        let runtime = match tokio::runtime::Runtime::new() {
            Ok(runtime) => runtime,
            Err(error) => {
                let _ = ready.send(failed("起動できませんでした。", &error));
                return;
            }
        };

        runtime.block_on(async {
            let app = match fugantt::open(&db, mode).await {
                Ok(app) => app,
                Err(error) => {
                    let _ = ready.send(failed("データを開けませんでした。", &error));
                    return;
                }
            };

            let listener = match crate::port::bind(&place) {
                Ok(listener) => listener,
                Err(error) => {
                    let _ = ready.send(failed("画面を用意できませんでした。", &error));
                    return;
                }
            };

            // Already listening: the window may ask before the next line runs.
            let _ = ready.send(
                listener
                    .local_addr()
                    .map(|at| at.port())
                    .map_err(|error| format!("画面を用意できませんでした。\n\n{error}")),
            );

            let told = async {
                let _ = stopping.await;
            };
            if let Err(error) = app.serve_until(listener, told).await {
                crate::log::line(&format!("止まりました: {error}"));
            }
        });

        let _ = done.send(());
    });

    let port = answer
        .recv()
        .map_err(|_| "起動できませんでした。".to_owned())??;

    Ok(Running {
        port,
        key,
        stop,
        stopped,
    })
}

impl Running {
    /// Finishes what is being written and closes the database. Says whether
    /// that happened in time.
    pub fn stop(self) -> bool {
        let _ = self.stop.send(());
        self.stopped.recv_timeout(PATIENCE).is_ok()
    }
}

/// 244 random bits, new at every start.
fn new_key() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::{
        io::{Read, Write},
        net::TcpStream,
    };

    fn scratch() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("fugantt-solo-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn it_answers_the_key_and_stops_when_told() {
        let running = start(&scratch()).unwrap();
        let port = running.port;

        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        write!(
            stream,
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n",
            fugantt::solo::enter_path(&running.key)
        )
        .unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        assert!(answer.starts_with("HTTP/1.1 303"), "{answer}");

        assert!(running.stop(), "期限までに止まらなかった");
        assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
    }

    #[test]
    fn every_start_has_its_own_key() {
        assert_ne!(new_key(), new_key());
        assert_eq!(new_key().len(), 64);
    }

    /// Shown to a person who has no console: it has to say which file.
    #[test]
    fn a_file_that_is_not_a_database_is_named_and_left() {
        let dir = scratch();
        let path = dir.join("fugantt.db");
        std::fs::write(&path, "これは計画ではない").unwrap();

        let error = start(&dir).err().expect("開けてしまった");

        assert!(error.contains(&*path.to_string_lossy()), "{error}");
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "これは計画ではない"
        );
    }
}
