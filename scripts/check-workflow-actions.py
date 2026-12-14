#!/usr/bin/env python3
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORKFLOW_GLOBS = (".github/workflows/*.yml", ".github/workflows/*.yaml", ".github/actions/**/*.yml", ".github/actions/**/*.yaml")
SCRIPT = "scripts/check-workflow-actions.py"

PINNED_ACTIONS = (
    ("actions/checkout", "v7.0.1", "3d3c42e5aac5ba805825da76410c181273ba90b1"),
    ("actions/download-artifact", "v4.3.0", "d3f86a106a0bac45b974a628896c90dbdf5c8093"),
    ("actions/setup-node", "v7.1.0", "949feb2413d6458794dcd2491c4babbbce0c15c1"),
    ("actions/upload-artifact", "v4.6.2", "ea165f8d65b6e75b540449e92b4886f43607fa02"),
    ("pnpm/action-setup", "v6.1.1", "73e46992e05b19abd31f2f3c20e0e7370d762115"),
)

COMMIT_ID = re.compile(r"[0-9a-f]{40}")
USES_LINE = re.compile(r"^\s*(?:-\s+)*[\"']?uses[\"']?\s*:(.*)$")
USES_IN_FLOW = re.compile(r"[{,]\s*[\"']?uses[\"']?\s*:")
OUTSIDE_ACTION = re.compile(r"^([\w.-]+/[\w.-]+)(?:/[^@\s]*)?@(.+)$")


def uses_value(raw):
    value = re.sub(r"\s+#.*$", "", raw).strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        value = value[1:-1]
    return value


def check_text(path, text, pinned=PINNED_ACTIONS):
    known = {(action, commit) for action, _, commit in pinned}
    problems = []
    used = set()
    for line_number, line in enumerate(text.splitlines(), 1):
        where = f"{path}:{line_number}"
        match = USES_LINE.match(line)
        if not match:
            if USES_IN_FLOW.search(line):
                problems.append(f"{where}: write uses on its own line as 'uses: owner/repo@<commit id>' so it can be checked: {line.strip()}")
            continue
        value = uses_value(match.group(1))
        if value.startswith("./"):
            continue
        outside = OUTSIDE_ACTION.match(value)
        if not outside:
            problems.append(f"{where}: pin '{value}' to owner/repo@<40-character commit id>: {line.strip()}")
            continue
        action, ref = outside.groups()
        if not COMMIT_ID.fullmatch(ref):
            problems.append(f"{where}: {action} is pinned to '{ref}', not a 40-character lowercase commit id")
        elif (action, ref) not in known:
            problems.append(f"{where}: {action}@{ref} is not in PINNED_ACTIONS in {SCRIPT}; add the action, its version and this commit id there")
        else:
            used.add((action, ref))
    return problems, used


def workflow_files(root):
    seen = set()
    for pattern in WORKFLOW_GLOBS:
        seen.update(path for path in root.glob(pattern) if path.is_file())
    return sorted(seen)


def check_table(pinned):
    problems = []
    seen = set()
    for action, version, commit in pinned:
        if not COMMIT_ID.fullmatch(commit):
            problems.append(f"{SCRIPT}: {action} {version} has '{commit}', which is not a 40-character lowercase commit id")
        if (action, commit) in seen:
            problems.append(f"{SCRIPT}: {action}@{commit} is listed twice")
        seen.add((action, commit))
    return problems


def main(root=ROOT, pinned=PINNED_ACTIONS):
    problems = check_table(pinned)
    used = set()
    files = workflow_files(root)
    for path in files:
        found, uses = check_text(path.relative_to(root).as_posix(), path.read_text(encoding="utf-8"), pinned)
        problems.extend(found)
        used.update(uses)
    if not problems:
        for action, version, commit in pinned:
            if (action, commit) not in used:
                problems.append(f"{SCRIPT}: {action} {version} ({commit}) is in PINNED_ACTIONS but no workflow uses it; remove the row")
    if problems:
        print("\n".join(problems), file=sys.stderr)
        print("Every outside action must be pinned to a full commit id listed in PINNED_ACTIONS with its version.", file=sys.stderr)
        return 1
    print(f"{len(files)} workflow files; every outside action is pinned to a listed commit id.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
