"""Pure Python 3.12 stdlib validator for Conventional Commits.

Accepts either a commit message file path (positional argv[1], e.g. from git's
commit-msg hook) or --message "...".
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

CONVENTIONAL_RE = re.compile(
    r"^(feat|fix|refactor|docs|style|test|perf|chore|security)(\([a-z0-9._/-]+\))?!?: .{3,}"
)


def extract_subject(raw_message: str) -> str:
    """Return the first non-empty, non-comment line from a commit message."""
    for line in raw_message.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        return stripped
    return ""


def validate_commit_message(raw_message: str) -> tuple[bool, str]:
    """Validate commit message subject against Conventional Commits format."""
    subject = extract_subject(raw_message)
    if not subject:
        return False, "Commit message is empty."
    if not CONVENTIONAL_RE.match(subject):
        return (
            False,
            "Invalid Conventional Commit subject. Expected: "
            "<type>(<scope>): <concise summary> (types: feat, fix, refactor, docs, "
            "style, test, perf, chore, security).",
        )
    return True, subject


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate Conventional Commit message.")
    parser.add_argument("message_file", nargs="?", help="Path to commit message file")
    parser.add_argument("-m", "--message", help="Commit message string to validate")
    args = parser.parse_args(argv)

    if args.message is not None:
        raw = args.message
    elif args.message_file:
        path = Path(args.message_file)
        if not path.is_file():
            print(f"Commit message file not found: {path}", file=sys.stderr)
            return 1
        raw = path.read_text(encoding="utf-8")
    else:
        parser.print_usage(sys.stderr)
        return 1

    ok, detail = validate_commit_message(raw)
    if not ok:
        print(detail, file=sys.stderr)
        return 1
    print(f"OK: valid Conventional Commit ({detail})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
