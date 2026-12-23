"""把 PDF 页渲染成 WEBP 字节,写到磁盘后只回传路径与元数据。

图片字节**不走 stdout**:Node 侧把 stdout 上限钉在 1 MiB(lib/page-image.js 的
MAX_STDOUT_BYTES),而一页 1200px 的 WEBP 就有 200 KB 上下,多页内联必然顶穿。helper 直接
把文件写到 outputDir,stdout 只回传路径/宽高/字节数。

缓存键的「内容标识」与页码-宽度拼文件名都由 Node 侧决定,这里只认 request 里的参数。
"""

import json
import os
import sys
import time
from pathlib import Path

from PIL import Image, ImageChops

RESULT_BEGIN = "DSH-PAPER-PAGE-BEGIN"
RESULT_END = "DSH-PAPER-PAGE-END"


def _pin_utf8_stdio() -> None:
    """把 stdin/stdout 钉成 UTF-8。

    🔴 **这是「换台电脑就渲染不出原页」的头号原因**，而本机测不到：Python 在 Windows 上
    按**系统 ANSI 代码页**解管道（中文简体机是 cp936/GBK，繁体是 cp950），不是 UTF-8。
    Node 侧写进来的是 UTF-8 字节，于是带中文的 pdfPath 要么解成乱码（找不到文件），
    要么直接 UnicodeDecodeError —— 整页图全丢，且错误看起来像「PDF 打不开」。
    本机 ACP=65001 时一切正常，所以这个 bug 只能靠这行代码修，测不出来也得有。

    只用 reconfigure 不够可靠（受 PYTHONIOENCODING 影响），所以 Node 侧同时用字节流读写。
    """
    for stream in (sys.stdin, sys.stdout):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            try:
                reconfigure(encoding="utf-8")
            except (ValueError, OSError):
                pass

# Windows 上 os.replace 可能被占用句柄挡住(杀软扫描/并发读取),报 PermissionError。
# 与 mineru-sdk-helper.py 同样的处置:退避重试;不重试的话一次抖动就丢掉整页图。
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


def _paper_rgb(request: dict):
    """把 request 里的 paperColor（#rrggbb）折成 RGB 三元组；缺省返回 None。

    Node 侧已经校验过一遍，这里再做一次形状校验是防御：paperColor 会经 ImageChops.multiply
    叠到整页上，半个颜色（少位、带非法字符）会让合成出来的图在毫不知情的情况下偏色。
    校验不过就抛 ValueError，由 main() 的逐页 try/except 收进 skipped，而不是静默渲染白底。
    """
    raw = request.get("paperColor")
    if not raw:
        return None
    if (not isinstance(raw, str) or len(raw) != 7 or raw[0] != "#"
            or any(character not in "0123456789abcdefABCDEF" for character in raw[1:])):
        raise ValueError(f"paperColor 必须是 #rrggbb，收到：{raw!r}")
    return (int(raw[1:3], 16), int(raw[3:5], 16), int(raw[5:7], 16))


def _flat_page(image):
    """色数和主色覆盖率同时设限，避免把灰度扫描件或彩色照片送进慢速无损编码。"""
    colors = image.getcolors(maxcolors=1024)
    return colors is not None and any(count >= image.width * image.height * 0.6 for count, _ in colors)


def _render_page(page, index: int, scale: float, request: dict, output_dir: Path, crop=None):
    """渲染单页并落盘,返回回传用的元数据。

    crop 是 PDF 画布单位的 (左切, 下切, 右切, 上切) —— pypdfium2 的 render(crop=...) 就吃这个形状,
    且下/上按画布方向(y 向上)计。实测反向解释会有 46% 的像素对不上。
    """
    format_name = request["format"]
    width = request["width"]
    quality = request["quality"]
    bitmap = page.render(scale=scale, rotation=0, crop=crop) if crop else page.render(scale=scale, rotation=0)
    image = bitmap.to_pil()
    # 纸色乘算合成：白(255)→纸色、黑(0)仍黑；缺省(无 paperColor)不动像素，与接入前逐字节一致。
    paper_rgb = _paper_rgb(request)
    if paper_rgb is not None:
        image = ImageChops.multiply(image.convert("RGB"), Image.new("RGB", image.size, paper_rgb))
    # 文件名由 Node 侧定形（它才是缓存身份的拥有者）：裁边档带 -crop 后缀，两档互不覆盖。
    suffix = request.get("fileSuffix") or ""
    target = output_dir / f"{index}@{width}{suffix}.{format_name}"
    temporary = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    # 显式注册 WebP，避免新进程首次保存时由 Pillow 加载所有格式的插件。
    from PIL import WebPImagePlugin  # noqa: F401

    reader_page = width == 1200 and quality == 80 and (crop is not None or paper_rgb is not None)
    if reader_page and _flat_page(image):
        image.save(temporary, format="WEBP", lossless=True, quality=quality, method=0)
    else:
        image.save(temporary, format="WEBP", quality=quality, method=4)
    _replace(temporary, target)
    return {
        "page": index,
        "path": str(target),
        "width": image.width,
        "height": image.height,
        "bytes": target.stat().st_size,
    }


