import importlib.util
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("changelog-notes.py")
spec = importlib.util.spec_from_file_location("changelog_notes", SCRIPT)
notes = importlib.util.module_from_spec(spec)
spec.loader.exec_module(notes)

CHANGELOG = """# Changelog

## Unreleased

- Next change.

## 0.11.0 - 2026-12-01

- Eleven.

## 0.1.01 - 2026-11-30

- Zero one.

## 0.1.0 - 2026-11-27

Intro line.

### Added

- First thing.
- Second thing with `code`.

## 0.0.9 - 2026-11-01

- Older.
"""


def failure(text, version):
    try:
        notes.release_notes(text, version)
    except ValueError as error:
        return str(error)
    raise AssertionError(f"expected an error for {version}")


class ReleaseNotesTest(unittest.TestCase):
    def test_takes_the_section_up_to_the_next_level_two_heading(self):
        self.assertEqual(
            notes.release_notes(CHANGELOG, "0.1.0"),
            "Intro line.\n\n### Added\n\n- First thing.\n- Second thing with `code`.\n",
        )

    def test_a_version_is_not_matched_by_its_prefix(self):
        self.assertEqual(notes.release_notes(CHANGELOG, "0.1.01"), "- Zero one.\n")
        self.assertEqual(notes.release_notes(CHANGELOG, "0.11.0"), "- Eleven.\n")
        self.assertIn("no section headed '## 0.1 - YYYY-MM-DD'", failure(CHANGELOG, "0.1"))
        self.assertIn("no section headed '## 0.1.0 - YYYY-MM-DD'", failure(CHANGELOG.replace("## 0.1.0 - 2026-11-27", "## 0.1.00 - 2026-11-27"), "0.1.0"))
        self.assertIn("no section headed", failure("## 0.1.0.1 - 2026-11-27\n\n- x\n", "0.1.0"))
        self.assertIn("no section headed", failure("## 10.1.0 - 2026-11-27\n\n- x\n", "0.1.0"))

    def test_the_last_section_runs_to_the_end_of_the_file(self):
        self.assertEqual(notes.release_notes(CHANGELOG, "0.0.9"), "- Older.\n")
        self.assertEqual(notes.release_notes("## 0.1.0 - 2026-11-27\n- only line", "0.1.0"), "- only line\n")

    def test_a_missing_section_fails_with_one_line(self):
        message = failure(CHANGELOG, "0.2.0")
        self.assertEqual(message, "CHANGELOG.md has no section headed '## 0.2.0 - YYYY-MM-DD'")
        self.assertNotIn("\n", message)
        self.assertIn("must read '## Unreleased - YYYY-MM-DD'", failure(CHANGELOG, "Unreleased"))
        self.assertIn("no section", failure("", "0.1.0"))

    def test_an_empty_section_fails(self):
        for text in (
            "## 0.1.0 - 2026-11-27\n\n## 0.0.9 - 2026-11-01\n\n- Older.\n",
            "## 0.1.0 - 2026-11-27\n",
            "## 0.1.0 - 2026-11-27\n\n   \n\t\n",
            "## Unreleased\n\n- x\n\n## 0.1.0 - 2026-11-27\n\n\n",
        ):
            with self.subTest(text=text):
                self.assertEqual(failure(text, "0.1.0"), "CHANGELOG.md section for 0.1.0 is empty")

    def test_a_heading_without_a_real_date_fails(self):
        for heading in ("## 0.1.0", "## 0.1.0 - soon", "## 0.1.0 - 2026-13-45", "## 0.1.0 - 2026-11-27 extra", "## 0.1.0 2026-11-27"):
            with self.subTest(heading=heading):
                self.assertIn("must read '## 0.1.0 - YYYY-MM-DD', with a real date", failure(f"{heading}\n\n- x\n", "0.1.0"))

    def test_two_sections_for_one_version_fail(self):
        text = "## 0.1.0 - 2026-11-27\n\n- a\n\n## 0.1.0 - 2026-11-28\n\n- b\n"
        self.assertEqual(failure(text, "0.1.0"), "CHANGELOG.md has 2 sections for 0.1.0; keep one")

    def test_headings_inside_a_code_fence_do_not_count(self):
        text = "## 0.1.0 - 2026-11-27\n\n```md\n## 0.0.9 - 2026-11-01\n```\n\nafter\n\n~~~\n## fake\n~~~\n\n## 0.0.9 - 2026-11-01\n\n- Older.\n"
        self.assertEqual(notes.release_notes(text, "0.1.0"), "```md\n## 0.0.9 - 2026-11-01\n```\n\nafter\n\n~~~\n## fake\n~~~\n")
        self.assertEqual(notes.release_notes(text, "0.0.9"), "- Older.\n")
        self.assertIn("no section", failure("```\n## 0.1.0 - 2026-11-27\n\n- x\n```\n", "0.1.0"))

    def test_a_level_three_heading_stays_in_the_section_and_windows_line_endings_work(self):
        text = "## 0.1.0 - 2026-11-27\r\n\r\n### Fixed\r\n\r\n- x\r\n\r\n## 0.0.9 - 2026-11-01\r\n\r\n- y\r\n"
        self.assertEqual(notes.release_notes(text, "0.1.0"), "### Fixed\n\n- x\n")


class CommandLineTest(unittest.TestCase):
    def run_script(self, *args):
        return subprocess.run([sys.executable, "-I", str(SCRIPT), *args], capture_output=True, text=True, encoding="utf-8")

    def test_prints_the_notes_and_fails_with_one_stderr_line(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "CHANGELOG.md"
            path.write_text(CHANGELOG + "\n## 0.0.8 - 2026-10-01\n\n- Café ✓\n", encoding="utf-8")
            done = self.run_script("0.1.0", str(path))
            self.assertEqual((done.returncode, done.stderr), (0, ""))
            self.assertTrue(done.stdout.startswith("Intro line.\n"))
            self.assertEqual(self.run_script("0.0.8", str(path)).stdout, "- Café ✓\n")

            missing = self.run_script("9.9.9", str(path))
            self.assertEqual(missing.returncode, 1)
            self.assertEqual(missing.stdout, "")
            self.assertEqual(missing.stderr, "changelog-notes: CHANGELOG.md has no section headed '## 9.9.9 - YYYY-MM-DD'\n")

            absent = self.run_script("0.1.0", str(Path(tmp) / "nothing.md"))
            self.assertEqual(absent.returncode, 1)
            self.assertEqual(len(absent.stderr.splitlines()), 1)

    def test_wrong_arguments_exit_with_usage(self):
        done = self.run_script()
        self.assertEqual(done.returncode, 2)
        self.assertIn("usage:", done.stderr)

    def test_the_repository_changelog_can_be_read(self):
        done = self.run_script("0.0.0", str(SCRIPT.parent.parent / "CHANGELOG.md"))
        self.assertEqual(done.returncode, 1)
        self.assertIn("no section headed '## 0.0.0 - YYYY-MM-DD'", done.stderr)


if __name__ == "__main__":
    unittest.main()
