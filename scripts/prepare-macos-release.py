"""Prepare a chip-specific download and user instructions from a verified distribution build."""

import argparse
import json
from pathlib import Path
import re
import subprocess
from release_common import digest


CHIPS = {"aarch64-apple-darwin": "Apple 芯片", "x86_64-apple-darwin": "Intel"}


def release_assets(directory, tag, revision):
    receipts = list(directory.rglob("receipt.json"))
    if len(receipts) != 1:
        raise ValueError("Expected a single verified build receipt")
    receipt = receipts[0]
    record = json.loads(receipt.read_text())
    version = record.get("version", "")
    target = record.get("target")
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version) or tag != "v" + version:
        raise ValueError("A stable release tag must match the package version")
    if not re.fullmatch(r"[a-f0-9]{40}", revision) or record.get("git_revision") != revision:
        raise ValueError("Package and tagged commit must match")
    verified = record.get("verification", {})
    if (target not in CHIPS or record.get("schema") != 2 or record.get("profile") != "release"
            or record.get("mode") != "distribution" or record.get("signing") != "developer-id-notarized"
            or not record.get("team_id") or record["team_id"] != verified.get("team_id")
            or not all(verified.get(key) is True for key in
                       ("developer_id", "hardened_runtime", "stapled_ticket", "gatekeeper"))):
        raise ValueError("Public downloads require a verified Developer ID distribution receipt")
    archive = receipt.parent / f"aubridge-{version}-{target}-distribution.zip"
    meta = record.get("archive", {})
    if meta.get("name") != archive.name or meta.get("size") != archive.stat().st_size:
        raise ValueError("Archive name or size differs from the receipt")
    archive_hash = digest(archive)
    sums = archive.parent / "SHA256SUMS"
    if archive_hash != meta.get("sha256") or sums.read_text().splitlines() != [f"{archive_hash}  {archive.name}"]:
        raise ValueError("Archive checksum differs from the verified receipt")
    return CHIPS[target], archive, sums, receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--repo", required=True, help="GitHub owner/repository for the download link")
    parser.add_argument("--notes", required=True, type=Path)
    parser.add_argument("--create-draft", action="store_true")
    args = parser.parse_args()
    chip, archive, sums, receipt = release_assets(args.directory, args.tag, args.revision)
    if not re.fullmatch(r"[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+", args.repo):
        parser.error("Expected a GitHub owner/repository")
    url = f"https://github.com/{args.repo}/releases/download/{args.tag}/{archive.name}"
    args.notes.write_text(
        f"## macOS 下载\n\n[下载适用于 {chip} Mac 的 Aubridge]({url})\n\n"
        f"在苹果菜单的「关于本机」查看芯片或处理器。本页的安装包适用于 {chip}。"
        "芯片不同请返回发行列表查找对应版本。没有匹配附件时，请等候该架构的正式包。\n\n"
        "1. 在访达中双击下载的 ZIP，把 aubridge.app 拖到「应用程序」。\n"
        "2. 从「应用程序」打开 Aubridge。若系统询问是否打开从互联网下载的应用，请核对下载来源后点「打开」。"
        "若系统提示无法验证开发者或无法检查恶意软件，请点「完成」，返回本页核对版本和附件。"
        "[Apple 首次打开提示说明](https://support.apple.com/zh-cn/102445)\n"
        "3. 打开「应用」，选择自己的账号或厂商 Key，点「连接其他应用」给聊天软件单独签发 Key。\n",
        encoding="utf-8",
    )
    if args.create_draft:
        tagged_sha = subprocess.check_output(["gh", "api", f"repos/{args.repo}/commits/{args.tag}",
                                              "--jq", ".sha"], text=True).strip()
        if tagged_sha != args.revision:
            raise ValueError("Remote release tag no longer points to the packaged commit")
        subprocess.run(["gh", "release", "create", args.tag, "--verify-tag", "--draft",
                        "--repo", args.repo, "--title", f"Aubridge {args.tag}", "--notes-file", str(args.notes),
                        str(archive), str(sums), str(receipt)], check=True)


if __name__ == "__main__":
    main()
