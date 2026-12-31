// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};

const LOOPBACK_HOST: &str = "127.0.0.1";
const AUTH_TIMEOUT: Duration = Duration::from_secs(300);
/// Upper bound for reading the redirect request once a browser connected.
const REDIRECT_READ_TIMEOUT: Duration = Duration::from_secs(10);

pub struct LoopbackListener {
    listener: TcpListener,
}

impl LoopbackListener {
    pub fn bind() -> Result<Self, String> {
        let listener = TcpListener::bind((LOOPBACK_HOST, 0))
            .map_err(|error| format!("Loopback-Listener konnte nicht gebunden werden: {error}"))?;
        listener.set_nonblocking(true).map_err(|error| {
            format!("Loopback-Listener konnte nicht konfiguriert werden: {error}")
        })?;
        Ok(Self { listener })
    }

    pub fn port(&self) -> Result<u16, String> {
        self.listener
            .local_addr()
            .map(|address| address.port())
            .map_err(|error| format!("Loopback-Port konnte nicht gelesen werden: {error}"))
    }

    pub fn wait_for_redirect(&self, timeout: Duration) -> Result<HashMap<String, String>, String> {
        let deadline = Instant::now() + timeout.min(AUTH_TIMEOUT);
        loop {
            match self.listener.accept() {
                Ok((mut stream, _)) => {
                    // On macOS and Windows an accepted socket inherits the
                    // listener's non-blocking mode, so the first read fails with
                    // WouldBlock whenever the request bytes are not there yet.
                    // Read the redirect in blocking mode, bounded by a timeout.
                    stream
                        .set_nonblocking(false)
                        .and_then(|()| stream.set_read_timeout(Some(REDIRECT_READ_TIMEOUT)))
                        .map_err(|error| {
                            format!("OAuth-Redirect konnte nicht gelesen werden: {error}")
                        })?;
                    return read_redirect(&mut stream);
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    if Instant::now() >= deadline {
                        return Err("OAuth-Loopback-Timeout".to_string());
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(error) => return Err(format!("Loopback-Request fehlgeschlagen: {error}")),
            }
        }
    }
}

pub fn open_browser(url: &str) -> Result<(), String> {
    let result = if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(url).status()
    } else if cfg!(target_os = "windows") {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", url])
            .status()
    } else {
        std::process::Command::new("xdg-open").arg(url).status()
    };
    match result {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => Err(format!("Browser konnte nicht geoeffnet werden: {status}")),
        Err(error) => Err(format!("Browser konnte nicht geoeffnet werden: {error}")),
    }
}

fn read_redirect(stream: &mut TcpStream) -> Result<HashMap<String, String>, String> {
    let mut buffer = [0_u8; 8192];
    let size = stream
        .read(&mut buffer)
        .map_err(|error| format!("OAuth-Redirect konnte nicht gelesen werden: {error}"))?;
    let request = String::from_utf8_lossy(&buffer[..size]);
    let target = request
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .ok_or_else(|| "Ungueltige OAuth-Redirect-Anfrage".to_string())?;
    let query = target.split_once('?').map(|(_, query)| query).unwrap_or("");
    let values = query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .map(|(key, value)| (percent_decode(key), percent_decode(value)))
        .collect();
    stream
        .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nAutorisierung abgeschlossen. Sie koennen dieses Fenster schliessen.")
        .map_err(|error| format!("OAuth-Antwort konnte nicht gesendet werden: {error}"))?;
    Ok(values)
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let high = (bytes[index + 1] as char).to_digit(16);
            let low = (bytes[index + 2] as char).to_digit(16);
            if let (Some(high), Some(low)) = (high, low) {
                output.push((high * 16 + low) as u8);
                index += 3;
                continue;
            }
        }
        output.push(if bytes[index] == b'+' {
            b' '
        } else {
            bytes[index]
        });
        index += 1;
    }
    String::from_utf8_lossy(&output).into_owned()
}

#[cfg(test)]
mod tests {
    use super::{percent_decode, read_redirect, LoopbackListener};
    use std::collections::HashMap;
    use std::io::{Read, Write};
    use std::net::{Shutdown, TcpListener, TcpStream};
    use std::thread;
    use std::time::Duration;

