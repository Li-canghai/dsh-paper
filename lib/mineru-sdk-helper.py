"""Preserve one complete MinerU SDK result without the MCP formatter or repeat downloads."""

import json
import os
import sys
import time
from pathlib import Path


RESULT_BEGIN = "DSH-PAPER-MINERU-BEGIN"
RESULT_END = "DSH-PAPER-MINERU-END"


def _pin_utf8_stdio() -> None:
    """把 stdin/stdout 钉成 UTF-8（与 page-image-helper.py 同一条理由）。

    🔴 这一条影响**整篇解析**：pdfPath / outputDir 里只要有中文，stdin 按 cp936 解就会
    抛 UnicodeDecodeError，症状是「别的电脑上一加论文就失败」，而本机（ACP=65001）永不复现。
    """
    for stream in (sys.stdin, sys.stdout):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            try:
                reconfigure(encoding="utf-8")
            except (ValueError, OSError):
                pass

# Windows 上 os.replace 可能被占用句柄挡住（杀软扫描/并发读取），报 PermissionError。
# 与 Node 侧 replaceStateFile 同样的处置：退避重试；不重试的话一次抖动就丢掉整份块列表。
REPLACE_ATTEMPTS = 10


def _replace(temporary: Path, target: Path) -> None:
    for attempt in range(REPLACE_ATTEMPTS):
        try:
            os.replace(temporary, target)
            return
        except PermissionError:
            if attempt == REPLACE_ATTEMPTS - 1:
                raise
            time.sleep(0.02 * (attempt + 1))


def _save_content_list(content_list: list, output_dir: str):
    """把 MinerU 的原始块列表落盘，返回它的路径。

    回传文件路径而不是内联 JSON 是有意的：Node 侧把 helper 的 stdout 上限钉在 1 MiB
    （mineru-sdk.js 的 MAX_STDOUT_BYTES），而长文档的块列表本身就能顶到这个量级，
    内联会让整次解析失败。使用本次输出目录中的固定文件名，不采用远端文件路径。
    """
    target = Path(output_dir) / "content_list.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    temporary.write_text(json.dumps(content_list, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    _replace(temporary, target)
    return str(target)


def parse(request: dict) -> dict:
    from mineru.client import MinerU

    token = os.environ.get("MINERU_API_TOKEN")
    if not token:
        raise RuntimeError("MinerU API Key is required for structured parsing")
    model = request.get("model", "vlm")
    language = request.get("language", "ch")
    if model not in ("vlm", "pipeline") or not isinstance(language, str) or not language.strip():
        raise ValueError("Invalid MinerU model or language")
    ocr = request.get("ocr", False)
    if not isinstance(ocr, bool):
        raise ValueError("MinerU ocr must be boolean")
    timeout_ms = request.get("timeoutMs", 900000)
    if not isinstance(timeout_ms, (int, float)) or isinstance(timeout_ms, bool) or timeout_ms <= 0:
        raise ValueError("MinerU timeout must be positive")
    with MinerU(token=token) as client:
        result = client.extract(
            request["pdfPath"], model=model, language=language, ocr=ocr,
            formula=True, table=True, timeout=max(1, int(timeout_ms / 1000)),
        )
    if result.state != "done":
        raise RuntimeError(f"MinerU parse failed [{result.err_code}]: {result.error or result.state}")
    if not isinstance(result.markdown, str) or not result.markdown.strip():
        raise RuntimeError("MinerU returned empty Markdown")
    # A fresh precision parse needs its own structure; never silently publish a Markdown-only result.
    if not isinstance(result.content_list, list) or not result.content_list:
        raise RuntimeError("MinerU returned no structured content list")
    output = Path(request["outputDir"])
    output.mkdir(parents=True, exist_ok=True)
    markdown_path = output / "full.md"
    temporary = output / f".markdown.{os.getpid()}.tmp"
    temporary.write_text(result.markdown, encoding="utf-8")
    _replace(temporary, markdown_path)
    payload = {
        "filename": Path(request["pdfPath"]).name, "status": "success",
        "extract_path": str(markdown_path),
        "content_list_path": _save_content_list(result.content_list, str(output)),
    }
    # Node validates ZIP entries and only restores referenced assets. Do not call save_all/extractall.
    archive = getattr(result, "_zip_bytes", None)
    if isinstance(archive, bytes):
        if len(archive) > 256 * 1024 * 1024:
            raise RuntimeError("MinerU result ZIP exceeds 256 MiB")
        archive_path = output / "result.zip"
        temporary = output / f".archive.{os.getpid()}.tmp"
        temporary.write_bytes(archive)
        _replace(temporary, archive_path)
        payload["archive_path"] = str(archive_path)
    elif result.zip_url:
        payload["zip_url"] = result.zip_url
    return payload


if __name__ == "__main__":
    _pin_utf8_stdio()
    try:
        response = {"ok": True, "result": parse(json.loads(sys.stdin.read()))}
    except Exception as error:
        response = {"ok": False, "error": f"{type(error).__name__}: {error}"}
    print(RESULT_BEGIN)
    print(json.dumps(response, ensure_ascii=False))
    print(RESULT_END)
    if not response["ok"]:
        raise SystemExit(1)
