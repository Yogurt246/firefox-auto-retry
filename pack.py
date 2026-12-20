"""
打包 Firefox 扩展为 XPI。

XPI 本质是 zip；manifest.json 必须在压缩包根目录。
注意：Firefox Release 版要求扩展经过 AMO 签名才能永久安装；
未签名 XPI 只能用于 about:debugging 的临时载入，或 Developer Edition/Nightly。
"""

from __future__ import annotations

import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VERSION = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))["version"]
OUT = ROOT / f"auto-retry-downloads-{VERSION}.xpi"

INCLUDE = [
    "manifest.json",
    "background.js",
    "popup.html",
    "popup.js",
    "popup.css",
    "options.html",
    "options.js",
    "options.css",
    "icons/icon-48.png",
    "icons/icon-96.png",
    "icons/icon-128.png",
]


def main() -> None:
    missing = [name for name in INCLUDE if not (ROOT / name).is_file()]
    if missing:
        raise SystemExit(f"缺少文件: {', '.join(missing)}")

    with zipfile.ZipFile(OUT, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name in INCLUDE:
            zf.write(ROOT / name, name)

    print(f"created {OUT}")
    print(f"size {OUT.stat().st_size} bytes")
    with zipfile.ZipFile(OUT) as zf:
        print("entries:")
        for info in zf.infolist():
            print(f"  {info.filename}  {info.file_size} bytes")


if __name__ == "__main__":
    main()
