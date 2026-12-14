import subprocess
import sys
from pathlib import Path


VENDORED_DIRECTORIES = {"vendor", "vendored", "third_party", "third-party", "node_modules"}
LOCKFILES = {"pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"}

paths = subprocess.check_output(["git", "ls-files", "-z"]).split(b"\0")
found = False
for raw_path in paths:
    if not raw_path:
        continue
    path = Path(raw_path.decode("utf-8", errors="surrogateescape"))
    if VENDORED_DIRECTORIES.intersection(path.parts) or path.name in LOCKFILES or path.suffix == ".lock":
        continue
    if not path.is_file() or path.is_symlink():
        continue
    content = path.read_bytes()
    if b"\0" in content:
        continue
    try:
        text = content.decode("utf-8")
    except UnicodeDecodeError:
        continue
    for line_number, line in enumerate(text.splitlines(), 1):
        if "\u2014" in line:
            print(f"{path}:{line_number}: {line}")
            found = True

if found:
    print("Remove U+2014 from tracked text files.", file=sys.stderr)
    sys.exit(1)
