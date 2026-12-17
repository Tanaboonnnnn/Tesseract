// QA only: standalone Rust test root, never linked into a product binary.
#![cfg(windows)]
#![allow(dead_code)]

mod workspace_activation;
mod workspace_gate;
