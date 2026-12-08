(function(){
  if (globalThis.__gatherGeminiLoaded) return;
  globalThis.__gatherGeminiLoaded = true;
  const rt = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
  if (!rt?.runtime?.sendMessage) return;

  const isZh = () => (navigator.language || "en").toLowerCase().startsWith("zh");
  const getConvId = (u = location.href) => {
    try {
      const p = new URL(u).pathname;
      const m = p.match(/(?:\/u\/\d+)?\/(?:app|gem\/[^/]+)\/([a-zA-Z0-9_-]{6,})/);
      return m ? m[1] : null;
    } catch { return null; }
  };

  const cleanTitle = (raw) => {
    const t = String(raw || "")
      .replace(/\s*[-–—|]\s*Google Gemini\s*$/i, "")
      .replace(/\s*[-–—|]\s*Gemini\s*$/i, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!t || /^(google gemini|gemini|new chat|新对话)$/i.test(t)) return "";
    return t;
  };

  const nodeToMd = (node) => {
    if (!node) return "";
    if (node.nodeType === Node.TEXT_NODE) return node.textContent || "";
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = node.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "button" || tag === "svg" || tag === "mat-icon") return "";
    if (tag === "code-block" || tag === "pre") {
      const code = node.querySelector("code") || node;
      const langEl = node.querySelector(".code-block-decoration span, [class*='language']");
      const cls = code.getAttribute("class") || "";
      const lang = (/language-([\w+-]+)/.exec(cls)?.[1]) || (langEl?.textContent?.trim() || "");
      const body = (code.textContent || "").replace(/\n$/, "");
      return `\n\n\`\`\`${lang}\n${body}\n\`\`\`\n\n`;
    }
    if (tag === "code") return `\`${node.textContent || ""}\``;
    if (tag === "br") return "\n";
    const inner = Array.from(node.childNodes).map(nodeToMd).join("");
    if (/^h[1-6]$/.test(tag)) return `\n\n${"#".repeat(Number(tag[1]))} ${inner.trim()}\n\n`;
    if (tag === "p") return `\n\n${inner.trim()}\n\n`;
    if (tag === "li") return `- ${inner.trim()}\n`;
    if (tag === "ul" || tag === "ol") return `\n${inner}\n`;
    if (tag === "strong" || tag === "b") return inner.trim() ? `**${inner.trim()}**` : "";
    if (tag === "em" || tag === "i") return inner.trim() ? `*${inner.trim()}*` : "";
    if (tag === "a") {
      const href = node.getAttribute("href");
      return href ? `[${inner.trim() || href}](${href})` : inner;
    }
    return inner;
  };

  const extractMessages = () => {
    const nodes = document.querySelectorAll("user-query, model-response, [data-test-id*='user-query'], [data-test-id*='model-response'], .user-query-container, .model-response-container");
    const msgs = [];
    const seen = new Set();
    for (const el of nodes) {
      if (seen.has(el)) continue;
      seen.add(el);
      const tag = el.tagName.toLowerCase();
      const tid = el.getAttribute("data-test-id") || "";
      const isUser = tag === "user-query" || tid.includes("user-query");
      if (isUser) {
        const qEl = el.querySelector(".query-text, .user-query-bubble-with-background, [class*='query-text']") || el;
        const text = (qEl.innerText || qEl.textContent || "").trim();
        if (text) msgs.push({ role: "user", text, markdown: text });
      } else {
        const mEl = el.querySelector("message-content .markdown, message-content, .model-response-text, .markdown") || el;
        const md = nodeToMd(mEl).replace(/\n{3,}/g, "\n\n").trim();
        const text = (mEl.innerText || md).trim();
        if (text) msgs.push({ role: "assistant", text, markdown: md || text });
      }
    }
    return msgs;
  };

  const readSidebarEntries = () => {
    const entries = [];
    const seen = new Set();
    const add = (id, title, url) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      entries.push({ id, title: cleanTitle(title) || id, url: url || `${location.origin}/app/${id}` });
    };
    // 1. Standard anchor links in sidebar
    const links = document.querySelectorAll("a[href*='/app/'], a[href*='/gem/'], [data-test-id='conversation'] a, .conversation a");
    for (const a of links) {
      const href = a.getAttribute("href") || "";
      const url = href ? (href.startsWith("http") ? href : new URL(href, location.origin).href) : "";
      const id = url ? getConvId(url) : null;
      if (id) add(id, a.textContent || a.getAttribute("aria-label") || "", url);
    }
    // 2. Angular custom conversation items whose ID is in jslog / data attrs
    const items = document.querySelectorAll("[data-test-id='conversation'], gem-nav-list-item[data-test-id='conversation'], .conversation[jslog]");
    for (const el of items) {
      const a = el.querySelector("a[href]");
      if (a) {
        const href = a.getAttribute("href") || "";
        const url = href ? (href.startsWith("http") ? href : new URL(href, location.origin).href) : "";
        const id = url ? getConvId(url) : null;
        if (id) { add(id, el.innerText || a.textContent || "", url); continue; }
      }
      const jslog = el.getAttribute("jslog") || el.querySelector("[jslog]")?.getAttribute("jslog") || "";
      const m = jslog.match(/c_([a-zA-Z0-9_-]{8,})/);
      if (m) add(m[1], el.innerText || el.textContent || "", `${location.origin}/app/${m[1]}`);
    }
    // 3. Always include the currently open Gemini conversation if not already in sidebar list
    const curId = getConvId();
    if (curId && !seen.has(curId)) {
      add(curId, document.title, location.href);
    }
    return entries;
  };

  const isStreaming = () =>
    Boolean(document.querySelector("button[aria-label*='Stop'], button[aria-label*='停止'], .stop-icon"));

  const send = async (msg) => { try { return await rt.runtime.sendMessage(msg); } catch { return null; } };

  let lastSig = "";
  const captureNow = async (force = false) => {
    const id = getConvId();
    const url = location.href;
    if (!id) {
      await send({ type: "page:status", status: "idle", conversationId: null, title: null, url, messageCount: 0 });
      return;
    }
    if (!force && isStreaming()) return;
    const msgs = extractMessages();
    const title = cleanTitle(document.title) || (msgs[0]?.text?.slice(0, 60) || "Gemini Chat");
    await send({ type: "page:status", status: "connected", conversationId: id, title, url, messageCount: msgs.length });
    if (!msgs.length) return;
    const sig = `${id}:${msgs.length}:${msgs[msgs.length - 1].text.slice(-40)}`;
    if (!force && sig === lastSig) return;
    lastSig = sig;
    await send({
      type: "conv:captured",
      conv: { site: "gemini", id, title, url, messages: msgs, updatedAt: Date.now() },
      log: [`gemini-dom:${msgs.length}`]
    });
  };

  // Floating inline Export button + Toast
  let exportBtn = null, toastEl = null, toastTimer = null;
  const showToast = (msg) => {
    if (!toastEl || !document.contains(toastEl)) {
      toastEl = document.createElement("div");
      toastEl.id = "gather-inline-toast";
      toastEl.setAttribute("role", "status");
      toastEl.setAttribute("style", "position:fixed;left:50%;bottom:110px;transform:translateX(-50%);z-index:2147483647;padding:9px 14px;border-radius:10px;background:#3b5bdb;color:#fff;font-size:13px;box-shadow:0 4px 14px rgba(0,0,0,.3);pointer-events:none;font-family:system-ui,sans-serif;");
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl?.remove(); toastEl = null; }, 3500);
  };

  const syncExportBtn = () => {
    const id = getConvId();
    if (!id) { exportBtn?.remove(); exportBtn = null; return; }
    if (exportBtn && document.contains(exportBtn)) return;
    exportBtn = document.createElement("button");
    exportBtn.id = "gather-inline-export";
    exportBtn.type = "button";
    exportBtn.textContent = isZh() ? "⬇ 导出" : "⬇ Export";
    exportBtn.setAttribute("style", "position:fixed;right:16px;bottom:112px;z-index:2147483647;display:flex;align-items:center;gap:6px;padding:8px 13px;border-radius:999px;border:1px solid rgba(255,255,255,.3);background:#3b5bdb;color:#fff;font-size:13px;line-height:1;cursor:pointer;box-shadow:0 2px 12px rgba(0,0,0,.28);font-family:system-ui,sans-serif;");
    exportBtn.addEventListener("click", async () => {
      await captureNow(true);
      const res = await send({ type: "export:current" });
      if (!res?.ok) { showToast(isZh() ? "当前对话暂无可导出内容" : "Nothing to export yet"); return; }
      const blob = new Blob([res.markdown], { type: "text/markdown;charset=utf-8" });
      const u = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = u; a.download = res.filename || "gemini-chat.md";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(u), 30000);
      showToast(isZh() ? `已导出 ${res.filename}` : `Exported ${res.filename}`);
    });
    document.body.appendChild(exportBtn);
  };

  // `//` Prompt Picker for Gemini composer (`div.ql-editor[role="textbox"]`)
  let picker = null, prompts = [], query = "", activeIdx = 0, activeComposer = null;
  const closePicker = () => { picker?.remove(); picker = null; activeIdx = 0; query = ""; };
  const findComposer = () =>
    document.querySelector("div.ql-editor[role='textbox'], rich-textarea [contenteditable='true'], [contenteditable='true'][role='textbox']");

  const extractDoubleSlash = (el) => {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || !sel.isCollapsed) return null;
    try {
      const r = document.createRange();
      r.selectNodeContents(el);
      r.setEnd(sel.getRangeAt(0).endContainer, sel.getRangeAt(0).endOffset);
      const before = r.toString();
      const idx = before.lastIndexOf("//");
      if (idx === -1) return null;
      if (idx > 0 && !/\s/.test(before[idx - 1])) return null;
      const q = before.slice(idx + 2);
      return /\s/.test(q) ? null : q;
    } catch { return null; }
  };

  const insertPrompt = (p) => {
    if (!activeComposer) return;
    let text = p.text || "";
    const vars = [...new Set([...text.matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)].map(m => m[1]))];
    for (const v of vars) {
      const val = window.prompt(isZh() ? `填写变量 {{${v}}}` : `Value for {{${v}}}`, "");
      if (val === null) { closePicker(); return; }
      text = text.replaceAll(`{{${v}}}`, val);
    }
    activeComposer.focus();
    const sel = window.getSelection();
    if (sel && typeof sel.modify === "function") {
      for (let i = 0; i < query.length + 2; i++) sel.modify("extend", "backward", "character");
      document.execCommand("insertText", false, text);
    }
    closePicker();
  };

  const renderPicker = () => {
    if (!picker || !activeComposer) return;
    const dk = document.body.classList.contains("dark-theme") || document.documentElement.classList.contains("dark") || matchMedia("(prefers-color-scheme: dark)").matches;
    const rect = activeComposer.getBoundingClientRect();
    picker.setAttribute("style", `position:fixed;left:${Math.max(12, rect.left)}px;bottom:${Math.max(12, window.innerHeight - rect.top + 10)}px;width:${Math.min(360, Math.max(240, rect.width))}px;max-height:260px;overflow:auto;z-index:2147483647;background:${dk ? "#1e1f24" : "#fff"};color:${dk ? "#f2f3f5" : "#1c1c1c"};border:1px solid ${dk ? "rgba(255,255,255,.16)" : "rgba(0,0,0,.14)"};border-radius:10px;box-shadow:0 12px 32px rgba(0,0,0,${dk ? ".5" : ".2"});font-family:system-ui,sans-serif;`);
    const q = query.toLowerCase();
    const filtered = prompts.filter(p => !q || (p.title || "").toLowerCase().includes(q) || (p.text || "").toLowerCase().includes(q));
    picker.innerHTML = "";
    const hd = document.createElement("div");
    hd.textContent = filtered.length ? (isZh() ? "Gather 提示词 — ↑↓ 选择，Enter 插入，Esc 关闭" : "Gather Prompts — ↑↓ select, Enter insert, Esc close") : (isZh() ? "没有匹配的提示词" : "No matching prompts");
    hd.setAttribute("style", "padding:8px 10px;font-size:12px;color:#8a8a8a;border-bottom:1px solid rgba(128,128,128,.25);");
    picker.appendChild(hd);
    filtered.forEach((p, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("style", `display:block;width:100%;text-align:left;padding:8px 10px;border:0;background:${idx === activeIdx ? "rgba(67,97,238,.16)" : "transparent"};color:inherit;cursor:pointer;font:inherit;`);
      btn.innerHTML = `<div style="font-size:13px;font-weight:600">${p.title || "Untitled"}</div><div style="font-size:11px;opacity:.7;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${(p.text || "").slice(0, 80)}</div>`;
      btn.addEventListener("mousedown", ev => { ev.preventDefault(); insertPrompt(p); });
      picker.appendChild(btn);
    });
  };

  document.addEventListener("input", async () => {
    const comp = findComposer();
    if (!comp || !comp.contains(document.activeElement)) { closePicker(); return; }
    const q = extractDoubleSlash(comp);
    if (q === null) { closePicker(); return; }
    activeComposer = comp;
    query = q;
    activeIdx = 0;
    const res = await send({ type: "prompts:list" });
    prompts = Array.isArray(res?.prompts) ? res.prompts : [];
    if (!picker) { picker = document.createElement("div"); picker.className = "gather-prompt-picker"; document.body.appendChild(picker); }
    renderPicker();
  }, true);

  document.addEventListener("keydown", (ev) => {
    if (!picker) return;
    const q = query.toLowerCase();
    const filtered = prompts.filter(p => !q || (p.title || "").toLowerCase().includes(q) || (p.text || "").toLowerCase().includes(q));
    if (ev.key === "Escape") { ev.preventDefault(); closePicker(); }
    else if (ev.key === "ArrowDown" && filtered.length) { ev.preventDefault(); activeIdx = (activeIdx + 1) % filtered.length; renderPicker(); }
    else if (ev.key === "ArrowUp" && filtered.length) { ev.preventDefault(); activeIdx = (activeIdx - 1 + filtered.length) % filtered.length; renderPicker(); }
    else if (ev.key === "Enter" && filtered[activeIdx]) { ev.preventDefault(); insertPrompt(filtered[activeIdx]); }
  }, true);

  // Message listener (MV3 sendResponse compatible)
  rt.runtime.onMessage.addListener((msg, _, sendResponse) => {
    if (msg?.type === "sync:now") {
      captureNow(true).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
      return true;
    }
    if (msg?.type === "sidebar:read") {
      const entries = readSidebarEntries();
      send({ type: "sidebar:list", entries, url: location.href }).then(() => sendResponse({ ok: true, count: entries.length }));
      return true;
    }
    if (msg?.type === "capture:one") {
      captureNow(true).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
      return true;
    }
  });

  // Watch SPA navigation & DOM updates
  let lastHref = location.href;
  let debounceTimer = null;
  const scheduleCapture = () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => { syncExportBtn(); captureNow(false); }, 1000);
  };
  const mo = new MutationObserver(() => {
    if (location.href !== lastHref) { lastHref = location.href; lastSig = ""; }
    scheduleCapture();
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });
  setInterval(() => {
    if (location.href !== lastHref) { lastHref = location.href; lastSig = ""; }
    syncExportBtn();
    if (document.visibilityState === "visible") captureNow(false);
  }, 3000);
  syncExportBtn();
  captureNow(false);
})();
