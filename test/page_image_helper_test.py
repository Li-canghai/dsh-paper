"""Run with the same pypdfium2 and Pillow versions as the page-image bridge."""

import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import pypdfium2 as pdfium
from PIL import Image, ImageChops, ImageDraw


HELPER = Path(__file__).resolve().parents[1] / "lib" / "page-image-helper.py"


class PageImageTest(unittest.TestCase):
    def test_text_and_scan_encodings(self):
        with tempfile.TemporaryDirectory(prefix="paper-webp-") as tmp:
            root = Path(tmp)
            path = root / "sample.pdf"
            text = Image.new("RGB", (1200, 128), "white")
            ImageDraw.Draw(text).text((15, 30), "PDF text and hyperlinks " * 8, fill="#123456")
            scan = Image.linear_gradient("L").resize(text.size).convert("RGB")
            chart = text.copy()
            chart.paste(Image.frombytes("RGB", (64, 64), bytes(
                v for y in range(64) for x in range(64) for v in (4*x, 4*y, 0)
            )), (900, 45))
            with pdfium.PdfDocument.new() as doc:
                for source in (text, scan, chart):
                    page = doc.new_page(*source.size)
                    obj = pdfium.PdfImage.new(doc)
                    bitmap = pdfium.PdfBitmap.from_pil(source)
                    obj.set_bitmap(bitmap)
                    obj.set_matrix(pdfium.PdfMatrix().scale(*source.size))
                    page.insert_obj(obj)
                    page.gen_content()
                    page.close()
                    bitmap.close()
                doc.save(path)

            request = dict(pdfPath=str(path), outputDir=tmp, format="webp", pages=[1, 2, 3],
                           width=1200, quality=80, cropPages=True, paperColor="#eee6d5")
            subprocess.run([sys.executable, "-B", str(HELPER)], input=json.dumps(request),
                           text=True, capture_output=True, check=True, timeout=30)
            with pdfium.PdfDocument(path) as doc:
                for index in request["pages"]:
                    with self.subTest(page=index):
                        page = doc[index - 1]
                        raw = page.render().to_pil().convert("RGB")
                        page.close()
                        ref = ImageChops.multiply(raw, Image.new("RGB", raw.size, request["paperColor"]))
                        data = (root / f"{index}@1200.webp").read_bytes()
                        if index == 1:
                            self.assertEqual(data[12:16], b"VP8L")
                            with Image.open(io.BytesIO(data)) as decoded:
                                self.assertEqual(decoded.size, ref.size)
                                self.assertEqual(decoded.convert("RGB").tobytes(), ref.tobytes())
                        else:
                            expected = io.BytesIO()
                            ref.save(expected, format="WEBP", quality=80, method=4)
                            self.assertTrue(data == expected.getvalue(), "scan/chart encoding changed")


if __name__ == "__main__":
    unittest.main()
