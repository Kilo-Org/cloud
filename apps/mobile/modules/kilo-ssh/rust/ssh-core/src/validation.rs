//! Input validation shared by every SSH binding layer.
//!
//! The adapters receive untyped values from JavaScript: numbers that may be
//! negative, fractional, or larger than the core's unsigned fields, and auth
//! records whose tag selects which optional fields are present. These helpers
//! resolve and range-check that input once in the core so Swift and Kotlin
//! cannot drift.

use crate::error::SshError;
use crate::forward::ForwardConfig;
use crate::session::{AuthMethod, ConnectConfig};

const MAX_U32: i64 = u32::MAX as i64;
const MAX_PORT: i64 = 65535;

/// The connect inputs as they arrive from JavaScript, before validation.
#[derive(Debug, uniffi::Record)]
pub struct ConnectConfigInput {
    pub host: String,
    pub port: i64,
    pub username: String,
    pub auth_type: String,
    pub password: Option<String>,
    pub private_key_openssh: Option<String>,
    pub passphrase: Option<String>,
    pub connect_timeout_ms: i64,
    pub keepalive_interval_s: i64,
}

/// Validated shell dimensions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct ShellSize {
    pub cols: u32,
    pub rows: u32,
}

/// Resolves authentication and validates a connect configuration.
#[uniffi::export]
pub fn validate_connect_config(input: ConnectConfigInput) -> Result<ConnectConfig, SshError> {
    if !(1..=MAX_PORT).contains(&input.port) {
        return Err(invalid("port must be between 1 and 65535"));
    }
    if !(1..=MAX_U32).contains(&input.connect_timeout_ms) {
        return Err(invalid("connectTimeoutMs must be between 1 and 4294967295"));
    }
    if !(0..=MAX_U32).contains(&input.keepalive_interval_s) {
        return Err(invalid(
            "keepaliveIntervalS must be between 0 and 4294967295",
        ));
    }

    let auth = match input.auth_type.as_str() {
        "password" => AuthMethod::Password {
            password: input
                .password
                .ok_or_else(|| invalid("password auth needs a password"))?,
        },
        "key" => AuthMethod::Key {
            private_key_openssh: input
                .private_key_openssh
                .ok_or_else(|| invalid("key auth needs privateKeyOpenssh"))?,
            passphrase: input.passphrase,
        },
        "keyboardInteractive" => AuthMethod::KeyboardInteractive,
        other => return Err(invalid(format!("unknown auth type: {other}"))),
    };

    Ok(ConnectConfig {
        host: input.host,
        port: input.port as u16,
        username: input.username,
        auth,
        connect_timeout_ms: input.connect_timeout_ms as u32,
        keepalive_interval_s: input.keepalive_interval_s as u32,
    })
}

/// Validates the ports and addresses of a port forward.
#[uniffi::export]
pub fn validate_forward_config(
    bind_host: String,
    bind_port: i64,
    dest_host: String,
    dest_port: i64,
) -> Result<ForwardConfig, SshError> {
    if !(0..=MAX_PORT).contains(&bind_port) {
        return Err(invalid("bindPort must be between 0 and 65535"));
    }
    if !(1..=MAX_PORT).contains(&dest_port) {
        return Err(invalid("destPort must be between 1 and 65535"));
    }

    Ok(ForwardConfig {
        bind_host,
        bind_port: bind_port as u16,
        dest_host,
        dest_port: dest_port as u16,
    })
}

/// Validates terminal columns and rows for a shell.
#[uniffi::export]
pub fn validate_shell_size(cols: i64, rows: i64) -> Result<ShellSize, SshError> {
    if cols <= 0 || rows <= 0 {
        return Err(invalid("cols and rows must be positive integers"));
    }
    if cols > MAX_U32 || rows > MAX_U32 {
        return Err(invalid(
            "cols and rows must fit in a 32-bit unsigned integer",
        ));
    }

    Ok(ShellSize {
        cols: cols as u32,
        rows: rows as u32,
    })
}

