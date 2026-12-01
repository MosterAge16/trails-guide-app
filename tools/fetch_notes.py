#!/usr/bin/env python3
"""Convert harvested notes tables into the app's generic notes format.

    python -I tools/fetch_notes.py [game-id]

Inputs : cache/raw/<raw file> harvested with the page's own DataTable API
         (wpDataTables only serves paginated rows through admin-ajax.php, which
         rejects scripted requests; see the harvest snippet below).
Output : cache/content/<out>.json, referenced by guides.json "notes" (and "gifts").

Harvesting (in the browser devtools console of the notes page, tables loaded):

    async function harvest(sel) {
      const dt = jQuery(sel).DataTable();
      dt.page.len(100).draw();
      await new Promise(res => { dt.one('draw', res); setTimeout(res, 9000); });
      const pages = dt.page.info().pages;
      const rows = [];
      for (let p = 0; p < pages; p++) {
        dt.page(p).draw(false);
        await new Promise(res => { dt.one('draw', res); setTimeout(res, 9000); });
        rows.push(...dt.rows().data().toArray().map(r => Array.from(r)));
      }
      return { pages, total: dt.page.info().recordsTotal, rows };
    }
    copy(JSON.stringify({
      battle: await harvest('#table_1'), characters: await harvest('#table_2'),
      rods: await harvest('#table_3'), fish: await harvest('#table_4'),
      books: await harvest('#table_5'), cooking: await harvest('#table_6'),
      cards: await harvest('#table_7'),
    }));

    The selector numbering is per page: on 空之轨迹FC the notes page holds only
    #table_1 战斗(wpdatatable_id 88) / #table_2 书籍(44) / #table_3 料理(48), so there
    the call is { battle: …('#table_1'), books: …('#table_2'), cooking: …('#table_3') }.

Known data quirks repaired here:
  - 空之轨迹3rd battle id 188 (阿卡玛纳): first cell missing, whole row shifted left.
  - 闪之轨迹Ⅳ battle "迷魅/即死/噩梦/延迟/消灭/能力降低" column: header lists six states but
    every row carries five values — the game has no 能力降低 state in that list, so the
    first five labels are used.
  - 闪之轨迹Ⅳ card table row 1 is a placeholder row (the literal column names as values); skipped.
  - The gift tables (on the data pages) are small enough that the static HTML holds every row;
    no harvesting needed for them.

Entry contract (rendered by app.js):
    {"id", "name", "chip", "sub": [lines], "icon": "img://key",
     "detail": [{"label", "text"} | {"label", "kv": [[label, value]]} | {"grid": [{"b", "text"}]},
     "filter": {"<filter key>": value}}
"""
import datetime
import io
import json
import re
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from fetch_guide import http_get

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / "cache"

# ---------------------------------------------------------------- shared bits

def cells(row, n):
    vals = ["" if c is None else str(c).strip() for c in (row + [None] * n)[:n]]
    return vals


def slash(values, labels, raw):
    """Label/value pairs split on "/", falling back to the raw string when counts disagree."""
    if raw and len(values) == len(labels):
        return [[l, v] for l, v in zip(labels, values)]
    return [["原文", raw]]


def kv_block(label, values, labels, raw):
    return {"label": label, "kv": slash(values, labels, raw)}


def uniq_in_order(seq):
    seen, out = set(), []
    for x in seq:
        if x and x not in seen:
            seen.add(x)
            out.append(x)
    return out


def img_url(html_text):
    """Image URL from an <a><img></a> cell; None when the cell has no image."""
    m = re.search(r'<img[^>]+src="([^"]+)"', html_text or "")
    return m.group(1) if m else None


def download_icon(url, referer, gid, stem, images):
    """Download a small note illustration (fish / card icons) into the shared image cache."""
    if stem in images:
        return "img://" + gid + "/" + stem
    path = CACHE / "img" / gid / (stem + Path(urllib.request.urlparse(url).path).suffix)
    path.parent.mkdir(parents=True, exist_ok=True)
    if not (path.exists() and path.stat().st_size > 0):
        time.sleep(0.2)
        path.write_bytes(http_get(url, referer))
    head = path.read_bytes()[:24]
    mime = "image/png" if head.startswith(b"\x89PNG") else "image/jpeg" if head.startswith(b"\xff\xd8") else "image/webp" if head.startswith(b"RIFF") else None
    if mime is None:
        print(f"  icon not a recognised image: {path.name}", file=sys.stderr)
        return ""
    images[stem] = {"file": gid + "/" + path.name, "mime": mime}
    return "img://" + gid + "/" + stem


def short3(ch):
    return ch[:3] if ch.startswith("第") else (ch[:ch.find(" ")] if ch.find(" ") > 0 else ch)


def count_filter(key, label, entries):
    """A filter definition with one option per distinct value, in first-seen order."""
    opts = uniq_in_order([e["filter"][key] for e in entries])
    return {"key": key, "label": label,
            "options": [{"key": o, "label": o, "count": sum(1 for e in entries if e["filter"][key] == o)} for o in opts]}


# ------------------------------------------------- tables shared by 闪轨3 and 闪轨4

def convert_characters(rows):
    """人物词条: id/分类/人物/词条/时间/方式 — filterable by character."""
    out = []
    for row in rows:
        r = cells(row, 6)
        out.append({"id": int(r[0]), "name": r[3], "chip": r[2], "sub": [r[4]],
                    "detail": [{"label": "获取方式", "text": r[5] or "—"}],
                    "filter": {"who": r[2]}})
    return out, [count_filter("who", "人物", out)]


def convert_rods(rows):
    """钓具: id/名称/时间/方式."""
    return [{"id": int(cells(r, 4)[0]), "name": cells(r, 4)[1], "sub": [cells(r, 4)[2], cells(r, 4)[3]]} for r in rows], []


