"""Exercise the shipping helper and pinned SDK; only HTTP responses are simulated."""

import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

import httpx


spec = importlib.util.spec_from_file_location(
    "paper_mineru_helper", Path(__file__).parent.parent / "lib" / "mineru-sdk-helper.py"
)
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


class SDKHelperTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.TemporaryDirectory(prefix="paper-sdk-")
        self.addCleanup(self.root.cleanup)
        self.output = Path(self.root.name) / "output"
        self.pdf = Path(self.root.name) / "论文.pdf"
        self.pdf.write_bytes(b"%PDF-1.7 fixture")
        self.request = {
            "pdfPath": str(self.pdf), "outputDir": str(self.output),
            "model": "vlm", "language": "en", "ocr": True, "timeoutMs": 900000,
        }
        self.requests = []
        self.with_structure = True
        self.markdown = "# Paper\n\n![Evidence](images/figure.png)\n"
        self.failed = False
        real_client = httpx.Client

        def handler(request):
            self.requests.append(request)
            if request.url.path.endswith("/file-urls/batch"):
                return httpx.Response(200, json={"code": 0, "data": {
                    "batch_id": "batch-fixture", "file_urls": ["https://upload.example.test/paper"],
                }})
            if request.url.host == "upload.example.test":
                return httpx.Response(200)
            if request.url.path.endswith("/extract-results/batch/batch-fixture"):
                return httpx.Response(200, json={"code": 0, "data": {"extract_result": [{
                    "state": "failed" if self.failed else "done", "file_name": "untrusted/filename.pdf",
                    "full_zip_url": "https://results.example.test/result.zip",
                    "err_code": -60001 if self.failed else None,
                    "err_msg": "fixture parse failure" if self.failed else "",
                }]}})
            if request.url.host == "results.example.test":
                data = io.BytesIO()
                with zipfile.ZipFile(data, "w", zipfile.ZIP_DEFLATED) as archive:
                    archive.writestr("full.md", self.markdown)
                    if self.with_structure:
                        archive.writestr("task_content_list.json", json.dumps([
                            {"type": "text", "text": "Paper", "text_level": 1, "page_idx": 0},
                            {"type": "image", "img_path": "images/figure.png", "page_idx": 0},
                        ]))
                    archive.writestr("images/figure.png", b"original-image")
                return httpx.Response(200, content=data.getvalue())
            raise AssertionError(f"Unexpected HTTP request: {request.method} {request.url}")

        transport = httpx.MockTransport(handler)

        def client(*args, **kwargs):
            return real_client(*args, transport=transport, **kwargs)

        def get(url, **kwargs):
            with real_client(transport=transport) as connection:
                return connection.get(url)

        def put(url, **kwargs):
            with real_client(transport=transport) as connection:
                return connection.put(url, content=kwargs["content"])

        for replacement in (
            patch("httpx.Client", side_effect=client), patch("httpx.get", side_effect=get),
            patch("httpx.put", side_effect=put), patch.dict(os.environ, {"MINERU_API_TOKEN": "fixture-only-key"}),
        ):
            replacement.start()
            self.addCleanup(replacement.stop)

    def test_real_sdk_wire_options_and_complete_result(self):
        result = helper.parse(self.request)
        submitted = next(request for request in self.requests if request.method == "POST")
        payload = json.loads(submitted.content)
        self.assertEqual(payload["model_version"], "vlm")
        self.assertEqual(payload["language"], "en")
        self.assertIs(payload["enable_formula"], True)
        self.assertIs(payload["enable_table"], True)
        self.assertIs(payload["files"][0]["is_ocr"], True)
        self.assertNotIn("page_ranges", payload["files"][0])
        self.assertEqual(Path(result["extract_path"]).read_text("utf-8"), self.markdown)
        self.assertEqual(len(json.loads(Path(result["content_list_path"]).read_text("utf-8"))), 2)
        self.assertEqual(result["filename"], self.pdf.name)
        self.assertEqual(len([r for r in self.requests if r.url.host == "results.example.test"]), 1)
        self.assertTrue(Path(result["archive_path"]).is_file())
        self.assertFalse((self.output / "images").exists(), "Node owns validated asset extraction")

    def test_pipeline_options_are_forwarded(self):
        self.request.update(model="pipeline", language="ch", ocr=False)
        helper.parse(self.request)
        payload = json.loads(next(r for r in self.requests if r.method == "POST").content)
        self.assertEqual(payload["model_version"], "pipeline")
        self.assertEqual(payload["language"], "ch")
        self.assertIs(payload["files"][0]["is_ocr"], False)

    def test_missing_structure_never_publishes_files(self):
        self.with_structure = False
        with self.assertRaisesRegex(RuntimeError, "no structured content list"):
            helper.parse(self.request)
        self.assertFalse(self.output.exists())

    def test_empty_markdown_never_publishes_files(self):
        self.markdown = "\n  "
        with self.assertRaisesRegex(RuntimeError, "empty Markdown"):
            helper.parse(self.request)
        self.assertFalse(self.output.exists())

    def test_remote_failure_preserves_error_code(self):
        self.failed = True
        with self.assertRaisesRegex(RuntimeError, "-60001.*fixture parse failure"):
            helper.parse(self.request)
        self.assertFalse(self.output.exists())

    def test_missing_key_never_falls_back_to_flash(self):
        with patch.dict(os.environ, {"MINERU_API_TOKEN": ""}):
            with self.assertRaisesRegex(RuntimeError, "API Key is required"):
                helper.parse(self.request)
        self.assertEqual(self.requests, [])

    def test_bad_options_are_rejected_before_submission(self):
        for field, value in (("model", "other"), ("language", ""), ("ocr", "true"), ("timeoutMs", 0)):
            with self.subTest(field=field):
                request = {**self.request, field: value}
                with self.assertRaises(ValueError):
                    helper.parse(request)
        self.assertEqual(self.requests, [])


if __name__ == "__main__":
    unittest.main()
