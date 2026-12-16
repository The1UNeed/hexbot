//! Native Hexbot daemon with Pi agent sessions and the existing frontend contract.

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
compile_error!("The Hexbot daemon supports macOS and Linux only");

pub mod accounts;
mod admission;
pub mod app_updates;
pub mod approval_rules;
pub mod auth;
pub mod catalog;
pub mod cli;
pub mod common;
pub mod computers;
#[cfg(test)]
#[path = "../tests/fixtures/connect_mock.rs"]
mod connect_mock;
pub mod connectors;
pub mod credentials;
pub mod daemon_status;
pub mod db;
mod device_access;
pub mod diagnostics;
pub mod discord;
pub mod dpop;
pub mod dreaming;
pub mod engines;
pub mod events;
pub mod faces;
pub mod http;
mod imap;
mod install_ownership;
pub mod log_files;
pub mod machines;
pub mod mail;
pub mod memory;
pub mod native_external_tools;
pub mod native_product_tools;
pub mod native_selection;
pub mod native_tools;
mod native_zip;
pub mod osutil;
pub mod pi;
pub mod plugins;
pub mod provider_acp;
pub mod providers;
pub mod reactions;
pub mod resume;
pub mod rooms;
pub mod rpc;
pub mod runtime;
pub mod runtime_store;
pub mod searxng;
pub mod server;
pub mod services;
pub mod settings;
pub mod setup;
pub mod skills;
#[cfg(not(windows))]
pub mod system_service;
#[cfg(windows)]
#[path = "windows_service.rs"]
pub mod system_service;
pub mod windows_cli;
#[cfg(windows)]
mod windows_node_path;
mod windows_paths;
#[cfg(not(windows))]
pub mod windows_service;
mod windows_task;
#[cfg(windows)]
pub use system_service as windows_service;
pub mod team;
mod update_path;
pub mod update_signature;
pub mod update_trial;
pub mod usage;
pub mod vault;
pub mod vault_icons;
pub mod voice;
pub mod voice_worker;

// The services and file formats of the Google and Microsoft connectors.
mod calendar;
mod docs;
mod drive;
mod excel;
mod markdown;
mod ooxml;
mod powerpoint;
mod sheets;
mod slides;
mod tasks;
mod word;
mod zip;
// Calendars and apps beyond those accounts: CalDAV, a Mac's own apps, and
// the calendar of the user's phone.
mod apple;
mod caldav;
mod phone;

pub fn version() -> String {
    serde_json::from_str::<serde_json::Value>(include_str!("../../../apps/desktop/package.json"))
        .expect("valid desktop package")["version"]
        .as_str()
        .expect("desktop version")
        .to_owned()
}

#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct Error {
    pub code: i64,
    pub message: String,
    pub data: Option<serde_json::Value>,
}

impl Error {
    pub fn with_data(mut self, data: serde_json::Value) -> Self {
        self.data = Some(data);
        self
    }
    pub fn rpc_value(self) -> serde_json::Value {
        let mut value = serde_json::json!({"code":self.code,"message":self.message});
        if let Some(data) = self.data {
            value["data"] = data;
        }
        value
    }
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }
}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Self::new(5200, error.to_string()).with_data(serde_json::json!({"transient":true}))
    }
}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        Self::new(5200, error.to_string()).with_data(serde_json::json!({"transient":true}))
    }
}

pub type Result<T> = std::result::Result<T, Error>;