def convert_fish(rows, gid, source, images):
    """鱼: id/图标/鱼名/钓鱼点/掉落/交换 — icon thumbnails, filterable by fishing spot."""
    out = []
    for row in rows:
        r = cells(row, 6)
        icon = ""
        url = img_url(r[1])
        if url:
            stem = re.sub(r"-\d+x\d+", "", Path(urllib.request.urlparse(url).path).stem)
            icon = download_icon(url, source, gid, stem, images)
        out.append({"id": int(r[0]), "name": r[2], "icon": icon, "sub": [r[3]],
                    "detail": [{"label": "掉落物", "text": r[4] or "—"}, {"label": "交换物", "text": r[5] or "—"}],
                    "filter": {"spot": r[3]}})
    return out, [count_filter("spot", "钓鱼点", out)]


def convert_books(rows):
    """书籍: id/分类/书名/时间/方式 — grouped by category in first-seen order, filterable."""
    out = []
    for row in rows:
        r = cells(row, 5)
        out.append({"id": int(r[0]), "name": "《" + r[2] + "》", "chip": r[1],
                    "sub": [r[3], r[4]], "filter": {"cat": r[1]}})
    cat_opts = uniq_in_order([b["filter"]["cat"] for b in out])
    out.sort(key=lambda b: (cat_opts.index(b["filter"]["cat"]), b["id"]))
    return out, [count_filter("cat", "书籍分类", out)]


def convert_fish_zero(rows, gid, source, images):
    """零轨鱼: id/图标/鱼名/钓鱼点/钓饵/掉落物/喂猫/鱼店交换 — filterable by fishing spot."""
    out = []
    for row in rows:
        r = cells(row, 8)
        icon = ""
        url = img_url(r[1])
        if url:
            stem = re.sub(r"-\d+x\d+", "", Path(urllib.request.urlparse(url).path).stem)
            icon = download_icon(url, source, gid, stem, images)
        out.append({"id": int(r[0]), "name": r[2], "icon": icon, "sub": [r[3]],
                    "detail": [{"label": "钓饵", "text": r[4] or "—"},
                               {"label": "掉落物", "text": r[5] or "—"},
                               {"label": "喂猫", "text": r[6] or "—"},
                               {"label": "鱼店交换", "text": r[7] or "—"}],
                    "filter": {"spot": r[3]}})
    return out, [count_filter("spot", "钓鱼点", out)]


def convert_cooking_zero(rows):
    """零轨料理: id/名称/时间/方式 (no signature cook column)."""
    return [{"id": int(cells(r, 4)[0]), "name": cells(r, 4)[1], "sub": [cells(r, 4)[2]],
             "detail": [{"label": "获取方式", "text": cells(r, 4)[3] or "—"}]} for r in rows], []


def convert_cooking(rows):
    """料理: id/名称/时间/方式/独门料理人 — site order is story order."""
    return [{"id": int(cells(r, 5)[0]), "name": cells(r, 5)[1], "chip": cells(r, 5)[4],
             "sub": [cells(r, 5)[2]], "detail": [{"label": "获取方式", "text": cells(r, 5)[3] or "—"}]} for r in rows], []


def convert_cards(rows, gid, source, images):
    """V.M.卡牌: id/图标/分类/名称/时间/方式/费用/特性/攻击/体力/effect/skill/ability — filterable by category."""
    out = []
    for row in rows:
        r = cells(row, 13)
        if r[6] == "费用":  # placeholder row carrying the literal column names
            continue
        icon = ""
        url = img_url(r[1])
        if url:
            stem = re.sub(r"-\d+x\d+", "", Path(urllib.request.urlparse(url).path).stem)
            icon = download_icon(url, source, gid, stem, images)
        out.append({"id": int(r[0]), "name": r[3], "icon": icon, "chip": r[2],
                    "sub": [r[4], r[5]],
                    "detail": [
                        {"grid": [{"b": "费用", "text": r[6] or "—"}, {"b": "攻击力", "text": r[8] or "—"}, {"b": "体力", "text": r[9] or "—"}]},
                        {"label": "特性", "text": r[7] or "—"},
                        {"label": "战技（effect）", "text": r[10] or "—"},
                        {"label": "技能（skill）", "text": r[11] or "—"},
                        {"label": "能力（ability）", "text": r[12] or "—"},
                    ],
                    "filter": {"cat": r[2]}})
    cat_opts = uniq_in_order([c["filter"]["cat"] for c in out])
    out.sort(key=lambda c: (cat_opts.index(c["filter"]["cat"]), c["id"]))
    return out, [count_filter("cat", "卡牌分类", out)]


# ---------------------------------------------------------------- 空之轨迹3rd

CHAPTER_ORDER = [
    "第零话 星杯骑士", "第一话 影之国", "第二话 异界化王都", "第三话 金之道 银之道",
    "第四话 昏暗圣痕", "第五话 光与影的迷宫", "第六话 守护者的试炼", "第七话 遥远的炎群",
    "最终话 历尽艰险 终达彼岸", "月亮之门", "星星之门", "太阳之门",
]
TYPE_ORDER = ["大盘料理", "携带料理", "攻击料理"]
EFF3 = ["地", "水", "火", "风", "时", "空", "幻"]
STATUS3 = [
    ("中毒/冻结/石化/睡眠", ["中毒", "冻结", "石化", "睡眠"]),
    ("封魔/黑暗/封技/混乱", ["封魔", "黑暗", "封技", "混乱"]),
    ("气绝/即死/愤怒/MOV降低", ["气绝", "即死", "愤怒", "MOV降低"]),
    ("STR降低/DEF降低/SPD降低/ADF降低", ["STR降低", "DEF降低", "SPD降低", "ADF降低"]),
]
DEBUFF3 = ["AGL降低", "延迟"]


