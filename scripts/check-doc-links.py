#!/usr/bin/env python3
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent.parent
LINK = re.compile(r"\[[^\]]*\]\(\s*(?:<([^>]+)>|((?:[^\s()]|\([^()]*\))+))(?:\s+[^)]*)?\)|^\s*\[[^\]]+\]:\s*<?([^\s>]+)>?|\b(?:href|src)=[\"']([^\"']+)", re.M)
HEADING = re.compile(r"^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$")
EXPLICIT = re.compile(r"\b(?:id|name)=[\"']([^\"']+)[\"']")


def visible_lines(text):
    fence = None
    comment = False
    for line in text.splitlines():
        if comment:
            if "-->" not in line:
                yield ""
                continue
            line = line.split("-->", 1)[1]
            comment = False
        while "<!--" in line:
            before, after = line.split("<!--", 1)
            if "-->" not in after:
                line = before
                comment = True
                break
            line = before + after.split("-->", 1)[1]
        match = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
        if match:
            marker = match.group(1)
            if fence is None:
                fence = marker
            elif marker[0] == fence[0] and len(marker) >= len(fence):
                fence = None
            yield ""
        elif fence or line.startswith("    ") or line.startswith("\t"):
            yield ""
        else:
            yield line


def anchors(path):
    seen = Counter()
    result = set()
    previous = ""
    for line in visible_lines(path.read_text(encoding="utf-8")):
        result.update(EXPLICIT.findall(line))
        match = HEADING.match(line)
        if match:
            title = match.group(1)
        elif previous and re.match(r"^ {0,3}(?:=+|-+)\s*$", line):
            title = previous.strip()
        else:
            previous = line
            continue
        previous = ""
        heading = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", title)
        heading = re.sub(r"<[^>]+>", "", heading).lower()
        heading = re.sub(r"[^\w\- ]", "", heading).replace(" ", "-")
        suffix = seen[heading]
        seen[heading] += 1
        result.add(f"{heading}-{suffix}" if suffix else heading)
    return result


def main():
    files = subprocess.check_output(["git", "ls-files", "*.md"], cwd=ROOT, text=True).splitlines()
    errors = []
    cache = {}
    for name in files:
        source = ROOT / name
        if not source.is_file():
            continue
        for number, line in enumerate(visible_lines(source.read_text(encoding="utf-8")), 1):
            for match in LINK.finditer(re.sub(r"(`+).*?\1", "", line)):
                target = next(value for value in match.groups() if value is not None)
                url = urlsplit(target)
                if url.scheme or url.netloc or target.startswith("/"):
                    continue
                path = (source.parent / unquote(url.path)).resolve() if url.path else source
                if not path.exists():
                    errors.append(f"{name}:{number}: missing {target}")
                elif url.fragment and path.is_file() and path.suffix.lower() == ".md":
                    if path not in cache:
                        cache[path] = anchors(path)
                    if unquote(url.fragment) not in cache[path]:
                        errors.append(f"{name}:{number}: missing anchor {target}")
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    print(f"Checked relative links and anchors in {len(files)} Markdown files")
    return 0


if __name__ == "__main__":
    sys.exit(main())
