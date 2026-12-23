"""PDF helpers for build.cjs.

python pdftool.py links <pdf>                      -> JSON list: target page (1-based) of each internal link, in reading order
python pdftool.py merge <cover> <body> <out> <ver> <outline.json>
    -> cover + body, with bookmarks ([{level, title, page}], body page numbers) and document properties
"""
import json
import sys

import fitz  # PyMuPDF
from pypdf import PdfReader, PdfWriter


def links(pdf):
    doc = fitz.open(pdf)
    found = []
    for pno in range(doc.page_count):
        for l in doc[pno].get_links():
            if l.get("kind") in (fitz.LINK_GOTO, fitz.LINK_NAMED) and l.get("page", -1) >= 0:
                r = l["from"]
                found.append((pno, round(r.y0, 1), r.x0, l["page"] + 1))
    found.sort()
    print(json.dumps([f[3] for f in found]))


def merge(cover, body, out, version, outline_file):
    writer = PdfWriter()
    writer.append(PdfReader(cover), import_outline=False)
    writer.append(PdfReader(body), import_outline=False)
    with open(outline_file, encoding="utf-8") as f:
        outline = json.load(f)
    parent = None
    for e in outline:
        page = e["page"]  # body page number; the cover is page index 0
        item = writer.add_outline_item(e["title"], page, parent=parent if e["level"] == 2 else None)
        if e["level"] == 1:
            parent = item
    writer.add_metadata({
        "/Title": "SmartCampus RFID User Guide",
        "/Subject": "User guide for the SmartCampus RFID web dashboard and parent portal",
        "/Author": "SmartCampus RFID project",
        "/Keywords": "RFID, attendance, school, security, crowd control, user guide",
        "/Creator": "docs/userguide/build.cjs",
        "/Version": version,
    })
    writer.page_mode = "/UseOutlines"
    with open(out, "wb") as f:
        writer.write(f)
    print("Wrote %s: %d pages" % (out, len(writer.pages)))


if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "links":
        links(sys.argv[2])
    elif cmd == "merge":
        merge(*sys.argv[2:7])
    else:
        sys.exit("unknown command " + cmd)