fn invalid(message: impl Into<String>) -> SshError {
    SshError::Protocol {
        message: message.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connect_input() -> ConnectConfigInput {
        ConnectConfigInput {
            host: "example.com".to_string(),
            port: 22,
            username: "alice".to_string(),
            auth_type: "password".to_string(),
            password: Some("secret".to_string()),
            private_key_openssh: None,
            passphrase: None,
            connect_timeout_ms: 15_000,
            keepalive_interval_s: 15,
        }
    }

    #[test]
    fn connect_accepts_valid_auth_methods() {
        let password = validate_connect_config(connect_input()).expect("password auth");
        assert_eq!(password.port, 22);
        assert!(matches!(password.auth, AuthMethod::Password { .. }));

        let key = validate_connect_config(ConnectConfigInput {
            auth_type: "key".to_string(),
            password: None,
            private_key_openssh: Some("KEY".to_string()),
            passphrase: Some("pass".to_string()),
            keepalive_interval_s: 0,
            ..connect_input()
        })
        .expect("key auth");
        assert!(matches!(key.auth, AuthMethod::Key { .. }));

        let keyboard = validate_connect_config(ConnectConfigInput {
            auth_type: "keyboardInteractive".to_string(),
            password: None,
            ..connect_input()
        })
        .expect("keyboard-interactive auth");
        assert!(matches!(keyboard.auth, AuthMethod::KeyboardInteractive));
    }

    #[test]
    fn connect_rejects_out_of_range_numbers_and_missing_auth_fields() {
        for port in [-1, 0, 65_536] {
            assert_eq!(
                validate_connect_config(ConnectConfigInput {
                    port,
                    ..connect_input()
                })
                .unwrap_err()
                .category(),
                "Protocol"
            );
        }
        for timeout in [-1, 0, MAX_U32 + 1] {
            assert_eq!(
                validate_connect_config(ConnectConfigInput {
                    connect_timeout_ms: timeout,
                    ..connect_input()
                })
                .unwrap_err()
                .category(),
                "Protocol"
            );
        }
        for interval in [-1, MAX_U32 + 1] {
            assert_eq!(
                validate_connect_config(ConnectConfigInput {
                    keepalive_interval_s: interval,
                    ..connect_input()
                })
                .unwrap_err()
                .category(),
                "Protocol"
            );
        }
        assert_eq!(
            validate_connect_config(ConnectConfigInput {
                auth_type: "password".to_string(),
                password: None,
                ..connect_input()
            })
            .unwrap_err()
            .category(),
            "Protocol"
        );
        assert_eq!(
            validate_connect_config(ConnectConfigInput {
                auth_type: "key".to_string(),
                password: None,
                ..connect_input()
            })
            .unwrap_err()
            .category(),
            "Protocol"
        );
        assert_eq!(
            validate_connect_config(ConnectConfigInput {
                auth_type: "unknown".to_string(),
                ..connect_input()
            })
            .unwrap_err()
            .category(),
            "Protocol"
        );
    }

    #[test]
    fn forward_validates_bind_and_destination_ports() {
        let config =
            validate_forward_config("127.0.0.1".to_string(), 0, "example.com".to_string(), 22)
                .expect("valid forward");
        assert_eq!(config.bind_port, 0);
        assert_eq!(config.dest_port, 22);

        for bind_port in [-1, 65_536] {
            assert_eq!(
                validate_forward_config(
                    "127.0.0.1".to_string(),
                    bind_port,
                    "example.com".to_string(),
                    22,
                )
                .unwrap_err()
                .category(),
                "Protocol"
            );
        }
        for dest_port in [-1, 0, 65_536] {
            assert_eq!(
                validate_forward_config(
                    "127.0.0.1".to_string(),
                    0,
                    "example.com".to_string(),
                    dest_port,
                )
                .unwrap_err()
                .category(),
                "Protocol"
            );
        }
    }

    #[test]
    fn shell_size_requires_positive_dimensions_that_fit_u32() {
        assert_eq!(
            validate_shell_size(80, 24).expect("valid size"),
            ShellSize { cols: 80, rows: 24 }
        );
        for (cols, rows) in [(0, 24), (80, 0), (-1, 24), (80, -1), (0, 0)] {
            assert_eq!(
                validate_shell_size(cols, rows).unwrap_err().category(),
                "Protocol",
                "{cols}x{rows} must be rejected"
            );
        }
        for (cols, rows) in [(MAX_U32 + 1, 24), (80, MAX_U32 + 1)] {
            assert_eq!(
                validate_shell_size(cols, rows).unwrap_err().category(),
                "Protocol",
                "{cols}x{rows} must be rejected"
            );
        }
    }
}
