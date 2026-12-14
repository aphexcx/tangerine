#!/usr/bin/env python3
import datetime
import re
import sys
from pathlib import Path

HEADING = re.compile(r"^## (\S+) - (\d{4}-\d{2}-\d{2})\s*$")
FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})")


def headings(lines):
    fence = None
    for index, line in enumerate(lines):
        match = FENCE.match(line)
        if match:
            marker = match.group(1)
            if fence is None:
                fence = marker
            elif marker[0] == fence[0] and len(marker) >= len(fence):
                fence = None
        elif fence is None and line.startswith("## "):
            yield index, line


def is_dated(line):
    match = HEADING.match(line)
    if not match:
        return False
    try:
        datetime.date.fromisoformat(match.group(2))
    except ValueError:
        return False
    return True


def release_notes(text, version, name="CHANGELOG.md"):
    wanted = f"## {version} - YYYY-MM-DD"
    lines = text.replace("\r\n", "\n").split("\n")
    found = list(headings(lines))
    named = [(index, line) for index, line in found if line[3:].split(None, 1)[:1] == [version]]
    if not named:
        raise ValueError(f"{name} has no section headed '{wanted}'")
    if len(named) > 1:
        raise ValueError(f"{name} has {len(named)} sections for {version}; keep one")
    index, heading = named[0]
    if not is_dated(heading):
        raise ValueError(f"{name} heading '{heading.strip()}' must read '{wanted}', with a real date")
    following = [other for other, _ in found if other > index]
    body = lines[index + 1 : following[0] if following else len(lines)]
    notes = "\n".join(body).strip()
    if not notes:
        raise ValueError(f"{name} section for {version} is empty")
    return notes + "\n"


def main(argv):
    if len(argv) not in (2, 3):
        print("usage: changelog-notes.py VERSION [CHANGELOG.md]", file=sys.stderr)
        return 2
    path = Path(argv[2] if len(argv) == 3 else "CHANGELOG.md")
    try:
        notes = release_notes(path.read_text(encoding="utf-8"), argv[1], path.name)
    except (OSError, UnicodeDecodeError, ValueError) as error:
        print(f"changelog-notes: {error}", file=sys.stderr)
        return 1
    sys.stdout.buffer.write(notes.encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
