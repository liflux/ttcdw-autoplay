// ==UserScript==
// @name         学习公社刷课助手（ttcdw 师德师风专题培训）
// @namespace    local.ttcdw.study
// @version      1.0.0
// @description  修复广告拦截导致的播放器初始化失败；静音自动播放、可调倍速、自动答课堂练习、自动打卡确认、自动下一集/下一门课/下一阶段
// @match        https://www.ttcdw.cn/p/course/videorevision/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-start
// @noframes
// ==/UserScript==

/* ============================================================
 * 1. document-start：sensorsdata AMD 桩
 * 广告拦截插件会拦掉 sensorsdata.amd.min.js，而播放器视图
 * grt-xgPlayer -> SensorsDataUtils -> sensorsdata 依赖它；
 * requirejs 等不到该模块，播放器永远初始化不了。
 * 在 define 出现的瞬间抢先注册同名模块即可根治。
 * ============================================================ */
(function () {
  const stub = new Proxy({}, {
    get(t, k) {
      if (k === "then" || k === Symbol.toPrimitive) return undefined;
      return () => stub;
    }
  });
  let _define;
  try {
    Object.defineProperty(window, "define", {
      configurable: true,
      get() { return _define; },
      set(v) {
        _define = v;
        try { v("sensorsdata", [], () => stub); } catch (e) { /* ignore */ }
      }
    });
  } catch (e) { /* ignore */ }
})();

/* ============================================================
 * 2. 主逻辑
 * ============================================================ */
