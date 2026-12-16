#!/usr/bin/env python3
"""Candidate profiles: one cvs/<id>.pdf <-> one profiles/<id>.json, plus shared profiles/personal.json.

  check          hash every CV; report ok / new / changed / orphan (exit 1 if action needed)
  approve <id>   mark a reviewed profile approved (only if it matches the current CV)
  merge <id>     print personal + CV profile as one JSON (refuses stale profiles)
  --self-test    run the built-in checks in a temp dir

The script never writes candidate facts. On a changed CV it only flags meta.status;
regenerate into profiles/<id>.draft.json, review, then replace the profile by hand.
"""
import hashlib, json, os, sys, tempfile
from pathlib import Path

BASE = Path(os.environ.get("PROFILES_BASE", Path(__file__).resolve().parent.parent / "local-files"))
STALE = "needs_regeneration"


def sha256(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()


def load(p):
    return json.loads(p.read_text(encoding="utf-8"))


def save_meta(p, doc):
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.chmod(tmp, 0o600)
    tmp.replace(p)


def check(base=BASE):
    results = {}
    cvs = {p.stem: p for p in sorted((base / "cvs").glob("*.pdf"))}
    for pid, cv in cvs.items():
        prof = base / "profiles" / f"{pid}.json"
        h = sha256(cv)
        if not prof.exists():
            results[pid] = "new: generate profiles/%s.json" % pid
            continue
        doc = load(prof)
        meta = doc["meta"]
        if meta.get("cv_sha256") == h:
            results[pid] = "ok (%s)" % meta.get("status")
        else:
            if meta.get("status") != STALE:  # flag once; facts are left untouched
                meta.update(previous_status=meta.get("status"), status=STALE, new_cv_sha256=h)
                save_meta(prof, doc)
            results[pid] = "changed: regenerate and review (facts kept, status=%s)" % STALE
    for prof in sorted((base / "profiles").glob("*.json")):
        if prof.stem != "personal" and not prof.stem.endswith(".draft") and prof.stem not in cvs:
            results[prof.stem] = "orphan: no cvs/%s.pdf" % prof.stem
    return results


def approve(pid, base=BASE):
    prof = base / "profiles" / f"{pid}.json"
    doc = load(prof)
    if doc["meta"].get("cv_sha256") != sha256(base / "cvs" / f"{pid}.pdf"):
        sys.exit(f"{pid}: profile does not match the current CV; regenerate first")
    doc["meta"]["status"] = "approved"
    for k in ("previous_status", "new_cv_sha256"):
        doc["meta"].pop(k, None)
    save_meta(prof, doc)


def merge(pid, base=BASE):
    personal = load(base / "profiles" / "personal.json")
    prof = load(base / "profiles" / f"{pid}.json")
    meta = prof.pop("meta")
    if meta.get("status") == STALE or meta.get("cv_sha256") != sha256(base / "cvs" / f"{pid}.pdf"):
        raise SystemExit(f"{pid}: CV changed since profile was generated; run check and regenerate")
    # Nested, not flattened: a CV profile can never override a shared personal fact.
    return {"meta": {**meta, "personal_status": personal["meta"].get("status")},
            "candidate": {k: v for k, v in personal.items() if k != "meta"}, "profile": prof}


def self_test():
    with tempfile.TemporaryDirectory() as d:
        b = Path(d)
        (b / "cvs").mkdir(); (b / "profiles").mkdir()
        cv = b / "cvs/x.pdf"; cv.write_bytes(b"v1")
        (b / "profiles/personal.json").write_text('{"meta":{"status":"approved"},"name":"Test"}')
        assert check(b) == {"x": "new: generate profiles/x.json"}
        facts = {"meta": {"cv_sha256": sha256(cv), "status": "pending_review"}, "skills": ["a"]}
        (b / "profiles/x.json").write_text(json.dumps(facts))
        assert check(b)["x"] == "ok (pending_review)"
        approve("x", b)
        assert merge("x", b)["candidate"]["name"] == "Test" and merge("x", b)["meta"]["status"] == "approved"
        cv.write_bytes(b"v2")
        assert check(b)["x"].startswith("changed") and check(b)["x"].startswith("changed")
        doc = load(b / "profiles/x.json")
        assert doc["skills"] == ["a"] and doc["meta"]["previous_status"] == "approved"  # facts kept
        for fn in (lambda: merge("x", b), lambda: approve("x", b)):
            try: fn(); raise AssertionError("stale profile accepted")
            except SystemExit: pass
        (b / "profiles/y.json").write_text("{}")
        assert check(b)["y"].startswith("orphan")
    print("self-test ok")


if __name__ == "__main__":
    cmd = sys.argv[1:] or ["check"]
    if cmd[0] == "--self-test":
        self_test()
    elif cmd[0] == "check":
        res = check()
        for pid, r in res.items():
            print(f"{pid}: {r}")
        sys.exit(0 if all(r.startswith("ok") for r in res.values()) else 1)
    elif cmd[0] in ("approve", "merge") and len(cmd) == 2:
        approve(cmd[1]) if cmd[0] == "approve" else print(json.dumps(merge(cmd[1]), ensure_ascii=False, indent=2))
    else:
        sys.exit(__doc__)