def build_3rd(data, images):
    source = "https://trails-game.com/walkthrough/3rd-notes/"

    battles = []
    for no, row in enumerate(data["battle"]["rows"]):
        r = cells(row, 16)
        if not r[15] and not r[14] and not r[13]:  # shifted row: id sits in r[0], values one left
            r = [r[0], r[1], r[2], r[3], r[4], r[5], r[6], "", "", "", "", "", "", "", "", ""]
        drops = [d for d in r[2].splitlines() if d.strip()]
        battles.append({
            "id": int(r[0]) if r[0].isdigit() else no + 1,
            "name": r[1],
            "chip": short3(r[3]),
            "sub": [r[4] + (f" · Lv{r[5]}" if r[5] else "")],
            "detail": [
                {"label": "掉落物", "text": "、".join(drops) or "—"},
                {"grid": [{"b": "HP / STR / DEF", "text": r[6] or "—"},
                          {"b": "ATS / ADF / SPD", "text": r[7] or "—"},
                          {"b": "EXP", "text": r[8] or "—"}]},
                kv_block("属性有效率", r[9].split("/"), EFF3, r[9]),
                *(kv_block(title, r[10 + i].split("/"), labels, r[10 + i]) for i, (title, labels) in enumerate(STATUS3)),
                kv_block("能力降低", r[14].split("/"), DEBUFF3, r[14]),
                kv_block("耀晶片", r[15].split("/"), EFF3, r[15]),
            ],
            "filter": {"chapter": r[3]},
        })
    chapters_seen = uniq_in_order([b["filter"]["chapter"] for b in battles])
    chapters = [c for c in CHAPTER_ORDER if c in chapters_seen] + sorted(set(chapters_seen) - set(CHAPTER_ORDER))
    battle_filter = {"key": "chapter", "label": "出现章节",
                     "options": [{"key": c, "label": c, "count": sum(1 for b in battles if b["filter"]["chapter"] == c)} for c in chapters]}

    books = [{"id": int(cells(r, 4)[0]), "name": "《" + cells(r, 4)[1] + "》",
              "sub": [cells(r, 4)[2], cells(r, 4)[3]]} for r in data["books"]["rows"]]

    cooking = []
    for row in data["cooking"]["rows"]:
        r = cells(row, 5)
        cooking.append({"id": int(r[0]), "name": r[2], "chip": r[1],
                        "sub": [r[3] + " · " + r[4]], "filter": {"type": r[1]}})
    types_seen = uniq_in_order([c["filter"]["type"] for c in cooking])
    types = [t for t in TYPE_ORDER if t in types_seen] + sorted(set(types_seen) - set(TYPE_ORDER))
    cooking.sort(key=lambda c: (types.index(c["filter"]["type"]), c["id"]))
    cooking_filter = {"key": "type", "label": "料理类型",
                      "options": [{"key": t, "label": t, "count": sum(1 for c in cooking if c["filter"]["type"] == t)} for t in types]}

    return {
        "source": source,
        "tabs": [
            {"key": "battle", "label": "战斗", "filters": [battle_filter]},
            {"key": "books", "label": "书籍", "filters": []},
            {"key": "cooking", "label": "料理", "filters": [cooking_filter]},
        ],
        "rows": {"battle": battles, "books": books, "cooking": cooking},
        "fetched": datetime.date.today().isoformat(),
    }


# ------------------------------------------------- 闪之轨迹Ⅲ / 闪之轨迹Ⅳ shared notes

def build_coldsteel_notes(data, gid, source, battle_rows_fn):
    """The six non-battle tables share the same column layout in Ⅲ and Ⅳ;
    only the battle table differs (12 vs 15 columns)."""
    images = {}
    battle, battle_filters = battle_rows_fn(data["battle"]["rows"], source, images)
    characters, char_filters = convert_characters(data["characters"]["rows"])
    rods, rod_filters = convert_rods(data["rods"]["rows"])
    fish, fish_filters = convert_fish(data["fish"]["rows"], gid, source, images)
    books, book_filters = convert_books(data["books"]["rows"])
    cooking, cook_filters = convert_cooking(data["cooking"]["rows"])
    cards, card_filters = convert_cards(data["cards"]["rows"], gid, source, images)
    content = {
        "source": source,
        "tabs": [
            {"key": "battle", "label": "战斗", "filters": battle_filters},
            {"key": "characters", "label": "人物", "filters": char_filters},
            {"key": "rods", "label": "钓具", "filters": rod_filters},
            {"key": "fish", "label": "鱼", "filters": fish_filters},
            {"key": "books", "label": "书籍", "filters": book_filters},
            {"key": "cooking", "label": "料理", "filters": cook_filters},
            {"key": "cards", "label": "卡牌", "filters": card_filters},
        ],
        "rows": {"battle": battle, "characters": characters, "rods": rods, "fish": fish,
                 "books": books, "cooking": cooking, "cards": cards},
        "fetched": datetime.date.today().isoformat(),
    }
    if images:
        content["images"] = images
    return content