def _text_page(page, index: int, output_dir: Path, page_count: int):
    """Extract native PDF words in the same rotated/cropped coordinates as the bitmap."""
    import ctypes
    import pypdfium2.raw as pdfium

    width, height = page.get_size()
    device_width, device_height = round(width * 10), round(height * 10)

    def point(x, y):
        px, py = ctypes.c_int(), ctypes.c_int()
        if not pdfium.FPDF_PageToDevice(page.raw, 0, 0, device_width, device_height, 0, x, y, ctypes.byref(px), ctypes.byref(py)):
            raise ValueError("PDF text coordinate conversion failed")
        return [px.value * 1000 / device_width, py.value * 1000 / device_height]

    def char_box(at):
        left, bottom, right, top = text.get_charbox(at, loose=True)
        corners = [point(left, bottom), point(left, top), point(right, bottom), point(right, top)]
        return [min(p[0] for p in corners), min(p[1] for p in corners),
                max(p[0] for p in corners), max(p[1] for p in corners)]

    words = []
    letters, boxes, glyphs = [], [], []

    def flush():
        if letters and boxes:
            words.append({"text": "".join(letters), "bbox": [
                min(box[0] for box in boxes), min(box[1] for box in boxes),
                max(box[2] for box in boxes), max(box[3] for box in boxes),
            ], "chars": list(glyphs)})
        letters.clear()
        boxes.clear()
        glyphs.clear()

    text = page.get_textpage()
    try:
        for at in range(text.count_chars()):
            letter = text.get_text_range(at, 1)
            # PDFium replaces a discretionary line-end hyphen with U+FFFE and
            # omits the line break. The sentinel still has a native char box:
            # preserve it so a page-final "high-" remains character-aligned.
            if letter == "\ufffe":
                box = char_box(at)
                letters.append("-")
                boxes.append(box)
                glyphs.append({"text": "-", "bbox": box})
                flush()
                continue
            if not letter or letter.isspace() or ord(letter[0]) < 32:
                flush()
                continue
            left, bottom, right, top = text.get_charbox(at, loose=True)
            corners = [point(left, bottom), point(left, top), point(right, bottom), point(right, top)]
            box = [min(p[0] for p in corners), min(p[1] for p in corners), max(p[0] for p in corners), max(p[1] for p in corners)]
            letters.append(letter)
            boxes.append(box)
            # 与 PDFium 每一个原生字符一一对应；不能只保存整词 bbox：
            # 等宽/斜体/压缩字体的字内位置与浏览器 serif 差异可超过 10 PDF px。
            glyphs.append({"text": letter, "bbox": box})
        flush()
    finally:
        text.close()
    result = {"schemaVersion": 3, "page": index, "pageCount": page_count, "width": width, "height": height, "words": words}
    target = output_dir / f"{index}.text.json"
    temporary = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    temporary.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    _replace(temporary, target)
    return {"page": index, "path": str(target)}


def _ink_rect(page, probe_width: int, threshold: int):
    """低分辨率渲一遍,量出真实墨迹的外接框。返回 (左, 上, 右, 下) 的 0–1 占比,空页返回 None。

    🔴 **只认像素,不认 PDF 的对象框。** 实测(176 篇真实论文):页面里的跨页背景矩形会把
    `FPDF_GetPageBoundingBox` 与矢量对象框一起撑满整页,而 matplotlib 画的曲线图同样走矢量
    路径 —— 靠对象类型区分两者必然错一边。像素法对矢量图、扫描件、页眉装饰、水印一视同仁。
    """
    width, _ = page.get_size()
    bitmap = page.render(scale=probe_width / width, rotation=0)
    image = bitmap.to_pil().convert("L")
    # Pillow 在原生循环中做严格 < threshold 判定；getbbox 的右、下沿已是开区间。
    bounds = image.point([255 if value < threshold else 0 for value in range(256)]).getbbox()
    if bounds is None:
        return None
    left, top, right, bottom = bounds
    return (left / image.width, top / image.height, right / image.width, bottom / image.height)


