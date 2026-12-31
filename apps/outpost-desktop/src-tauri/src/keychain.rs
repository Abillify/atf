// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

use keyring::Entry;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;

use crate::oauth::{open_browser, LoopbackListener};

const SERVICE: &str = "me.abillify.atf-outpost";

#[derive(Debug, Deserialize)]
#[serde(tag = "op")]
pub enum BridgeRequest {
    #[serde(rename = "get")]
    Get { id: u64, key: String },
    #[serde(rename = "set")]
    Set { id: u64, key: String, value: String },
    #[serde(rename = "delete")]
    Delete { id: u64, key: String },
    #[serde(rename = "loopback.open")]
    LoopbackOpen { id: u64 },
    #[serde(rename = "browser.open")]
    BrowserOpen { id: u64, url: String },
    #[serde(rename = "loopback.result")]
    LoopbackResult { id: u64 },
}

#[derive(Debug, Deserialize, Serialize)]
pub struct BridgeResponse {
    pub id: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query: Option<HashMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn ok(id: u64, value: Option<String>) -> BridgeResponse {
    BridgeResponse {
        id,
        ok: true,
        value,
        port: None,
        query: None,
        error: None,
    }
}

fn error(id: u64, message: impl Into<String>) -> BridgeResponse {
    BridgeResponse {
        id,
        ok: false,
        value: None,
        port: None,
        query: None,
        error: Some(message.into()),
    }
}

fn entry(key: &str) -> Result<Entry, String> {
    Entry::new(SERVICE, key).map_err(|error| format!("keychain entry fehlgeschlagen: {error}"))
}

/// Secret store behind the bridge's get/set/delete operations. Errors are the
/// store's error text; `handle` matches on it unchanged.
trait SecretBackend: Send + Sync {
    fn get(&self, key: &str) -> Result<String, String>;
    fn set(&self, key: &str, value: &str) -> Result<(), String>;
    fn delete(&self, key: &str) -> Result<(), String>;
}

/// A missing key is an empty success, not an error. keyring 4 reports its
/// `NoEntry` error as "No matching credential found"; older stores and some
/// platform backends say "no password".
fn is_missing_key(error: &str) -> bool {
    let error = error.to_lowercase();
    error.contains("no matching credential") || error.contains("no password")
}
/// The OS keychain via the `keyring` crate.
struct KeyringBackend;

impl SecretBackend for KeyringBackend {
    fn get(&self, key: &str) -> Result<String, String> {
        entry(key).and_then(|item| item.get_password().map_err(|error| error.to_string()))
    }

    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        entry(key).and_then(|item| item.set_password(value).map_err(|error| error.to_string()))
    }

    fn delete(&self, key: &str) -> Result<(), String> {
        entry(key).and_then(|item| item.delete_credential().map_err(|error| error.to_string()))
    }
}

pub struct BridgeHost {
    loopback: Mutex<Option<LoopbackListener>>,
    backend: Box<dyn SecretBackend>,
}

impl Default for BridgeHost {
    fn default() -> Self {
        Self {
            loopback: Mutex::new(None),
            backend: Box::new(KeyringBackend),
        }
    }
}

impl BridgeHost {
    #[cfg(test)]
    fn with_backend(backend: Box<dyn SecretBackend>) -> Self {
        Self {
            loopback: Mutex::new(None),
            backend,
        }
    }

    pub fn handle(&self, request: BridgeRequest) -> BridgeResponse {
        match request {
            BridgeRequest::Get { id, key } => match self.backend.get(&key) {
                Ok(value) => ok(id, Some(value)),
                Err(error) if is_missing_key(&error) => ok(id, None),
                Err(error_text) => error(id, error_text),
            },
            BridgeRequest::Set { id, key, value } => match self.backend.set(&key, &value) {
                Ok(()) => ok(id, None),
                Err(error_text) => error(id, error_text),
            },
            BridgeRequest::Delete { id, key } => match self.backend.delete(&key) {
                Ok(()) => ok(id, None),
                Err(error) if is_missing_key(&error) => ok(id, None),
                Err(error_text) => error(id, error_text),
            },
            BridgeRequest::LoopbackOpen { id } => match LoopbackListener::bind()
                .and_then(|listener| listener.port().map(|port| (listener, port)))
            {
                Ok((listener, port)) => match self.loopback.lock() {
                    Ok(mut state) => {
                        *state = Some(listener);
                        let mut response = ok(id, None);
                        response.port = Some(port);
                        response
                    }
                    Err(_) => error(id, "loopback state gesperrt"),
                },
                Err(message) => error(id, message),
            },
            BridgeRequest::BrowserOpen { id, url } => {
                open_browser(&url).map_or_else(|message| error(id, message), |_| ok(id, None))
            }
            BridgeRequest::LoopbackResult { id } => {
                let listener = self.loopback.lock().ok().and_then(|mut state| state.take());
                match listener {
                    Some(listener) => {
                        match listener.wait_for_redirect(std::time::Duration::from_secs(300)) {
                            Ok(query) => {
                                let mut response = ok(id, None);
                                response.query = Some(query);
                                response
                            }
                            Err(message) => error(id, message),
                        }
                    }
                    None => error(id, "loopback host noch nicht gestartet"),
                }
            }
        }
    }