def battle_rows_3(data_rows, source, images):
    """闪轨Ⅲ battle: 12 columns, status in two groups of eight."""
    EFF7 = ["地", "水", "火", "风", "时", "空", "幻"]
    STATUS_A = ["中毒", "封技", "封魔", "黑暗", "睡眠", "炎伤", "冻结", "石化"]
    STATUS_B = ["昏厥", "混乱", "迷魅", "即死", "噩梦", "延迟", "消灭", "能力降低"]
    SEPTIUM = ["地", "水", "火", "风", "时", "空", "幻", "耀晶石碎片"]
    out = []
    for row in data_rows:
        r = cells(row, 12)
        out.append({
            "id": int(r[0]),
            "name": r[1],
            "chip": ("Lv" + r[4]) if r[4] else "",
            "sub": [r[3]],
            "detail": [
                {"label": "掉落", "text": r[2] or "—"},
                {"grid": [{"b": "HP / BRK / EXP", "text": r[5] or "—"},
                          {"b": "STR / DEF / ATS / ADF / SPD", "text": r[6] or "—"}]},
                kv_block("崩解（斩/突/射/刚）", r[7].split("/"), ["斩", "突", "射", "刚"], r[7]),
                kv_block("属性有效率", r[8].split("/"), EFF7, r[8]),
                kv_block("异常状态", r[9].split("/"), STATUS_A, r[9]),
                kv_block("异常状态（续）", r[10].split("/"), STATUS_B, r[10]),
                kv_block("耀晶片", r[11].split("/"), SEPTIUM, r[11]),
            ],
            "filter": {"loc": r[3]},
        })
    return out, [count_filter("loc", "出现地点", out)]


def battle_rows_4(data_rows, source, images):
    """闪轨Ⅳ battle: 15 columns, STR/DEF/ATS/ADF and SPD apart, status in three groups.
    The site's header lists six states in the last group but every row carries five."""
    EFF7 = ["地", "水", "火", "风", "时", "空", "幻"]
    STATUS_A = ["中毒", "封技", "封魔", "黑暗", "睡眠"]
    STATUS_B = ["炎伤", "冻结", "石化", "昏厥", "混乱"]
    STATUS_C = ["迷魅", "即死", "噩梦", "延迟", "消灭"]
    out = []
    for row in data_rows:
        r = cells(row, 15)
        out.append({
            "id": int(r[0]),
            "name": r[1],
            "chip": ("Lv" + r[4]) if r[4] else "",
            "sub": [r[3]],
            "detail": [
                {"label": "取得道具", "text": r[2] or "—"},
                {"grid": [{"b": "HP / BRK / EXP", "text": r[5] or "—"},
                          {"b": "STR / DEF / ATS / ADF", "text": r[6] or "—"},
                          {"b": "SPD", "text": r[7] or "—"}]},
                kv_block("崩解（斩/突/射/刚）", r[8].split("/"), ["斩", "突", "射", "刚"], r[8]),
                kv_block("属性有效率", r[9].split("/"), EFF7, r[9]),
                kv_block("异常状态", r[10].split("/"), STATUS_A, r[10]),
                kv_block("异常状态（续）", r[11].split("/"), STATUS_B, r[11]),
                kv_block("异常状态（续2）", r[12].split("/"), STATUS_C, r[12]),
                kv_block("耀晶片", r[13].split("/"), EFF7, r[13]),
                kv_block("耀晶石碎片", [r[14]], ["个数"], r[14]),
            ],
            "filter": {"loc": r[3]},
        })
    return out, [count_filter("loc", "出现地点", out)]


def build_coldsteel3(data, images):
    return build_coldsteel_notes(data, "cs3-notes", "https://trails-game.com/walkthrough/coldsteel3-notes/", battle_rows_3)


def build_coldsteel4(data, images):
    return build_coldsteel_notes(data, "cs4-notes", "https://trails-game.com/walkthrough/coldsteel4-notes/", battle_rows_4)


def build_zero_notes(data, images=None):
    """零轨改 notes: four tables only — battle / fish / books / cooking (no gifts page)."""
    gid = "zero-notes"
    source = "https://trails-game.com/walkthrough/zero-notes/"
    icons = {}
    battle, battle_filters = battle_rows_zero(data["battle"]["rows"], source, icons)
    fish, fish_filters = convert_fish_zero(data["fish"]["rows"], gid, source, icons)
    books, book_filters = convert_books(data["books"]["rows"])
    cooking, cook_filters = convert_cooking_zero(data["cooking"]["rows"])
    content = {
        "source": source,
        "tabs": [
            {"key": "battle", "label": "战斗", "filters": battle_filters},
            {"key": "fish", "label": "鱼", "filters": fish_filters},
            {"key": "books", "label": "书籍", "filters": book_filters},
            {"key": "cooking", "label": "料理", "filters": cook_filters},
        ],
        "rows": {"battle": battle, "fish": fish, "books": books, "cooking": cooking},
        "fetched": datetime.date.today().isoformat(),
    }
    if icons:
        content["images"] = icons
    return content


# ---------------------------------------------------------------- gifts (闪轨Ⅲ / 闪轨Ⅳ)

def battle_rows_zero(data_rows, source, images):
    """零轨改 battle: 15 columns — HP/EXP/RNG, DEX/AGL/SPD/MOV, five groups of four states,
    and 耀晶石 as the drop currency."""
    EFF7 = ["地", "水", "火", "风", "时", "空", "幻"]
    STATUS = [
        ("中毒/冻结/石化/睡眠", ["中毒", "冻结", "石化", "睡眠"]),
        ("封魔/黑暗/封技/混乱", ["封魔", "黑暗", "封技", "混乱"]),
        ("气绝/即死/炎伤/STR降低", ["气绝", "即死", "炎伤", "STR降低"]),
        ("DEF/ATS/ADF/DEX降低", ["DEF降低", "ATS降低", "ADF降低", "DEX降低"]),
        ("AGL/MOV/SPD降低/延迟", ["AGL降低", "MOV降低", "SPD降低", "延迟"]),
    ]
    out = []
    for row in data_rows:
        r = cells(row, 15)
        out.append({
            "id": int(r[0]),
            "name": r[1],
            "chip": ("Lv" + r[4]) if r[4] else "",
            "sub": [r[3]],
            "detail": [
                {"label": "掉落", "text": r[2] or "—"},
                {"grid": [{"b": "HP / EXP / RNG", "text": r[5] or "—"},
                          {"b": "STR / DEF / ATS / ADF", "text": r[6] or "—"},
                          {"b": "DEX / AGL / SPD / MOV", "text": r[7] or "—"}]},
                kv_block("魔法有效率", r[8].split("/"), EFF7, r[8]),
                kv_block("耀晶石", r[9].split("/"), EFF7, r[9]),
                *(kv_block(title, r[10 + i].split("/"), labels, r[10 + i]) for i, (title, labels) in enumerate(STATUS)),
            ],
            "filter": {"loc": r[3]},
        })
    return out, [count_filter("loc", "位置", out)]


