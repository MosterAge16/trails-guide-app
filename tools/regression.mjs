#!/usr/bin/env node
/* 轨迹攻略 – 一键回归测试（零第三方依赖亦可运行）。
 *
 * 用法：
 *   node tools/regression.mjs              静态断言 + 交互断言（自动探测浏览器 runner）
 *   node tools/regression.mjs --static     只跑静态断言（纯 Node，不进浏览器）
 *   node tools/regression.mjs --payload    静态断言 + 打印可注入内置浏览器的 payload
 *                                          （当 playwright/puppeteer 都不可用时自动进入此模式）
 *   node tools/regression.mjs --out FILE   仅配合 --payload：把 payload 另存到 FILE
 *   node tools/regression.mjs --no-install 禁止尝试 npm 安装 puppeteer-core
 *   node tools/regression.mjs --browser EXE  指定浏览器可执行文件（默认自动探测 Edge/Chrome）
 *   node tools/regression.mjs --port N     本地服务端口（默认固定 8135）
 *   node tools/regression.mjs --keep-server 测试结束后保留本地服务便于人工核对（Ctrl+C 退出）
 *
 * runner 选型（按顺序探测，结果会打印）：
 *   1. 项目目录 / npm 全局目录里现成的 playwright、puppeteer-core、puppeteer
 *   2. 缓存目录 $TEMP/trails-regression-deps 里上次装好的 puppeteer-core
 *   3. 尝试 npm 安装 puppeteer-core（只试一次，失败不重试）
 *   4. 全部失败 → 降级 --payload 模式：静态断言照跑，交互断言打印 payload 供主代理在内置浏览器 evaluate
 *
 * 浏览器二进制：where msedge / where chrome → 标准安装路径兜底，headless。
 * 已知坑：headless Edge 在本机曾无输出——因此先跑一条 smoke 断言（作品卡数量），
 *         通过后才批量执行；smoke 失败则放弃并提示改用 --payload。
 *
 * 服务：脚本内 http 服务 dist/www，端口 8135，所有响应带 Cache-Control: no-store；
 *       服务在进程内，结束即随进程退出，不存在需要杀树的子进程；
 *       浏览器进程正常走 close()，异常兜底 taskkill /T /F 杀整棵树。
 *
 * 退出码：0=全部通过；1=有断言失败；2=脚本/环境错误（如缺 dist、payload 语法错）；3=静态通过但交互断言降级未执行。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import vm from "node:vm";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist", "www");
const DEPS_DIR = path.join(os.tmpdir(), "trails-regression-deps");
const DEFAULT_PORT = 8135;

/* ---------------- args ---------------- */
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, fallback = null) => {
  const p = argv.find(a => a.startsWith(name + "="));
  return p ? p.slice(name.length + 1) : fallback;
};
const MODE_PAYLOAD = flag("--payload");
const MODE_STATIC_ONLY = flag("--static");
const ALLOW_INSTALL = !flag("--no-install");
const KEEP_SERVER = flag("--keep-server");
const PORT = Number(opt("--port", DEFAULT_PORT)) || DEFAULT_PORT;
const BASE = `http://127.0.0.1:${PORT}/`;

/* ---------------- tiny test harness ---------------- */
const results = [];
function record(section, name, pass, info) {
  results.push({ section, name, pass: !!pass, info: info == null ? "" : String(info) });
  const tag = pass ? "PASS" : "FAIL";
  const tail = info ? "  — " + String(info).replace(/\s+/g, " ").slice(0, 300) : "";
  console.log(`  [${tag}] ${section}/${name}${tail}`);
}

/* ---------------- static assertions ---------------- */
// 在 dist/www 里找定义 window.GUIDES 的数据文件（构建产物名为 content.js，兼容 data.js）。
function findDataFile() {
  const files = fs.readdirSync(DIST).filter(f => f.endsWith(".js"));
  for (const f of files) {
    const text = fs.readFileSync(path.join(DIST, f), "utf8");
    if (/window\.GUIDES\s*=/.test(text)) return { file: f, text };
  }
  return null;
}

function parseDistData() {
  const found = findDataFile();
  if (!found) return { error: "dist/www 下找不到定义 window.GUIDES 的 js 文件" };
  const sandbox = { window: {} };
  try {
    vm.runInNewContext(found.text, sandbox, { filename: found.file });
  } catch (e) {
    return { error: `解析 ${found.file} 失败：${e.message}` };
  }
  const w = sandbox.window;
  return {
    file: found.file,
    GUIDES: w.GUIDES || [],
    NOTES: w.NOTES || {},
    GIFTS: w.GIFTS || {},
    IMAGES: w.IMAGES || {},
  };
}

function readGuidesJson() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "guides.json"), "utf8"));
  } catch (e) {
    return null;
  }
}

const SPEC_GUIDE_ORDER =
  ["fc-walkthrough", "sc-walkthrough", "3rd-walkthrough", "zero-kai-walkthrough", "azure-walkthrough", "coldsteel1-walkthrough", "coldsteel2-walkthrough", "coldsteel3-walkthrough", "coldsteel4-walkthrough"];
const MIN_IMAGES = 543;