(function () {
  "use strict";

  const RATE_KEY = "ttcdw_rate";
  const ENABLE_KEY = "ttcdw_enabled";
  let RATE = Number(GM_getValue(RATE_KEY, 2)) || 2;
  let enabled = GM_getValue(ENABLE_KEY, true) !== false;

  let manualNeeded = false;   // 需要人工处理的弹窗（拍照/扫码/验证码）
  let qaMap = {};             // 练习题 id -> 正确选项 id 数组
  let chained = false;        // 已发起换课跳转
  let hookedEl = null;
  let statusText = "初始化…";
  let playText = "";

  /* ---------- UI ---------- */
  function ensureUI() {
    if (document.getElementById("ttcdw-helper")) return;
    const st = document.createElement("style");
    st.textContent = `
      #ttcdw-helper{position:fixed;right:12px;bottom:12px;z-index:999999;background:rgba(20,20,30,.85);
        color:#fff;font:12px/1.6 system-ui,sans-serif;padding:10px 12px;border-radius:10px;max-width:340px;
        box-shadow:0 4px 16px rgba(0,0,0,.35);pointer-events:auto}
      #ttcdw-helper b{color:#ffd479}
      #ttcdw-helper .warn{color:#ff9c9c}
      #ttcdw-helper button{margin:2px 4px 0 0;padding:2px 8px;border:0;border-radius:6px;cursor:pointer;
        background:#5b5be6;color:#fff;font-size:12px}
      #ttcdw-helper button.off{background:#666}
    `;
    document.head.appendChild(st);
    const box = document.createElement("div");
    box.id = "ttcdw-helper";
    document.body.appendChild(box);
    renderUI();
  }

  function renderUI() {
    const box = document.getElementById("ttcdw-helper");
    if (!box) return;
    const warn = manualNeeded ? `<div class="warn">⚠ 检测到需要人工处理的弹窗（拍照/扫码/验证码），请在本页操作</div>` : "";
    box.innerHTML = `
      <div><b>刷课助手</b>（倍速 ${RATE}x ${enabled ? "· 运行中" : "· 已暂停"}）</div>
      <div>${statusText}</div>
      <div>${playText}</div>
      ${warn}
      <div>
        <button data-a="rate-1">1x</button><button data-a="rate-15">1.5x</button>
        <button data-a="rate-2" title="服务器认可的上限，足额记账">2x ✓</button>
        <button data-a="toggle" class="${enabled ? "" : "off"}">${enabled ? "暂停" : "继续"}</button>
      </div>`;
  }

  document.addEventListener("click", (e) => {
    const b = e.target.closest("#ttcdw-helper button");
    if (!b) return;
    const a = b.dataset.a;
    if (a.startsWith("rate-")) {
      RATE = { "rate-1": 1, "rate-15": 1.5, "rate-2": 2 }[a];
      GM_setValue(RATE_KEY, RATE);
      const v = document.querySelector("#video-Player video");
      if (v) v.playbackRate = RATE;
      renderUI();
    } else if (a === "toggle") {
      enabled = !enabled;
      GM_setValue(ENABLE_KEY, enabled);
      renderUI();
    }
  });

  function say(t) { statusText = t; renderUI(); }
  function playing(t) { playText = t; renderUI(); }

  /* ---------- 工具 ---------- */
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const H = () => ({ "u-platformId": (window.platformInfo && window.platformInfo.id) || "" });
  async function jget(url) {
    try {
      const r = await fetch(url, { headers: H(), credentials: "include" });
      return await r.json();
    } catch (e) { return null; }
  }

  /* 嗅探练习题接口响应，缓存正确答案 */
  function sniffPractise() {
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (...args) {
      this.addEventListener("load", function () {
        try {
          if ((this.responseURL || "").includes("courseVideoPraList")) {
            const d = JSON.parse(this.responseText);
            for (const q of (d.data || [])) {
              qaMap[q.id] = (q.answerList || []).filter(x => String(x.isAnswer) === "0").map(x => x.id);
            }
          }
        } catch (e) { /* ignore */ }
      });
      return origSend.apply(this, args);
    };
  }

  /* ---------- 弹窗处理 ---------- */
  function visibleLayers() {
    return [...document.querySelectorAll(".layui-layer")].filter(l => l.offsetParent !== null);
  }
  function needsHuman(layer) {
    const t = layer.innerText || "";
    if (layer.querySelector("input[name=imgCode], .verif_code, .imgDivPeople, video[source], .qrcode")) return true;
    return /(拍照|摄像头|扫码|二维码|人脸|验证码)/.test(t);
  }
  function anyBlocker() { return visibleLayers().some(needsHuman); }

  function clickLayerButton(layer, words) {
    const btns = [...layer.querySelectorAll("button, a, .layui-layer-btn a, .layui-layer-btn0, .layui-layer-btn1, [class*=btn]")];
    for (const w of words) {
      const hit = btns.find(b => (b.innerText || "").trim().includes(w) && !b.disabled);
      if (hit) { hit.click(); return true; }
    }
    return false;
  }

  function handleDialogs() {
    if (!enabled) return;
    for (const layer of visibleLayers()) {
      // 课堂练习题
      const wrap = layer.querySelector(".question-wrapper");
      if (wrap && layer.querySelector("ul.options li")) {
        handleQuestion(layer, wrap);
        continue;
      }
      // 打卡（#comfirmClock：btnState 0=打卡 1=继续学习 2=重新打卡）
      const clock = layer.querySelector("#comfirmClock");
      if (clock && !needsHuman(layer)) {
        const st = clock.getAttribute("btnState");
        if (st === "1" || st === "2" || clock.innerText.includes("打卡")) { clock.click(); }
        continue;
      }
      // 休息/限时提示等通用确认
      if (/(继续学习|继续观看|确 定|确定)/.test(layer.innerText || "")) {
        clickLayerButton(layer, ["继续学习", "继续观看", "继续", "确定", "确 定"]);
      }
    }
  }

  function handleQuestion(layer, wrap) {
    const qid = wrap.getAttribute("data-id");
    const correct = qaMap[qid];
    const lis = [...layer.querySelectorAll("ul.options li")];
    if (!lis.length) return;
    let targets = (correct && correct.length)
      ? lis.filter(li => correct.includes(li.getAttribute("data-id")))
      : [lis[0]];
    for (const li of targets) {
      const icon = li.querySelector("i");
      const picked = icon && /dot-circle|check-square|check-circle/.test(icon.className || "");
      if (!picked) li.click();
    }
    setTimeout(() => {
      const sub = layer.querySelector(".submit");
      if (sub && sub.offsetParent !== null) sub.click();
    }, 600);
    say("自动答题中…");
  }

  function startDialogObserver() {
    const mo = new MutationObserver(() => {
      manualNeeded = anyBlocker();
      if (manualNeeded) {
        const v = document.querySelector("#video-Player video");
        if (v && !v.paused) v.pause();
        renderUI();
        return;
      }
      // 弹窗节流：500ms 内只处理一次
      if (startDialogObserver._t) return;
      startDialogObserver._t = setTimeout(() => { startDialogObserver._t = null; handleDialogs(); }, 500);
    });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["btnstate", "class"] });
  }

  /* ---------- 视频控制 ---------- */
  function hookVideo(v) {
    if (hookedEl === v) return;
    hookedEl = v;
    v.addEventListener("play", () => { v.muted = true; v.playbackRate = RATE; });
    say("视频就绪");
  }

  // 载入后跳到第一个未看完的集（已 100% 的集重看不计时长，别浪费墙钟时间）
  function skipToUnwatched() {
    if (skipToUnwatched.done) return;
    const items = [...document.querySelectorAll(".videorevision-catalogue-single")];
    if (!items.length) return;
    const prog = (e) => parseFloat((e.innerText.match(/(\d+(?:\.\d+)?)\s*%/) || [])[1] || "0");
    const target = items.find(e => prog(e) < 100);
    if (target && !target.classList.contains("on")) {
      skipToUnwatched.done = true;
      say("跳到未看完的集…");
      target.click();
    } else if (target && target.classList.contains("on")) {
      skipToUnwatched.done = true; // 已在正确的集上
    } else if (items.every(e => prog(e) >= 100)) {
      skipToUnwatched.done = true;
      planNext(); // 全部看完 → 换课
    }
  }

  function activeItem() {
    const v = document.querySelector("#video-Player video");
    const items = [...document.querySelectorAll(".videorevision-catalogue-single")];
    // 目录里的时长文本（HH:MM:SS）与视频时长匹配，比激活类名更可靠
    if (v && v.duration > 0) {
      const secs = (e) => { const m = (e.innerText || "").match(/(\d+):(\d+):(\d+)/); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null; };
      const hit = items.find(e => secs(e) != null && Math.abs(secs(e) - v.duration) <= 3);
      if (hit) return hit;
    }
    return items.find(e => e.classList.contains("on")) || null;
  }
  let wasEnded = false;
  async function onEnded() {
    const before = activeItem();
    say("本集播完，准备下一集…");
    // 平台自身有 autoClickNext；若 5 秒后活跃集未变，才手动点目录下一集
    await sleep(5000);
    const now = activeItem();
    if (!now) { planNext(); return; }
    if (now !== before) return; // 平台已自行切换，不干预
    advanceOrChain();
  }

  function advanceOrChain() {
    const cur = document.querySelector(".videorevision-catalogue-single.on");
    let next = cur && cur.nextElementSibling;
    while (next && !next.classList.contains("videorevision-catalogue-single")) next = next.nextElementSibling;
    if (next) {
      next.click();
      say("切换下一集…");
      return;
    }
    planNext(); // 本课全部播完 → 下一门课/下一阶段
  }

  /* ---------- 课程/阶段规划 ---------- */
  async function planNext() {
    if (chained || !enabled) return;
    chained = true;
    try {
      const p = window.p || {};
      if (!p.projectId) { chained = false; return; }
      say("查询下一门课…");
      const idx = await jget(`/p/uc/services/member/project/V3/${p.projectId}/indexhandle`);
      const classId = idx && idx.data && idx.data.classId;
      const segs = await jget(`/p/uc/services/member/project/myClassroom/listSegment?pageSize=20&pageNum=1&projectId=${p.projectId}&classId=${classId}`);
      const list = (segs && segs.data) || [];
      const si = list.findIndex(s => s.id === p.segId);
      const order = si >= 0 ? [si, ...list.map((_, k) => k).filter(k => k !== si)] : list.map((_, k) => k);
      for (const k of order) {
        const seg = list[k];
        if (!seg) continue;
        const sd = await jget(`/p/uc/services/member/project/myClassroom/segmentData/${p.projectId}/segment/${seg.id}`);
        const item = sd && sd.data && sd.data.data &&
          (sd.data.data.itemList || []).find(i => String(i.type) === "1");
        if (!item) continue;
        if (Number(item.userUnFinishNum) <= 0) continue; // 该阶段时长已达标
        const cs = await jget(`/p/uc/services/member/project/memberCourse/requiredCourseData?pageSize=100&pageNum=1&itemId=${item.id}&segmentId=${seg.id}&isDefault=0&types=-1`);
        // 同一阶段优先跳到别的未完成课程；都完成才允许重刷当前课（补剩余时长）
        const others = ((cs && cs.data) || []).filter(c => Number(c.progress) < 100 && String(c.id) !== String(window.courseId));
        const course = others[0] || ((cs && cs.data) || []).find(c => Number(c.progress) < 100);
        if (!course) continue;
        const url = `/p/course/videorevision/v_${course.id}?ddtab=true&itemId=${item.id}&segId=${seg.id}&projectId=${p.projectId}&orgId=${p.orgId}&type=1&courseType=1`;
        say(`前往下一门课：${course.name}`);
        setTimeout(() => { location.href = url; }, 1500);
        return;
      }
      say("✅ 所有阶段课程时长已达标。别忘了：在线考试和案例撰写需人工完成。");
    } catch (e) {
      chained = false;
      say("查询下一门课失败，30 秒后重试");
      setTimeout(() => { chained = false; planNext(); }, 30000);
    }
  }

  /* 阶段剩余分钟显示 */
  async function refreshStageLeft() {
    try {
      const p = window.p || {};
      if (!p.projectId || !p.segId) return;
      const sd = await jget(`/p/uc/services/member/project/myClassroom/segmentData/${p.projectId}/segment/${p.segId}`);
      const item = sd && sd.data && sd.data.data && (sd.data.data.itemList || []).find(i => String(i.type) === "1");
      if (item) {
        const name = (sd.data.data.name || "");
        say(`${name}：剩余 ${item.userUnFinishNum} 分钟 / 要求 ${item.assessNumTimes} 分钟`);
        if (Number(item.userUnFinishNum) <= 0) planNext();
      }
    } catch (e) { /* ignore */ }
  }

  /* ---------- 主循环 ---------- */
  async function main() {
    // 等 window.p（页面上下文就绪）
    for (let i = 0; i < 120 && !(window.p && window.p.projectId); i++) await sleep(500);
    ensureUI();
    sniffPractise();
    startDialogObserver();

    // 等播放器出现
    let v = null;
    for (let i = 0; i < 180; i++) {
      v = document.querySelector("#video-Player video");
      if (v) break;
      await sleep(500);
    }
    if (!v) { say("❌ 90 秒内未出现播放器，请刷新或确认已安装本脚本"); return; }
    hookVideo(v);
    v.addEventListener("ended", () => { if (!wasEnded) { wasEnded = true; onEnded(); } });
    v.addEventListener("play", () => { wasEnded = false; });
    // 目录渲染稍晚，多次尝试
    for (let k = 0; k < 10; k++) { setTimeout(skipToUnwatched, 2000 + k * 3000); }

    refreshStageLeft();
    setInterval(refreshStageLeft, 60000);

    // 心跳循环：保活播放 + 倍速 + 换集兜底
    setInterval(async () => {
      const cur = document.querySelector("#video-Player video");
      if (!cur) return;
      if (cur !== hookedEl) hookVideo(cur);
      if (!enabled) return;
      if (manualNeeded) return;
      cur.muted = true;
      if (Math.abs(cur.playbackRate - RATE) > 0.01) cur.playbackRate = RATE;
      if (cur.paused && !cur.ended && !anyBlocker() && !visibleLayers().some(l => l.querySelector(".question-wrapper"))) {
        try { await cur.play(); } catch (e) { /* ignore */ }
      }
        // 视频结束时兜底推进（'ended' 事件丢失时的心跳桥）
      if (cur.ended && !wasEnded) { wasEnded = true; onEnded(); }
      if (!cur.ended) wasEnded = false;
      playing(`▶ ${Math.floor(cur.currentTime / 60)}:${String(Math.floor(cur.currentTime % 60)).padStart(2, "0")} / ${Math.floor((cur.duration || 0) / 60)} 分钟 · ${RATE}x${cur.paused ? " · 已暂停" : ""}`);
    }, 2000);
  }

  /* ---------- 菜单 ---------- */
  GM_registerMenuCommand("倍速 1x", () => { RATE = 1; GM_setValue(RATE_KEY, 1); const v = document.querySelector("#video-Player video"); if (v) v.playbackRate = 1; renderUI(); });
  GM_registerMenuCommand("倍速 1.5x", () => { RATE = 1.5; GM_setValue(RATE_KEY, 1.5); const v = document.querySelector("#video-Player video"); if (v) v.playbackRate = 1.5; renderUI(); });
  GM_registerMenuCommand("倍速 2x", () => { RATE = 2; GM_setValue(RATE_KEY, 2); const v = document.querySelector("#video-Player video"); if (v) v.playbackRate = 2; renderUI(); });
  // 注意：实测服务器严格计时只认可 ≤2x 的心跳间隔（2x 足额，3x 起大量丢弃），高倍速反而更慢
  GM_registerMenuCommand("启用/暂停自动化", () => { enabled = !enabled; GM_setValue(ENABLE_KEY, enabled); renderUI(); });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", main);
  } else {
    main();
  }
})();