def battle_rows_azure(data_rows, source, images):
    """碧轨 battle: 12 columns — HP/EXP/SIZE, DEX/AGL/SPD/MOV, and a free-text 抗性 column."""
    EFF7 = ["地", "水", "火", "风", "时", "空", "幻"]
    out = []
    for row in data_rows:
        r = cells(row, 12)
        out.append({
            "id": int(r[0]),
            "name": r[1],
            "chip": ("Lv" + r[4]) if r[4] else "",
            "sub": [r[3]],
            "detail": [
                {"label": "掉落", "text": r[2] or "—"},
                {"grid": [{"b": "HP / EXP / SIZE", "text": r[5] or "—"},
                          {"b": "STR / DEF / ATS / ADF", "text": r[6] or "—"},
                          {"b": "DEX / AGL / SPD / MOV", "text": r[7] or "—"}]},
                kv_block("魔法有效率", r[8].split("/"), EFF7, r[8]),
                kv_block("耀晶石", r[9].split("/"), EFF7, r[9]),
                {"label": "抗性", "text": r[10] or "—"},
            ],
            "filter": {"loc": r[3]},
        })
    return out, [count_filter("loc", "位置", out)]


def convert_furniture(rows):
    """碧轨家具: id/家具名称/对应人物/获取时间/获取方式."""
    return [{"id": int(cells(r, 5)[0]), "name": cells(r, 5)[1], "chip": cells(r, 5)[2],
             "sub": [cells(r, 5)[3]], "detail": [{"label": "获取方式", "text": cells(r, 5)[4] or "—"}]} for r in rows], []


def convert_parts(rows):
    """碧轨组件: id/组件名称/获取时间/获取方式."""
    return [{"id": int(cells(r, 4)[0]), "name": cells(r, 4)[1], "sub": [cells(r, 4)[2]],
             "detail": [{"label": "获取方式", "text": cells(r, 4)[3] or "—"}]} for r in rows], []


def build_azure_notes(data, images=None):
    """碧轨 notes: battle / fish / books / cooking / furniture / parts (no gifts page)."""
    gid = "azure-notes"
    source = "https://trails-game.com/walkthrough/ao-note/"
    icons = {}
    battle, battle_filters = battle_rows_azure(data["battle"]["rows"], source, icons)
    fish, fish_filters = convert_fish_zero(data["fish"]["rows"], gid, source, icons)
    books, book_filters = convert_books(data["books"]["rows"])
    cooking, cook_filters = convert_cooking_zero(data["cooking"]["rows"])
    furniture, furniture_filters = convert_furniture(data["furniture"]["rows"])
    parts, part_filters = convert_parts(data["parts"]["rows"])
    content = {
        "source": source,
        "tabs": [
            {"key": "battle", "label": "战斗", "filters": battle_filters},
            {"key": "fish", "label": "鱼", "filters": fish_filters},
            {"key": "books", "label": "书籍", "filters": book_filters},
            {"key": "cooking", "label": "料理", "filters": cook_filters},
            {"key": "furniture", "label": "家具", "filters": furniture_filters},
            {"key": "parts", "label": "组件", "filters": part_filters},
        ],
        "rows": {"battle": battle, "fish": fish, "books": books, "cooking": cooking,
                 "furniture": furniture, "parts": parts},
        "fetched": datetime.date.today().isoformat(),
    }
    if icons:
        content["images"] = icons
    return content


def build_gifts(html_file, wpid, source):
    """The gift table lives on the data page and is small enough that the static
    HTML already holds every row (verified against the DataTable's recordsTotal)."""
    from bs4 import BeautifulSoup

    raw_path = CACHE / "raw" / html_file
    cache_path = CACHE / "raw" / (html_file.replace(".html", "") + f"-gifts-{wpid}.json")
    if cache_path.exists():
        data = json.loads(io.open(cache_path, encoding="utf-8").read())
    else:
        html = io.open(raw_path, encoding="utf-8", errors="replace").read()
        soup = BeautifulSoup(html, "lxml")
        tbl = next(t for t in soup.find_all("table", class_="wpDataTable")
                   if t.get("data-wpdatatable_id") == str(wpid))
        data = {"heads": [th.get_text(strip=True) for th in tbl.select("thead th")],
                "rows": [[td.get_text("\n", strip=True) for td in tr.find_all("td")] for tr in tbl.select("tbody tr")]}
        cache_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

    rows = []
    for r in data["rows"]:
        vals = cells(r, 7)
        rows.append({"id": int(vals[0]), "name": vals[1], "who": vals[2], "price": vals[3],
                     "when": vals[4], "how": vals[5], "effect": vals[6]})
    # the site's id order is already "recipient → story time"; keep it stable
    rows.sort(key=lambda g: g["id"])
    return {"source": source, "rows": rows, "fetched": datetime.date.today().isoformat()}


# ---------------------------------------------------------------- 空之轨迹FC

EFF4 = ["地", "水", "火", "风"]