function runStaticChecks() {
  console.log("\n== 静态断言（纯 Node，不进浏览器） ==");
  const sec = "static";

  // 1. index.html 存在 + 基本骨架 + 最新特征
  const indexPath = path.join(DIST, "index.html");
  if (!fs.existsSync(indexPath)) {
    record(sec, "index.html.exists", false, "dist/www/index.html 不存在，先跑 python -I tools/build.py");
    return false;
  }
  record(sec, "index.html.exists", true, indexPath);
  const html = fs.readFileSync(indexPath, "utf8");
  for (const marker of ['id="view"', 'id="tabs"', 'app.js', "content.js", "data-theme"]) {
    record(sec, `index.html.has:${marker}`, html.includes(marker));
  }
  // sheet-close 按钮由 app.js 动态创建，字面量落在构建后的 app.js 里；index.html 本身没有。
  const appJsPath = path.join(DIST, "app.js");
  const appJs = fs.existsSync(appJsPath) ? fs.readFileSync(appJsPath, "utf8") : "";
  const where = html.includes("sheet-close") ? "index.html" : appJs.includes("sheet-close") ? "app.js" : null;
  record(sec, "feature:sheet-close", !!where, where ? `特征存在于 ${where}` : "index.html 与 app.js 都没有 sheet-close");

  // 2. 数据文件解析 + GUIDES 顺序
  const data = parseDistData();
  if (data.error) {
    record(sec, "data.parse", false, data.error);
    return false;
  }
  record(sec, "data.parse", true, `数据文件 dist/www/${data.file}，GUIDES=${data.GUIDES.length} 条`);
  const ids = data.GUIDES.map(g => g.id);
  const json = readGuidesJson();
  record(sec, "guides.order==spec", JSON.stringify(ids) === JSON.stringify(SPEC_GUIDE_ORDER),
    ids.join(" -> "));
  if (json) {
    const jsonIds = json.map(g => g.id);
    record(sec, "guides.order==guides.json", JSON.stringify(ids) === JSON.stringify(jsonIds),
      jsonIds.join(" -> "));
  } else {
    record(sec, "guides.order==guides.json", false, "guides.json 读取失败");
  }

  // 3. NOTES / GIFTS 按 gid 齐全（期望取自 guides.json：有 notes 字段就得有笔记，有 gifts 字段就得有礼物）
  const expectedNotes = (json || []).filter(g => g.notes).map(g => g.id);
  const expectedGifts = (json || []).filter(g => g.gifts).map(g => g.id);
  for (const gid of expectedNotes) {
    const n = data.NOTES[gid];
    const tabs = n && Array.isArray(n.tabs) ? n.tabs : [];
    const rowsOk = tabs.length > 0 && tabs.every(t => Array.isArray(n.rows[t.key]) && n.rows[t.key].length > 0);
    const counts = tabs.map(t => `${t.key}:${(n.rows[t.key] || []).length}`).join(" ") || "无";
    record(sec, `notes.gid:${gid}`, !!(n && rowsOk), `tabs=${counts}`);
  }
  const giftKeyList = Object.keys(data.GIFTS).sort().join(",");
  record(sec, "gifts.gids.exact",
    giftKeyList === expectedGifts.slice().sort().join(","),
    `期望 [${expectedGifts.join(",")}] 实际 [${giftKeyList}]`);
  for (const gid of expectedGifts) {
    const rows = data.GIFTS[gid] && data.GIFTS[gid].rows;
    record(sec, `gifts.gid:${gid}`, Array.isArray(rows) && rows.length > 0, `${rows ? rows.length : 0} 件礼物`);
  }

  // 4. IMAGES 数量 + 图片文件在盘上
  const imgKeys = Object.keys(data.IMAGES);
  record(sec, "images.count>=543", imgKeys.length >= MIN_IMAGES, `${imgKeys.length} 张（阈值 ${MIN_IMAGES}）`);
  let missing = 0;
  let firstMissing = "";
  for (const key of imgKeys) {
    const rel = data.IMAGES[key];
    if (typeof rel !== "string" || !fs.existsSync(path.join(DIST, rel))) {
      missing++;
      if (!firstMissing) firstMissing = `${key} -> ${rel}`;
    }
  }
  record(sec, "images.files.exist", missing === 0, missing ? `缺 ${missing} 个，如 ${firstMissing}` : "全部图片文件都在");

  return results.filter(r => r.section === sec).every(r => r.pass);
}

/* ---------------- browser payload（交互断言，注入执行） ---------------- */
// 一段自包含的 async IIFE：不依赖外部库，在浏览器控制台 / puppeteer evaluate 都能跑。
// 前置：先执行 RESET_SNIPPET（清 localStorage 并重载），等作品卡出现后再跑本 payload。
const RESET_SNIPPET = "(() => { try { localStorage.clear(); } catch (e) {} location.reload(); return 'reset-ok'; })()";

