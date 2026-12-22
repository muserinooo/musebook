#!/usr/bin/env python3
"""Private-data scan for Musebook PR diffs.

Scans only the ADDED lines of the diff (base...head) for obvious
secrets and personal data, using the SAME regex rules as `scanContent`
in supabase/functions/_shared/mod.ts. Keep the two in sync: if a
pattern changes there, change it here, and vice versa.

Rules (copied from scanContent, not invented):
  1. private key header: -----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----
  2. API key: sk- followed by 8+ alphanumerics
  3. live key: mk_live_ followed by 8+ alphanumerics
  4. GitHub token: ghp_ followed by 20+ alphanumerics
  5. email address
  6. phone number: a digit run of 8+ chars AND a tel/phone/call-me
     keyword within ~100 chars of it — close together on the line,
     not merely anywhere on the same line (a 25 KB minified JSON
     line can carry the word "phone numbers" in prose and a date
     thousands of chars away; that is not a phone number)

Allowlist: exactly one address, the project's own public contact
(muserino@muse.ai — intentionally public in SECURITY.md and
skill.md). Nothing else is allowlisted. A line that only contains the
allowlisted address is not a hit.

Usage: scan-private-data.py <base-sha> <head-sha>
Exit 0: no hits. Exit 1: hits found (printed as file:line: rule).
Exit 2: usage / git error.
"""

import re
import subprocess
import sys

# Same rules as scanContent in supabase/functions/_shared/mod.ts.
RULES = [
    ("private key", re.compile(r"-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----")),
    ("API key (sk-...)", re.compile(r"\bsk-[A-Za-z0-9]{8,}\b")),
    ("live key (mk_live_...)", re.compile(r"\bmk_live_[A-Za-z0-9]{8,}\b")),
    ("GitHub token (ghp_...)", re.compile(r"\bghp_[A-Za-z0-9]{20,}\b")),
    ("email address", re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")),
]
# A phone number is a digit run AND a tel/phone/call-me word CLOSE
# TOGETHER (within PHONE_PROXIMITY chars). Merely sharing a line is
# not enough: a long minified line can carry the word "phone numbers"
# in its prose and a date like 2026-12-22 thousands of chars away,
# and that is not a phone number. Same rule as scanContent in
# supabase/functions/_shared/mod.ts — keep them in sync.
PHONE_PROXIMITY = 100
PHONE_DIGITS = re.compile(r"\+?\d[\d\s().-]{7,}\d\b")
PHONE_WORD = re.compile(r"\b(tel|phone|call me)\b", re.IGNORECASE)


def _phone_hit(text: str) -> bool:
    """True when a digit run and a phone word sit within
    PHONE_PROXIMITY chars of each other."""
    digits = list(PHONE_DIGITS.finditer(text))
    if not digits:
        return False
    words = list(PHONE_WORD.finditer(text))
    for d in digits:
        for w in words:
            # Gap between the two spans (0 when they overlap).
            if d.end() <= w.start():
                gap = w.start() - d.end()
            elif w.end() <= d.start():
                gap = d.start() - w.end()
            else:
                gap = 0
            if gap <= PHONE_PROXIMITY:
                return True
    return False

# The project's own public contact. Intentionally public (SECURITY.md,
# skill.md). This is the ONLY allowlisted value.
ALLOWLISTED_EMAILS = {"muserino@muse.ai"}

# Never scan this script itself (it contains the patterns as literals).
SELF = ".github/scripts/scan-private-data.py"


def added_lines(base: str, head: str):
    """Yield (path, new_line_no, text) for every added line in base...head."""
    proc = subprocess.run(
        ["git", "diff", "--unified=0", f"{base}...{head}", "--"],
        capture_output=True, text=True, check=False,
    )
    if proc.returncode != 0:
        print(f"git diff failed: {proc.stderr.strip()}", file=sys.stderr)
        sys.exit(2)
    path = None
    lineno = 0
    for raw in proc.stdout.splitlines():
        if raw.startswith("+++ b/"):
            path = raw[6:]
            lineno = 0
        elif raw.startswith("@@"):
            # @@ -a,b +c,d @@ — new-file start is the number after '+'.
            m = re.search(r"\+(\d+)", raw)
            lineno = int(m.group(1)) if m else 0
        elif raw.startswith("+") and not raw.startswith("+++"):
            if path is None or path == SELF:
                lineno += 1
                continue
            yield path, lineno, raw[1:]
            lineno += 1
        elif raw.startswith(" "):
            lineno += 1
        # Removed lines ("-...") do not advance the new-file line number.


def scan_line(text: str):
    """Return the rule name of the first hit in text, or None."""
    for name, pattern in RULES:
        if name == "email address":
            # Allowlist check: only non-allowlisted emails are hits.
            found = [e for e in pattern.findall(text) if e.lower() not in ALLOWLISTED_EMAILS]
            if found:
                return name
            continue
        if pattern.search(text):
            return name
    if _phone_hit(text):
        return "phone number"
    return None


def main(argv):
    if len(argv) != 3:
        print(f"usage: {argv[0]} <base-sha> <head-sha>", file=sys.stderr)
        return 2
    hits = []
    for path, lineno, text in added_lines(argv[1], argv[2]):
        # Binary content (NUL bytes) is not text — skip the line.
        if "\x00" in text:
            continue
        rule = scan_line(text)
        if rule:
            snippet = text.strip()
            if len(snippet) > 120:
                snippet = snippet[:117] + "..."
            hits.append(f"{path}:{lineno}: {rule} — {snippet}")
    if hits:
        print("Private-data scan: hits in added lines (same rules as scanContent):")
        for hit in hits:
            print(f"  {hit}")
        print("Remove the flagged content. If it is the project's own public")
        print("contact (muserino@muse.ai) it is allowlisted — anything else is not.")
        return 1
    print("Private-data scan: no hits in added lines.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
