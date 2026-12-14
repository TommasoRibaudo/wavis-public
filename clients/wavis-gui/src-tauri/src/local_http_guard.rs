//! Access guard shared by the app's loopback HTTP servers (the media frame
//! streams in `media.rs` and the Linux external share helper).
//!
//! Binding to 127.0.0.1 keeps those servers off the network, but not away
//! from other software on the same machine: any local process, and any web
//! page open in the user's browser, can reach `http://127.0.0.1:<port>`.
//! The ports are ephemeral but easy to scan, and the servers used to answer
//! with `Access-Control-Allow-Origin: *`, so a malicious page could read a
//! live screen share. This module closes that:
//!
//! - every URL handed out carries a per-launch random token, and requests
//!   without it are refused before any media is written;
//! - CORS is granted only to the app's own webview origins (never `*`);
//! - request heads and bodies are size-capped so a local peer cannot make a
//!   server buffer unbounded input.

use std::io::Read;
use std::net::TcpStream;
use std::sync::OnceLock;

/// Largest request head (request line + headers) a loopback server reads.
pub const MAX_REQUEST_HEAD_BYTES: usize = 16 * 1024;

/// Query parameter that carries the launch token.
pub const TOKEN_PARAM: &str = "token";

/// Origins the app's own webviews load from: macOS/Linux custom protocol,
/// Windows (WebView2) custom protocol, and the Vite dev server.
const APP_ORIGINS: &[&str] = &[
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "http://localhost:1420",
];

static LAUNCH_TOKEN: OnceLock<String> = OnceLock::new();

/// 256-bit random token, generated once per app launch from the OS RNG.
pub fn launch_token() -> &'static str {
    LAUNCH_TOKEN.get_or_init(|| {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).expect("OS random number generator unavailable");
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    })
}

/// Constant-time comparison against the launch token.
pub fn token_matches(candidate: &str) -> bool {
    let expected = launch_token().as_bytes();
    let candidate = candidate.as_bytes();
    if candidate.len() != expected.len() {
        return false;
    }
    candidate
        .iter()
        .zip(expected)
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

/// True if the request target's query string carries the launch token.
pub fn target_has_valid_token(target: &str) -> bool {
    let Some((_, query)) = target.split_once('?') else {
        return false;
    };
    query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .any(|(k, v)| k == TOKEN_PARAM && token_matches(v))
}

/// Value of a header in a raw request head (case-insensitive name match).
pub fn header_value<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().skip(1).find_map(|line| {
        let (k, v) = line.split_once(':')?;
        k.trim().eq_ignore_ascii_case(name).then(|| v.trim())
    })
}

/// CORS response header lines for the request, or an empty string. Only the
/// app's own webview origins are echoed back; anything else gets no CORS
/// grant, so a browser page cannot read the response.
pub fn cors_headers(head: &str) -> String {
    match header_value(head, "origin") {
        Some(origin) if APP_ORIGINS.contains(&origin) => {
            format!("Access-Control-Allow-Origin: {origin}\r\nVary: Origin\r\n")
        }
        _ => String::new(),
    }
}

/// Byte offset of the `\r\n\r\n` that ends a request head.
pub fn find_head_end(bytes: &[u8]) -> Option<usize> {
    bytes.windows(4).position(|window| window == b"\r\n\r\n")
}

/// Read from `stream` until the request head is complete. Returns the bytes
/// read so far (head plus any body bytes that arrived with it) and the offset
/// of the head terminator, `Ok(None)` if the peer closed before sending
/// anything, or an error if the head exceeds [`MAX_REQUEST_HEAD_BYTES`].
pub fn read_request_head(stream: &mut TcpStream) -> Result<Option<(Vec<u8>, usize)>, String> {
    let mut buf = Vec::with_capacity(4096);
    loop {
        if let Some(end) = find_head_end(&buf) {
            return Ok(Some((buf, end)));
        }
        if buf.len() >= MAX_REQUEST_HEAD_BYTES {
            return Err("request head too large".to_string());
        }
        let mut chunk = [0u8; 4096];
        let read = stream
            .read(&mut chunk)
            .map_err(|e| format!("request read failed: {e}"))?;
        if read == 0 {
            return if buf.is_empty() {
                Ok(None)
            } else {
                Err("request head truncated".to_string())
            };
        }
        buf.extend_from_slice(&chunk[..read]);
    }
}

/// Minimal response for a refused request.
pub fn reject_response(status: u16, reason: &str) -> String {
    format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Length: 0\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_token_is_stable_and_256_bit_hex() {
        let a = launch_token();
        assert_eq!(a, launch_token());
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn token_matches_only_the_exact_token() {
        let token = launch_token();
        assert!(token_matches(token));
        assert!(!token_matches(""));
        assert!(!token_matches(&token[..63]));
        let mut wrong = token.to_string();
        wrong.replace_range(0..1, if token.starts_with('0') { "1" } else { "0" });
        assert!(!token_matches(&wrong));
    }

    #[test]
    fn target_token_check() {
        let token = launch_token();
        assert!(target_has_valid_token(&format!(
            "/screen-share.mjpeg?identity=a&token={token}"
        )));
        assert!(target_has_valid_token(&format!("/x?token={token}&t=1")));
        assert!(!target_has_valid_token("/screen-share.mjpeg?identity=a"));
        assert!(!target_has_valid_token("/screen-share.mjpeg"));
        assert!(!target_has_valid_token("/x?token=deadbeef"));
        assert!(!target_has_valid_token(&format!("/x?tok={token}")));
    }

    #[test]
    fn cors_only_for_app_origins() {
        let app = "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://tauri.localhost\r\n";
        assert_eq!(
            cors_headers(app),
            "Access-Control-Allow-Origin: http://tauri.localhost\r\nVary: Origin\r\n"
        );
        let mac = "GET / HTTP/1.1\r\norigin: tauri://localhost\r\n";
        assert!(cors_headers(mac).contains("tauri://localhost"));
        let evil = "GET / HTTP/1.1\r\nOrigin: https://evil.example\r\n";
        assert_eq!(cors_headers(evil), "");
        let none = "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n";
        assert_eq!(cors_headers(none), "");
        let null = "GET / HTTP/1.1\r\nOrigin: null\r\n";
        assert_eq!(cors_headers(null), "");
    }

    #[test]
    fn header_value_ignores_request_line() {
        let head = "GET /origin: x HTTP/1.1\r\nContent-Length: 12\r\n";
        assert_eq!(header_value(head, "content-length"), Some("12"));
        assert_eq!(header_value(head, "origin"), None);
    }
}
