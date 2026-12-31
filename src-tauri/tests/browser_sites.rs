// Run the real schema and snapshot transaction independently of icon fixtures.
#![allow(dead_code)]
#[path = "../src/backup_snapshot.rs"]
mod backup_snapshot;
#[path = "../src/spaces.rs"]
mod spaces;