function buildPayload() {
  return `(async () => {
  const out = [];
  const ok = (name, pass, info) => out.push({ name, pass: !!pass, info: info == null ? "" : String(info) });
  const $ = s => document.querySelector(s);
  const $$ = s => Array.prototype.slice.call(document.querySelectorAll(s));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const view = $("#view");
  const GUIDES = window.GUIDES || [];
  const LABEL_RE = /^(第.+?[章话部]|序[幕章]|间章|断章|前日谈|最终[话幕])\\s+(.+)$/;

  // --- helpers（每次渲染都会重建 DOM，动作后必须重新查询） ---
  const gameCards = () => $$(".game-card");
  const topTitle = () => ($("#top-title") || { textContent: "" }).textContent.trim();
  // 取每个底部 tab 的文字（排除数字角标 .badge）
  const tabsText = () => $$("#tabs .tab").map(t =>
    Array.from(t.querySelectorAll("span")).filter(s => !s.classList.contains("badge"))
      .map(s => s.textContent).join(""));
  const clickTab = async label => {
    const t = $$("#tabs .tab").find(x => tabsTextOf(x) === label);
    if (!t) return false;
    t.click(); await sleep(140); return true;
  };
  const tabsTextOf = t => Array.from(t.querySelectorAll("span"))
    .filter(s => !s.classList.contains("badge")).map(s => s.textContent).join("");
  const enterGuide = async game => {
    const card = gameCards().find(c => c.textContent.indexOf(game) >= 0);
    if (!card) return false;
    card.click(); await sleep(180); return true;
  };
  const goHomeViaDrawer = async () => {
    $("#btn-menu").click(); await sleep(140);
    const link = $(".drawer .home-link");
    if (!link) return false;
    link.click(); await sleep(160); return true;
  };
  const preparedTitle = raw => {
    const m = LABEL_RE.exec(raw || "");
    return m ? m[1] + m[2] : (raw || "");
  };
  const drawerJumpToChapter = async idx => {
    $("#btn-menu").click(); await sleep(160);
    const rows = $$(".drawer .ch-row");
    if (!rows[idx]) return false;
    const main = rows[idx].querySelector(".ch-main");
    const expect = (rows[idx].querySelector(".ch-label") || { textContent: "" }).textContent +
      (rows[idx].querySelector(".ch-name") || { textContent: "" }).textContent;
    main.click(); await sleep(180);
    return expect;
  };

  // ===== 1. 首页作品卡顺序 + 暗色变体 =====
  const cards = gameCards();
  const cardGames = cards.map(c => (c.querySelector(".gc-game") || { textContent: "" }).textContent);
  ok("home.cards-order",
    cards.length === GUIDES.length && cardGames.every((t, i) => GUIDES[i] && t === GUIDES[i].game),
    "实际顺序: " + cardGames.join(" | "));
  {
    const prevTheme = document.documentElement.getAttribute("data-theme");
    document.documentElement.setAttribute("data-theme", "dark");
    const cs1Card = cards.find(c => (c.querySelector(".gc-game") || { textContent: "" }).textContent === "闪之轨迹Ⅰ");
    const accent = cs1Card && cs1Card.querySelector(".gc-accent");
    const rgbStr = accent ? getComputedStyle(accent).backgroundColor : "";
    if (prevTheme == null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", prevTheme);
    const m = /rgb\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)\\s*\\)/.exec(rgbStr);
    const lum = rgb => {
      const lin = rgb.map(v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); });
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    };
    const rgb = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
    const hex = rgb ? "#" + rgb.map(v => v.toString(16).padStart(2, "0")).join("") : "";
    const ratio = rgb ? (Math.max(lum(rgb), lum([25, 28, 33])) + 0.05) / (Math.min(lum(rgb), lum([25, 28, 33])) + 0.05) : 0;
    ok("home.dark-color-variant", !!rgb && hex !== "#8e2632" && ratio >= 3,
      "闪1暗色=" + (hex || rgbStr || "无") + " 对#191c21对比度=" + ratio.toFixed(2) + ":1");
  }

  // ===== 2. 空轨3rd：tabs / 搜索 / 之门 / 下一话 / BOX aria =====
  const THIRD = GUIDES.find(g => g.id === "3rd-walkthrough");
  if (!THIRD || !(await enterGuide(THIRD.game))) {
    ok("tabs.3rd", false, "进不了第一部作品");
  } else {
    ok("tabs.3rd", JSON.stringify(tabsText()) === JSON.stringify(["阅读", "之门", "笔记"]),
      tabsText().join("|"));

    // 搜索“耀脉”
    $("#btn-search").click(); await sleep(120);
    const inp = $("#search-input");
    inp.value = "耀脉";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(160);
    const hits = $$(".search-results .hit");
    ok("search.yaomai", hits.length >= 1 && !!$(".search-results .hit mark"),
      hits.length + " 条命中, 首条位置: " + (hits[0] ? hits[0].querySelector(".where").textContent : "无"));
    $("#search .icon-btn").click(); await sleep(120);

    // 之门勾选后 #view 滚动位置保持
    if (await clickTab("之门")) {
      ok("doors.tab-title", topTitle().indexOf("之门清单") >= 0, topTitle());
      await sleep(120);
      const scrollable = view.scrollHeight - view.clientHeight;
      view.scrollTop = 300;
      await sleep(160);
      const before = view.scrollTop;
      const check = $(".entry .check");
      if (!check || before <= 0) {
        ok("doors.scroll-kept", false, "列表不可滚动或缺勾选钮 scrollable=" + scrollable);
      } else {
        check.click(); await sleep(200);
        const after = view.scrollTop;
        ok("doors.scroll-kept", Math.abs(after - before) <= 2, "勾选前 " + before + "px / 勾选后 " + after + "px");
        ok("doors.check-count", ($(".list-top b") || { textContent: "" }).textContent.trim().indexOf("1 / ") === 0,
          "计数: " + ($(".list-top b") ? $(".list-top b").textContent.trim() : "无") + "（应从 0/ 变 1/）");
      }
      await clickTab("阅读");
    } else {
      ok("doors.scroll-kept", false, "没有 之门 tab");
      ok("doors.check-count", false, "没有 之门 tab");
    }

    // 下一话：标题变化
    const titleBefore = topTitle();
    view.scrollTop = view.scrollHeight;
    await sleep(160);
    const nextBtn = $(".ch-end .primary");
    if (!nextBtn) {
      ok("next-chapter.title", false, "找不到 下一话 按钮");
    } else {
      nextBtn.click(); await sleep(200);
      const expect = THIRD.chapters[1] ? preparedTitle(THIRD.chapters[1].title) : "";
      ok("next-chapter.title",
        topTitle() !== titleBefore && topTitle() === expect,
        '"' + titleBefore + '" -> "' + topTitle() + '" (期望 "' + expect + '")');
    }

    // BOX 头 aria-expanded：先经抽屉跳到第一个含 box 的章节（确定性）
    const boxCh = THIRD.chapters.findIndex(c => c.html.indexOf("box-h") >= 0);
    if (boxCh < 0) {
      ok("box.aria-expanded", false, "3rd 没有任何含 box 的章节（数据变化，断言需复核）");
    } else {
      const jumped = await drawerJumpToChapter(boxCh);
      const head = $(".article .box .box-h");
      if (!head || jumped === false) {
        ok("box.aria-expanded", false, "跳转失败或该章节没有 .box-h（boxCh=" + boxCh + "）");
      } else {
        const box = head.closest(".box");
        const closedAtFirst = head.getAttribute("aria-expanded") === "false" && box.classList.contains("closed");
        head.click(); await sleep(120);
        const opened = head.getAttribute("aria-expanded") === "true" && !box.classList.contains("closed");
        head.click(); await sleep(120);
        const closedAgain = head.getAttribute("aria-expanded") === "false" && box.classList.contains("closed");
        ok("box.aria-expanded", closedAtFirst && opened && closedAgain,
          "初始关=" + closedAtFirst + " 开=" + opened + " 再关=" + closedAgain);
      }
    }

    // ===== 2b. 搜索包：范围切换 / 类型徽标 / 拼音首字母 / 最近搜索 =====
    {
      const searchInput = $("#search-input");
      const openSearch = async () => { $("#btn-search").click(); await sleep(160); };
      const typeQuery = async q => {
        searchInput.value = q;
        searchInput.dispatchEvent(new Event("input", { bubbles: true }));
        await sleep(240);
      };
      const pickScope = async v => {
        const b = $("#search-scope button[data-scope='" + v + "']");
        if (b) { b.click(); await sleep(v === "all" ? 600 : 200); }
        return !!b;
      };
      const hitTexts = () => $$(".search-results .hit").map(x => x.textContent);

      // 默认范围=当前作品：耀脉 命中 3rd 章节正文，where 不带游戏名前缀
      await openSearch();
      await typeQuery("耀脉");
      const hitsGuide = $$(".search-results .hit");
      const guideNoPrefix = hitsGuide.length >= 1 && hitsGuide.every(x => !x.textContent.includes("空之轨迹"));
      // 记录最近搜索（软键盘 search 键路径）
      searchInput.dispatchEvent(new Event("search", { bubbles: true }));
      // 切到全部作品：惰性补建其余索引，耀脉 还应命中零轨章节
      const allBtnOk = await pickScope("all");
      await typeQuery("耀脉");
      const hitsAll = $$(".search-results .hit");
      const has3rd = hitsAll.some(x => x.textContent.includes("空之轨迹3rd"));
      const hasZero = hitsAll.some(x => x.textContent.includes("零之轨迹"));
      ok("search.scope-toggle", allBtnOk && guideNoPrefix && hitsAll.length > hitsGuide.length && has3rd && hasZero,
        "当前作品=" + hitsGuide.length + " 条(无前缀=" + guideNoPrefix + ") 全部作品=" + hitsAll.length +
        " 条(含3rd=" + has3rd + " 含零轨=" + hasZero + ")");

      // 笔记条目入索引：搜 气绝（+ 盔壳蝎 收窄到闪2 条目，气绝 单词命中 1498 条会被前 80 条截断），
      // 命中闪2 笔记·战斗，带类型徽标
      await typeQuery("气绝 盔壳蝎");
      const qiHit = $$(".search-results .hit").find(x => {
        const t = x.querySelector(".hit-type");
        return t && t.textContent.indexOf("笔记 · 战斗") === 0 &&
          x.textContent.indexOf("盔壳蝎") >= 0 && x.textContent.indexOf("闪之轨迹Ⅱ") >= 0;
      });
      ok("search.qijue-note-badge", !!qiHit, qiHit ? "命中闪2 笔记·战斗" : "未找到带 笔记·战斗 徽标的闪2 气绝命中");
      searchInput.dispatchEvent(new Event("search", { bubbles: true }));

      // 拼音首字母：纯字母 ym 命中 耀脉（当前作品=3rd）
      await pickScope("guide");
      await typeQuery("ym");
      const pyHit = hitTexts().find(t => t.includes("耀脉"));
      ok("search.pinyin-initial", !!pyHit, pyHit ? "ym → 耀脉" : "纯字母 ym 未命中 耀脉");

      // 最近搜索 chips：清空输入框后出现 chips，点击即重搜
      await typeQuery("");
      const chips = $$(".search-results .recent-chip");
      const chipLabels = chips.map(c => c.textContent);
      const hasClear = !!$(".search-results .recent-clear");
      const chipOk = chips.length >= 2 && chipLabels.includes("耀脉") && chipLabels.includes("气绝 盔壳蝎") && hasClear;
      const chip = chips.find(c => c.textContent === "耀脉");
      if (chip) { chip.click(); await sleep(240); }
      const afterChip = $$(".search-results .hit");
      ok("search.recent-chips", chipOk && afterChip.length >= 1 && afterChip.some(x => x.textContent.includes("耀脉")),
        "chips=" + chipLabels.join("|") + " 清空钮=" + hasClear + " 点击重搜命中=" + afterChip.length + " 条");

      // 清空最近搜索：chips 区被清掉（E4 回归）
      await typeQuery("");
      const clearBtn = $(".search-results .recent-clear");
      if (clearBtn) { clearBtn.click(); await sleep(160); }
      const afterClearChips = $$(".search-results .recent-chip").length;
      const afterClearHead = !$(".search-results .recent");
      const idleHintBack = !!$(".search-results .hint");
      ok("search.recent-clear", !!clearBtn && afterClearChips === 0 && afterClearHead && idleHintBack,
        "清空后 chips=" + afterClearChips + " recent区移除=" + afterClearHead + " 空闲提示恢复=" + idleHintBack);
      $("#search .icon-btn").click(); await sleep(120);
    }

    if (!(await goHomeViaDrawer())) ok("home.return-via-drawer", false, "回不到首页");
  }

  // ===== 3. 零轨：tabs 无礼物无之门 + 序章横滚提示 =====
  const ZERO = GUIDES.find(g => g.id === "zero-kai-walkthrough");
  if (!ZERO || !(await enterGuide(ZERO.game))) {
    ok("tabs.zero", false, "进不了零轨");
    ok("zero.table-scroll-hint", false, "进不了零轨");
  } else {
    ok("tabs.zero", JSON.stringify(tabsText()) === JSON.stringify(["阅读", "笔记"]),
      tabsText().join("|") + "（不应出现 礼物/之门）");
    const zeroTableCh = ZERO.chapters.findIndex(c => c.html.indexOf("<table") >= 0);
    if (zeroTableCh < 0 || (await drawerJumpToChapter(zeroTableCh)) === false) {
      ok("zero.table-scroll-hint", false, "找不到含表格的零轨序章");
    } else {
      const box = $$(".article .box").find(b => !!b.querySelector(".table-scroll"));
      if (box && box.classList.contains("closed")) {
        box.querySelector(".box-h").click();
        await sleep(140);
      }
      const ts = $$(".article .table-scroll").find(w => w.scrollWidth - w.clientWidth > 2);
      if (!ts) {
        ok("zero.table-scroll-hint", false, "没有可横向滚动的 .table-scroll");
        ok("zero.frozen-first-column", false, "没有可横向滚动的 .table-scroll");
      } else {
        const initMore = ts.classList.contains("has-more");
        // 横滚中：首列 sticky，左缘稳定贴住容器
        ts.scrollLeft = Math.min(80, ts.scrollWidth);
        ts.dispatchEvent(new Event("scroll"));
        await sleep(80);
        const cell = ts.querySelector("th:first-child, td:first-child");
        const rectL = cell ? Math.round(cell.getBoundingClientRect().left) : -999;
        const boxL = Math.round(ts.getBoundingClientRect().left);
        const frozenOk = cell && Math.abs(rectL - boxL) <= 2;
        ts.scrollLeft = ts.scrollWidth;
        ts.dispatchEvent(new Event("scroll"));
        await sleep(80);
        const endMore = ts.classList.contains("has-more");
        const endL = cell ? Math.round(cell.getBoundingClientRect().left) : -999;
        const frozenEnd = cell && Math.abs(endL - boxL) <= 2;
        ok("zero.table-scroll-hint", initMore && !endMore,
          "scrollWidth=" + ts.scrollWidth + " clientWidth=" + ts.clientWidth +
          " 初始has-more=" + initMore + " 滚底has-more=" + endMore);
        ok("zero.frozen-first-column", frozenOk && frozenEnd,
          "滚中left=" + rectL + " 滚底left=" + endL + " 容器left=" + boxL + " (±2px)");
      }
    }
    await goHomeViaDrawer();
  }

  // ===== 4. 碧轨笔记展开/收起 =====
  const AZURE = GUIDES.find(g => g.id === "azure-walkthrough");
  if (!AZURE || !(await enterGuide(AZURE.game))) {
    ok("notes.azure-expand-collapse", false, "进不了碧轨");
  } else {
    await clickTab("笔记");
    const azTabs = (window.NOTES[AZURE.id] || { tabs: [] }).tabs;
    const subtabCount = $$(".subtabs .subtab").length;
    // 触控目标 ≥44px：笔记页的 subtab 与 filter（可见态计算高）
    const touchH = $$(".subtabs .subtab, .list-top .filter").map(el => Math.round(el.getBoundingClientRect().height));
    const touchOk = touchH.length >= 2 && touchH.every(hh => hh >= 44);
    ok("touch.subtab-filter-44", touchOk,
      "subtab+filter高=" + touchH.join("/") + "px (共" + touchH.length + "个)");
    const row = $$(".nentry .nrow").find(r => r.querySelector(".chev"));
    if (!row || subtabCount !== azTabs.length) {
      ok("notes.azure-expand-collapse", false,
        "子标签 " + subtabCount + "/" + azTabs.length + ", 可展开行 " + (row ? "有" : "无"));
    } else {
      const entryId = row.closest(".nentry").id;
      const sel = "#" + (window.CSS && CSS.escape ? CSS.escape(entryId) : entryId);
      const before = row.getAttribute("aria-expanded") === "false";
      row.click(); await sleep(180);
      const e1 = $(sel);
      const opened = e1 && e1.classList.contains("open") &&
        e1.querySelector(".nrow").getAttribute("aria-expanded") === "true" &&
        !!e1.querySelector(".n-detail");
      const row2 = e1 && e1.querySelector(".nrow");
      if (row2) { row2.click(); await sleep(180); }
      const e2 = $(sel);
      const closed = e2 && !e2.classList.contains("open") &&
        e2.querySelector(".nrow").getAttribute("aria-expanded") === "false" &&
        !e2.querySelector(".n-detail");
      ok("notes.azure-expand-collapse", before && opened && closed,
        "初始合=" + before + " 展开=" + opened + " 收起=" + closed + " (row=" + entryId + ")");
    }
    await goHomeViaDrawer();
  }

  // ===== 5. 闪轨3 礼物：勾选后滚动位置保持 =====
  const CS3 = GUIDES.find(g => g.id === "coldsteel3-walkthrough");
  if (!CS3 || !(await enterGuide(CS3.game))) {
    ok("tabs.cs3", false, "进不了闪轨3");
    ok("gifts.scroll-kept", false, "进不了闪轨3");
  } else {
    ok("tabs.cs3", JSON.stringify(tabsText()) === JSON.stringify(["阅读", "礼物", "笔记"]), tabsText().join("|"));
    if (await clickTab("礼物")) {
      ok("gifts.tab-title", topTitle().indexOf("礼物清单") >= 0, topTitle());
      view.scrollTop = 200;
      await sleep(160);
      const before = view.scrollTop;
      const check = $(".nentry.gift .check");
      if (!check || before <= 0) {
        ok("gifts.scroll-kept", false, "礼物列表不可滚动或缺勾选钮 before=" + before);
      } else {
        check.click(); await sleep(200);
        const after = view.scrollTop;
        ok("gifts.scroll-kept", Math.abs(after - before) <= 2, "勾选前 " + before + "px / 勾选后 " + after + "px");
        ok("gifts.check-count", ($(".list-top b") || { textContent: "" }).textContent.trim().indexOf("1 / ") === 0,
          "计数: " + ($(".list-top b") ? $(".list-top b").textContent.trim() : "无"));
      }
    } else {
      ok("gifts.scroll-kept", false, "没有 礼物 tab");
    }
    await goHomeViaDrawer();
  }

  // ===== 6. 闪轨4 抽屉：展开钮/作品下拉 aria + 切章标题 =====
  const CS4 = GUIDES.find(g => g.id === "coldsteel4-walkthrough");
  if (!CS4 || !(await enterGuide(CS4.game))) {
    ok("drawer.cs4-expand-aria", false, "进不了闪轨4");
    ok("drawer.cs4-guide-drop-aria", false, "进不了闪轨4");
    ok("drawer.cs4-esc-guide-drop", false, "进不了闪轨4");
    ok("drawer.cs4-chapter-switch-title", false, "进不了闪轨4");
  } else {
    $("#btn-menu").click(); await sleep(200);
    // 抽屉章节“展开小节”按钮 aria 同步
    const rows = $$(".drawer .ch-row");
    let expandIdx = -1;
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].querySelector(".expand")) { expandIdx = i; break; }
    }
    if (expandIdx < 0) {
      ok("drawer.cs4-expand-aria", false, "抽屉里没有 .expand 按钮");
    } else {
      const ex1 = rows[expandIdx].querySelector(".expand");
      const wasClosed = ex1.getAttribute("aria-expanded") === "false";
      ex1.click(); await sleep(180); // renderDrawer 重建整棵抽屉
      const ex2 = $$(".drawer .ch-row")[expandIdx].querySelector(".expand");
      const opened = ex2 && ex2.getAttribute("aria-expanded") === "true" &&
        $$(".drawer .ch-row")[expandIdx].classList.contains("open");
      ex2.click(); await sleep(180);
      const ex3 = $$(".drawer .ch-row")[expandIdx].querySelector(".expand");
      const closed = ex3 && ex3.getAttribute("aria-expanded") === "false";
      ok("drawer.cs4-expand-aria", wasClosed && opened && closed,
        "初始合=" + wasClosed + " 展开=" + opened + " 收起=" + closed);
    }
    // 作品下拉框 aria 同步 + Escape 只收下拉再收抽屉
    const ddBtn = $(".drawer .guide-drop-btn");
    if (!ddBtn) {
      ok("drawer.cs4-guide-drop-aria", false, "没有作品下拉框");
      ok("drawer.cs4-esc-guide-drop", false, "没有作品下拉框");
      ok("drawer.cs4-drop-aria-controls", false, "没有作品下拉框");
      ok("touch.drop-opt-44", false, "没有作品下拉框");
    } else {
      ddBtn.click(); await sleep(120);
      const openState = ddBtn.getAttribute("aria-expanded") === "true" &&
        !!$(".drawer .guide-drop.open");
      // 触控目标 ≥44px：抽屉下拉选项（展开态测量）
      const optH = Math.round($(".drawer .guide-drop-opt").getBoundingClientRect().height);
      ok("touch.drop-opt-44", optH >= 44, "下拉选项高=" + optH + "px");
      ddBtn.click(); await sleep(120);
      const closedState = ddBtn.getAttribute("aria-expanded") === "false" &&
        !$(".drawer .guide-drop.open");
      ok("drawer.cs4-guide-drop-aria", openState && closedState, "开=" + openState + " 合=" + closedState);

      // aria-controls 指向的节点存在（listbox 模式）
      const ctrlId = ddBtn.getAttribute("aria-controls");
      const ctrlEl = ctrlId && document.getElementById(ctrlId);
      const optCount = ctrlEl ? ctrlEl.querySelectorAll('[role="option"]').length : 0;
      ok("drawer.cs4-drop-aria-controls", !!ctrlEl && optCount === GUIDES.length,
        "aria-controls=" + (ctrlId || "无") + " 节点=" + (ctrlEl ? "有" : "无") + " option数=" + optCount + "/" + GUIDES.length);

      ddBtn.click(); await sleep(120);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await sleep(120);
      const esc1DrawerOpen = document.body.classList.contains("drawer-open");
      const esc1DropClosed = !$(".drawer .guide-drop.open") && ddBtn.getAttribute("aria-expanded") === "false";
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await sleep(160);
      const esc2DrawerClosed = !document.body.classList.contains("drawer-open");
      ok("drawer.cs4-esc-guide-drop", esc1DrawerOpen && esc1DropClosed && esc2DrawerClosed,
        "首次Esc(抽屉仍开=" + esc1DrawerOpen + ",下拉已关=" + esc1DropClosed + ") 二次Esc(抽屉已关=" + esc2DrawerClosed + ")");
    }
    // 抽屉切章：顶栏标题更新、抽屉关闭
    const chIdx = 2;
    const expectTitle = await drawerJumpToChapter(chIdx);
    const expectData = CS4.chapters[chIdx] ? preparedTitle(CS4.chapters[chIdx].title) : "";
    const titleOk = expectTitle !== false && topTitle() === expectTitle && expectTitle === expectData;
    ok("drawer.cs4-chapter-switch-title", titleOk && !document.body.classList.contains("drawer-open"),
      '顶栏="' + topTitle() + '" 期望="' + expectData + '" 抽屉已关=' + !document.body.classList.contains("drawer-open"));
    // 返回首页
    const backHome = await goHomeViaDrawer();
    ok("home.return-final", backHome && document.body.classList.contains("home") && gameCards().length === GUIDES.length,
      backHome ? "" : "抽屉“选择轨迹”回不到首页");
  }

  // ===== 7. 设置面板：✕ 关闭 + 下拉手势 =====
  const sheet = () => $("#settings .sheet");
  const settingsOpen = () => $("#settings").classList.contains("open");
  const pointer = (type, y) => $("#settings .sheet").dispatchEvent(new PointerEvent(type, {
    bubbles: true, cancelable: true, pointerId: 9, pointerType: "touch", isPrimary: true,
    button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: 150, clientY: y,
  }));
  const openSettings = async () => { $("#btn-settings").click(); await sleep(140); };
  const dragSheet = async downY => {
    pointer("pointerdown", downY); await sleep(40);
    pointer("pointermove", downY + 10); await sleep(40); // 10px<14px 尚不触发拖拽，后续 move 仍从起点累计
    return downY;
  };
  try {
    await openSettings();
    // 触控目标 ≥44px：设置面板 seg 分段按钮（可见态计算高）
    const segH = $$("#settings .seg button").map(el => Math.round(el.getBoundingClientRect().height));
    ok("touch.seg-44", segH.length >= 2 && segH.every(hh => hh >= 44),
      "seg按钮高=" + segH.join("/") + "px (共" + segH.length + "个)");
    const hasCloseBtn = !!$("#settings .sheet-close");
    if (hasCloseBtn) $("#settings .sheet-close").click();
    await sleep(140);
    ok("settings.sheet-close", hasCloseBtn && !settingsOpen(),
      "✕ 按钮" + (hasCloseBtn ? "存在, " : "缺失, ") + "点击后 open=" + settingsOpen());

    // 大幅下拉 >90px → 关闭
    await openSettings();
    let y = await dragSheet(300);
    pointer("pointermove", y + 140); await sleep(40); // dy=150 > 90
    pointer("pointerup", y + 140); await sleep(160);
    ok("settings.drag-close-over90", !settingsOpen(), "下拉 150px 后 open=" + settingsOpen());

    // 中幅 14~90px：拖得动但回弹不关闭
    await openSettings();
    y = await dragSheet(300);
    pointer("pointermove", y + 50); await sleep(40); // dy=60
    pointer("pointerup", y + 50); await sleep(160);
    const bounced = settingsOpen() && !/translateY/.test(sheet().style.transform || "");
    ok("settings.drag-bounce-under90", bounced, "下拉 60px 后仍开=" + settingsOpen() + " transform 已复位");

    // 小幅 <14px：不进入拖拽，不关闭
    await openSettings();
    pointer("pointerdown", 300); await sleep(40);
    pointer("pointermove", 306); await sleep(40); // dy=6 < 14
    pointer("pointerup", 306); await sleep(160);
    ok("settings.drag-tiny-under14", settingsOpen(), "挪动 6px 后仍开=" + settingsOpen());

    // 收尾：把面板关掉
    if (settingsOpen() && $("#settings .sheet-close")) { $("#settings .sheet-close").click(); await sleep(100); }
  } catch (e) {
    ok("settings.sheet-close", false, "手势异常: " + e.message);
    ok("settings.drag-close-over90", false, "手势异常");
    ok("settings.drag-bounce-under90", false, "手势异常");
    ok("settings.drag-tiny-under14", false, "手势异常");
  }

  return out;
})()`;
}