    pub fn handle_line(&self, line: &str) -> Result<String, String> {
        let request: BridgeRequest =
            serde_json::from_str(line).map_err(|_| "ungueltige Bridge-Anfrage".to_string())?;
        serde_json::to_string(&self.handle(request))
            .map_err(|error| format!("Bridge-Antwort konnte nicht serialisiert werden: {error}"))
    }
}

#[cfg(test)]
mod tests {
    use super::{BridgeHost, BridgeResponse, SecretBackend};
    use std::collections::HashMap;
    use std::io::Write;
    use std::net::TcpStream;
    use std::sync::{Arc, Mutex};
    use std::thread;

    /// In-memory secret store. A missing key fails with `missing_error`, so a
    /// test chooses which store error text `handle` has to classify.
    struct MemoryBackend {
        secrets: Mutex<HashMap<String, String>>,
        missing_error: String,
    }

    impl MemoryBackend {
        fn host(missing_error: &str) -> BridgeHost {
            BridgeHost::with_backend(Box::new(Self {
                secrets: Mutex::new(HashMap::new()),
                missing_error: missing_error.to_string(),
            }))
        }
    }

    impl SecretBackend for MemoryBackend {
        fn get(&self, key: &str) -> Result<String, String> {
            self.secrets
                .lock()
                .unwrap()
                .get(key)
                .cloned()
                .ok_or_else(|| self.missing_error.clone())
        }

        fn set(&self, key: &str, value: &str) -> Result<(), String> {
            self.secrets
                .lock()
                .unwrap()
                .insert(key.to_string(), value.to_string());
            Ok(())
        }

        fn delete(&self, key: &str) -> Result<(), String> {
            self.secrets
                .lock()
                .unwrap()
                .remove(key)
                .map(|_| ())
                .ok_or_else(|| self.missing_error.clone())
        }
    }

    fn call_on(host: &BridgeHost, line: &str) -> BridgeResponse {
        serde_json::from_str(&host.handle_line(line).unwrap()).unwrap()
    }

