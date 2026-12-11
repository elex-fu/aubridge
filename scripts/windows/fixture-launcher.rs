// Rust's Command on Windows needs an executable. Feed the same offline CLI transcript as macOS.
use std::{env, process::Command};

fn main() {
    let result = Command::new(env!("AUBRIDGE_TEST_PYTHON"))
        .arg("-I")
        .arg(env!("AUBRIDGE_TEST_TRANSCRIPT"))
        .args(env::args_os().skip(1))
        .env(
            "AUBRIDGE_TEST_COUNTER_DIR",
            env::var_os("CLAUDE_CONFIG_DIR").unwrap(),
        )
        .status()
        .expect("run the offline CLI fixture");
    std::process::exit(result.code().unwrap_or(1));
}