/* ---------------- local http server for dist/www ---------------- */
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".webp": "image/webp", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8", ".ico": "image/x-icon", ".woff2": "font/woff2",
};
function startServer(port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        let pathname = decodeURIComponent((req.url || "/").split("?")[0]);
        if (pathname.endsWith("/")) pathname += "index.html";
        const filePath = path.normalize(path.join(DIST, pathname));
        if (!filePath.startsWith(DIST)) { // 防目录穿越
          res.writeHead(403); res.end("forbidden"); return;
        }
        let data;
        try { data = fs.readFileSync(filePath); } catch (e) {
          res.writeHead(404, { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" });
          res.end("not found: " + pathname); return;
        }
        res.writeHead(200, {
          "Cache-Control": "no-store",
          "Content-Type": MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream",
        });
        res.end(data);
      } catch (e) {
        try { res.writeHead(500); res.end(String(e)); } catch (_) { /* socket gone */ }
      }
    });
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

/* ---------------- runner / browser detection ---------------- */
function globalNpmRoot() {
  // 单字符串命令 + shell:true，避开 Node 的 args-with-shell 弃用警告
  const r = spawnSync("npm root -g", { encoding: "utf8", shell: true, timeout: 20000 });
  return r.status === 0 ? String(r.stdout || "").trim() : "";
}