def battle_rows_fc(data_rows, source, images):
    """FC battle: 14 columns — two stat grids, 属性有效率 over four elements,
    three status groups (4/4/3), 耀晶片 over the seven elements. Located by 出现地区,
    the site's id order already follows the story."""
    EFF7 = ["地", "水", "火", "风", "时", "空", "幻"]
    STATUS = [
        ("中毒/冻结/石化/睡眠", ["中毒", "冻结", "石化", "睡眠"]),
        ("封魔/黑暗/封技/混乱", ["封魔", "黑暗", "封技", "混乱"]),
        ("气绝/即死/愤怒", ["气绝", "即死", "愤怒"]),
    ]
    out = []
    for row in data_rows:
        r = cells(row, 14)
        drops = [d for d in r[2].splitlines() if d.strip()]
        out.append({
            "id": int(r[0]),
            "name": r[1],
            "chip": ("Lv" + r[5]) if r[5] else "",
            "sub": [r[4]],
            "detail": [
                {"label": "掉落物", "text": "、".join(drops) or "—"},
                {"grid": [{"b": "HP / STR / DEF", "text": r[6] or "—"},
                          {"b": "ATS / ADF / SPD", "text": r[7] or "—"},
                          {"b": "EXP", "text": r[8] or "—"}]},
                kv_block("属性有效率", r[9].split("/"), EFF4, r[9]),
                *(kv_block(title, r[10 + i].split("/"), labels, r[10 + i]) for i, (title, labels) in enumerate(STATUS)),
                kv_block("耀晶片", r[13].split("/"), EFF7, r[13]),
            ],
            "filter": {"loc": r[3]},
        })
    return out, [count_filter("loc", "出现地区", out)]


def build_fc_notes(data, images=None):
    """FC notes: three tables only — battle / books / cooking (no fish, no cards).
    Cooking shares 3rd's five-column layout and its 料理类型 grouping."""
    source = "https://trails-game.com/walkthrough/fc-notes/"
    battle, battle_filters = battle_rows_fc(data["battle"]["rows"], source, {})
    books, book_filters = convert_books(data["books"]["rows"])
    cooking = []
    for row in data["cooking"]["rows"]:
        r = cells(row, 5)
        cooking.append({"id": int(r[0]), "name": r[2], "chip": r[1],
                        "sub": [r[3] + " · " + r[4]], "filter": {"type": r[1]}})
    types_seen = uniq_in_order([c["filter"]["type"] for c in cooking])
    types = [t for t in TYPE_ORDER if t in types_seen] + sorted(set(types_seen) - set(TYPE_ORDER))
    cooking.sort(key=lambda c: (types.index(c["filter"]["type"]), c["id"]))
    cooking_filter = {"key": "type", "label": "料理类型",
                      "options": [{"key": t, "label": t, "count": sum(1 for c in cooking if c["filter"]["type"] == t)} for t in types]}
    return {
        "source": source,
        "tabs": [
            {"key": "battle", "label": "战斗", "filters": battle_filters},
            {"key": "books", "label": "书籍", "filters": book_filters},
            {"key": "cooking", "label": "料理", "filters": [cooking_filter]},
        ],
        "rows": {"battle": battle, "books": books, "cooking": cooking},
        "fetched": datetime.date.today().isoformat(),
    }


# ---------------------------------------------------------------- 空之轨迹SC

def battle_rows_sc(data_rows, source, images):
    """SC battle: 16 columns — same layout as 3rd's battle table, located by 出现区域."""
    EFF7 = ["地", "水", "火", "风", "时", "空", "幻"]
    STATUS = [
        ("中毒/冻结/石化/睡眠", ["中毒", "冻结", "石化", "睡眠"]),
        ("封魔/黑暗/封技/混乱", ["封魔", "黑暗", "封技", "混乱"]),
        ("气绝/即死/愤怒/MOV降低", ["气绝", "即死", "愤怒", "MOV降低"]),
        ("STR降低/DEF降低/SPD降低/ADF降低", ["STR降低", "DEF降低", "SPD降低", "ADF降低"]),
    ]
    DEBUFF = ["AGL降低", "延迟"]
    out = []
    for row in data_rows:
        r = cells(row, 16)
        drops = [d for d in r[2].splitlines() if d.strip()]
        out.append({
            "id": int(r[0]),
            "name": r[1],
            "chip": short3(r[3]),
            "sub": [r[4] + (f" · Lv{r[5]}" if r[5] else "")],
            "detail": [
                {"label": "掉落物", "text": "、".join(drops) or "—"},
                {"grid": [{"b": "HP / STR / DEF", "text": r[6] or "—"},
                          {"b": "ATS / ADF / SPD", "text": r[7] or "—"},
                          {"b": "EXP", "text": r[8] or "—"}]},
                kv_block("属性有效率", r[9].split("/"), EFF7, r[9]),
                *(kv_block(title, r[10 + i].split("/"), labels, r[10 + i]) for i, (title, labels) in enumerate(STATUS)),
                kv_block("能力降低", r[14].split("/"), DEBUFF, r[14]),
                kv_block("耀晶片", r[15].split("/"), EFF7, r[15]),
            ],
            "filter": {"loc": r[3]},
        })
    return out, [count_filter("loc", "出现区域", out)]