    /// Sends `request` from a client socket, runs `read_redirect` on the
    /// accepted server socket and returns its result with what the client got.
    fn redirect(request: &[u8]) -> (Result<HashMap<String, String>, String>, String) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        client.write_all(request).unwrap();
        client.shutdown(Shutdown::Write).unwrap();
        let (mut server, _) = listener.accept().unwrap();
        let result = read_redirect(&mut server);
        drop(server);
        let mut answer = String::new();
        client.read_to_string(&mut answer).unwrap();
        (result, answer)
    }

    #[test]
    fn percent_decode_handles_escapes_plus_and_invalid_sequences() {
        assert_eq!(percent_decode("%20"), " ");
        assert_eq!(percent_decode("a%2Fb"), "a/b");
        assert_eq!(percent_decode("+"), " ");
        assert_eq!(percent_decode("a+b%2B"), "a b+");
        assert_eq!(percent_decode("a%zzb"), "a%zzb");
        assert_eq!(percent_decode("abc%"), "abc%");
        assert_eq!(percent_decode("%4"), "%4");
        assert_eq!(percent_decode(""), "");
    }

    #[test]
    fn percent_decode_decodes_utf8_and_never_panics_on_multibyte_input() {
        assert_eq!(percent_decode("%C3%A4"), "ä");
        assert_eq!(percent_decode("caf%C3%A9+%E2%82%AC"), "café €");
        assert_eq!(percent_decode("%äb"), "%äb");
        assert_eq!(percent_decode("a%2ä"), "a%2ä");
        assert_eq!(percent_decode("ä"), "ä");
        assert_eq!(percent_decode("%FF"), "\u{FFFD}");
    }

    #[test]
    fn read_redirect_parses_the_query_and_answers_the_browser() {
        let (result, answer) = redirect(
            b"GET /callback?flag&code=a%2Bb&state=x+y HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        );
        let values = result.unwrap();
        assert_eq!(values.len(), 2, "a pair without '=' is skipped: {values:?}");
        assert_eq!(values.get("code").map(String::as_str), Some("a+b"));
        assert_eq!(values.get("state").map(String::as_str), Some("x y"));
        assert!(
            answer.starts_with("HTTP/1.1 200 OK\r\n"),
            "answer: {answer}"
        );
    }

    #[test]
    fn read_redirect_without_a_query_yields_an_empty_map() {
        let (result, answer) = redirect(b"GET /callback HTTP/1.1\r\n\r\n");
        assert!(result.unwrap().is_empty());
        assert!(answer.starts_with("HTTP/1.1 200 OK"));
    }

    #[test]
    fn read_redirect_rejects_an_empty_or_malformed_request_line() {
        let (empty, _) = redirect(b"");
        assert_eq!(empty.unwrap_err(), "Ungueltige OAuth-Redirect-Anfrage");
        let (malformed, answer) = redirect(b"GARBAGE\r\n\r\n");
        assert_eq!(malformed.unwrap_err(), "Ungueltige OAuth-Redirect-Anfrage");
        assert!(
            answer.is_empty(),
            "no answer on a rejected request: {answer}"
        );
    }

    #[test]
    fn bound_listener_reports_its_port() {
        let listener = LoopbackListener::bind().unwrap();
        assert!(listener.port().unwrap() > 0);
    }

    #[test]
    fn accepts_code_and_state_on_random_loopback_port() {
        let listener = LoopbackListener::bind().unwrap();
        let port = listener.port().unwrap();
        let worker =
            thread::spawn(move || listener.wait_for_redirect(Duration::from_secs(2)).unwrap());
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client
            .write_all(
                b"GET /callback?code=abc%20123&state=xyz HTTP/1.1\r\nHost: localhost\r\n\r\n",
            )
            .unwrap();
        let values = worker.join().unwrap();
        assert_eq!(values.get("code"), Some(&"abc 123".to_string()));
        assert_eq!(values.get("state"), Some(&"xyz".to_string()));
    }

    #[test]
    fn respects_a_short_timeout_without_accepting_network_input() {
        let listener = LoopbackListener::bind().unwrap();
        let result = listener.wait_for_redirect(Duration::from_millis(1));
        assert_eq!(result.unwrap_err(), "OAuth-Loopback-Timeout");
    }
}
