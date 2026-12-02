/* 轨迹攻略 – offline reader for trails-game.com guides. Plain browser JavaScript, no dependencies. */
(function () {
  "use strict";

  const PALETTE = ["#c25f4a", "#3f8f6b", "#b8862e", "#4a7cc9", "#905fc0", "#2f8f8a"];
  const DARK_BGS = [[25, 28, 33], [16, 18, 22]]; // dark theme --surface (#191c21) & --bg (#101216)
  const GUIDES = (window.GUIDES || []).map(prepareGuide);
  const NOTES = window.NOTES || {}; // guide id -> { tabs, rows } in the generic entry format
  const GIFTS = window.GIFTS || {}; // guide id -> { rows } of gift items
  const IMAGES = window.IMAGES || {};
  const KEY = "trails-reader.v1";
  const BLOCKS = "p, li, .box-h"; // indexable blocks of a chapter, in document order
  const FONT_SCALES = [0.9, 1, 1.12, 1.25];
  const FONT_NAMES = ["小", "标准", "大", "特大"];
  const THEMES = [["auto", "跟随系统"], ["light", "浅色"], ["dark", "深色"]];
  const KINDS = { boss: "target", moon: "moon", star: "star", sun: "sun",
                  main: "flag", sub: "list", hidden: "eye", box: "chest",
                  fish: "fish", monster: "claw", tips: "bulb" };
  const KIND_LABEL = { moon: "月之门", star: "星之门", sun: "太阳之门" };
  const OVERLAYS = ["search", "settings", "picker", "viewer"]; // bottom → top

  /* ---------- content shaping ---------- */
  function hexToRgb(hex) {
    const m = /^#([0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function rgbToHex(r, g, b) {
    return "#" + [r, g, b].map(v => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("");
  }
  function relLum(rgb) {
    const lin = rgb.map(v => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  }
  function minDarkContrast(rgb) {
    const l1 = relLum(rgb);
    return Math.min.apply(null, DARK_BGS.map(bg => {
      const l2 = relLum(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }));
  }
  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0, s = 0, l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
      else if (max === g) h = ((b - r) / d + 2) / 6;
      else h = ((r - g) / d + 4) / 6;
    }
    return [h, s, l];
  }
  function hslToRgb(h, s, l) {
    if (s === 0) { const v = Math.round(l * 255); return [v, v, v]; }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const hue = t => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    return [Math.round(hue(h + 1 / 3) * 255), Math.round(hue(h) * 255), Math.round(hue(h - 1 / 3) * 255)];
  }
  function darkColorVariant(hex) {
    const rgb = hexToRgb(hex);
    if (!rgb || minDarkContrast(rgb) >= 3.2) return hex;
    const hsl = rgbToHsl(rgb[0], rgb[1], rgb[2]);
    let lo = hsl[2], hi = 0.95;
    for (let i = 0; i < 20; i++) {
      const mid = (lo + hi) / 2;
      if (minDarkContrast(hslToRgb(hsl[0], hsl[1], mid)) >= 4.0) hi = mid;
      else lo = mid;
    }
    const out = hslToRgb(hsl[0], hsl[1], hi);
    return rgbToHex(out[0], out[1], out[2]);
  }
  function prepareGuide(g, i) {
    const color = g.color || PALETTE[i % PALETTE.length];
    const colorDark = darkColorVariant(color);
    const sections = g.index.map(e => Object.assign({}, e));
    const bossNo = {};
    sections.forEach(e => {
      if (e.kind === "boss") { bossNo[e.chapter] = (bossNo[e.chapter] || 0) + 1; e.no = bossNo[e.chapter]; }
    });
    return Object.assign({}, g, { color, colorDark, sections, chapters: g.chapters.map(prepareChapter) });
  }
  function prepareChapter(c) {
    const m = /^(第.+?[章话部]|序[幕章]|间章|断章|前日谈|最终[话幕])\s+(.+)$/.exec(c.title);
    return Object.assign(m ? { label: m[1], name: m[2] } : { label: "", name: c.title }, { html: c.html });
  }

  /* ---------- saved state ---------- */
  const memory = {};
  function readAll() {
    try { return JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch (e) { return memory; }
  }
  function persist(key, value) {
    try {
      const all = readAll();
      all[key] = value;
      localStorage.setItem(KEY, JSON.stringify(all));
    } catch (e) { memory[key] = value; }
  }
  const saved = readAll();
  const S = {
    guide: GUIDES.some(g => g.id === saved.guide) ? saved.guide : GUIDES[0].id,
    home: true,                 // every launch opens the game picker
    tab: "read",
    chapter: 0,
    font: FONT_SCALES[saved.font] ? saved.font : 1,
    theme: THEMES.some(t => t[0] === saved.theme) ? saved.theme : "auto",
    searchScope: saved.searchScope === "all" ? "all" : "guide",
    recent: Array.isArray(saved.recent) ? saved.recent : [], // last 10 search queries
    pos: saved.pos || {},       // guide id -> { ch, ratio }: where each guide was left
    read: saved.read || {},     // guide id -> chapters marked as read
    done: saved.done || {},     // guide id -> ids of doors / boss fights ticked off
    drawer: false,
    openChapters: {},           // guide id -> { chapter index: expanded }
    onlyTodo: false,
    notes: saved.notes && typeof saved.notes === "object" ? saved.notes : {}, // guide id -> filters / tab / open rows
  };
  const guide = () => GUIDES.filter(g => g.id === S.guide)[0];
  const isRead = (g, i) => (S.read[g.id] || []).indexOf(i) >= 0;
  const isDone = (g, id) => (S.done[g.id] || []).indexOf(id) >= 0;
  function toggle(map, g, value) {
    const list = (S[map][g.id] || []).slice();
    const at = list.indexOf(value);
    if (at >= 0) list.splice(at, 1); else list.push(value);
    S[map][g.id] = list;
    persist(map, S[map]);
  }
  function notesState(gid) {
    let ns = S.notes[gid];
    if (ns && ns.battleFilter !== undefined) { // pre-generic layout: flat per-tab fields
      const filters = {};
      if (ns.battleFilter && ns.battleFilter !== "all") filters.chapter = ns.battleFilter;
      if (ns.cookingFilter && ns.cookingFilter !== "all") filters.type = ns.cookingFilter;
      ns = { tab: ns.tab, filters, open: ns.openBattles || {} };
      S.notes[gid] = ns;
    }
    const n = NOTES[gid];
    if (!ns) {
      ns = { tab: n ? n.tabs[0].key : "", filters: {}, open: {} };
      if (n) { // carry over filters saved before the generic layout
        if (n.tabs.some(t => t.key === saved.notesTab)) ns.tab = saved.notesTab;
        const tabDef = n.tabs.find(t => t.key === ns.tab);
        (tabDef ? tabDef.filters : []).forEach(f => {
          const old = f.key === "chapter" ? saved.battleFilter : f.key === "type" ? saved.cookingFilter : "";
          if (old && (old === "all" || f.options.some(o => o.key === old))) ns.filters[f.key] = old;
        });
      }
      S.notes[gid] = ns;
    }
    if (n && !n.tabs.some(t => t.key === ns.tab)) ns.tab = n.tabs[0].key; // data changed between builds
    return ns;
  }
  function openChapters() { return S.openChapters[S.guide] || (S.openChapters[S.guide] = {}); }

  /* ---------- tiny DOM helpers ---------- */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));
  function h(tag, props) {
    const node = document.createElement(tag);
    if (props) Object.keys(props).forEach(key => {
      const value = props[key];
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key === "html") node.innerHTML = value;
      else if (key.indexOf("on") === 0) node.addEventListener(key.slice(2), value);
      else if (value != null) node.setAttribute(key, value);
    });
    for (let i = 2; i < arguments.length; i++) {
      const kid = arguments[i];
      if (Array.isArray(kid)) kid.forEach(k => { if (k != null && k !== false) node.append(k); });
      else if (kid != null && kid !== false) node.append(kid);
    }
    return node;
  }
  const escapeHtml = text => text.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const ICONS = {
    menu: "M4 6h16M4 12h16M4 18h16",
    search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16.5 16.5L20.5 20.5",
    sliders: "M4 7h9M17 7h3M4 17h3M11 17h9M13 4.5v5M7 14.5v5",
    book: "M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15.5H6.5A2.5 2.5 0 0 0 4 21zM4 18.5V5.5M20 18.5V21H6.5",
    door: "M6 21V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17M3.5 21h17M14.5 12.2v.8",
    notes: "M5 3h11l4 4v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM16 3v4h4M8.5 12h7M8.5 16h5",
    dish: "M4 11h16M6 11a6 6 0 0 1 12 0M3.5 15.5h17M5 15.5c0 1.5 1 3 2.5 3h9c1.5 0 2.5-1.5 2.5-3M12 3v1.5",
    gift: "M4 8.5h16v4H4zM5.5 12.5V20h13v-7.5M12 8.5V20M12 8.5C9.5 8.5 7.5 7.5 7.5 6 7.5 4.6 8.6 3.5 10 3.5c1.6 0 2 2.5 2 5 0-2.5.4-5 2-5 1.4 0 2.5 1.1 2.5 2.5 0 1.5-2 2.5-4.5 2.5",
    flag: "M6 21V3.5M6 4h11l-2.3 3.5L17 11H6",
    list: "M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01",
    eye: "M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z",
    chest: "M4 8h16v12H4zM2.5 8L5 4h14l2.5 4M10 12h4v3h-4z",
    fish: "M3 12c2-3.5 5.3-5.5 9-5.5 3.4 0 6.4 2 8.5 5.5-2.1 3.5-5.1 5.5-8.5 5.5-3.7 0-7-2-9-5.5zM16.5 8.5L20.5 5v14l-4-3.5",
    claw: "M6 3l2.5 18M12 3l1.5 18M18 3l-2.5 18",
    bulb: "M9.5 18h5M10.5 21h3M12 3a6 6 0 0 0-3.7 10.7c.9.7 1.7 1.9 1.7 3h4c0-1.1.8-2.3 1.7-3A6 6 0 0 0 12 3z",
    target: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 1.5V4M12 20v2.5M1.5 12H4M20 12h2.5",
    moon: { d: "M20.5 14.6A9 9 0 0 1 9.4 3.5a9 9 0 1 0 11.1 11.1z", fill: true },
    star: { d: "M12 2.8l2.8 5.9 6.4.8-4.7 4.4 1.2 6.3-5.7-3.1-5.7 3.1 1.2-6.3-4.7-4.4 6.4-.8z", fill: true },
    sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M5 5l1.8 1.8M17.2 17.2L19 19M5 19l1.8-1.8M17.2 6.8L19 5",
    "chevron-down": "M6 9l6 6 6-6",
    "chevron-right": "M9 6l6 6-6 6",
    check: "M5 12.5l4.5 4.5L19 7",
    close: "M6 6l12 12M18 6L6 18",
    "arrow-left": "M19 12H5M11 6l-6 6 6 6",
    "arrow-right": "M5 12h14M13 6l6 6-6 6",
    "zoom-in": "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16.5 16.5L20.5 20.5M8 11h6M11 8v6",
    filter: "M4 6h16M7 12h10M10 18h4",
  };
  const SVG_NS = "http://www.w3.org/2000/svg";
  function icon(name, cls) {
    const spec = ICONS[name];
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "ico" + (cls ? " " + cls : "") + (spec.fill ? " fill" : ""));
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", spec.d || spec);
    svg.append(path);
    return svg;
  }

  /* ---------- appearance ---------- */
  const darkQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  function applyTheme() {
    const dark = S.theme === "dark" || (S.theme === "auto" && darkQuery && darkQuery.matches);
    document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", dark ? "#101216" : "#f5f3ee");
  }
  if (darkQuery) {
    const onChange = () => { if (S.theme === "auto") applyTheme(); };
    if (darkQuery.addEventListener) darkQuery.addEventListener("change", onChange);
    else if (darkQuery.addListener) darkQuery.addListener(onChange);
  }
  function applyFont() {
    document.documentElement.style.setProperty("--scale", FONT_SCALES[S.font]);
  }

  /* ---------- reading view ---------- */
  const resolveImages = html => html.replace(/src="img:\/\/([^"]+)"/g, (m, key) => 'src="' + (IMAGES[key] || "") + '"');
  const resolveImage = key => IMAGES[String(key).replace(/^img:\/\//, "")] || key; // for a bare img:// key (note icons)

  function renderChapter(view, g) {
    const ch = g.chapters[S.chapter];
    const head = h("header", { class: "ch-head" });
    if (ch.label) head.append(h("div", { class: "label", text: ch.label }));
    head.append(h("h1", { text: ch.name }));
    const article = h("article", { class: "article" },
      head,
      h("div", { class: "article-body", html: resolveImages(ch.html) }),
      chapterEnd(g));
    view.textContent = "";
    view.append(article);
    $$(".box", article).forEach(box => {
      const head = $(".box-h", box);
      const title = head.textContent;
      head.textContent = "";
      head.append(icon(KINDS[box.dataset.kind]), h("span", { class: "box-title", text: title }), icon("chevron-down", "chev"));
      head.setAttribute("aria-expanded", "false");
      box.classList.add("closed"); // every box starts collapsed; tap the header to open it
    });
    $$(".fig", article).forEach(fig => fig.append(h("span", { class: "zoom" }, icon("zoom-in"))));
    // score-sheet tables can be wider than the column: pan them in place instead
    // of stretching the page. The guide HTML itself stays untouched — this is a
    // render-time wrapper only (search block indexes are unaffected).
    $$("table", article).forEach(table => {
      const wrap = h("div", { class: "table-scroll" });
      table.parentNode.insertBefore(wrap, table);
      wrap.append(table);
      wrap.addEventListener("scroll", () => {
        wrap.classList.toggle("has-more", wrap.scrollWidth - wrap.scrollLeft - wrap.clientWidth > 2);
      }, { passive: true });
    });
    syncTableScroll(article);
    $$(BLOCKS, $(".article-body", article)).forEach((block, i) => { block.dataset.b = i; });
    // back to where this chapter was left
    const p = S.pos[g.id];
    view.scrollTop = p && p.ch === S.chapter ? Math.round(p.ratio * (view.scrollHeight - view.clientHeight)) : 0;
  }

  function syncTableScroll(root) {
    $$(".table-scroll", root).forEach(w => {
      const canScroll = w.scrollWidth - w.clientWidth > 2;
      w.classList.toggle("can-scroll", canScroll);
      w.classList.toggle("has-more", canScroll && w.scrollWidth - w.scrollLeft - w.clientWidth > 2);
    });
  }

  function chapterEnd(g) {
    const i = S.chapter;
    const next = g.chapters[i + 1];
    const read = isRead(g, i);
    const markBtn = h("button", {
      class: "ghost",
      onclick: () => {
        toggle("read", g, i);
        markBtn.textContent = isRead(g, i) ? "取消已读标记" : "标记本话已读";
        renderDrawer();
      },
    }, read ? "取消已读标记" : "标记本话已读");
    const end = h("div", { class: "ch-end" }, markBtn);
    if (next) {
      end.append(h("button", { class: "primary", onclick: () => goChapter(i + 1, true) },
        h("span", { class: "small", text: "下一话" }),
        h("span", { class: "next", text: next.label + "　" + next.name })));
    } else {
      end.append(h("div", { class: "fin", text: "攻略到这里就结束了" }));
    }
    return end;
  }

  function goChapter(i, markRead) {
    const g = guide();
    if (markRead && !isRead(g, S.chapter)) toggle("read", g, S.chapter);
    S.chapter = i;
    S.tab = "read";
    setDrawer(false);
    render();
  }

  function scrollToNode(node) {
    if (!node) return;
    const box = node.closest(".box");
    if (box) box.classList.remove("closed");
    const view = $("#view");
    view.scrollTop += node.getBoundingClientRect().top - view.getBoundingClientRect().top - 8;
    node.classList.remove("flash");
    void node.offsetWidth;
    node.classList.add("flash");
    node.addEventListener("animationend", () => node.classList.remove("flash"), { once: true });
  }

  function jumpToSection(g, id) {
    S.chapter = Number(id.split("-")[0].slice(1));
    S.tab = "read";
    setDrawer(false);
    render();
    scrollToNode(document.getElementById(id));
  }

  function openBlock(g, chapter, block) {
    if (g.id !== S.guide) {
      S.guide = g.id;
      persist("guide", g.id);
      S.openChapters = {};
    }
    S.chapter = chapter;
    S.tab = "read";
    setDrawer(false);
    render();
    scrollToNode($$(BLOCKS, $(".article-body"))[block]);
  }

  // search hit on a checklist section (月/星/太阳之门): land on the chapter and flash the box
  function openSection(gid, secId) {
    if (gid !== S.guide) {
      S.guide = gid;
      persist("guide", gid);
      S.openChapters = {};
    }
    jumpToSection(guide(), secId);
  }

  /* ---------- check lists (doors / boss fights) ---------- */
  const KIND_ORDER = { moon: 0, star: 1, sun: 2 };

  function entryRow(g, e) {
    const done = isDone(g, e.id);
    const ch = g.chapters[e.chapter];
    const title = h("div", { class: "entry-title" }, icon(KINDS[e.kind]), h("span", { text: e.name || e.title }));
    if (e.kind === "boss") {
      const fights = g.sections.filter(x => x.kind === "boss" && x.chapter === e.chapter).length;
      if (fights > 1) title.append(h("span", { class: "chip", text: "第 " + e.no + " 场" }));
    }
    title.append(h("span", { class: "chip", text: ch.label }));
    const detail = e.kind === "boss"
      ? h("div", { class: "snippet", text: e.snippet })
      : h("div", null,
        h("div", { class: "meta" }, h("b", { text: "条件" }), h("span", { text: e.condition || "原文未注明" })),
        h("div", { class: "meta" }, h("b", { text: "奖励" }), h("span", { text: e.reward || "—" })));
    return h("div", {
      class: "entry " + e.kind + (done ? " done" : ""),
      onclick: () => jumpToSection(g, e.id),
    },
      h("button", {
        class: "check" + (done ? " done" : ""),
        "aria-label": done ? "取消完成标记" : "标记为已完成",
        onclick: event => { event.stopPropagation(); toggle("done", g, e.id); render(true); },
      }, done ? icon("check") : null),
      h("div", { class: "entry-body" }, title, detail));
  }

  function renderList(view, g, keepScroll) {
    const at = keepScroll ? view.scrollTop : 0;
    // doors grouped by kind (月/星/太阳), each entry in story order
    const groupOf = e => e.kind;
    const items = g.sections
      .filter(e => e.kind !== "boss")
      .map((e, i) => ({ e, i, group: groupOf(e) }))
      .sort((a, b) => KIND_ORDER[a.group] - KIND_ORDER[b.group] || a.i - b.i)
      .map(x => x.e);
    const doneCount = items.filter(e => isDone(g, e.id)).length;
    const shown = S.onlyTodo ? items.filter(e => !isDone(g, e.id)) : items;
    const list = h("div", { class: "list" },
      h("div", { class: "list-top" },
        h("span", null, h("b", { text: doneCount + " / " + items.length }), " 已完成"),
        h("button", {
          class: "filter" + (S.onlyTodo ? " on" : ""),
          onclick: () => { S.onlyTodo = !S.onlyTodo; render(); },
        }, icon("filter"), S.onlyTodo ? "显示全部" : "只看未完成")));
    let lastGroup = null;
    shown.forEach(e => {
      if (groupOf(e) !== lastGroup) {
        lastGroup = groupOf(e);
        const inGroup = items.filter(x => groupOf(x) === lastGroup);
        const name = KIND_LABEL[lastGroup];
        list.append(h("div", { class: "group-h", text: name + "　" + inGroup.filter(x => isDone(g, x.id)).length + " / " + inGroup.length }));
      }
      list.append(entryRow(g, e));
    });
    if (!shown.length) list.append(h("div", { class: "list-end", text: doneCount ? "全部完成" : "暂无内容" }));
    view.textContent = "";
    view.append(list);
    view.scrollTop = at;
  }

  /* ---------- notes: generic tabbed lists ---------- */
  function noteEntry(ns, r) {
    const openKey = ns.tab + ":" + r.id; // ids repeat across tabs; keep expansion state apart
    const open = !!ns.open[openKey] && !!(r.detail && r.detail.length);
    const entry = h("div", { class: "nentry" + (open ? " open" : ""), id: "note-" + ns.tab + "-" + r.id },
      h("button", {
        class: "nrow",
        "aria-expanded": String(open),
        onclick: event => {
          ns.open[openKey] = !open;
          event.currentTarget.setAttribute("aria-expanded", String(!!ns.open[openKey]));
          renderNotes($("#view"), true);
        },
      },
        r.icon ? h("img", { class: "n-icon", src: resolveImage(r.icon), alt: "" }) : null,
        h("span", { class: "n-main" },
          h("span", { class: "n-title" },
            h("span", { class: "n-name", text: r.name }),
            r.chip ? h("span", { class: "chip", text: r.chip }) : null),
          (r.sub || []).filter(Boolean).map(line => h("span", { class: "n-sub", text: line }))),
        r.detail && r.detail.length ? icon(open ? "chevron-down" : "chevron-right", "chev") : null));
    if (open) {
      const detail = h("div", { class: "n-detail" });
      r.detail.forEach(block => {
        if (block.grid) {
          const cols = h("div", { class: "n-cols" });
          block.grid.forEach(cell => cols.append(h("div", { class: "n-stat" }, h("b", { text: cell.b }), cell.text || "—")));
          detail.append(cols);
        } else if (block.kv) {
          const kvs = h("div", { class: "kvs" });
          block.kv.forEach(pair => kvs.append(h("span", { class: "kv" + (pair[1] === "-" ? " none" : "") }, h("b", { text: pair[0] }), pair[1])));
          detail.append(h("div", { class: "n-line" }, h("b", { text: block.label }), kvs));
        } else {
          detail.append(h("div", { class: "n-line" }, h("b", { text: block.label }), block.text || "—"));
        }
      });
      entry.append(detail);
    }
    return entry;
  }

  function renderNotes(view, keepScroll) {
    const at = keepScroll ? view.scrollTop : 0;
    const g = guide();
    const n = NOTES[g.id];
    const wrap = h("div", { class: "notes" });
    if (!n) {
      wrap.append(h("div", { class: "hint", text: "这部作品还没有笔记内容。" }));
      view.textContent = "";
      view.append(wrap);
      return;
    }
    const ns = notesState(g.id);
    const subs = h("div", { class: "subtabs" });
    n.tabs.forEach(t => subs.append(h("button", {
      class: "subtab" + (ns.tab === t.key ? " active" : ""),
      onclick: () => { ns.tab = t.key; persist("notes", S.notes); render(); },
    }, t.label)));
    wrap.append(subs);
    const tabDef = n.tabs.find(t => t.key === ns.tab);
    const all = n.rows[ns.tab] || [];
    const rows = all.filter(r => !tabDef.filters.some(f => {
      const v = ns.filters[f.key];
      return v && v !== "all" && (!r.filter || r.filter[f.key] !== v);
    }));
    const top = h("div", { class: "list-top" }, h("span", null, h("b", { text: rows.length + " / " + all.length }), " 条记录"));
    tabDef.filters.forEach(f => {
      const cur = ns.filters[f.key] || "all";
      const curLabel = cur === "all" ? "全部" : ((f.options.find(o => o.key === cur) || {}).label || cur);
      top.append(h("button", {
        class: "filter" + (cur !== "all" ? " on" : ""),
        onclick: () => openNoteFilter(tabDef, f),
      }, icon("filter"), f.label + "：" + curLabel));
    });
    wrap.append(top);
    rows.forEach(r => wrap.append(noteEntry(ns, r)));
    view.textContent = "";
    view.append(wrap);
    view.scrollTop = at;
  }

  /* ---------- gifts: checklist of presents for 冷钢3 ---------- */
  function renderGifts(view, keepScroll) {
    const at = keepScroll ? view.scrollTop : 0;
    const g = guide();
    const gifts = GIFTS[g.id] ? GIFTS[g.id].rows : [];
    const doneCount = gifts.filter(x => isDone(g, "gift-" + x.id)).length;
    const shown = S.onlyTodo ? gifts.filter(x => !isDone(g, "gift-" + x.id)) : gifts;
    const wrap = h("div", { class: "notes" },
      h("div", { class: "list-top" },
        h("span", null, h("b", { text: doneCount + " / " + gifts.length }), " 已送出"),
        h("button", {
          class: "filter" + (S.onlyTodo ? " on" : ""),
          onclick: () => { S.onlyTodo = !S.onlyTodo; render(); },
        }, icon("filter"), S.onlyTodo ? "显示全部" : "只看未送")));
    shown.forEach(x => {
      const done = isDone(g, "gift-" + x.id);
      wrap.append(h("div", { class: "nentry gift" + (done ? " done" : ""), id: "gift-" + x.id },
        h("button", {
          class: "check" + (done ? " done" : ""),
          "aria-label": done ? "取消已送标记" : "标记为已送",
          onclick: event => { event.stopPropagation(); toggle("done", g, "gift-" + x.id); render(true); },
        }, done ? icon("check") : null),
        h("div", { class: "nrow static" },
          h("span", { class: "n-main" },
            h("span", { class: "n-title" },
              h("span", { class: "n-name", text: x.name }),
              h("span", { class: "chip", text: x.who })),
            h("span", { class: "n-sub", text: (x.price === "0" ? "不可购买" : x.price + " 米拉") + " · " + x.when }),
            h("span", { class: "n-sub", text: x.how }),
            h("span", { class: "n-sub", text: x.effect })))));
    });
    if (!shown.length) wrap.append(h("div", { class: "list-end", text: doneCount ? "全部礼物都已送出" : "暂无内容" }));
    view.textContent = "";
    view.append(wrap);
    view.scrollTop = at;
  }

  function openPicker(titleText, options, active, onPick) {
    const sheet = $("#picker .sheet");
    sheet.textContent = "";
    sheet.append(h("h3", { text: titleText }));
    const list = h("div", { class: "pick-list" });
    options.forEach(op => list.append(h("button", {
      class: "pick" + (op.key === active ? " active" : ""),
      onclick: () => { closeOverlay("picker"); onPick(op.key); },
    }, h("span", { text: op.label }), h("span", { class: "pick-count", text: String(op.count) }))));
    sheet.append(list);
    openOverlay("picker");
  }

  function openNoteFilter(tabDef, f) {
    const ns = notesState(guide().id);
    const all = (NOTES[guide().id].rows[tabDef.key] || []).length;
    openPicker("按" + f.label + "筛选", [{ key: "all", label: "全部", count: all }].concat(f.options),
      ns.filters[f.key] || "all", key => {
        ns.filters[f.key] = key;
        persist("notes", S.notes);
        render();
      });
  }

  function openNoteHit(jump) {
    if (jump.g && jump.g !== S.guide) { // all-scope search may land in another game
      S.guide = jump.g;
      persist("guide", jump.g);
      S.openChapters = {};
    }
    if (jump.tab === "gifts") {
      S.tab = "gifts";
    } else {
      const n = NOTES[guide().id];
      const ns = notesState(guide().id);
      if (n && n.tabs.some(t => t.key === jump.sub)) ns.tab = jump.sub;
      const tabDef = n && n.tabs.find(t => t.key === ns.tab);
      (tabDef ? tabDef.filters : []).forEach(f => { ns.filters[f.key] = "all"; }); // so the hit stays visible
      persist("notes", S.notes);
      S.tab = "notes";
    }
    render();
    scrollToNode(document.getElementById(jump.id));
  }

  /* ---------- drawer ---------- */
  function chapterRow(g, ch, i) {
    const sections = g.sections.filter(e => e.chapter === i);
    const read = isRead(g, i);
    const fights = sections.filter(e => e.kind === "boss").length;
    const figures = (ch.html.match(/class="fig"/g) || []).length;
    const facts = [sections.length && sections.length + " 个小节", figures && figures + " 张图"].filter(Boolean);
    const line = h("div", { class: "ch-line" },
      h("div", { class: "ch-main", onclick: () => goChapter(i, false) },
        h("span", { class: "ch-label", text: ch.label }),
        h("span", { class: "ch-text" },
          h("span", { class: "ch-name", text: ch.name }),
          h("span", { class: "ch-sub", text: facts.length ? facts.join(" · ") : "无小节和配图" })),
        h("button", {
          class: "check" + (read ? " done" : ""),
          "aria-label": read ? "取消已读标记" : "标记为已读",
          onclick: event => {
            event.stopPropagation();
            toggle("read", g, i);
            renderDrawer();
            if (!S.home && S.tab === "read" && i === S.chapter) {
              const btn = $(".ch-end .ghost");
              if (btn) btn.textContent = isRead(g, i) ? "取消已读标记" : "标记本话已读";
            }
          },
        }, read ? icon("check") : null)));
    const oc = openChapters();
    const row = h("div", { class: "ch-row" + (oc[i] ? " open" : "") + (i === S.chapter ? " current" : "") }, line);
    if (sections.length) {
      line.append(h("button", {
        class: "expand",
        "aria-label": oc[i] ? "收起小节" : "展开小节",
        "aria-expanded": String(!!oc[i]),
        onclick: event => {
          event.stopPropagation();
          oc[i] = !oc[i];
          event.currentTarget.setAttribute("aria-expanded", String(!!oc[i]));
          renderDrawer();
        },
      }, icon("chevron-right")));
      const secList = h("div", { class: "sec-list" });
      sections.forEach(e => {
        secList.append(h("div", {
          class: "sec " + e.kind + (isDone(g, e.id) ? " done" : ""),
          onclick: () => jumpToSection(g, e.id),
        }, icon(KINDS[e.kind]), h("span", { text: e.kind === "boss" && fights > 1 ? e.title + " " + e.no : (e.name || e.title) })));
      });
      row.append(secList);
    }
    return row;
  }

  function renderDrawer() {
    if (S.home || !GUIDES.length) return;
    const g = guide();
    const readCount = g.chapters.filter((c, i) => isRead(g, i)).length;
    const head = h("div", { class: "drawer-head" },
      h("button", { class: "home-link", onclick: goHome }, icon("arrow-left"), "选择轨迹"),
      h("h2", null, g.game, h("small", { text: g.name })));
    if (GUIDES.length > 1) {
      const dd = h("div", { class: "guide-drop" });
      const btn = h("button", {
        class: "guide-drop-btn",
        "aria-label": "切换作品",
        "aria-expanded": "false",
        "aria-controls": "guide-drop-list",
        onclick: event => {
          event.stopPropagation();
          dd.classList.toggle("open");
          btn.setAttribute("aria-expanded", String(dd.classList.contains("open")));
        },
      },
        h("span", { class: "gd-dot", style: "--gd:" + g.color + ";--gd-dark:" + g.colorDark }),
        h("span", { class: "gd-label", text: g.game + " · " + g.name }),
        icon("chevron-down", "chev"));
      const list = h("div", { class: "guide-drop-list", id: "guide-drop-list", role: "listbox", "aria-label": "选择作品" });
      GUIDES.forEach(x => list.append(h("button", {
        class: "guide-drop-opt" + (x.id === g.id ? " active" : ""),
        role: "option",
        "aria-selected": x.id === g.id ? "true" : "false",
        onclick: () => {
          dd.classList.remove("open");
          btn.setAttribute("aria-expanded", "false");
          switchGuide(x.id);
        },
      },
        h("span", { class: "gd-dot", style: "--gd:" + x.color + ";--gd-dark:" + x.colorDark }),
        h("span", { class: "gd-label", text: x.game + " · " + x.name }),
        x.id === g.id ? icon("check", "gd-check") : null)));
      dd.append(btn, list);
      head.append(dd);
    }
    head.append(
      h("div", { class: "progress", text: "已读 " + readCount + " / " + g.chapters.length + " 话" }),
      h("div", { class: "bar" }, h("i", { style: "width:" + Math.round(readCount / g.chapters.length * 100) + "%" })));
    const body = h("div", { class: "drawer-body" });
    g.chapters.forEach((ch, i) => body.append(chapterRow(g, ch, i)));
    const drawer = $(".drawer");
    const prevBody = $(".drawer-body", drawer);
    const at = prevBody && drawer.dataset.guide === g.id ? prevBody.scrollTop : 0;
    drawer.dataset.guide = g.id;
    drawer.textContent = "";
    drawer.append(head, body);
    body.scrollTop = at;
  }

  function switchGuide(id) {
    if (id === S.guide) { setDrawer(false); return; }
    S.guide = id;
    persist("guide", id);
    const p = S.pos[id];
    S.chapter = p ? Math.min(p.ch, guide().chapters.length - 1) : 0;
    S.tab = "read";
    S.openChapters = {};
    setDrawer(false);
    render();
  }

  function closeGuideDrop(refocus) {
    const open = $$(".drawer .guide-drop.open");
    if (!open.length) return false;
    open.forEach(d => {
      const hadFocus = refocus && d.contains(document.activeElement);
      d.classList.remove("open");
      const b = $(".guide-drop-btn", d);
      if (b) {
        b.setAttribute("aria-expanded", "false");
        if (hadFocus) {
          try { b.focus({ preventScroll: true }); } catch (e) { b.focus(); }
        }
      }
    });
    return true;
  }

  function setDrawer(open) {
    const was = S.drawer;
    S.drawer = open;
    document.body.classList.toggle("drawer-open", open);
    document.body.classList.toggle("masked", open);
    const drawer = $(".drawer");
    if (open && !was) {
      closeGuideDrop();
      // the drawer opened from #btn-menu, or from a tap on the centred title
      const active = document.activeElement;
      focusReturn.drawer = active && active.id === "top-title" ? $("#btn-menu") : rememberTrigger();
      drawer.removeAttribute("aria-hidden");
      moveFocus(drawer);
    } else if (!open && was) {
      closeGuideDrop();
      restoreFocus("drawer");
      drawer.setAttribute("aria-hidden", "true");
    }
    syncBack();
  }

  /* ---------- home: pick a game ---------- */
  function gameCard(g) {
    const total = g.chapters.length;
    const readCount = (S.read[g.id] || []).length;
    const p = S.pos[g.id];
    const ch = p ? g.chapters[Math.min(p.ch, total - 1)] : null;
    const progress = [ch ? "读到 " + ch.label : "共 " + total + " 话", readCount ? "已读 " + readCount + " / " + total : ""]
      .filter(Boolean).join(" · ");
    return h("button", { class: "game-card", style: "--gc:" + g.color + ";--gc-dark:" + g.colorDark, onclick: () => enterGuide(g.id) },
      h("span", { class: "gc-accent" }),
      h("span", { class: "gc-main" },
        h("span", { class: "gc-game", text: g.game }),
        h("span", { class: "gc-name", text: g.name }),
        h("span", { class: "gc-progress", text: progress })),
      g.thumb ? h("img", { class: "gc-thumb", src: resolveImage(g.thumb), alt: "" }) : null,
      icon("chevron-right", "chev"));
  }

  function renderHome(view) {
    const wrap = h("div", { class: "home" }, h("div", { class: "home-hint", text: "选择一部作品" }));
    GUIDES.forEach(g => wrap.append(gameCard(g)));
    if (!GUIDES.length) wrap.append(h("div", { class: "hint", text: "没有找到攻略内容，请先运行 tools/fetch_guide.py。" }));
    view.textContent = "";
    view.append(wrap);
    view.scrollTop = 0;
  }

  function enterGuide(id) {
    S.guide = id;
    persist("guide", id);
    const p = S.pos[id];
    S.chapter = p ? Math.min(p.ch, guide().chapters.length - 1) : 0;
    S.tab = "read";
    S.openChapters = {};
    S.home = false;
    setDrawer(false);
    render();
  }

  function goHome() {
    S.home = true;
    setDrawer(false);
    render();
  }

  /* ---------- frame ---------- */
  function renderTop() {
    const title = $("#top-title");
    title.textContent = "";
    if (S.home) {
      title.append(h("span", { class: "t-name", text: "轨迹攻略" }));
      return;
    }
    const g = guide();
    if (S.tab === "read") {
      const ch = g.chapters[S.chapter];
      if (ch.label) title.append(h("span", { class: "t-label", text: ch.label }));
      title.append(h("span", { class: "t-name", text: ch.name }));
    } else if (S.tab === "gifts") {
      title.append(h("span", { class: "t-name", text: "礼物清单" }));
    } else if (S.tab === "notes") {
      const n = NOTES[g.id];
      const ns = notesState(g.id);
      const tabDef = n && n.tabs.find(t => t.key === ns.tab);
      title.append(h("span", { class: "t-label", text: "笔记 ·" }), h("span", { class: "t-name", text: tabDef ? tabDef.label : "" }));
    } else {
      title.append(h("span", { class: "t-name", text: "之门清单" }));
    }
  }

  // Tabs depend on the game: 阅读 always, 之门 for checklist sections, 礼物/笔记 when that data exists.
  function tabsFor(g) {
    const tabs = [["read", "阅读", "book"]];
    const checklist = g.sections.filter(e => KIND_LABEL[e.kind]); // door-like sections only (moon/star/sun)
    if (checklist.length) tabs.push(["doors", "之门", "door"]);
    if (GIFTS[g.id]) tabs.push(["gifts", "礼物", "gift"]);
    if (NOTES[g.id]) tabs.push(["notes", "笔记", "notes"]);
    return tabs;
  }

  function renderTabs() {
    const nav = $("#tabs");
    nav.textContent = "";
    if (S.home) return;
    const g = guide();
    tabsFor(g).forEach(([id, label, ico]) => {
      const tab = h("button", { class: "tab" + (S.tab === id ? " active" : ""), onclick: () => setTab(id) }, icon(ico), h("span", { text: label }));
      if (id === "doors") {
        const left = g.sections.filter(e => KIND_LABEL[e.kind] && !isDone(g, e.id)).length;
        if (left) tab.append(h("span", { class: "badge", text: String(left) }));
      } else if (id === "gifts") {
        const rows = GIFTS[g.id] ? GIFTS[g.id].rows : [];
        const left = rows.filter(x => !isDone(g, "gift-" + x.id)).length;
        if (left) tab.append(h("span", { class: "badge", text: String(left) }));
      }
      nav.append(tab);
    });
  }

  function setTab(tab) {
    if (!tabsFor(guide()).some(t => t[0] === tab)) tab = "read";
    S.tab = tab;
    render();
  }

  function render(keepScroll) {
    const view = $("#view");
    document.body.classList.toggle("home", S.home);
    renderTop();
    if (S.home) {
      renderHome(view);
    } else {
      const g = guide();
      if (S.tab === "read") renderChapter(view, g);
      else if (S.tab === "doors") renderList(view, g, keepScroll);
      else if (S.tab === "gifts") renderGifts(view, keepScroll);
      else renderNotes(view, keepScroll);
    }
    renderTabs();
    renderDrawer();
    syncBack();
  }

  /* ---------- back / overlays ---------- */
  const FOCUSABLE = "button, a[href], input, select, textarea, [tabindex]:not([tabindex=\"-1\"])";
  const focusReturn = {}; // surface id -> element to put focus back on when it closes
  function moveFocus(el) {
    const target = $(FOCUSABLE, el) || el;
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); }
  }
  function restoreFocus(id) {
    const back = focusReturn[id];
    delete focusReturn[id];
    if (back && back.isConnected) {
      try { back.focus({ preventScroll: true }); } catch (e) { back.focus(); }
    }
  }
  function rememberTrigger() {
    const active = document.activeElement;
    if (active && active.matches && active.matches(FOCUSABLE)) return active;
    return null;
  }
  function topOverlay() {
    for (let i = OVERLAYS.length - 1; i >= 0; i--) {
      if (document.getElementById(OVERLAYS[i]).classList.contains("open")) return OVERLAYS[i];
    }
    return null;
  }
  function openOverlay(id) {
    const el = document.getElementById(id);
    if (!el.classList.contains("open")) {
      focusReturn[id] = rememberTrigger();
      el.classList.add("open");
      // the viewer is a canvas-style surface (pinch/pan): semantics only, no focus jump
      if (id !== "viewer") moveFocus(el);
    }
    syncBack();
  }
  function closeOverlay(id) {
    const el = document.getElementById(id);
    if (el.classList.contains("open")) {
      el.classList.remove("open");
      if (id !== "viewer") restoreFocus(id);
    }
    syncBack();
  }
  function canBack() { return !!topOverlay() || S.drawer || S.tab !== "read" || !S.home; }
  function goBack() {
    const overlay = topOverlay();
    if (overlay) { closeOverlay(overlay); return true; }
    if (S.drawer) {
      if (closeGuideDrop(true)) return true;
      setDrawer(false);
      return true;
    }
    if (!S.home && S.tab !== "read") { setTab("read"); return true; }
    if (!S.home) { goHome(); return true; } // inside a game: back goes to the game picker
    return false;                           // on the picker: let the system leave the app
  }
  function syncBack() {
    if (window.AndroidBridge && AndroidBridge.setCanBack) AndroidBridge.setCanBack(canBack());
  }
  window.TrailsBack = goBack;

  /* ---------- search ---------- */
  const searchIndex = {}; // guide id -> entries, built lazily on first use
  const PY = window.PINYIN || {}; // build-time table (pypinyin): char -> pinyin initial

  function pyOf(text) {
    let out = "";
    for (const ch of String(text)) {
      if (PY[ch]) out += PY[ch];
      else if (/[a-zA-Z0-9]/.test(ch)) out += ch.toLowerCase();
    }
    return out;
  }

  function ensureIndex(gid) {
    if (searchIndex[gid]) return;
    const g = GUIDES.find(x => x.id === gid);
    const items = [];
    const tpl = document.createElement("template");
    g.chapters.forEach((ch, ci) => {
      tpl.innerHTML = ch.html;
      $$(BLOCKS, tpl.content).forEach((block, bi) => {
        const copy = block.cloneNode(true);
        $$("br", copy).forEach(br => br.replaceWith(" · "));
        const text = copy.textContent.replace(/\s+/g, " ").trim();
        items.push({ g: gid, ch: ci, b: bi, text, py: pyOf(text), type: "章节正文" });
      });
    });
    const n = NOTES[gid];
    if (n) {
      n.tabs.forEach(t => (n.rows[t.key] || []).forEach(r => {
        const detailText = (r.detail || []).map(d =>
          d.grid ? d.grid.map(c => (c.b ? c.b + " " : "") + (c.text || "")).join(" ")
            : d.kv ? (d.label || "") + " " + d.kv.map(p => p[0] + " " + p[1]).join(" ")
              : (d.label || "") + " " + (d.text || "")).join(" ");
        const text = [r.name, r.chip].concat(r.sub || [], detailText).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
        items.push({
          g: gid, jump: { g: gid, tab: "notes", sub: t.key, id: "note-" + t.key + "-" + r.id },
          text, py: pyOf(text), type: "笔记 · " + t.label,
        });
      }));
    }
    const gf = GIFTS[gid];
    if (gf) {
      gf.rows.forEach(x => {
        const text = [x.name, x.who, x.when, x.how, x.effect].filter(Boolean).join(" ");
        items.push({ g: gid, jump: { g: gid, tab: "gifts", id: "gift-" + x.id }, text, py: pyOf(text), type: "礼物" });
      });
    }
    g.sections.filter(e => KIND_LABEL[e.kind]).forEach(e => {
      const text = [e.name || e.title, e.condition, e.reward].filter(Boolean).join(" ");
      items.push({ g: gid, sec: e.id, text, py: pyOf(text), type: "之门 · " + KIND_LABEL[e.kind] });
    });
    searchIndex[gid] = items;
  }

  function snippet(text, terms) {
    const low = text.toLowerCase();
    let at = -1;
    terms.forEach(t => { const i = low.indexOf(t); if (i >= 0 && (at < 0 || i < at)) at = i; });
    const from = Math.max(0, at - 18);
    const to = Math.min(text.length, at + 56);
    const re = new RegExp("(" + terms.map(escapeRegExp).join("|") + ")", "gi");
    const html = text.slice(from, to).split(re)
      .map((part, i) => (i % 2 ? "<mark>" + escapeHtml(part) + "</mark>" : escapeHtml(part))).join("");
    return (from > 0 ? "…" : "") + html + (to < text.length ? "…" : "");
  }

  function runSearch(query) {
    const raw = String(query).trim();
    const terms = raw.toLowerCase().split(/\s+/).filter(Boolean);
    const out = $(".search-results");
    out.textContent = "";
    if (!terms.length) {
      renderSearchIdle(out);
      return;
    }
    ensureIndex(S.guide);
    if (S.searchScope === "all") GUIDES.forEach(g => ensureIndex(g.id));
    const pool = S.searchScope === "all"
      ? GUIDES.reduce((acc, g) => acc.concat(searchIndex[g.id]), [])
      : searchIndex[S.guide];
    const pureAscii = t => /^[a-z0-9]+$/.test(t);
    const hits = pool.filter(item => terms.every(t => {
      const low = item.text.toLowerCase();
      return low.indexOf(t) >= 0 || (pureAscii(t) && item.py.indexOf(t) >= 0);
    }));
    hits.slice(0, 80).forEach(item => {
      const g = GUIDES.filter(x => x.id === item.g)[0];
      const ch = item.ch != null ? g.chapters[item.ch] : null;
      const loc = ch ? ch.label + " " + ch.name
        : item.sec ? ((g.sections.find(e => e.id === item.sec) || {}).name || (g.sections.find(e => e.id === item.sec) || {}).title || "")
        : "";
      const where = (S.searchScope === "all" ? g.game + " · " : "") + loc;
      out.append(h("button", {
        class: "hit",
        onclick: () => {
          rememberRecent(raw);
          closeOverlay("search");
          if (item.jump) openNoteHit(item.jump);
          else if (item.sec) openSection(item.g, item.sec);
          else openBlock(g, item.ch, item.b);
        },
      },
        h("span", { class: "hit-line" },
          item.type ? h("span", { class: "hit-type", text: item.type }) : null,
          h("span", { class: "where", text: where })),
        h("span", { class: "text", html: snippet(item.text, terms) })));
    });
    if (!hits.length) out.append(h("div", { class: "hint", text: "没有找到「" + raw + "」" }));
    else if (hits.length > 80) out.append(h("div", { class: "hint", text: "共 " + hits.length + " 条，仅显示前 80 条" }));
  }

  /* recent queries: last 10, deduped, newest first */
  function recentList() { return Array.isArray(S.recent) ? S.recent : []; }
  function rememberRecent(query) {
    if (!query) return;
    const list = recentList().filter(x => x !== query);
    list.unshift(query);
    S.recent = list.slice(0, 10);
    persist("recent", S.recent);
  }
  function renderSearchIdle(out) {
    const recent = recentList();
    if (!recent.length) {
      out.append(h("div", { class: "hint", text: "输入关键词搜索攻略\n例如：暗物质 · 封印石 · 耀脉" }));
      return;
    }
    const row = h("div", { class: "recent", role: "group", "aria-label": "最近搜索" },
      h("div", { class: "recent-head" },
        h("span", { class: "recent-label", text: "最近搜索" }),
        h("button", {
          class: "recent-clear",
          onclick: () => {
            S.recent = [];
            persist("recent", S.recent);
            out.textContent = "";
            renderSearchIdle(out);
          },
        }, "清空")));
    recent.forEach(q => row.append(h("button", {
      class: "recent-chip",
      onclick: () => {
        const inp = $("#search-input");
        inp.value = q;
        runSearch(q);
      },
    }, q)));
    out.append(row);
  }

  /* ---------- settings ---------- */
  const external = { target: "_blank", rel: "noopener" };

  function aboutNode(g) {
    const about = h("div", { class: "about-one" },
      h("p", null, "本应用是个人使用的离线阅读工具，非官方产品。攻略内容搬运自 ",
        h("a", Object.assign({ href: "https://trails-game.com/" }, external), "轨迹系列 – Cafe"),
        "，原作者 ", g.author || "（见原网页）", "。"),
      h("p", null, "原文地址：", h("a", Object.assign({ href: g.source }, external), g.source)),
      h("p", null, "许可：", h("a", Object.assign({ href: "https://creativecommons.org/licenses/by-nc/4.0/deed-zh" }, external),
        "知识共享 署名 – 非商业性使用 4.0 国际许可协议（CC BY-NC 4.0）"), "，仅限非商业用途。"),
      h("p", null, "改动说明：仅重新排版，并增加了章节导航、之门 / Boss 清单和搜索；文字未作修改，配图即原文图片。"),
      h("p", null, "内容快照日期：" + g.fetched + "。原文更新后需要重新同步。"));
    if (g.related && g.related.length) {
      const list = h("ul");
      g.related.forEach(link => list.append(h("li", null, h("a", Object.assign({ href: link.url }, external), link.label))));
      about.append(h("p", { text: "这几部分未收录，请到原网页查看：" }), list);
    }
    return about;
  }

  function openSettings() {
    renderSettings();
    openOverlay("settings");
  }

  function renderSettings() {
    const fonts = $("#font-opts");
    fonts.textContent = "";
    FONT_NAMES.forEach((name, i) => fonts.append(h("button", {
      class: i === S.font ? "active" : "",
      onclick: () => { S.font = i; persist("font", i); applyFont(); renderSettings(); },
    }, name)));
    const themes = $("#theme-opts");
    themes.textContent = "";
    THEMES.forEach(([id, name]) => themes.append(h("button", {
      class: S.theme === id ? "active" : "",
      onclick: () => { S.theme = id; persist("theme", id); applyTheme(); renderSettings(); },
    }, name)));
    const about = $("#about");
    about.textContent = "";
    // from the picker: show where every game's content comes from
    if (S.home) GUIDES.forEach(g => about.append(aboutNode(g)));
    else about.append(aboutNode(guide()));
  }

  /* ---------- image viewer (pinch / pan / swipe) ---------- */
  let viewerImages = [];
  let viewerAt = 0;

  function showViewerImage() {
    const img = $("#viewer-img");
    const source = viewerImages[viewerAt];
    resetZoom();
    img.src = source.getAttribute("src");
    img.alt = source.alt;
    $("#viewer-count").textContent = viewerAt + 1 + " / " + viewerImages.length;
    $("#viewer-prev").disabled = viewerAt === 0;
    $("#viewer-next").disabled = viewerAt === viewerImages.length - 1;
  }
  function openViewer(img) {
    viewerImages = $$(".fig img", $("#view"));
    viewerAt = viewerImages.indexOf(img);
    showViewerImage();
    openOverlay("viewer");
  }
  function stepViewer(delta) {
    const next = viewerAt + delta;
    if (next < 0 || next >= viewerImages.length) return;
    viewerAt = next;
    showViewerImage();
  }

  let resetZoom = () => {};
  function setupViewer() {
    const overlay = $("#viewer");
    const img = $("#viewer-img");
    let scale = 1, tx = 0, ty = 0, start = null, moved = false, pressedAt = 0, lastTap = null, tapTimer = 0;
    const pointers = new Map();

    const apply = () => {
      img.style.transform = "translate(" + tx + "px," + ty + "px) scale(" + scale + ")";
    };
    resetZoom = () => { scale = 1; tx = 0; ty = 0; apply(); };
    const centre = () => ({ x: overlay.clientWidth / 2, y: overlay.clientHeight / 2 });
    const clamp = () => {
      const c = centre();
      const mx = Math.max(0, img.offsetWidth * scale / 2 - c.x);
      const my = Math.max(0, img.offsetHeight * scale / 2 - c.y);
      tx = Math.max(-mx, Math.min(mx, tx));
      ty = Math.max(-my, Math.min(my, ty));
    };
    const snapshot = () => {
      const p = Array.from(pointers.values());
      if (p.length === 1) return { x: p[0].x, y: p[0].y, scale, tx, ty };
      return {
        d: Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y),
        cx: (p[0].x + p[1].x) / 2, cy: (p[0].y + p[1].y) / 2,
        scale, tx, ty,
      };
    };
    // Scale about the image centre so that the image point under (x, y) stays there.
    const zoomAt = (next, x, y) => {
      const c = centre();
      const ux = (x - c.x - tx) / scale;
      const uy = (y - c.y - ty) / scale;
      scale = next;
      tx = x - c.x - ux * scale;
      ty = y - c.y - uy * scale;
      if (scale === 1) { tx = 0; ty = 0; }
      clamp();
      apply();
    };

    overlay.addEventListener("pointerdown", event => {
      if (event.target.closest("button")) return;
      overlay.setPointerCapture(event.pointerId);
      overlay.classList.add("dragging");
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      start = snapshot();
      moved = false;
      pressedAt = Date.now();
    });
    overlay.addEventListener("pointermove", event => {
      if (!pointers.has(event.pointerId)) return;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const now = snapshot();
      if (!start) { start = now; return; }
      if (now.d != null && start.d != null) { // two fingers: pinch
        moved = true;
        zoomAt(Math.min(6, Math.max(1, start.scale * now.d / start.d)), now.cx, now.cy);
      } else if (now.d == null) { // one finger: pan when zoomed in
        if (Math.abs(now.x - start.x) + Math.abs(now.y - start.y) > 8) moved = true;
        if (scale > 1) {
          tx = start.tx + now.x - start.x;
          ty = start.ty + now.y - start.y;
          clamp();
          apply();
        }
      }
    });
    const release = event => {
      if (!pointers.has(event.pointerId)) return;
      pointers.delete(event.pointerId);
      if (pointers.size) { start = snapshot(); return; }
      overlay.classList.remove("dragging");
      const from = start;
      start = null;
      if (!from) return;
      if (moved) {
        const dx = event.clientX - from.x;
        const dy = event.clientY - from.y;
        if (scale === 1 && Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.5) stepViewer(dx < 0 ? 1 : -1);
        return;
      }
      if (Date.now() - pressedAt > 400) return; // long press, not a tap
      const tap = { x: event.clientX, y: event.clientY };
      const twice = lastTap && Date.now() - lastTap.at < 320 && Math.hypot(tap.x - lastTap.x, tap.y - lastTap.y) < 32;
      clearTimeout(tapTimer);
      if (twice) {
        lastTap = null;
        if (scale > 1) resetZoom(); else zoomAt(3, tap.x, tap.y);
      } else {
        lastTap = Object.assign({ at: Date.now() }, tap);
        tapTimer = setTimeout(() => {
          if (scale === 1) closeOverlay("viewer"); else resetZoom();
        }, 300);
      }
    };
    overlay.addEventListener("pointerup", release);
    overlay.addEventListener("pointercancel", event => {
      pointers.delete(event.pointerId);
      start = null;
      overlay.classList.remove("dragging");
    });
  }

  /* ---------- wiring ---------- */
  function init() {
    $("#btn-menu").append(icon("menu"));
    $("#btn-search").append(icon("search"));
    $("#btn-settings").append(icon("sliders"));
    $("#btn-menu").addEventListener("click", () => setDrawer(!S.drawer));
    $("#top-title").addEventListener("click", () => { if (!S.home) setDrawer(true); });
    $("#btn-search").addEventListener("click", () => {
      openOverlay("search");
      $("#search-input").focus();
    });
    $("#btn-settings").addEventListener("click", openSettings);
    $(".scrim").addEventListener("click", () => setDrawer(false));
    // clicking anywhere else in the drawer closes an open game dropdown
    $(".drawer").addEventListener("click", event => {
      if (!event.target.closest(".guide-drop")) closeGuideDrop();
    });

    const searchBack = $("#search .icon-btn");
    searchBack.append(icon("arrow-left"));
    searchBack.addEventListener("click", () => closeOverlay("search"));
    const searchInput = $("#search-input");
    searchInput.addEventListener("input", event => runSearch(event.target.value));
    // the soft keyboard's "search" key: results are already live, just put the keyboard away
    searchInput.addEventListener("search", () => {
      rememberRecent(searchInput.value.trim());
      searchInput.blur();
    });
    // focused with an empty box: show recent queries (if any)
    searchInput.addEventListener("focus", () => { if (!searchInput.value.trim()) runSearch(""); });
    // search scope: current game (default) or everything, lazily indexing as needed
    const scope = $("#search-scope");
    [["guide", "当前作品"], ["all", "全部作品"]].forEach(([value, label]) => {
      const btn = h("button", {
        "data-scope": value,
        "aria-pressed": String(S.searchScope === value),
        onclick: () => {
          if (S.searchScope === value) return;
          S.searchScope = value;
          persist("searchScope", value);
          $$("#search-scope button").forEach(b => {
            const on = b.dataset.scope === value;
            b.classList.toggle("active", on);
            b.setAttribute("aria-pressed", String(on));
          });
          runSearch(searchInput.value);
        },
      }, label);
      if (S.searchScope === value) btn.classList.add("active");
      scope.append(btn);
    });
    $("#settings").addEventListener("click", event => {
      if (event.target === event.currentTarget) { closeOverlay("settings"); return; }
      // inside the APK the page cannot leave itself: ask the app to open the link in a browser
      const link = event.target.closest("a[href]");
      if (link && window.AndroidBridge && AndroidBridge.openUrl) {
        event.preventDefault();
        AndroidBridge.openUrl(link.href);
      }
    });
    $("#picker").addEventListener("click", event => { if (event.target === event.currentTarget) closeOverlay("picker"); });
    $("#viewer .icon-btn[data-close]").append(icon("close"));
    $("#viewer .icon-btn[data-close]").addEventListener("click", () => closeOverlay("viewer"));
    $("#viewer-prev").append(icon("arrow-left"));
    $("#viewer-prev").addEventListener("click", () => stepViewer(-1));
    $("#viewer-next").append(icon("arrow-right"));
    $("#viewer-next").addEventListener("click", () => stepViewer(1));

    $("#view").addEventListener("click", event => {
      const head = event.target.closest(".box-h");
      if (head) {
        head.parentNode.classList.toggle("closed");
        const expanded = !head.parentNode.classList.contains("closed");
        head.setAttribute("aria-expanded", String(expanded));
        if (expanded) syncTableScroll(head.parentNode);
        return;
      }
      const img = event.target.closest(".fig img");
      if (img) openViewer(img);
    });
    window.addEventListener("resize", () => syncTableScroll($("#view")));

    // the sheets draw a drag handle: honour it with a pull-down-to-close gesture
    const setupSheetDismiss = id => {
      const overlay = document.getElementById(id);
      const sheet = $(".sheet", overlay);
      let startY = null, dy = 0, dragging = false, pid = 0, suppressClick = false;
      sheet.addEventListener("pointerdown", event => {
        if (event.button || sheet.scrollTop > 0) return; // never fight a scrolled sheet
        startY = event.clientY; dy = 0; dragging = false; pid = event.pointerId;
      });
      sheet.addEventListener("pointermove", event => {
        if (event.pointerId !== pid || startY === null) return;
        const y = event.clientY - startY;
        if (!dragging) {
          if (y > 14) dragging = true;
          else if (y < -8) { startY = null; return; } // upward: leave it to scrolling
          else return;
        }
        dy = Math.max(0, y);
        sheet.style.transition = "none";
        sheet.style.transform = "translateY(" + dy + "px)";
      });
      const release = event => {
        if (event.pointerId !== pid) return;
        pid = 0; startY = null;
        if (!dragging) return;
        dragging = false;
        sheet.style.transition = "";
        sheet.style.transform = "";
        if (dy > 90) {
          suppressClick = true;
          setTimeout(() => { suppressClick = false; }, 0);
          closeOverlay(id);
        }
      };
      // a finished drag must not also activate the button it ended on
      sheet.addEventListener("click", event => { if (suppressClick) { event.stopPropagation(); event.preventDefault(); } }, true);
      sheet.addEventListener("pointerup", release);
      sheet.addEventListener("pointercancel", release);
    };
    setupSheetDismiss("settings");
    setupSheetDismiss("picker");
    // plus an explicit, visible way out of the two sheets
    [["settings", "关闭设置"], ["picker", "关闭筛选"]].forEach(([id, label]) => {
      $(".sheet", document.getElementById(id)).append(
        h("button", { class: "sheet-close", "aria-label": label, onclick: () => closeOverlay(id) }, icon("close")));
    });

    // Remember how far down the current chapter was read.
    let frame = 0, saveTimer = 0;
    $("#view").addEventListener("scroll", () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (S.home || S.tab !== "read") return; // scrolling the game picker must not touch positions
        const view = $("#view");
        const max = view.scrollHeight - view.clientHeight;
        S.pos[S.guide] = { ch: S.chapter, ratio: max > 0 ? view.scrollTop / max : 0 };
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => persist("pos", S.pos), 400);
      });
    });
    document.addEventListener("keydown", event => { if (event.key === "Escape") goBack(); });

    setupViewer();
    applyTheme();
    applyFont();
    render();
  }

  init();
})();
