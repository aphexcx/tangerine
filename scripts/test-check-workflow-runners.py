import contextlib
import importlib.util
import io
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("check_workflow_runners", Path(__file__).with_name("check-workflow-runners.py"))
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)

HOSTED_SWITCH = """    runs-on: ${{ fromJSON(github.event.repository.private == true && inputs.hosted != true && '["self-hosted", "ring0", "default"]' || '"ubuntu-24.04"') }}\n"""
SWITCH = """    runs-on: ${{ fromJSON(github.event.repository.private == true && '["self-hosted", "ring0", "default"]' || '"ubuntu-24.04"') }}\n"""
LARGE_HOSTED_SWITCH = """    runs-on: ${{ fromJSON(github.event.repository.private == true && inputs.hosted != true && '["self-hosted", "ring0", "large"]' || '"ubuntu-24.04"') }}\n"""


def problems_for(text):
    return checker.check_text("w.yml", text)


def run_main(files):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        workflows = root / ".github" / "workflows"
        workflows.mkdir(parents=True)
        for name, text in files.items():
            (workflows / name).write_text(text, encoding="utf-8")
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = checker.main(root)
        return code, stdout.getvalue(), stderr.getvalue()


class RunnerSwitchTest(unittest.TestCase):
    def test_both_visibility_switches_pass(self):
        self.assertEqual(problems_for(HOSTED_SWITCH), [])
        self.assertEqual(problems_for(SWITCH), [])
        self.assertEqual(problems_for(LARGE_HOSTED_SWITCH), [])

    def test_a_runner_without_the_switch_fails(self):
        for line in (
            "    runs-on: ubuntu-24.04\n",
            "    runs-on: [self-hosted, ring0, default]\n",
            "    runs-on: [self-hosted, ring0, small]\n",
            "    runs-on: aws-linux-4cpu-8gb\n",
            "    runs-on:\n      - self-hosted\n",
            "    runs-on: ${{ matrix.runner }}\n",
            "    runs-on: ${{ github.event.repository.private == true && 'aws-linux-4cpu-8gb' || 'ubuntu-24.04' }}\n",
            "    runs-on: ${{ fromJSON(github.event.repository.private == true && '[\"self-hosted\", \"ring0\", \"default\"]' || '[\"self-hosted\", \"ring0\", \"default\"]') }}\n",
            "    runs-on: ${{ fromJSON(github.event.repository.private != true && '[\"self-hosted\", \"ring0\", \"default\"]' || '\"ubuntu-24.04\"') }}\n",
            "    runs-on: ${{ fromJSON(github.event.repository.private == true && '[\"self-hosted\", \"ring0\", \"xlarge\"]' || '\"ubuntu-24.04\"') }}\n",
            "    runs-on: ${{ fromJSON(github.event.repository.private == true && '[\"self-hosted\", \"ring0\", \"default\"]' || '\"ubuntu-latest\"') }}\n",
        ):
            with self.subTest(line=line):
                failing = problems_for(line)
                self.assertEqual(len(failing), 1)
                self.assertIn("w.yml:1: pick the runner with the repository visibility switch", failing[0])

    def test_an_aws_runner_anywhere_fails(self):
        failing = problems_for("    env:\n      RUNNER: aws-linux-2cpu-4gb\n")
        self.assertEqual(len(failing), 1)
        self.assertIn("w.yml:2:", failing[0])

    def test_pull_request_target_fails(self):
        failing = problems_for("on:\n  pull_request_target:\n")
        self.assertEqual(len(failing), 1)
        self.assertIn("pull_request_target runs fork pull requests with repository secrets", failing[0])

    def test_main_reports_every_problem_and_exits_nonzero(self):
        code, stdout, stderr = run_main({"a.yml": SWITCH, "b.yml": "    runs-on: ubuntu-24.04\n"})
        self.assertEqual(code, 1)
        self.assertIn(".github/workflows/b.yml:1:", stdout)
        self.assertNotIn("a.yml", stdout)
        self.assertIn("never run a job on a self-hosted or aws- runner", stderr)

    def test_main_passes_clean_workflows(self):
        self.assertEqual(run_main({"a.yml": SWITCH, "b.yaml": HOSTED_SWITCH}), (0, "", ""))

    def test_the_repository_workflows_pass(self):
        self.assertEqual(checker.main(), 0)


if __name__ == "__main__":
    unittest.main()
