use std::io::Write;
use std::path::Path;
use tauri::{Manager, WebviewWindow};

fn write_csv(path: &Path, contents: &str) -> std::io::Result<()> {
    let mut file =
        tempfile::NamedTempFile::new_in(path.parent().ok_or(std::io::ErrorKind::InvalidInput)?)?;
    file.write_all(contents.as_bytes())?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}

#[tauri::command]
pub async fn save_report_csv(
    webview: WebviewWindow,
    file_name: String,
    contents: String,
) -> Result<bool, String> {
    super::require_main_window(&webview)?;
    if !file_name.starts_with("aubridge-")
        || !file_name.ends_with(".csv")
        || file_name.len() > 128
        || !file_name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err("无法识别报表文件名，请重新读取统计。".into());
    }
    let mut dialog = rfd::AsyncFileDialog::new()
        .set_parent(&webview)
        .set_title("保存使用统计 CSV")
        .add_filter("CSV", &["csv"])
        .set_file_name(file_name);
    if let Some(dir) = webview
        .path()
        .download_dir()
        .ok()
        .filter(|dir| dir.is_dir())
    {
        dialog = dialog.set_directory(dir);
    }
    let Some(file) = dialog.save_file().await else {
        return Ok(false);
    };
    let path = file.path().to_owned();
    if !path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("csv"))
    {
        return Err("请选择扩展名为 .csv 的文件。".into());
    }
    tauri::async_runtime::spawn_blocking(move || write_csv(&path, &contents))
        .await
        .map_err(|_| "保存未完成，请重试。".to_string())?
        .map_err(|_| "无法写入所选位置，请检查可用空间和文件夹权限。".to_string())?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomically_writes_selected_csv() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("核对.csv");
        write_csv(&target, "first").unwrap();
        write_csv(&target, "second\r\n").unwrap();
        assert_eq!(std::fs::read(target).unwrap(), b"second\r\n");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
