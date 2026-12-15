/* System monitor for SD WebUI Forge (neo / classic): embedded above Generate. */
(() => {
  "use strict";

  const PANEL_ID = "sysmon-panel";
  const STYLE_ID = "sysmon-shadow-style";
  const CONFIG_URL = new URL("sd-webui-system-monitor/api/config", document.baseURI).href;
  const STATS_URL = new URL("sd-webui-system-monitor/api/stats", document.baseURI).href;

  let config = { enabled: true, interval: 2 };
  let timer = null;
  let configTimer = null;
  let inFlight = false;
  let started = false;

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const esc = (value) =>
    String(value == null ? "" : value).replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[ch]);

  const level = (percent) => {
    if (percent == null || !isFinite(percent)) return "na";
    if (percent >= 85) return "high";
    if (percent >= 60) return "mid";
    return "low";
  };

  const tempLevel = (temp) => {
    if (temp == null || !isFinite(temp)) return "na";
    if (temp >= 80) return "high";
    if (temp >= 70) return "mid";
    return "low";
  };

  const fmt = (value, digits = 0) =>
    value == null || !isFinite(value) ? "—" : Number(value).toFixed(digits);
  const pctText = (value) => (value == null || !isFinite(value) ? "—" : fmt(value) + "%");
  const gpuName = (name) => String(name || "未知")
    .replace(/\bNVIDIA\s+GeForce\s+/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  const appRoot = () => (typeof gradioApp === "function" ? gradioApp() : document);

  function findPanel() {
    const root = appRoot();
    const found = root && root.getElementById ? root.getElementById(PANEL_ID) : null;
    return found || document.getElementById(PANEL_ID);
  }

  /* Forge injects extension style.css into the document head. When Gradio uses
     a shadow root, copy that stylesheet into it so the embedded panel is styled. */
  function ensureStyles(root) {
    if (!root || root === document || root.getElementById(STYLE_ID)) return;
    const links = Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
      .concat(Array.from(root.querySelectorAll('link[rel="stylesheet"]')));
    const link = links.find((item) => /system-monitor/i.test(item.href || ""));
    if (!link) return;
    fetch(link.href, { cache: "no-store" })
      .then((response) => (response.ok ? response.text() : ""))
      .then((css) => {
        if (!css || root.getElementById(STYLE_ID)) return;
        const style = document.createElement("style");
        style.id = STYLE_ID;
        style.textContent = css;
        root.appendChild(style);
      })
      .catch(() => {});
  }

  function createPanel() {
    const existing = findPanel();
    if (existing) return existing;

    const panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.className = "sysmon-panel";
    panel.innerHTML = `
      <div class="sysmon-head">
        <span class="sysmon-title">系统监控</span>
        <span class="sysmon-time">--:--:--</span>
        <button type="button" class="sysmon-toggle" title="折叠 / 展开">−</button>
      </div>
      <div class="sysmon-body"><div class="sysmon-empty">正在读取系统状态…</div></div>
    `;
    panel.querySelector(".sysmon-toggle").addEventListener("click", (event) => {
      event.stopPropagation();
      setCollapsed(!panel.classList.contains("collapsed"));
    });
    if (localStorage.getItem("sysmon-collapsed") === "1") {
      panel.classList.add("collapsed");
      const button = panel.querySelector(".sysmon-toggle");
      if (button) button.textContent = "+";
    }
    return panel;
  }

  function setCollapsed(collapsed) {
    const panel = findPanel();
    if (!panel) return;
    panel.classList.toggle("collapsed", collapsed);
    const button = panel.querySelector(".sysmon-toggle");
    if (button) button.textContent = collapsed ? "+" : "−";
    localStorage.setItem("sysmon-collapsed", collapsed ? "1" : "0");
  }

  function findAnchor() {
    const root = appRoot();
    const tab = typeof get_uiCurrentTabContent === "function" ? get_uiCurrentTabContent() : null;
    const scopes = [tab, root && root !== document ? root : null].filter(Boolean);
    for (const scope of scopes) {
      if (!scope.querySelector) continue;
      // Preferred: directly below the gallery icon-button row, above the prompt.
      for (const id of ["image_buttons_txt2img", "image_buttons_img2img"]) {
        const row = scope.querySelector("#" + id);
        if (row && row.parentNode) return { node: row, after: true };
      }
      // Fallback for layouts without that row: above the Generate button.
      for (const id of ["txt2img_generate_box", "img2img_generate_box"]) {
        const box = scope.querySelector("#" + id);
        if (box && box.parentNode) return { node: box, after: false };
      }
    }
    return null;
  }

  function placePanel() {
    const panel = createPanel();
    const anchor = findAnchor();
    if (!config.enabled || !anchor) {
      panel.style.display = "none";
      return;
    }
    panel.style.display = "";
    const placed = panel.parentNode === anchor.node.parentNode &&
      (anchor.after ? anchor.node.nextElementSibling === panel : panel.nextElementSibling === anchor.node);
    if (!placed) {
      if (anchor.after) {
        const next = anchor.node.nextElementSibling;
        if (next) anchor.node.parentNode.insertBefore(panel, next);
        else anchor.node.parentNode.appendChild(panel);
      } else {
        anchor.node.parentNode.insertBefore(panel, anchor.node);
      }
    }
    ensureStyles(appRoot());
  }

  function metricRow(label, percent, valueText) {
    const kind = level(percent);
    const width = clamp(Number(percent) || 0, 0, 100);
    return `
      <div class="sysmon-row">
        <span class="sysmon-label">${esc(label)}</span>
        <span class="sysmon-bar"><span class="sysmon-fill ${kind}" style="width:${width}%"></span></span>
        <span class="sysmon-value">${esc(valueText)}</span>
      </div>`;
  }

  function chip(label, value, unit, kind) {
    const shown = fmt(value);
    const text = shown === "—" ? "—" : shown + unit;
    return `<span class="sysmon-chip ${kind || "na"}">${esc(label)} ${esc(text)}</span>`;
  }

  function cell(title, chips, content) {
    return `
      <div class="sysmon-cell">
        <div class="sysmon-cell-head">
          <span class="sysmon-group-title">${esc(title)}</span>
          <span class="sysmon-chips">${chips || ""}</span>
        </div>
        ${content}
      </div>`;
  }

  function render(data) {
    const panel = findPanel();
    if (!panel) return;
    const body = panel.querySelector(".sysmon-body");
    const time = panel.querySelector(".sysmon-time");
    if (!body) return;

    if (data && data.ts) {
      time.textContent = new Date(data.ts * 1000).toLocaleTimeString("zh-CN", { hour12: false });
    }
    if (!data || !data.ok) {
      body.innerHTML = `<div class="sysmon-error">读取失败：${esc(data && data.error ? data.error : "未知错误")}</div>`;
      return;
    }

    const cpu = data.cpu || {};
    const memory = data.memory || {};
    const process = data.process || {};
    const parts = [];

    parts.push(cell(
      "CPU · " + (cpu.logical_cores || "—") + " 线程",
      "",
      metricRow("占用", cpu.percent, pctText(cpu.percent))
    ));

    const ramDetail = fmt(memory.used_gb, 1) + " / " + fmt(memory.total_gb, 1) + " GB" +
      (process.rss_gb != null ? " · WebUI " + fmt(process.rss_gb, 1) + " GB" : "") +
      (memory.swap_percent > 0 ? " · Swap " + fmt(memory.swap_percent) + "%" : "");
    parts.push(cell(
      "内存",
      "",
      metricRow("占用", memory.percent, pctText(memory.percent)) +
        '<div class="sysmon-detail">' + esc(ramDetail) + "</div>"
    ));

    const gpus = data.gpus || [];
    let gpuContent;
    if (!gpus.length) {
      gpuContent = '<div class="sysmon-empty">未检测到 GPU（需要 nvidia-smi / CUDA）</div>';
    } else {
      const cards = gpus.map((gpu) => {
        const chips = [
          chip("温度", gpu.temp, "°C", tempLevel(gpu.temp)),
          gpu.power != null ? chip("功耗", gpu.power, "W", "na") : "",
        ].join("");
        const rows =
          metricRow("核心", gpu.util, pctText(gpu.util)) +
          metricRow("显存", gpu.mem_percent, fmt(gpu.mem_used_gb, 1) + " / " + fmt(gpu.mem_total_gb, 1) + " GB");
        return `
          <div class="sysmon-gpu">
            <div class="sysmon-cell-head">
              <span class="sysmon-group-title">GPU ${esc(gpu.index)} · ${esc(gpuName(gpu.name))}</span>
              <span class="sysmon-chips">${chips}</span>
            </div>
            ${rows}
          </div>`;
      }).join("");
      const multi = gpus.length > 1 ? " sysmon-gpus-multi" : "";
      const columns = Math.min(gpus.length, 2);
      gpuContent = '<div class="sysmon-gpus' + multi +
        '" style="grid-template-columns:repeat(' + columns + ',minmax(0,1fr))">' + cards + "</div>";
    }
    parts.push('<div class="sysmon-cell sysmon-cell-gpu">' + gpuContent + "</div>");

    body.innerHTML = '<div class="sysmon-grid">' + parts.join("") + "</div>";
  }

  function renderError(message) {
    const panel = findPanel();
    if (!panel) return;
    const body = panel.querySelector(".sysmon-body");
    if (body) body.innerHTML = `<div class="sysmon-error">${esc(message)}</div>`;
    const time = panel.querySelector(".sysmon-time");
    if (time) time.textContent = "离线";
  }

  function update() {
    placePanel();
    const panel = findPanel();
    if (!panel || panel.style.display === "none") return;
    if (inFlight) return;
    inFlight = true;
    fetch(STATS_URL, { cache: "no-store" })
      .then((response) => {
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.json();
      })
      .then(render)
      .catch((error) => renderError(error.message || String(error)))
      .finally(() => { inFlight = false; });
  }

  function applyConfig(next) {
    config = Object.assign({}, config, next || {});
    if (timer) clearInterval(timer);
    timer = setInterval(update, clamp(Number(config.interval) || 2, 0.5, 10) * 1000);
    update();
  }

  function readConfig() {
    return fetch(CONFIG_URL, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : {}))
      .then(applyConfig)
      .catch(() => applyConfig({}));
  }

  function start() {
    if (started) return;
    started = true;
    createPanel();
    ensureStyles(appRoot());
    readConfig();
    configTimer = setInterval(readConfig, 30000);
  }

  if (typeof onUiLoaded === "function") onUiLoaded(start);
  if (typeof onUiTabChange === "function") onUiTabChange(() => { if (started) update(); });
  if (typeof onAfterUiUpdate === "function") onAfterUiUpdate(() => { if (started) placePanel(); });
  if (typeof onOptionsChanged === "function") onOptionsChanged(() => { if (started) readConfig(); });
  setTimeout(start, 3000);
})();