function tryResolve(names, searchPaths) {
  for (const name of names) {
    for (const dir of searchPaths) {
      if (!dir) continue;
      try {
        const req = createRequire(path.join(dir, "package.json"));
        const resolved = req.resolve(name);
        return { name, dir, module: req(name) };
      } catch (e) { /* keep probing */ }
    }
  }
  return null;
}

function installPuppeteerCore(depsDir) {
  try { fs.mkdirSync(depsDir, { recursive: true }); } catch (e) { return "mkdir失败:" + e.message; }
  const pkg = path.join(depsDir, "package.json");
  if (!fs.existsSync(pkg)) fs.writeFileSync(pkg, JSON.stringify({ name: "trails-regression-deps", private: true }));
  const r = spawnSync("npm install puppeteer-core --no-audit --no-fund --loglevel=error",
    { cwd: depsDir, encoding: "utf8", timeout: 180000, shell: true });
  return r.status === 0 ? null : `npm install 退出码 ${r.status}：${String(r.stderr || r.stdout || "").trim().slice(0, 200)}`;
}

function findBrowserBinary(explicit) {
  if (explicit) return fs.existsSync(explicit) ? explicit : null;
  // where msedge / where chrome
  for (const name of ["msedge", "chrome"]) {
    const r = spawnSync("where", [name], { encoding: "utf8", timeout: 15000 });
    if (r.status === 0) {
      const first = String(r.stdout || "").split(/\r?\n/).map(s => s.trim()).find(Boolean);
      if (first && fs.existsSync(first)) return first;
    }
  }
  // 标准安装路径兜底（本机 where 探不到 Edge 时走这里）
  for (const p of [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ]) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function killTree(pid) {
  try { spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 15000 }); } catch (e) { /* best effort */ }
}

