//! The daemon's integration tests in one binary: each binary links the whole
//! crate, and cargo runs them one after another. Run one file's tests with
//! `cargo test --test it rooms::`.
//!
//! A test that hooks SQLite for its whole process, starts `hexbot` itself or is
//! run by name in CI stays a file of its own in `tests/`.
// connect_mock.rs, which the crate also includes, finds it beside itself.
use hexbot_core::common;

#[path = "../fixtures/connect_mock.rs"]
#[allow(dead_code)]
mod connect_mock;
#[path = "../fixtures/dpop.rs"]
mod dpop_fixture;
#[path = "../support/mod.rs"]
mod support;

mod auth;
mod bot_delete;
mod bot_journal_section_purge;
mod bot_retained_delete;
mod catalog;
mod catalog_data;
mod chat_fork_cleanup;
mod db_compat;
mod discord;
mod dpop;
mod dream_report_adoption;
mod dreaming;
mod heartbeat;
mod hidden_incidents;
mod http;
mod native_external_tools;
mod native_product_tools;
mod native_tools;
mod owner_chat_delete;
mod pi_process;
mod primary;
mod provider_acp;
mod provider_recovery;
mod providers;
mod resume;
mod room_delete;
mod rooms;
mod rpc;
mod runtime_config;
mod runtime_contracts;
mod scheduler_schema;
mod section_delete;
mod section_delete_ownership;
mod section_delete_recovery;
mod server;
mod server_rooms;
mod services;
mod skills;
mod unused_chat_fork;
mod wechat;
