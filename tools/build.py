#!/usr/bin/env python3
"""Assemble the reader from the cached guide content.

    python -I tools/build.py

Outputs
    dist/轨迹攻略.html      one self-contained file (images embedded) for any phone browser
    dist/www/               the same app with separate files, what the APK bundles
"""
import base64
import datetime
import hashlib
import json
import re
import shutil
import sys
from pathlib import Path

try:
    from pypinyin import pinyin, Style
except ImportError:
    sys.exit("pypinyin is required for the search initial table: python -m pip install pypinyin")

ROOT = Path(__file__).resolve().parent.parent
SRC, CACHE, DIST = ROOT / "src", ROOT / "cache", ROOT / "dist"
SINGLE_FILE = DIST / "轨迹攻略.html"
EXT = {"image/webp": ".webp", "image/jpeg": ".jpg", "image/png": ".png"}


def js_literal(obj):
    """JSON that is safe inside a <script> element."""
    text = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    return text.replace("<", "\\u003c").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")


def load_guides():
    """Guides listed in guides.json that have cached content, plus their image files."""
    registry = json.loads((ROOT / "guides.json").read_text(encoding="utf-8"))
    guides, files = [], {}
    for meta in registry:
        path = CACHE / "content" / (meta["id"] + ".json")
        if not path.exists():
            print(f"skip {meta['id']}: no cached content, run tools/fetch_guide.py first", file=sys.stderr)
            continue
        data = json.loads(path.read_text(encoding="utf-8"))
        author = data.get("author", "")
        if author == "请输入用户名":  # placeholder the site left in some pages' meta author
            author = ""
        def pick_thumb():
            """First chapter image big enough to be a game screenshot (>=20KB), else None."""
            for c in data["chapters"]:
                for key in re.findall(r'src="img://([^"]+)"', c["html"]):
                    info = data["images"].get(key.rsplit("/", 1)[-1])  # src keys carry the guide-id prefix, images are keyed by stem
                    if info and (CACHE / "img" / meta["id"] / info["file"]).stat().st_size >= 20 * 1024:
                        return key
            return None

        guides.append({
            "id": meta["id"],
            "game": meta["game"],
            "name": meta["name"],
            "color": meta.get("color", ""),  # card accent on the game picker, palette fallback in the app
            "source": meta["url"],
            "author": author,
            "fetched": data.get("fetched", ""),
            "related": meta.get("related", []),
            "chapters": [{"title": c["title"], "html": c["html"]} for c in data["chapters"]],
            "index": data["index"],
        })
        gallery_thumb = CACHE / "img" / "thumbs" / (meta["id"] + ".webp")
        if gallery_thumb.exists():
            key = "thumbs/" + meta["id"]
            files[key] = (gallery_thumb, "image/webp")
            guides[-1]["thumb"] = key
        else:
            thumb = pick_thumb()
            if thumb is not None:
                guides[-1]["thumb"] = thumb
        for stem, info in data["images"].items():
            files[meta["id"] + "/" + stem] = (CACHE / "img" / meta["id"] / info["file"], info["mime"])
    return guides, files


def load_notes():
    """Notes tables keyed by guide id. guides.json points a guide at its notes
    content with "notes": "<content id>"; see tools/fetch_notes.py.
    Also returns the notes' own illustrations (fish / card icons)."""
    registry = json.loads((ROOT / "guides.json").read_text(encoding="utf-8"))
    notes, files = {}, {}
    for meta in registry:
        nid = meta.get("notes")
        if not nid:
            continue
        path = CACHE / "content" / (nid + ".json")
        if not path.exists():
            print(f"skip notes {nid}: no cached content (see tools/fetch_notes.py)", file=sys.stderr)
            continue
        data = json.loads(path.read_text(encoding="utf-8"))
        notes[meta["id"]] = data
        for stem, info in (data.get("images") or {}).items():
            key = str(Path(info["file"]).with_suffix("")).replace("\\", "/")
            files[key] = (CACHE / "img" / info["file"], info["mime"])
    if not notes:
        print("no notes content, building without notes data", file=sys.stderr)
    return notes, files


def load_gifts():
    """Gift lists keyed by guide id (guides.json "gifts": "<content id>")."""
    registry = json.loads((ROOT / "guides.json").read_text(encoding="utf-8"))
    gifts = {}
    for meta in registry:
        mid = meta.get("gifts")
        if not mid:
            continue
        path = CACHE / "content" / (mid + ".json")
        if not path.exists():
            print(f"skip gifts {mid}: no cached content (see tools/fetch_notes.py)", file=sys.stderr)
            continue
        gifts[meta["id"]] = json.loads(path.read_text(encoding="utf-8"))
    return gifts


