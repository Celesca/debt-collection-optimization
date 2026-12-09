#!/usr/bin/env python3
"""Verify BibTeX entries against Crossref DOI API, arXiv API, and live URLs.

Usage:
    python src/verify_bib.py docs/ref.bib [--tex docs/final_report.tex]
"""
from __future__ import annotations

import argparse
import json
import pathlib
import re
import sys
import urllib.error
import urllib.parse
import urllib.request


def parse_bib(bib_path: pathlib.Path) -> list[dict[str, str]]:
    text = bib_path.read_text(encoding="utf-8")
    entries: list[dict[str, str]] = []
    idx = 0
    n = len(text)
    while idx < n:
        at = text.find("@", idx)
        if at == -1:
            break
        m = re.match(r"@([A-Za-z]+)\s*\{\s*([^,\s]+)\s*,", text[at:])
        if not m:
            idx = at + 1
            continue
        etype = m.group(1).lower()
        key = m.group(2).strip()
        pos = at + m.end()
        depth = 1
        start_body = pos
        while pos < n and depth > 0:
            ch = text[pos]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
            pos += 1
        body = text[start_body : pos - 1] if depth == 0 else text[start_body:]
        idx = pos
        if etype in {"comment", "preamble", "string"}:
            continue

        fields: dict[str, str] = {"_type": etype, "_key": key}
        fpos = 0
        bn = len(body)
        while fpos < bn:
            fm = re.match(r"\s*([A-Za-z0-9_-]+)\s*=\s*", body[fpos:])
            if not fm:
                fpos += 1
                continue
            fname = fm.group(1).lower()
            fpos += fm.end()
            if fpos >= bn:
                break
            if body[fpos] == "{":
                d = 1
                vstart = fpos + 1
                fpos += 1
                while fpos < bn and d > 0:
                    if body[fpos] == "{":
                        d += 1
                    elif body[fpos] == "}":
                        d -= 1
                    fpos += 1
                val = body[vstart : fpos - 1]
            elif body[fpos] == '"':
                vstart = fpos + 1
                fpos += 1
                while fpos < bn and body[fpos] != '"':
                    fpos += 1
                val = body[vstart:fpos]
                fpos += 1
            else:
                vstart = fpos
                while fpos < bn and body[fpos] not in ",\n":
                    fpos += 1
                val = body[vstart:fpos].strip()
            fields[fname] = re.sub(r"\s+", " ", val.replace("{", "").replace("}", "")).strip()
            while fpos < bn and body[fpos] in " \t\r\n,":
                fpos += 1
        entries.append(fields)
    return entries


def check_doi(doi: str) -> tuple[bool, str]:
    headers = {"User-Agent": "CPE613-BibVerifier/1.0 (mailto:cpe613@kmutt.ac.th)"}
    url = f"https://api.crossref.org/works/{urllib.parse.quote(doi)}"
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=15) as resp:
            if resp.status == 200:
                data = json.loads(resp.read().decode("utf-8"))["message"]
                title = (data.get("title") or [""])[0]
                authors = data.get("author") or []
                first_author = authors[0].get("family", "") if authors else ""
                issued = (data.get("issued") or {}).get("date-parts") or [[""]]
                year = str(issued[0][0]) if issued and issued[0] else ""
                return True, f"Crossref OK ({first_author}, {year}) | {title[:60]}"
    except urllib.error.HTTPError as err:
        if err.code != 404:
            return False, f"Crossref error: HTTP {err.code}"
    except Exception as exc:
        return False, f"Crossref error: {exc}"

    # Fallback to DataCite API (e.g., Zenodo / figshare / dataset DOIs)
    dc_url = f"https://api.datacite.org/dois/{urllib.parse.quote(doi)}"
    try:
        with urllib.request.urlopen(urllib.request.Request(dc_url, headers=headers), timeout=15) as resp:
            if resp.status == 200:
                attrs = json.loads(resp.read().decode("utf-8"))["data"]["attributes"]
                title = ((attrs.get("titles") or [{}])[0]).get("title", "")
                creators = attrs.get("creators") or []
                first_author = creators[0].get("name", "") if creators else ""
                year = str(attrs.get("publicationYear", ""))
                return True, f"DataCite OK ({first_author[:22]}, {year}) | {title[:55]}"
    except Exception as exc:
        return False, f"Crossref/DataCite error: {exc}"
    return False, "DOI not found on Crossref or DataCite"


def check_url(url: str) -> tuple[bool, str]:
    headers = {"User-Agent": "Mozilla/5.0 (compatible; CPE613-BibVerifier/1.0)"}
    last_msg = "URL unreachable"
    for method in ("HEAD", "GET"):
        for _attempt in range(2):
            req = urllib.request.Request(url, headers=headers, method=method)
            try:
                with urllib.request.urlopen(req, timeout=15) as resp:
                    return True, f"HTTP {resp.status} ({method})"
            except urllib.error.HTTPError as err:
                last_msg = f"HTTP {err.code} ({method})"
                if err.code in (403, 405, 406, 502, 503):
                    continue
                break
            except Exception as exc:
                last_msg = f"URL error: {exc}"
                continue
    return False, last_msg


def check_tex_citations(tex_path: pathlib.Path, keys: set[str]) -> tuple[list[str], list[str]]:
    tex = tex_path.read_text(encoding="utf-8")
    cited: set[str] = set()
    for grp in re.findall(r"\\(?:cite[a-zA-Z]*|nocite)\{([^}]+)\}", tex):
        for k in grp.split(","):
            ks = k.strip()
            if ks and ks != "*":
                cited.add(ks)
    missing = sorted(cited - keys)
    uncited = sorted(keys - cited)
    return missing, uncited


def main() -> int:
    ap = argparse.ArgumentParser(description="Deterministic BibTeX DOI/URL verifier.")
    ap.add_argument("bib", type=pathlib.Path, help="Path to .bib file")
    ap.add_argument("--tex", type=pathlib.Path, default=None, help="Optional .tex file to cross-check \\cite{} keys")
    args = ap.parse_args()

    entries = parse_bib(args.bib)
    if not entries:
        print(f"[FAIL] No BibTeX entries parsed from {args.bib}")
        return 1

    print(f"Verifying {len(entries)} BibTeX entries in {args.bib}...\n")
    failures = 0
    warnings = 0
    for ent in entries:
        key = ent["_key"]
        doi = ent.get("doi", "").strip()
        url = ent.get("url", "").strip()
        if doi:
            ok, msg = check_doi(doi)
            tag = "PASS" if ok else "FAIL"
            if not ok:
                failures += 1
        elif url:
            ok, msg = check_url(url)
            # Note: Kaggle / some portals return HTTP 403 to automated bots despite live browser pages
            if ok:
                tag = "PASS"
            elif "HTTP 403" in msg:
                tag = "WARN"
                warnings += 1
            else:
                tag = "FAIL"
                failures += 1
        else:
            tag = "WARN"
            warnings += 1
            msg = "No DOI or URL present"
        print(f"  [{tag:4s}] {key:<22s} -> {msg}")

    if args.tex and args.tex.exists():
        keys = {e["_key"] for e in entries}
        missing, uncited = check_tex_citations(args.tex, keys)
        print(f"\nLaTeX cross-check against {args.tex}:")
        print(f"  Missing keys in .bib : {missing}")
        print(f"  Uncited keys in .bib : {uncited}")
        if missing:
            failures += len(missing)

    print(f"\nSummary: total={len(entries)}, warnings={warnings}, failures={failures}")
    return 1 if failures > 0 else 0


if __name__ == "__main__":
    sys.exit(main())