def build_sc_notes(data, images=None):
    """SC notes: battle / fish / books / cooking. Fish shares 零轨's six-column
    layout (图标/鱼名/钓鱼点/钓饵/掉落物); books and cooking share FC's layouts."""
    gid = "sc-notes"
    source = "https://trails-game.com/walkthrough/sc-note/"
    icons = {}
    battle, battle_filters = battle_rows_sc(data["battle"]["rows"], source, icons)
    # 珍珠草's icon is a dead asset on the CDN (404 for every size/extension variant);
    # blank it so those five rows render text-only instead of failing the download.
    fish_rows = [list(r) for r in data["fish"]["rows"]]
    for r in fish_rows:
        if "珍珠草.png" in (r[1] or ""):
            r[1] = ""
    fish, fish_filters = convert_fish_zero(fish_rows, gid, source, icons)
    books, book_filters = convert_books(data["books"]["rows"])
    cooking = []
    for row in data["cooking"]["rows"]:
        r = cells(row, 5)
        cooking.append({"id": int(r[0]), "name": r[2], "chip": r[1],
                        "sub": [r[3], r[4]], "filter": {"type": r[1]}})
    types_seen = uniq_in_order([c["filter"]["type"] for c in cooking])
    types = [t for t in TYPE_ORDER if t in types_seen] + sorted(set(types_seen) - set(TYPE_ORDER))
    cooking.sort(key=lambda c: (types.index(c["filter"]["type"]), c["id"]))
    cooking_filter = {"key": "type", "label": "料理类型",
                      "options": [{"key": t, "label": t, "count": sum(1 for c in cooking if c["filter"]["type"] == t)} for t in types]}
    content = {
        "source": source,
        "tabs": [
            {"key": "battle", "label": "战斗", "filters": battle_filters},
            {"key": "fish", "label": "鱼", "filters": fish_filters},
            {"key": "books", "label": "书籍", "filters": book_filters},
            {"key": "cooking", "label": "料理", "filters": [cooking_filter]},
        ],
        "rows": {"battle": battle, "fish": fish, "books": books, "cooking": cooking},
        "fetched": datetime.date.today().isoformat(),
    }
    if icons:
        content["images"] = icons
    return content


# ---------------------------------------------------------------- 闪之轨迹Ⅰ

def battle_rows_1(data_rows, source, images, status_b_labels=None):
    """闪轨Ⅰ/Ⅱ battle: 14 columns — HP/EXP/STR and DEF/ATS/ADF/SPD grids, 崩解 four values,
    耀晶石 over seven elements plus a plain 耀晶块 count, status in three groups of five.
    Ⅱ spells status #2-4 气绝 where Ⅰ writes 昏厥; pass status_b_labels to match the site."""
    EFF7 = ["地", "水", "火", "风", "时", "空", "幻"]
    STATUS_A = ["中毒", "封技", "封魔", "黑暗", "睡眠"]
    STATUS_B = status_b_labels or ["炎伤", "冻结", "石化", "昏厥", "混乱"]
    STATUS_C = ["即死", "恶梦", "延迟", "消失", "能力降低"]
    out = []
    for row in data_rows:
        r = cells(row, 14)
        out.append({
            "id": int(r[0]),
            "name": r[1],
            "chip": ("Lv" + r[4]) if r[4] else "",
            "sub": [r[3]],
            "detail": [
                {"label": "掉落", "text": r[2] or "—"},
                {"grid": [{"b": "HP / EXP / STR", "text": r[5] or "—"},
                          {"b": "DEF / ATS / ADF / SPD", "text": r[6] or "—"}]},
                kv_block("崩解（斩/突/射/刚）", r[7].split("/"), ["斩", "突", "射", "刚"], r[7]),
                kv_block("魔法有效率", r[8].split("/"), EFF7, r[8]),
                kv_block("耀晶石", r[9].split("/"), EFF7, r[9]),
                kv_block("耀晶块", [r[10]], ["个数"], r[10]),
                kv_block("异常状态", r[11].split("/"), STATUS_A, r[11]),
                kv_block("异常状态（续）", r[12].split("/"), STATUS_B, r[12]),
                kv_block("异常状态（续2）", r[13].split("/"), STATUS_C, r[13]),
            ],
            "filter": {"loc": r[3]},
        })
    return out, [count_filter("loc", "出现地点", out)]


def convert_fish_cs1(rows, gid, source, images):
    """闪轨Ⅰ鱼: id/图标/鱼名/CP/掉落物/垂钓地点/鱼竿 — CP goes to detail, spot filter."""
    out = []
    for row in rows:
        r = cells(row, 7)
        icon = ""
        url = img_url(r[1])
        if url:
            stem = re.sub(r"-\d+x\d+", "", Path(urllib.request.urlparse(url).path).stem)
            icon = download_icon(url, source, gid, stem, images)
        out.append({"id": int(r[0]), "name": r[2], "icon": icon, "sub": [r[5]],
                    "detail": [{"label": "CP", "text": r[3] or "—"},
                               {"label": "掉落物", "text": r[4] or "—"},
                               {"label": "鱼竿", "text": r[6] or "—"}],
                    "filter": {"spot": r[5]}})
    return out, [count_filter("spot", "垂钓地点", out)]


def build_coldsteel1(data, images):
    """闪轨Ⅰ notes: five tables — battle / characters / fish / books / cooking (no rods, no cards)."""
    gid = "coldsteel1-notes"
    source = "https://trails-game.com/walkthrough/coldsteel1-notes/"
    battle, battle_filters = battle_rows_1(data["battle"]["rows"], source, images)
    characters, char_filters = convert_characters(data["characters"]["rows"])
    fish, fish_filters = convert_fish_cs1(data["fish"]["rows"], gid, source, images)
    books, book_filters = convert_books(data["books"]["rows"])
    cooking, cook_filters = convert_cooking(data["cooking"]["rows"])
    content = {
        "source": source,
        "tabs": [
            {"key": "battle", "label": "战斗", "filters": battle_filters},
            {"key": "characters", "label": "人物", "filters": char_filters},
            {"key": "fish", "label": "鱼", "filters": fish_filters},
            {"key": "books", "label": "书籍", "filters": book_filters},
            {"key": "cooking", "label": "料理", "filters": cook_filters},
        ],
        "rows": {"battle": battle, "characters": characters, "fish": fish,
                 "books": books, "cooking": cooking},
        "fetched": datetime.date.today().isoformat(),
    }
    if images:
        content["images"] = images
    return content