/* 交互断言总入口。返回 true = 找到了可用 runner（结果已 record），false = 应降级 payload 模式。 */
async function runBrowserChecks(reasons) {
  console.log("\n== runner 探测 ==");
  const searchPaths = [ROOT, globalNpmRoot(), DEPS_DIR];
  let runner = tryResolve(["playwright", "puppeteer-core", "puppeteer"], searchPaths);
  let how = runner ? `现成安装（${runner.name} @ ${runner.dir}）` : null;

  if (!runner && ALLOW_INSTALL) {
    console.log("  未找到现成 playwright/puppeteer，尝试一次性 npm install puppeteer-core 到 " + DEPS_DIR + "（失败不重试）...");
    const err = installPuppeteerCore(DEPS_DIR);
    if (err) {
      reasons.push(`npm 安装失败：${err}`);
      console.log("  安装失败：" + err);
    } else {
      runner = tryResolve(["puppeteer-core", "puppeteer", "playwright"], [DEPS_DIR]);
      how = runner ? `npm 新装（${runner.name} @ ${DEPS_DIR}）` : null;
    }
  } else if (!runner) {
    reasons.push("未找到现成 runner，且 --no-install 禁止安装");
  }

  if (!runner) return false;

  const exe = findBrowserBinary(opt("--browser"));
  if (!exe) {
    reasons.push(`找到了 ${runner.name} 但没有可用的 Edge/Chrome 二进制`);
    return false;
  }
  console.log(`  runner=${runner.name}（${how}），浏览器=${exe}`);

  /* ---- 启动浏览器（headless） ---- */
  const isPlaywright = !!(runner.module.chromium && runner.module.chromium.launch);
  let browser = null;
  const launchArgs = ["--no-first-run", "--no-default-browser-check", "--disable-extensions"];
  const launch = async (variant) => {
    if (isPlaywright) {
      return runner.module.chromium.launch({ executablePath: exe, headless: true, args: launchArgs });
    }
    const opts = { executablePath: exe, args: launchArgs, defaultViewport: null };
    if (variant === "new") opts.headless = true;               // puppeteer: --headless=new
    if (variant === "legacy") { opts.headless = false; opts.args = launchArgs.concat(["--headless", "--disable-gpu"]); }
    return runner.module.launch(opts);
  };
  try { browser = await launch("new"); } catch (e) {
    try { browser = await launch("legacy"); } catch (e2) {
      reasons.push(`${runner.name} 启动失败：${e.message} / 兜底也失败：${e2.message}`);
      return false;
    }
  }
  const pid = browser.process && browser.process() ? browser.process().pid : null;

  let server = null;
  let page = null;
  try {
    server = await startServer(PORT);
    if (isPlaywright) {
      page = await browser.newPage({ viewport: { width: 390, height: 744 } });
    } else {
      page = await browser.newPage();
      await page.setViewport({ width: 390, height: 744, isMobile: true, hasTouch: true });
    }

    console.log("\n== smoke 断言（headless Edge 曾无输出，先验证再批量） ==");
    await page.goto(BASE, { waitUntil: "load", timeout: 30000 });
    const expr = '(() => ({ n: document.querySelectorAll(".game-card").length, t: document.title }))()';
    const smoke = await page.evaluate(expr);
    if (!smoke || smoke.n !== SPEC_GUIDE_ORDER.length) {
      reasons.push(`smoke 断言未通过（作品卡 ${smoke ? smoke.n : "无输出"} 张，应为 ${SPEC_GUIDE_ORDER.length}）——headless 浏览器无输出或页面未渲染，请改用 --payload 模式`);
      return false;
    }
    record("browser", "smoke.cards", true, `title=${smoke.t}，headless 浏览器有响应，可以批量`);

    console.log("\n== 交互断言（浏览器侧） ==");
    // 复位：清 localStorage 并重载，保证断言从干净状态开始
    await page.evaluate(RESET_SNIPPET);
    await page.goto(BASE, { waitUntil: "load", timeout: 30000 });
    await page.waitForSelector(".game-card", { timeout: 20000 });

    const payload = buildPayload();
    const payloadResults = await page.evaluate(payload);
    for (const r of payloadResults) record("browser", r.name, r.pass, r.info);
    return true;
  } catch (e) {
    reasons.push(`浏览器执行异常：${String(e && e.message || e).slice(0, 300)}`);
    return false;
  } finally {
    try { if (page) await page.close(); } catch (e) { /* ignore */ }
    try { if (browser) await browser.close(); } catch (e) { /* ignore */ }
    if (pid) killTree(pid); // close() 之后兜底杀树，确保 Edge 进程不残留
    if (server) { try { server.close(); } catch (e) { /* ignore */ } }
    console.log("  服务与浏览器已关闭" + (pid ? `（浏览器 pid=${pid} 已 taskkill /T /F 兜底）` : ""));
  }
}