def build_pinyin_table(*objects):
    """char -> pinyin initial for every CJK char in the content, generated at
    build time with pypinyin (MIT). The runtime maps each index entry's text
    through this table to support first-letter (pinyin initial) queries."""
    blob = "".join(json.dumps(obj, ensure_ascii=False) for obj in objects)
    chars = sorted({ch for ch in blob if "\u3400" <= ch <= "\u9fff" or "\uf900" <= ch <= "\ufaff"})
    table = {}
    for ch in chars:
        letters = pinyin(ch, style=Style.FIRST_LETTER, errors="ignore")
        if letters and letters[0]:
            table[ch] = letters[0][0].lower()
    return table


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    guides, files = load_guides()
    print("thumbs: %d/%d" % (sum(1 for g in guides if "thumb" in g), len(guides)))
    if not guides:
        sys.exit("nothing to build")
    notes, note_files = load_notes()
    files.update(note_files)
    gifts = load_gifts()
    template = (SRC / "app.html").read_text(encoding="utf-8")
    css = (SRC / "app.css").read_text(encoding="utf-8")
    js = (SRC / "app.js").read_text(encoding="utf-8")
    if re.search(r"</script|<!--", js, re.I):
        sys.exit("app.js contains a sequence that would end the <script> element")
    referenced = set()
    for g in guides:
        for c in g["chapters"]:
            referenced.update(re.findall(r'src="img://([^"]+)"', c["html"]))
    missing = sorted(referenced - set(files))
    if missing:
        sys.exit("images referenced but not downloaded: " + ", ".join(missing))
    build = datetime.date.today().isoformat()
    notes_js = "window.NOTES=" + js_literal(notes) + ";\n"
    gifts_js = "window.GIFTS=" + js_literal(gifts) + ";\n"
    py_js = "window.PINYIN=" + js_literal(build_pinyin_table(guides, notes, gifts)) + ";\n"

    # 1) folder variant: what the APK bundles
    www = DIST / "www"
    try:
        if www.exists():
            shutil.rmtree(www)
    except OSError as exc:
        # a local preview server may be holding the folder; update in place instead
        print(f"note: could not clear {www.relative_to(ROOT)} ({exc.strerror}); updating in place", file=sys.stderr)
    (www / "img").mkdir(parents=True, exist_ok=True)
    paths = {}
    for i, (key, (src, mime)) in enumerate(files.items()):
        # hash the name: image stems may be non-ASCII and aapt2 is picky about asset paths
        name = f"{i:03d}-{hashlib.md5(key.encode('utf-8')).hexdigest()[:10]}{EXT[mime]}"
        shutil.copyfile(src, www / "img" / name)
        paths[key] = "img/" + name
    content = py_js + notes_js + gifts_js + "window.GUIDES=" + js_literal(guides) + ";\nwindow.IMAGES=" + js_literal(paths) + ";\n"
    (www / "content.js").write_text(content, encoding="utf-8")
    (www / "app.css").write_text(css, encoding="utf-8")
    (www / "app.js").write_text(js, encoding="utf-8")
    head = '<link rel="stylesheet" href="app.css">'
    body = '<script src="content.js"></script>\n<script src="app.js"></script>'
    (www / "index.html").write_text(template.replace("{{HEAD}}", head).replace("{{BODY}}", body), encoding="utf-8")

    # 2) single file: everything inlined, images as data URIs
    embedded = {
        key: "data:" + mime + ";base64," + base64.b64encode(src.read_bytes()).decode("ascii")
        for key, (src, mime) in files.items()
    }
    content = py_js + notes_js + gifts_js + "window.GUIDES=" + js_literal(guides) + ";\nwindow.IMAGES=" + js_literal(embedded) + ";\n"
    head = "<style>\n" + css + "\n</style>"
    body = "<script>\n" + content + "\n</script>\n<script>\n" + js + "\n</script>"
    DIST.mkdir(parents=True, exist_ok=True)
    SINGLE_FILE.write_text(
        template.replace("{{HEAD}}", head).replace("{{BODY}}", body)
        .replace("<title>", f"<!-- built {build} -->\n<title>"),
        encoding="utf-8",
    )

    size = sum(f.stat().st_size for f in www.rglob("*") if f.is_file())
    print(f"guides: {len(guides)} ({', '.join(g['id'] for g in guides)}) | images: {len(files)}")
    print(f"{SINGLE_FILE.relative_to(ROOT)}  {SINGLE_FILE.stat().st_size / 1024 / 1024:.2f} MB")
    print(f"{www.relative_to(ROOT)}/  {size / 1024 / 1024:.2f} MB")


if __name__ == "__main__":
    main()
