import contextlib
import importlib.util
import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("check_doc_links", Path(__file__).with_name("check-doc-links.py"))
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)


class LinkCheckTest(unittest.TestCase):
    def test_links_anchors_images_and_code_blocks(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "a.md").write_text(
                "[ok](b.md#inline-code) ![image](image.png)\n"
                "[missing](b.md#absent)\n![missing image](gone.png)\n"
                "[parentheses](file(name).md) [space](<file name.md>)\n"
                "[setext](b.md#second-heading)\n<img src=\"missing.png\">\n"
                "    [example](indented.md)\n    ```\n[visible](missing.md)\n"
                "<!-- [comment](ignored.md) -->\n"
                "```md\n[example](not-real.md)\n```\n", encoding="utf-8"
            )
            (root / "b.md").write_text("# Inline `code`\nSecond heading\n==============\n", encoding="utf-8")
            (root / "file(name).md").touch()
            (root / "file name.md").touch()
            (root / "image.png").touch()
            stderr = io.StringIO()
            with patch.object(checker, "ROOT", root), patch.object(
                checker.subprocess, "check_output", return_value="a.md\nb.md\n"
            ), contextlib.redirect_stderr(stderr):
                self.assertEqual(checker.main(), 1)
            self.assertIn("missing anchor b.md#absent", stderr.getvalue())
            self.assertIn("missing gone.png", stderr.getvalue())
            self.assertIn("missing missing.png", stderr.getvalue())
            self.assertIn("missing missing.md", stderr.getvalue())
            self.assertNotIn("not-real", stderr.getvalue())
            self.assertNotIn("inline-code", stderr.getvalue())
            self.assertNotIn("parentheses", stderr.getvalue())
            self.assertNotIn("file(name)", stderr.getvalue())
            self.assertNotIn("file name", stderr.getvalue())
            self.assertNotIn("second-heading", stderr.getvalue())
            self.assertNotIn("ignored.md", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
