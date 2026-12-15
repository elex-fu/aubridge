use std::ffi::{c_int, c_long};
use tauri::WebviewWindow;

extern "C" {
    fn aubridge_login_item(action: c_int, error_code: *mut c_long) -> c_int;
}

#[tauri::command]
pub fn mac_login_item(webview: WebviewWindow, action: &str) -> Result<&'static str, String> {
    super::require_main_window(&webview)?;
    let operation = match action {
        "status" => 0,
        "enable" => 1,
        "disable" => 2,
        "settings" => 3,
        _ => return Err("未知的登录启动操作".into()),
    };
    let mut error = 0;
    // The bridge writes only a numeric NSError code to this stack variable.
    let status = unsafe { aubridge_login_item(operation, &mut error) };
    match status {
        0 => Ok("off"),
        1 => Ok("on"),
        2 => Ok("approval"),
        3 => Ok("not-found"),
        -1 => Ok("unbundled"),
        -2 => Ok("temporary"),
        -3 => Ok("older-macos"),
        -5 => Err(format!(
            "macOS 未完成本次更改（系统错误 {error}）。请查看系统登录项，并重新读取状态。"
        )),
        _ => Err("暂时无法读取登录项。请重新打开已安装的 Aubridge 后重试。".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loose_binary_cannot_claim_or_register_a_login_item() {
        let mut error = 0;
        for action in [0, 1] {
            // cargo test runs as a loose executable, never an installable .app.
            let result = unsafe { aubridge_login_item(action, &mut error) };
            assert!(matches!(result, -1 | -3));
        }
    }
}