    #[test]
    fn set_then_get_returns_the_stored_value() {
        let host = MemoryBackend::host("No password found");
        let set = call_on(
            &host,
            r#"{"id":1,"op":"set","key":"token","value":"s3cret"}"#,
        );
        assert!(set.ok);
        assert_eq!(set.value, None);
        let got = call_on(&host, r#"{"id":2,"op":"get","key":"token"}"#);
        assert!(got.ok);
        assert_eq!(got.id, 2);
        assert_eq!(got.value.as_deref(), Some("s3cret"));
        let deleted = call_on(&host, r#"{"id":3,"op":"delete","key":"token"}"#);
        assert!(deleted.ok);
        let after = call_on(&host, r#"{"id":4,"op":"get","key":"token"}"#);
        assert!(after.ok);
        assert_eq!(after.value, None);
    }

    #[test]
    fn a_missing_key_reported_as_no_password_is_an_empty_success() {
        let host = MemoryBackend::host("No Password found for this entry");
        let got = call_on(&host, r#"{"id":5,"op":"get","key":"absent"}"#);
        assert!(got.ok);
        assert_eq!(got.value, None);
        assert_eq!(got.error, None);
        let deleted = call_on(&host, r#"{"id":6,"op":"delete","key":"absent"}"#);
        assert!(deleted.ok);
        assert_eq!(deleted.error, None);
    }

    #[test]
    fn a_missing_key_reported_by_keyring_4_is_an_empty_success() {
        let host = MemoryBackend::host("No matching credential found");
        let got = call_on(&host, r#"{"id":5,"op":"get","key":"absent"}"#);
        assert!(got.ok);
        assert_eq!(got.value, None);
        assert_eq!(got.error, None);
        let deleted = call_on(&host, r#"{"id":6,"op":"delete","key":"absent"}"#);
        assert!(deleted.ok);
        assert_eq!(deleted.error, None);
    }
    #[test]
    fn any_other_store_error_is_forwarded() {
        let host = MemoryBackend::host("platform store locked");
        let got = call_on(&host, r#"{"id":7,"op":"get","key":"absent"}"#);
        assert!(!got.ok);
        assert_eq!(got.value, None);
        assert_eq!(got.error.as_deref(), Some("platform store locked"));
        let deleted = call_on(&host, r#"{"id":8,"op":"delete","key":"absent"}"#);
        assert!(!deleted.ok);
        assert_eq!(deleted.error.as_deref(), Some("platform store locked"));
    }

    #[test]
    fn responses_omit_absent_fields() {
        let host = MemoryBackend::host("No password found");
        assert_eq!(
            host.handle_line(r#"{"id":9,"op":"set","key":"k","value":"v"}"#)
                .unwrap(),
            r#"{"id":9,"ok":true}"#
        );
        assert_eq!(
            host.handle_line(r#"{"id":10,"op":"get","key":"k"}"#)
                .unwrap(),
            r#"{"id":10,"ok":true,"value":"v"}"#
        );
        let failing = MemoryBackend::host("denied");
        assert_eq!(
            failing
                .handle_line(r#"{"id":11,"op":"get","key":"k"}"#)
                .unwrap(),
            r#"{"id":11,"ok":false,"error":"denied"}"#
        );
    }

    #[test]
    fn invalid_lines_are_rejected() {
        let host = MemoryBackend::host("No password found");
        for line in [
            "not-json",
            r#"{"id":1,"op":"rename","key":"k"}"#,
            r#"{"id":1,"op":"set","key":"k"}"#,
            r#"{"op":"get","key":"k"}"#,
        ] {
            assert_eq!(
                host.handle_line(line).unwrap_err(),
                "ungueltige Bridge-Anfrage",
                "line: {line}"
            );
        }
    }

    fn call(line: &str) -> BridgeResponse {
        let host = BridgeHost::default();
        serde_json::from_str(&host.handle_line(line).unwrap()).unwrap()
    }

    #[test]
    fn rejects_malformed_requests_without_secret_data() {
        let host = BridgeHost::default();
        assert_eq!(
            host.handle_line("not-json").unwrap_err(),
            "ungueltige Bridge-Anfrage"
        );
        let response = call(r#"{"id":7,"op":"loopback.result"}"#);
        assert!(!response.ok);
        assert_eq!(response.id, 7);
    }

    #[test]
    fn loopback_open_returns_port_and_result_forwards_query() {
        let host = Arc::new(BridgeHost::default());
        let opened = host.handle(super::BridgeRequest::LoopbackOpen { id: 1 });
        assert!(opened.ok, "loopback.open: {:?}", opened.error);
        let port = opened.port.expect("loopback.open liefert einen Port");
        assert!(port > 0);

        // Simulates the system browser: redirect with code/state to the loopback.
        // handle() blocks in loopback.result until the redirect arrives.
        let worker_host = Arc::clone(&host);
        let worker = thread::spawn(move || {
            worker_host.handle(super::BridgeRequest::LoopbackResult { id: 2 })
        });
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client
            .write_all(b"GET /callback?code=c%201&state=s%202 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .unwrap();
        let result = worker.join().unwrap();
        assert!(result.ok, "loopback.result: {:?}", result.error);
        let query = result.query.expect("Query wird weitergereicht");
        assert_eq!(query.get("code"), Some(&"c 1".to_string()));
        assert_eq!(query.get("state"), Some(&"s 2".to_string()));
    }

    #[test]
    fn loopback_result_without_open_fails() {
        let host = BridgeHost::default();
        let response = host.handle(super::BridgeRequest::LoopbackResult { id: 3 });
        assert!(!response.ok);
        assert_eq!(
            response.error.as_deref(),
            Some("loopback host noch nicht gestartet")
        );
    }

    #[test]
    fn loopback_result_is_consumed_once() {
        let host = Arc::new(BridgeHost::default());
        let opened = host.handle(super::BridgeRequest::LoopbackOpen { id: 1 });
        let port = opened.port.expect("Port");
        let worker_host = Arc::clone(&host);
        let worker = thread::spawn(move || {
            worker_host.handle(super::BridgeRequest::LoopbackResult { id: 2 })
        });
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client
            .write_all(b"GET /callback?code=c&state=s HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .unwrap();
        let first = worker.join().unwrap();
        assert!(first.ok);
        // The listener is consumed by the first result; a second call
        // fails instead of waiting for a new redirect.
        let second = host.handle(super::BridgeRequest::LoopbackResult { id: 3 });
        assert!(!second.ok);
        assert_eq!(
            second.error.as_deref(),
            Some("loopback host noch nicht gestartet")
        );
    }
}
