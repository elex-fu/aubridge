export type FileIdentity = {
  path: string; version: number; max_supported_version: number;
  file_created_at: number | null; file_modified_at: number | null;
  receipt_match: "same_path_and_content" | "same_content" | "unknown" | "receipt_unavailable";
  matching_exported_at: number | null;
};

export function backupTime(seconds: number | null) {
  return seconds == null ? "文件系统未提供" : new Date(seconds * 1000).toLocaleString("zh-CN", {
    year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", second:"2-digit",
  });
}

export function BackupFileIdentity({file}: {file: FileIdentity}) {
  return <section className="detail-panel" aria-label="备份文件身份"><h3>备份文件身份</h3>
    <p>所选文件 · <code>{file.path}</code></p>
    <p>归档格式 · Aubridge v{file.version}，当前版本支持恢复（v1–v{file.max_supported_version}）。</p>
    <p>文件创建时间 · {backupTime(file.file_created_at)}<br/>文件修改时间 · {backupTime(file.file_modified_at)}</p>
    <p className="muted">以上是当前磁盘文件的本机时间，复制或移动文件可能影响这些日期。</p>
    <p>归档来源 · {file.receipt_match === "same_path_and_content" ? "路径与内容均与本机导出记录一致。" :
      file.receipt_match === "same_content" ? "内容与本机上次导出一致，文件路径不同。" :
      file.receipt_match === "receipt_unavailable" ? "本机导出记录暂不可读。" : "未找到匹配的本机导出记录。"}
      {file.matching_exported_at != null && <> 本机记录的导出时间 · {backupTime(file.matching_exported_at)}。</>}
      {" "}归档未记录导出设备或导出时间。</p>
  </section>;
}
