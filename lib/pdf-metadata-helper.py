"""读 PDF 的文档信息字典（Info dict），只回传标题/作者/创建时间。

为什么要单独一个 helper：PDF 元数据只有 pypdfium2 读得到，而 Node 侧不引任何 PDF 库。
这条链与 page-image-helper.py 完全同源（同一个 uvx + pypdfium2==5.13.0 依赖），
因此**不新增任何依赖**，也不引入第二种 PDF 解析器。

🔴 **不解析页面、不渲染**：只读 Info dict，因此对超大 PDF 也是毫秒级。
输出走 stdout 的定界标记（与 page-image-helper.py 同款），元数据很小，不会顶穿上限。
"""

import json
import sys

RESULT_BEGIN = "DSH-PAPER-META-BEGIN"
RESULT_END = "DSH-PAPER-META-END"


def _pin_utf8_stdio() -> None:
    """把 stdin/stdout 钉成 UTF-8（与 page-image-helper.py 同一条理由）。

    Python 在 Windows 上按系统 ANSI 代码页解管道；中文机上输进来的 UTF-8 路径会解成
    乱码或直接抛 UnicodeDecodeError，于是标题/作者读不出来 —— 表现为「别的电脑上
    自动改名不生效」，本机 ACP=65001 时完全看不出来。
    """
    for stream in (sys.stdin, sys.stdout):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            try:
                reconfigure(encoding="utf-8")
            except (ValueError, OSError):
                pass


def _clean(value):
    """只认字符串；去掉控制字符与首尾空白。"""
    if not isinstance(value, str):
        return ""
    # Info dict 里的值是"几乎是字符串"的字节串，可能带对不上编码的字符。
    cleaned = "".join(ch for ch in value if ch >= " " or ch == "\t")
    return cleaned.strip()


def main():
    _pin_utf8_stdio()
    request = json.load(sys.stdin)
    pdf_path = request["pdfPath"]
    result = {"ok": True, "title": "", "author": "", "created": ""}
    doc = None
    try:
        import pypdfium2 as pdfium
        doc = pdfium.PdfDocument(pdf_path)
        # get_metadata_dict 只回文档信息字典里的键；缺失的键不会出现。
        metadata = doc.get_metadata_dict() or {}
        result["title"] = _clean(metadata.get("Title"))
        result["author"] = _clean(metadata.get("Author"))
        result["created"] = _clean(metadata.get("CreationDate"))
    except Exception as error:  # noqa: BLE001
        # 读不出元数据**不是错误**：调用方据此回退到别的标题来源。
        # 但要把原因带回去，排障时才知道是"没元数据"还是"PDF 打不开"。
        result["ok"] = False
        result["error"] = "%s: %s" % (type(error).__name__, error)
    finally:
        if doc is not None:
            try:
                doc.close()
            except Exception:  # noqa: BLE001
                pass
    sys.stdout.write(RESULT_BEGIN)
    sys.stdout.write(json.dumps(result, ensure_ascii=False))
    sys.stdout.write(RESULT_END)
    sys.stdout.flush()


if __name__ == "__main__":
    main()