def _canvas_for(document, page_count: int, probe_width: int, threshold: int, pad: float):
    """整篇统一画布:每页的墨迹框取并集,再按页宽/页高的占比外扩 pad。

    🔴 **为什么是整篇并集、不是逐页自己裁。** 逐页裁的收益更大(实测中位 18.3% vs 13.7%),
    但每页裁出来的宽度各不相同,阅读器把它们拉伸到同一个面板宽度后,翻页时字号会忽大忽小
    —— 实测同一篇内各页宽度偏差中位 10.4%。整篇一个画布就一个字都不会跳。

    封面(第 1 页)不参与并集:实测 20/24 篇的封面比正文宽出 15% 以上(标题、作者、arXiv 印记),
    并进去等于白裁。并集为空(整篇都是空页)时退回满页,等价于不裁。
    """
    rects = []
    for index in range(2, page_count + 1):
        page = document[index - 1]
        try:
            rect = _ink_rect(page, probe_width, threshold)
            if rect is not None:
                rects.append(rect)
        finally:
            page.close()
    if not rects:
        return {"left": 0.0, "top": 0.0, "right": 0.0, "bottom": 0.0}
    left = min(rect[0] for rect in rects)
    top = min(rect[1] for rect in rects)
    right = max(rect[2] for rect in rects)
    bottom = max(rect[3] for rect in rects)
    return {
        "left": round(max(0.0, left - pad), 6),
        "top": round(max(0.0, top - pad), 6),
        "right": round(max(0.0, 1.0 - right - pad), 6),
        "bottom": round(max(0.0, 1.0 - bottom - pad), 6),
    }


def _read_canvas(path: Path):
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(value, dict):
        return None
    for key in ("left", "top", "right", "bottom"):
        if not isinstance(value.get(key), (int, float)) or not 0 <= value[key] < 1:
            return None
    return value


def _write_canvas(path: Path, canvas: dict) -> None:
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    temporary.write_text(json.dumps(canvas), encoding="utf-8")
    _replace(temporary, path)


def main() -> dict:
    _pin_utf8_stdio()
    request = json.loads(sys.stdin.read())
    import pypdfium2

    output_dir = Path(request["outputDir"])
    output_dir.mkdir(parents=True, exist_ok=True)
    # 页码是 1-based;单页失败不炸整次调用,进 skipped 让 Node 侧如实回报。
    requested = request.get("pages") or None
    skip_pages = {int(value) for value in (request.get("skipPages") or [])}
    topic_width = request.get("width", 1200)
    canvas = None

    document = pypdfium2.PdfDocument(request["pdfPath"])
    try:
        page_count = len(document)
        if requested is None:
            limit = int(request.get("limit") or page_count)
            requested = [index for index in range(1, min(page_count, limit) + 1) if index not in skip_pages]
        else:
            requested = [int(value) for value in requested]
        # 裁边画布:显式关掉时保持满页(与接入前逐字节一致),开启时才探测并落盘。
        # 画布随缓存目录走 —— 同一篇的每一档宽度共用它,不会各算一套。
        if request.get("cropPages") and not request.get("textOnly"):
            canvas_path = output_dir / "canvas.json"
            canvas = _read_canvas(canvas_path)
            if canvas is None:
                canvas = _canvas_for(
                    document, page_count,
                    int(request.get("probeWidth") or 300),
                    int(request.get("inkThreshold") or 254),
                    float(request.get("cropPad") or 0.004),
                )
                _write_canvas(canvas_path, canvas)
        images = []
        skipped = []
        # 命中判定只由 Node 侧做(它同时检查文件大小与 WEBP 头),这里照单渲染:
        # 在 helper 里再判一次会让「大小 > 0 但头读不动」的缓存被两边都跳过,静默丢页。
        for index in requested:
            if index < 1 or index > page_count:
                skipped.append({"page": index, "reason": f"页码超出文档范围 1-{page_count}"})
                continue
            page = document[index - 1]
            size = page.get_size()
            try:
                if request.get("textOnly"):
                    images.append(_text_page(page, index, output_dir, page_count))
                else:
                    crop = None
                    if canvas is not None:
                        crop = (
                            canvas["left"] * size[0], canvas["bottom"] * size[1],
                            canvas["right"] * size[0], canvas["top"] * size[1],
                        )
                        if size[0] - crop[0] - crop[2] <= 1 or size[1] - crop[1] - crop[3] <= 1:
                            crop = None
                    visible = (size[0] - (crop[0] + crop[2])) if crop else size[0]
                    scale = topic_width / visible
                    images.append(_render_page(page, index, scale, request, output_dir, crop))
            except Exception as error:  # 单页失败只丢这一页,其余照常返回
                skipped.append({"page": index, "reason": f"{type(error).__name__}: {error}"})
            finally:
                page.close()
        return {"pageCount": page_count, "canvas": canvas, "images": images, "skipped": skipped}
    finally:
        document.close()


try:
    response = {"ok": True, "result": main()}
except Exception as error:  # Node 调用方把这条有界消息转成 PAGE_IMAGE_UNAVAILABLE
    response = {"ok": False, "error": f"{type(error).__name__}: {error}"}

print(RESULT_BEGIN)
print(json.dumps(response, ensure_ascii=False))
print(RESULT_END)
if not response["ok"]:
    raise SystemExit(1)