/* ---------------- main ---------------- */
async function main() {
  console.log("轨迹攻略回归测试  root=" + ROOT);
  console.log("模式: " + (MODE_PAYLOAD ? "--payload（打印注入用 payload）" : MODE_STATIC_ONLY ? "--static（仅静态）" : "完整（静态 + 交互）"));

  if (!fs.existsSync(DIST)) {
    console.error("dist/www 不存在，请先执行 python -I tools/build.py");
    process.exit(2);
  }

  // payload 语法自检：构建后立刻在本进程解析一遍，避免注入到浏览器才发现笔误
  try {
    // eslint-disable-next-line no-new-func
    new Function("return (" + buildPayload() + ")");
  } catch (e) {
    console.error("内部错误：payload 语法校验失败：" + e.message);
    process.exit(2);
  }

  const staticOk = runStaticChecks();

  if (MODE_PAYLOAD) {
    const outPath = opt("--out");
    const payload = buildPayload();
    const banner =
      "\n== 交互断言 payload（手动注入模式） ==\n" +
      "STEP 1  先在内置浏览器控制台执行（清状态并重载，等作品卡出现）：\n\n  " + RESET_SNIPPET + "\n\n" +
      "STEP 2  再执行下面的 payload（返回 [{name,pass,info}, ...]）：\n";
    const text = banner + "\n" + payload + "\n";
    if (outPath) {
      fs.writeFileSync(outPath, text, "utf8");
      console.log(text);
      console.log(`payload 已另存到 ${outPath}`);
    } else {
      console.log(text);
    }
    const fails = results.filter(r => !r.pass).length;
    console.log(`\n静态断言汇总：${results.length - fails} 通过 / ${fails} 失败；交互断言待手动注入执行`);
    process.exit(fails ? 1 : 0);
  }

  let interactiveRan = false;
  if (!MODE_STATIC_ONLY) {
    const reasons = [];
    interactiveRan = await runBrowserChecks(reasons);
    if (!interactiveRan) {
      console.log("\n  交互断言降级为 --payload 模式。原因：\n   - " + reasons.join("\n   - "));
      console.log("  请运行 node tools/regression.mjs --payload 获取注入用 payload，");
      console.log("  在内置浏览器控制台按 STEP1/STEP2 执行（静态断言已照常在本地跑通）。");
    }
    if (KEEP_SERVER) {
      await startServerForKeep();
      console.log("\n服务保留在 " + BASE + "（Ctrl+C 退出）");
      setInterval(() => { /* keep alive */ }, 1 << 30);
    }
  }

  const interactive = results.filter(r => r.section === "browser");
  const statics = results.filter(r => r.section === "static");
  const allFails = results.filter(r => !r.pass);
  const degraded = !MODE_STATIC_ONLY && !interactiveRan; // 静态跑完但交互没跑：不算完整通过
  console.log("\n======== 汇总 ========");
  console.log(`静态断言:   ${statics.filter(r => r.pass).length} 通过 / ${statics.filter(r => !r.pass).length} 失败（共 ${statics.length}）`);
  if (!MODE_STATIC_ONLY) {
    if (interactiveRan) {
      console.log(`交互断言:   ${interactive.filter(r => r.pass).length} 通过 / ${interactive.filter(r => !r.pass).length} 失败（共 ${interactive.length}）`);
    } else {
      console.log("交互断言:   降级 payload 模式（未执行），静态断言已覆盖");
    }
  }
  if (allFails.length) {
    console.log("失败清单：");
    for (const r of allFails) console.log(`  - [${r.section}] ${r.name}  ${r.info}`);
  }
  console.log(allFails.length ? "结果: 存在失败" : degraded ? "结果: 交互断言未执行（降级）" : "结果: 全部通过");
  if (KEEP_SERVER) return; // 进程由 startServerForKeep 的 setInterval 保持，Ctrl+C 退出
  // 退出码：0=全部通过；1=有断言失败；2=脚本/环境错误；3=静态通过但交互断言降级未执行
  if (allFails.length) process.exit(1);
  if (degraded) process.exit(3);
  process.exit(0);
}

// keep-server 用：进程内服务直接复用 startServer
let keepServerStarted = false;
async function startServerForKeep() {
  if (keepServerStarted) return;
  keepServerStarted = true;
  try { await startServer(PORT); } catch (e) { console.error("端口被占用，无法保留服务: " + e.message); }
}

main().catch(e => { console.error("未捕获异常：", e); process.exit(2); });