def convert_fish_cs2(rows, gid, source, images):
    """闪轨Ⅱ鱼: id/图标/鱼名/钓鱼点数/CP/钓鱼点/掉落物/钓竿 — 钓鱼点数 and CP go to
    detail, filterable by 钓鱼点."""
    out = []
    for row in rows:
        r = cells(row, 8)
        icon = ""
        url = img_url(r[1])
        if url:
            stem = re.sub(r"-\d+x\d+", "", Path(urllib.request.urlparse(url).path).stem)
            icon = download_icon(url, source, gid, stem, images)
        out.append({"id": int(r[0]), "name": r[2], "icon": icon, "sub": [r[5]],
                    "detail": [{"label": "钓鱼点数", "text": r[3] or "—"},
                               {"label": "CP", "text": r[4] or "—"},
                               {"label": "掉落物", "text": r[6] or "—"},
                               {"label": "钓竿", "text": r[7] or "—"}],
                    "filter": {"spot": r[5]}})
    return out, [count_filter("spot", "钓鱼点", out)]


def build_coldsteel2(data, images):
    """闪轨Ⅱ notes: same five-table layout as Ⅰ — battle / characters / fish / books /
    cooking (no rods, no cards). Fish carries an extra 钓鱼点数 column; battle spells
    昏厥 as 气绝."""
    gid = "coldsteel2-notes"
    source = "https://trails-game.com/walkthrough/coldsteel2-notes/"
    battle, battle_filters = battle_rows_1(data["battle"]["rows"], source, images,
                                           status_b_labels=["炎伤", "冻结", "石化", "气绝", "混乱"])
    characters, char_filters = convert_characters(data["characters"]["rows"])
    fish, fish_filters = convert_fish_cs2(data["fish"]["rows"], gid, source, images)
    books, book_filters = convert_books(data["books"]["rows"])
    cooking, cook_filters = convert_cooking(data["cooking"]["rows"])
    content = {
        "source": source,
        "tabs": [
            {"key": "battle", "label": "战斗", "filters": battle_filters},
            {"key": "characters", "label": "人物", "filters": char_filters},
            {"key": "fish", "label": "鱼", "filters": fish_filters},
            {"key": "books", "label": "书籍", "filters": book_filters},
            {"key": "cooking", "label": "料理", "filters": cook_filters},
        ],
        "rows": {"battle": battle, "characters": characters, "fish": fish,
                 "books": books, "cooking": cooking},
        "fetched": datetime.date.today().isoformat(),
    }
    if images:
        content["images"] = images
    return content


# ---------------------------------------------------------------- driver

GAMES = {
    "fc-walkthrough": {
        "raw": "fc-notes-tables.json", "out": "fc-notes", "build": build_fc_notes, "gifts": None,
    },
    "sc-walkthrough": {
        "raw": "sc-notes-tables.json", "out": "sc-notes", "build": build_sc_notes, "gifts": None,
    },
    "3rd-walkthrough": {
        "raw": "notes-tables.json", "out": "3rd-notes", "build": build_3rd, "gifts": None,
    },
    "coldsteel3-walkthrough": {
        "raw": "cs3-notes-tables.json", "out": "coldsteel3-notes", "build": build_coldsteel3,
        "gifts": {"html": "cs3-data.html", "wpid": 144, "out": "coldsteel3-gifts",
                  "source": "https://trails-game.com/data/coldsteel3-data/"},
    },
    "coldsteel4-walkthrough": {
        "raw": "cs4-notes-tables.json", "out": "coldsteel4-notes", "build": build_coldsteel4,
        "gifts": {"html": "cs4-data.html", "wpid": 145, "out": "coldsteel4-gifts",
                  "source": "https://trails-game.com/data/coldsteel4-data/"},
    },
    "zero-kai-walkthrough": {
        "raw": "zero-notes-tables.json", "out": "zero-notes", "build": build_zero_notes, "gifts": None,
    },
    "azure-walkthrough": {
        "raw": "azure-notes-tables.json", "out": "azure-notes", "build": build_azure_notes, "gifts": None,
    },
    "coldsteel1-walkthrough": {
        "raw": "coldsteel1-notes-tables.json", "out": "coldsteel1-notes", "build": build_coldsteel1, "gifts": None,
    },
    "coldsteel2-walkthrough": {
        "raw": "coldsteel2-notes-tables.json", "out": "coldsteel2-notes", "build": build_coldsteel2, "gifts": None,
    },
}


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    asked = sys.argv[1:] or list(GAMES)
    for gid in asked:
        spec = GAMES[gid]
        raw_path = CACHE / "raw" / spec["raw"]
        data = json.loads(io.open(raw_path, encoding="utf-8").read())
        content = spec["build"](data, {})
        out = CACHE / "content" / (spec["out"] + ".json")
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(content, ensure_ascii=False, indent=1), encoding="utf-8")
        parts = ", ".join(f"{t['label']} {len(content['rows'][t['key']])}" for t in content["tabs"])
        icons = len(content.get("images", {}))
        print(f"{gid}: {parts} -> {out.relative_to(ROOT)} ({icons} icons)")
        if spec.get("gifts"):
            gspec = spec["gifts"]
            gifts = build_gifts(gspec["html"], gspec["wpid"], gspec["source"])
            gout = CACHE / "content" / (gspec["out"] + ".json")
            gout.write_text(json.dumps(gifts, ensure_ascii=False, indent=1), encoding="utf-8")
            print(f"gifts: {len(gifts['rows'])} rows -> {gout.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
