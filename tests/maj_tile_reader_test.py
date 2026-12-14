"""Run with the plugin's locked Python dependencies. Model smoke test is optional."""

import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image, ImageDraw

PACKAGE = Path(__file__).resolve().parents[1] / "plugins" / "maj-tile-reader"
SPEC = importlib.util.spec_from_file_location("maj_tile_reader", PACKAGE / "worker.py")
worker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)


def make_row(count):
    image = Image.new("RGB", (count * 90 + 60, 202), "#284539")
    draw = ImageDraw.Draw(image)
    for i in range(count):
        x = 30 + i * 90
        draw.rounded_rectangle((x, 30, x + 87, 171), 5, fill="#e4e4e4")
    return image


class TileReaderTest(unittest.TestCase):
    def tearDown(self):
        worker.load_model.cache_clear()

    def test_model_files_are_installed_by_openbot(self):
        ext = json.loads((PACKAGE / "plugin.json").read_text(encoding="utf-8"))["extensions"]["com.openbot"]
        dep = ext["dependencies"]["modelFiles"]
        self.assertTrue(dep["repository"])
        self.assertRegex(dep["revision"], "^[a-f0-9]{40}$")
        self.assertNotIn("pluginLocalModelFiles", ext["requiredFeatures"])
        for item in dep["files"]:
            self.assertFalse((PACKAGE / item["path"]).exists())
        self.assertNotIn("network", ext["permissions"])
        self.assertFalse(ext["tools"][0].get("readOnly"))
        self.assertFalse(ext["tools"][0]["mutating"])

    def test_no_download_or_working_directory_fallback(self):
        with patch.dict(os.environ, {"OPENBOT_MODEL_DIR": ""}):
            with self.assertRaises(worker.ReaderError) as missing:
                worker.load_model()
            self.assertEqual(missing.exception.code, "MODEL_NOT_READY")
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {"OPENBOT_MODEL_DIR": folder}):
            with self.assertRaises(worker.ReaderError) as config:
                worker.load_model()
            self.assertEqual(config.exception.code, "MODEL_FILE_MISSING")
            self.assertIn("config.json", str(config.exception))
            (Path(folder) / "config.json").write_text("{}", encoding="utf-8")
            with self.assertRaises(worker.ReaderError) as processor:
                worker.load_model()
            self.assertIn("preprocessor_config.json", str(processor.exception))

    def test_attachment_access(self):
        run = {"runId": "one", "exportName": "recognizeMahjong", "context": {"input": {"imagePath": "file"}}}
        with patch.object(worker, "send") as send:
            with self.assertRaises(worker.ReaderError) as denied:
                worker.handle(run)
            self.assertEqual(denied.exception.code, "HISTORY_REQUIRED")
            run["apiMethods"] = ["readMessageAttachment"]
            with self.assertRaises(worker.ReaderError) as bad:
                worker.handle(run)
            self.assertEqual(bad.exception.code, "MESSAGE_REQUIRED")
            send.assert_not_called()
            run["context"]["input"] = {"messageId": "here", "index": 1}
            reply = {"type": "api-result", "id": 1, "runId": "one", "ok": True,
                     "result": {"available": False, "reason": "not_retained"}}
            with patch("sys.stdin", io.StringIO(json.dumps(reply))), self.assertRaises(worker.ReaderError) as lost:
                worker.handle(run)
            self.assertEqual(lost.exception.code, "IMAGE_NOT_RETAINED")
            send.assert_called_once_with(type="api", runId="one", id=1, method="readMessageAttachment",
                                         args=[{"messageId": "here", "index": 1, "kind": "image", "view": "staticImages"}])

    def test_input_and_segmentation(self):
        with self.assertRaises(worker.ReaderError) as invalid:
            worker.decode_image({"images": [{"data": "!"}]})
        self.assertEqual(invalid.exception.code, "IMAGE_INVALID")
        with self.assertRaises(worker.ReaderError) as absent:
            worker.locate_row(Image.new("RGB", (640, 360)))
        self.assertEqual(absent.exception.code, "ROW_NOT_FOUND")
        for count in (10, 13, 14):
            with self.subTest(count=count):
                self.assertEqual(worker.locate_row(make_row(count))[1], count)

    @unittest.skipUnless(os.getenv("OPENBOT_MODEL_DIR"), "requires an installed model")
    def test_inference_with_prepared_model(self):
        result = worker.recognize(make_row(13), {})
        self.assertEqual(result["count"], 13)
        self.assertEqual(len(result["tiles"]), 13)
        self.assertTrue(all(0 <= t["confidence"] <= 1 for t in result["tiles"]))
        self.assertEqual(worker.load_model.cache_info().misses, 1)
