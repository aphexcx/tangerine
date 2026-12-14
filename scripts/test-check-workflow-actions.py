import contextlib
import importlib.util
import io
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("check_workflow_actions", Path(__file__).with_name("check-workflow-actions.py"))
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)

CHECKOUT = "3d3c42e5aac5ba805825da76410c181273ba90b1"
SETUP_NODE = "949feb2413d6458794dcd2491c4babbbce0c15c1"
TABLE = (
    ("actions/checkout", "v7.0.1", CHECKOUT),
    ("actions/setup-node", "v7.1.0", SETUP_NODE),
)


def problems_for(text, table=TABLE):
    return checker.check_text("w.yml", text, table)[0]


def run_main(files, table=TABLE):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        workflows = root / ".github" / "workflows"
        workflows.mkdir(parents=True)
        for name, text in files.items():
            (workflows / name).write_text(text, encoding="utf-8")
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = checker.main(root, table)
        return code, stdout.getvalue(), stderr.getvalue()


class PinnedActionsTest(unittest.TestCase):
    def test_a_tag_fails_and_the_commit_id_passes(self):
        failing = problems_for("      - uses: actions/checkout@v7\n")
        self.assertEqual(len(failing), 1)
        self.assertIn("w.yml:1", failing[0])
        self.assertIn("actions/checkout is pinned to 'v7', not a 40-character lowercase commit id", failing[0])
        self.assertEqual(problems_for(f"      - uses: actions/checkout@{CHECKOUT}\n"), [])

    def test_anything_but_a_full_lowercase_commit_id_fails(self):
        for ref in ("main", "v7.0.1", CHECKOUT[:7], CHECKOUT[:39], CHECKOUT + "0", CHECKOUT.upper(), "z" * 40, ""):
            with self.subTest(ref=ref):
                self.assertEqual(len(problems_for(f"  - uses: actions/checkout@{ref}\n")), 1)

    def test_an_action_with_no_version_or_a_docker_image_fails(self):
        for value in ("actions/checkout", "docker://alpine:3.20", f"docker://alpine@sha256:{'a' * 64}", "${{ matrix.action }}", ""):
            with self.subTest(value=value):
                self.assertEqual(len(problems_for(f"  - uses: {value}\n")), 1)

    def test_local_workflows_and_actions_are_exempt(self):
        self.assertEqual(problems_for("    uses: ./.github/workflows/verify-shard.yml\n    with:\n      shard: 1\n"), [])
        self.assertEqual(problems_for("      - uses: ./.github/actions/setup\n"), [])

    def test_a_commit_id_must_be_in_the_table_for_that_action(self):
        unknown = problems_for(f"  - uses: actions/checkout@{'0' * 40}\n")
        self.assertEqual(len(unknown), 1)
        self.assertIn("is not in PINNED_ACTIONS in scripts/check-workflow-actions.py", unknown[0])
        swapped = problems_for(f"  - uses: actions/checkout@{SETUP_NODE}\n")
        self.assertEqual(len(swapped), 1)
        self.assertIn("is not in PINNED_ACTIONS", swapped[0])

    def test_quotes_comments_and_subpaths_are_read(self):
        table = TABLE + (("actions/cache", "v4.2.0", "0" * 40),)
        self.assertEqual(problems_for(f"  - uses: 'actions/checkout@{CHECKOUT}'\n"), [])
        self.assertEqual(problems_for(f"  - uses: \"actions/checkout@{CHECKOUT}\"   # v7.0.1\n"), [])
        self.assertEqual(problems_for(f"    uses: actions/cache/save@{'0' * 40}\n", table), [])
        self.assertEqual(len(problems_for("    uses: 'actions/cache/save@v4'\n", table)), 1)
        self.assertEqual(len(problems_for("    uses: actions/checkout@v7 # pinned\n")), 1)

    def test_uses_it_cannot_read_fails_instead_of_passing(self):
        self.assertEqual(len(problems_for("  - { uses: actions/checkout@v7 }\n")), 1)
        self.assertEqual(len(problems_for("  - name: x\n    with: {a: b, uses: actions/checkout@v7}\n")), 1)

    def test_other_keys_and_script_text_are_not_uses(self):
        self.assertEqual(problems_for("      - run: echo uses: actions/checkout@v7\n      - name: reuses\n        with:\n          focuses: x\n"), [])

    def test_the_table_is_checked_too(self):
        self.assertTrue(checker.check_table((("actions/checkout", "v7", "abc"),)))
        self.assertTrue(checker.check_table((("actions/checkout", "v7", "A" * 40),)))
        self.assertTrue(checker.check_table(TABLE + (TABLE[0],)))
        self.assertEqual(checker.check_table(TABLE), [])
        self.assertEqual(checker.check_table(checker.PINNED_ACTIONS), [])

    def test_main_reports_every_file_and_a_row_nothing_uses(self):
        good = f"jobs:\n  a:\n    steps:\n      - uses: actions/checkout@{CHECKOUT}\n      - uses: actions/setup-node@{SETUP_NODE}\n"
        code, stdout, stderr = run_main({"a.yml": good, "b.yml": "jobs:\n  b:\n    uses: ./.github/workflows/a.yml\n"})
        self.assertEqual((code, stderr), (0, ""))
        self.assertIn("2 workflow files", stdout)

        code, _, stderr = run_main({"a.yml": good, "b.yml": "jobs:\n  b:\n    steps:\n      - uses: actions/checkout@v7\n"})
        self.assertEqual(code, 1)
        self.assertIn(".github/workflows/b.yml:4", stderr)
        self.assertNotIn("a.yml", stderr)
        self.assertNotIn("no workflow uses it", stderr)

        code, _, stderr = run_main({"a.yml": f"      - uses: actions/checkout@{CHECKOUT}\n"})
        self.assertEqual(code, 1)
        self.assertIn(f"actions/setup-node v7.1.0 ({SETUP_NODE}) is in PINNED_ACTIONS but no workflow uses it", stderr)

    def test_the_repository_workflows_pass(self):
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = checker.main()
        self.assertEqual((code, stderr.getvalue()), (0, ""))


if __name__ == "__main__":
    unittest.main()
