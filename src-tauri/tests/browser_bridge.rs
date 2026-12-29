// Exercise the transport with the same Windows background modules as the app.
#![cfg(windows)]
#![allow(dead_code)]

#[path = "../src/autofill.rs"]
mod autofill;
#[path = "../src/background.rs"]
mod background;
#[path = "../src/browser_bridge.rs"]
mod browser_bridge;
#[path = "../src/browser_credentials.rs"]
mod browser_credentials;
#[path = "../src/screen_capture.rs"]
mod screen_capture;
