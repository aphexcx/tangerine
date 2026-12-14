import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SWITCH = re.compile(
    r"^ +runs-on: \$\{\{ fromJSON\(github\.event\.repository\.private == true && (?:inputs\.hosted != true && )?"
    r"'\[\"self-hosted\", \"ring0\", \"(?:default|large)\"\]' \|\| '\"ubuntu-24\.04\"'\) \}\}$"
)


def check_text(path, text):
    problems = []
    for line_number, line in enumerate(text.splitlines(), 1):
        if "pull_request_target" in line:
            problem = "pull_request_target runs fork pull requests with repository secrets"
        elif ("aws-" in line or re.match(r"^\s*runs-on\s*:", line)) and not SWITCH.match(line):
            problem = "pick the runner with the repository visibility switch"
        else:
            continue
        problems.append(f"{path}:{line_number}: {problem}: {line.strip()}")
    return problems


def main(root=ROOT):
    problems = []
    for path in sorted((root / ".github" / "workflows").glob("*.y*ml")):
        problems.extend(check_text(path.relative_to(root).as_posix(), path.read_text(encoding="utf-8")))
    if problems:
        print("\n".join(problems))
        print("A public repository must never run a job on a self-hosted or aws- runner.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
