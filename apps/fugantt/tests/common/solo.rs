//! The one-person app without its window: the same server, in this process.
//!
//! Which mode is running, and which file is open, are facts about a process.
//! So a test file gets one of these and its tests share it.

use std::{
    net::TcpListener,
    path::{Path, PathBuf},
};

use fugantt::{Mode, solo};

use super::{scratch, send_bytes};

pub const KEY: &str = "0123456789abcdef0123456789abcdef";

pub struct Solo {
    pub port: u16,
    pub dir: PathBuf,
}

/// Starts one, on a thread that lives as long as the tests do.
pub fn start(name: &str, prepare: impl FnOnce(&Path)) -> Solo {
    let dir = scratch(name);
    prepare(&dir);

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let db = dir.join("fugantt.db");

    // The listener is already bound, so a request sent before the server is
    // ready waits its turn rather than being refused.
    std::thread::spawn(move || {
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let mode = Mode::Solo {
                key: KEY.to_owned(),
            };
            let app = fugantt::open(&db, mode).await.unwrap();
            app.serve_until(listener, std::future::pending())
                .await
                .unwrap();
        });
    });

    Solo { port, dir }
}

impl Solo {
    /// A request from the window: it carries the cookie.
    pub fn send(&self, method: &str, path: &str, headers: &[&str], body: &str) -> String {
        self.send_bytes(method, path, headers, body.as_bytes())
    }

    pub fn send_bytes(&self, method: &str, path: &str, headers: &[&str], body: &[u8]) -> String {
        let cookie = format!("Cookie: {}={KEY}", solo::COOKIE);
        let mut all = vec![cookie.as_str(), "Accept-Language: ja"];
        all.extend_from_slice(headers);
        send_bytes(self.port, method, path, &all, body)
    }

    /// A request from anything else.
    pub fn send_bare(&self, method: &str, path: &str, headers: &[&str]) -> String {
        send_bytes(self.port, method, path, headers, b"")
    }

    pub fn get(&self, path: &str) -> String {
        self.send("GET", path, &[], "")
    }

    pub fn form(&self, path: &str, body: &str) -> String {
        self.send(
            "POST",
            path,
            &["Content-Type: application/x-www-form-urlencoded"],
            body,
        )
    }

    pub fn json(&self, path: &str, body: &str) -> String {
        self.send("POST", path, &["Content-Type: application/json"], body)
    }

    /// Makes a project and says where it is: `/projects/<id>`.
    pub fn project(&self, name: &str) -> String {
        let answer = self.form("/projects", &format!("name={name}"));
        header(&answer, "location").unwrap_or_else(|| panic!("{answer}"))
    }
}

/// The JSON in an answer.
pub fn json(answer: &str) -> serde_json::Value {
    assert_eq!(status(answer), 200, "{answer}");
    let body = answer.split_once("\r\n\r\n").unwrap().1;
    serde_json::from_str(body).unwrap_or_else(|error| panic!("{error}: {body}"))
}

pub fn status(answer: &str) -> u16 {
    answer
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse().ok())
        .unwrap_or_else(|| panic!("ステータスが読めない: {answer}"))
}

pub fn header(answer: &str, name: &str) -> Option<String> {
    answer
        .split("\r\n\r\n")
        .next()?
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.trim().to_owned())
}
