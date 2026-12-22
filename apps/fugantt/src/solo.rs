//! The one-person app's own door.
//!
//! There is no account to sign in to, so what keeps the plan to its window is
//! a key: made afresh at every start, handed to the window and to nobody else,
//! and asked for on every request. Another page in a browser, or another
//! person's program on the same machine, can find the port; it cannot find
//! this.

use topcoat::{
    context::CxBuilder,
    router::{Body, HeaderValue, Layer, LayerFuture, Next, Path, Response, StatusCode, header},
};

/// The cookie the window carries.
pub const COOKIE: &str = "fugantt_solo";

const ENTER: &str = "/solo/enter";

/// Where the window goes first, to swap its key for the cookie. The page it
/// lands on has no key in its address.
pub fn enter_path(key: &str) -> String {
    format!("{ENTER}?key={key}")
}

/// Whether a path answers with a file to keep rather than a page to show. A
/// browser finds out from the answer; the window has to know before it goes.
pub fn is_download(path: &str) -> bool {
    path == "/admin/backup.db"
        || (path.starts_with("/projects/")
            && (path.ends_with("/export.xlsx") || path.ends_with("/export.json")))
}

/// What a room needs and one person does not: accounts, their passwords, who
/// may open which plan, and the tokens other programs use. Not merely left off
/// the menu — here they do not exist.
fn is_closed(path: &str) -> bool {
    let under = |root: &str| {
        path.strip_prefix(root)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    };

    if [
        "/login",
        "/register",
        "/logout",
        "/users",
        "/me/password",
        "/admin/password",
        "/admin/tokens",
    ]
    .into_iter()
    .any(under)
    {
        return true;
    }

    let mut parts = path.trim_start_matches('/').split('/');
    parts.next() == Some("projects")
        && parts.next().is_some()
        && matches!(parts.next(), Some("members" | "tokens"))
}

pub(crate) struct Gate {
    pub key: String,
}

impl Layer for Gate {
    fn path(&self) -> &Path {
        Path::new("/")
    }

    fn handle<'a>(&'a self, cx: &'a mut CxBuilder, body: Body, next: Next<'a>) -> LayerFuture<'a> {
        Box::pin(async move {
            // Without the request's own words there is nothing to check, and
            // what cannot be checked does not come in.
            let Some(parts) = cx.get::<http::request::Parts>() else {
                return Ok(refused(crate::i18n::Lang::Ja));
            };

            if parts.uri.path() == ENTER {
                let given = parts
                    .uri
                    .query()
                    .and_then(|query| query.strip_prefix("key="))
                    .unwrap_or_default();

                return Ok(if same(given, &self.key) {
                    welcome(&self.key)
                } else {
                    refused(crate::i18n::from_headers(&parts.headers))
                });
            }

            if !carries(&parts.headers, &self.key) {
                return Ok(refused(crate::i18n::from_headers(&parts.headers)));
            }

            if is_closed(parts.uri.path()) {
                let l = crate::i18n::from_headers(&parts.headers);
                return Ok(crate::notfound::page(
                    l,
                    StatusCode::NOT_FOUND,
                    l.t("そのページはありません"),
                    String::new(),
                ));
            }

            next.run(cx, body).await
        })
    }
}

fn carries(headers: &http::HeaderMap, key: &str) -> bool {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|line| line.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .any(|(name, value)| name == COOKIE && same(value, key))
}

/// Compares without stopping at the first difference, so how long a refusal
/// takes says nothing about how close the guess was.
fn same(given: &str, key: &str) -> bool {
    !key.is_empty()
        && given.len() == key.len()
        && given
            .bytes()
            .zip(key.bytes())
            .fold(0, |seen, (a, b)| seen | (a ^ b))
            == 0
}

fn welcome(key: &str) -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::SEE_OTHER;

    let headers = response.headers_mut();
    headers.insert(header::LOCATION, HeaderValue::from_static("/"));
    // No `Secure`: this is plain HTTP that never leaves the machine.
    if let Ok(cookie) = HeaderValue::from_str(&format!(
        "{COOKIE}={key}; HttpOnly; SameSite=Strict; Path=/"
    )) {
        headers.insert(header::SET_COOKIE, cookie);
    }

    response
}

fn refused(l: crate::i18n::Lang) -> Response {
    let note = l.t("この画面からの操作ではないため、受け付けませんでした。");
    let mut response = Response::new(note.to_owned().into());
    *response.status_mut() = StatusCode::FORBIDDEN;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
}
