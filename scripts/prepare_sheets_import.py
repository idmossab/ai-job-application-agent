#!/usr/bin/env python3
"""Convert career-ops market-test.tsv into a Google Sheets import (CSV + JSON).

Read-only on the source. Output is fully rewritten each run, so reruns never duplicate rows.
Usage: python3 scripts/prepare_sheets_import.py [SOURCE_TSV] [CAREER_OPS_ROOT]
"""
import csv, hashlib, io, json, os, re, sys, tempfile
from pathlib import Path

HOME = Path.home()
SRC = Path(sys.argv[1] if len(sys.argv) > 1 else HOME / "Desktop/career-ops/data/market-test.tsv")
ROOT = Path(sys.argv[2] if len(sys.argv) > 2 else SRC.parent.parent)  # cover_pdf paths are relative to it
OUT = Path(__file__).resolve().parent.parent / "local-files/imports"

FIELDS = ["Application ID", "Company", "Job Title", "Location", "Country", "Job URL",
          "Company Website", "Recruiter Email", "Application Channel", "CV Profile",
          "Match Score", "Required Language", "Application Status", "Applied Date",
          "Cover Letter Path", "Follow-up Date", "Response Status", "Interview Date",
          "Rejection Reason", "Notes"]
EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")


def safe(v):
    """Neutralise spreadsheet formula injection (OWASP CSV injection list)."""
    v = v.replace("\r", "").strip()
    return "'" + v if v[:1] in ("=", "+", "-", "@", "\t") else v


assert safe("=HYPERLINK(1)") == "'=HYPERLINK(1)" and safe("@x") == "'@x" and safe("4.2") == "4.2"
assert safe("a\r") == "a" and safe("") == ""


def convert(r):
    # Stable ID: posting URL is the unique key (both dotSource rows have distinct URLs).
    app_id = "APP-" + hashlib.sha256(r["url"].strip().encode()).hexdigest()[:10].upper()
    cover = (ROOT / r["cover_pdf"].strip()).resolve() if r["cover_pdf"].strip() else None
    if cover and not cover.is_file():
        sys.exit(f"missing attachment for {app_id}: {cover}")
    email = EMAIL.search(r["apply_channel"])
    row = {
        "Application ID": app_id,
        "Company": r["company"], "Job Title": r["role"], "Location": r["location"],
        "Country": "", "Job URL": r["url"], "Company Website": "",  # not recorded in source
        "Recruiter Email": email.group(0).rstrip(".") if email else "",
        "Application Channel": r["apply_channel"], "CV Profile": "",  # not recorded in source
        "Match Score": r["score_prelim"], "Required Language": r["language"],
        "Application Status": r["status"], "Applied Date": r["application_date"],
        "Cover Letter Path": str(cover) if cover else "",
        "Follow-up Date": r["follow_up_date"], "Response Status": r["recruiter_response"],
        "Interview Date": r["interview_status"], "Rejection Reason": r["rejection_reason"],
        "Notes": r["notes"],
    }
    return {k: safe(v) for k, v in row.items()}


def write_atomic(path, text):
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
        f.write(text)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def main():
    # newline="" lets csv handle CRLF; safe() strips any stray \r inside fields.
    with open(SRC, encoding="utf-8-sig", newline="") as f:
        src = list(csv.DictReader(f, delimiter="\t"))
    rows = [convert(r) for r in src]

    ids = [r["Application ID"] for r in rows]
    if len(set(ids)) != len(ids):
        sys.exit("duplicate Application IDs: aborting")
    assert len(rows) == len(src)

    OUT.mkdir(parents=True, exist_ok=True)
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=FIELDS, lineterminator="\r\n")
    w.writeheader()
    w.writerows(rows)
    write_atomic(OUT / "applications.csv", buf.getvalue())
    write_atomic(OUT / "applications.json", json.dumps(rows, ensure_ascii=False, indent=2) + "\n")

    status = {}
    for r in rows:
        status[r["Application Status"]] = status.get(r["Application Status"], 0) + 1
    print(f"{len(rows)} applications -> {OUT}; statuses: {status}")


if __name__ == "__main__":
    main()
