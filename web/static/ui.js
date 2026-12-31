(function () {
  const API = (window.API_BASE || "/api").replace(/\/+$/, "");
  const $  = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  // ----- SSE helpers (?nostream=1 forces the polling fallback) -----
  const sseEnabled = !new URLSearchParams(location.search).has("nostream") && typeof EventSource !== "undefined";
  const STREAM_OPEN_TIMEOUT_MS = 5000;

  function openStream(path, handlers, pollFallback) {
    if (!sseEnabled) { pollFallback && pollFallback(); return null; }
    let es;
    try { es = new EventSource(API + path); }
    catch { pollFallback && pollFallback(); return null; }
    let opened = false;
    const watchdog = setTimeout(() => {
      if (!opened) {
        console.warn(`[SSE] ${path} never opened — falling back to polling`);
        try { es.close(); } catch {}
        pollFallback && pollFallback();
      }
    }, STREAM_OPEN_TIMEOUT_MS);
    es.addEventListener("open", () => { opened = true; clearTimeout(watchdog); });
    for (const [name, fn] of Object.entries(handlers)) {
      es.addEventListener(name, (e) => {
        try { fn(JSON.parse(e.data)); } catch (err) { console.error(`[SSE/${name}]`, err); }
      });
    }
    return {close() { clearTimeout(watchdog); es.close(); }};
  }

  const icon = name => `<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-${name}"/></svg>`;

  // Use native dialogs for focus containment, Escape and return to the opener.
  function showDialog(dialog, onClose) {
    const dynamic = !dialog.isConnected;
    if (dynamic) {
      document.body.append(dialog);
      dialog.setAttribute("aria-label", dialog.querySelector("h3")?.textContent || "Details");
    }
    dialog.addEventListener("close", () => {
      if (dynamic) dialog.remove();
      onClose?.();
    }, {once:true});
    dialog.onclick = e => {
      if (e.target === dialog) dialog.close();
    };
    dialog.showModal();
  }

  function confirmAction(title, message, label, danger = false, items = []) {
    return new Promise(resolve => {
      const dialog = document.createElement("dialog");
      dialog.innerHTML = `<form method="dialog" class="modal-content">
        <h3>${escapeHtml(title)}</h3><p>${escapeHtml(message)}</p>
        ${items.length ? `<ul class="delete-list">${items.map(item => `<li>${escapeHtml(item.path)}</li>`).join("")}</ul>` : ""}
        <div class="modal-actions"><button class="btn modal-cancel" autofocus>Cancel</button>
          <button class="btn modal-confirm ${danger ? "btn-danger" : "btn-primary"}" value="yes">${escapeHtml(label)}</button>
        </div></form>`;
      showDialog(dialog, () => resolve(dialog.returnValue === "yes"));
    });
  }

  const drawer = $("#navigation");
  const menu = $("#menu-open");
  const compact = matchMedia("(max-width: 960px)");
  function syncDrawer() {
    if (drawer.open) drawer.close();
    if (!compact.matches) drawer.show();
  }
  syncDrawer();
  compact.addEventListener("change", syncDrawer);
  menu.addEventListener("click", () => {
    drawer.showModal();
    menu.setAttribute("aria-expanded", "true");
    $(".nav-item[aria-current]").focus();
  });
  drawer.addEventListener("close", () => menu.setAttribute("aria-expanded", "false"));
  $("#menu-close").addEventListener("click", () => drawer.close());
  drawer.addEventListener("click", e => {
    if (e.target === drawer && e.clientX > drawer.getBoundingClientRect().right) drawer.close();
  });

  let currentView = "movies";
  const viewPositions = new Map();
  function navigate(view) {
    viewPositions.set(currentView, window.scrollY);
    currentView = view;
    const link = $(`.nav-item[data-view="${view}"]`);
    $(".nav-item[aria-current]")?.removeAttribute("aria-current");
    link.setAttribute("aria-current", "page");
    $("#page-title").textContent = link.textContent;
    document.title = `${link.textContent} | Transcodarr`;
    if (compact.matches && drawer.open) drawer.close();
    $$(".view").forEach(v => v.hidden = v.id !== "view-" + view);
    $("#main").focus({preventScroll:true});
    window.scrollTo(0, viewPositions.get(view) || 0);
    if (view === "logs") scrollToBottom();
    if (mediaPolling) {
      const list = lists.find(item => item.key === view);
      if (list) fetchPage(list);
    }
    checkStatsView();
  }
  $$(".nav-item[data-view]").forEach(b => b.addEventListener("click", () => navigate(b.dataset.view)));
  document.addEventListener("keydown", e => {
    if (e.key !== "/" || e.ctrlKey || e.altKey || e.metaKey || $("dialog:modal") ||
        e.target.matches("input,select,textarea,[contenteditable]")) return;
    const input = $('.media-view:not([hidden]) input[type="search"]');
    if (input) { e.preventDefault(); input.focus(); }
  });
  const scrollTopButton = $("#scroll-top-btn");
  window.addEventListener("scroll", () => scrollTopButton.hidden = window.scrollY < 350, {passive:true});
  scrollTopButton.onclick = () => {
    window.scrollTo({top:0, behavior:matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth"});
    $("#main").focus({preventScroll:true});
  };

  const btnStart = $("#start-btn");
  const btnStop = $("#stop-btn");
  const logOut = $("#log-output");
  const logBox = $(".log-container");
  let workerStatus = {};
  let autoRunning = null;

  // Control and worker snapshots arrive independently, including on reconnect.
  function updatePoolStates() {
    const {auto_workers, manual_workers, can_accept} = workerStatus;
    const auto = auto_workers == null || autoRunning == null ? "Unknown" :
      !auto_workers ? "Off" : autoRunning ? "Running" : "Stopped";
    const manual = manual_workers == null ? "Unknown" :
      !manual_workers ? "Off" : can_accept ? "Ready" : "Busy";
    for (const [kind, state] of [["auto", auto], ["manual", manual]]) {
      const badge = $("#" + kind + "-state");
      if (badge.textContent !== state) badge.textContent = badge.dataset.state = state;
    }
  }

  function setRunningUI(running) {
    autoRunning = running;
    updatePoolStates();
    btnStart.hidden = !!running;
    btnStop.hidden = !running;
    btnStart.disabled = running == null;
    btnStop.disabled = running == null;
  }
  async function updateStatus() {
    try {
      const response = await fetch(API + "/status", {cache:"no-store"});
      if (!response.ok) throw Error();
      _applyStatus(await response.json());
    } catch { setRunningUI(null); }
  }

  function _applyWorkers(data) {
    workerStatus = data || {};
    let totalActive = 0;
    for (const kind of ["auto","manual"]) {
      const count = workerStatus[kind + "_workers"];
      const active = workerStatus[`active_${kind}_jobs`] || 0;
      totalActive += active;
      const display = $(`#${kind}-worker-count`);
      display.textContent = count == null ? "—" : `${active} / ${count}`;
      display.parentElement.classList.toggle("full", count > 0 && active >= count);
    }
    updatePoolStates();
    const queued = workerStatus.queued_jobs || 0;
    $("#queue-count").textContent = data ? queued : "—";
    $("#queue-count").classList.toggle("idle", !queued);
    $(".worker-activity").classList.toggle("idle", !totalActive);
    $("#active-jobs").textContent = data ? `${totalActive} active` : "Unknown";
    $("#queued-jobs").textContent = data ? `${queued} queued` : "";
    for (const list of lists) updateSelection(list);
  }

  async function updateWorkerStatus() {
    try {
      const response = await fetch(API + "/workers/status", {cache:"no-store"});
      if (!response.ok) throw Error();
      _applyWorkers(await response.json());
    } catch { _applyWorkers(null); }
  }

  for (const button of [btnStart,btnStop]) {
    button.onclick = async () => {
      button.disabled = true;
      try {
        const response = await fetch(API + (button === btnStart ? "/start" : "/stop"), {method:"POST"});
        if (!response.ok) throw Error("Could not change automatic processing.");
      } catch (e) { showToast({error:e.message}); }
      await updateStatus();
      if (button.hidden) (button === btnStart ? btnStop : btnStart).focus();
    };
  }


  // ----- Logs (byte-offset tail) -----
  let tailPos   = 0;
  let tailInode = null;

  function atBottom(){
    return logBox.scrollTop + logBox.clientHeight >= logBox.scrollHeight - 8;
  }
  function scrollToBottom(){ logBox.scrollTop = logBox.scrollHeight; }
  // Provider network errors can include the request URL and its credentials.
  function maskCredentials(text) {
    return String(text).replace(/([?&](?:api_?key|token|password|access_token)=)[^&\s"']+/gi,"$1••••••");
  }
  function appendText(txt){
    if (!txt) return;
    const stick = atBottom();
    logOut.textContent += maskCredentials(txt).replace(/\r\n/g, "\n");
    // Hard cap
    const lines = logOut.textContent.split("\n");
    if (lines.length > 5000) logOut.textContent = lines.slice(-5000).join("\n");
    if (stick) scrollToBottom();
  }

  async function pollLogs(){
    try{
      const url = new URL(`${API}/logs/tail`, window.location.origin);
      url.searchParams.set("pos", String(tailPos));
      if (tailInode) url.searchParams.set("inode", tailInode);
      const r = await fetch(url, {headers:{Accept:"application/json"}, cache:"no-store"});
      if (!r.ok) return;
      _applyLogChunk(await r.json());
    } catch {}
  }

  $("#clear-log").addEventListener("click", () => { logOut.textContent = ""; });

  // A single server-ordered list backs both layouts. Never re-filter an individual page.
  const pageSize = 50;
  const lists = $$(".media-view").map(root => ({
    root, type:root.dataset.type, key:root.id.slice(5),
    items:[], page:0, total:0, hasMore:false, scanning:false,
    search:root.querySelector('[type="search"]'), status:root.querySelector(".table-filters select"),
    sort:root.querySelector(".tile-sort-select"), grid:root.querySelector(".media-tile-grid"),
    table:root.querySelector(".table-wrap"), body:root.querySelector("tbody"),
    state:root.querySelector(".list-state"), refresh:root.querySelector(".refresh"),
    selected:new Set(), excluded:new Set(), all:false, anchor:null
  }));

  function setScanning(list, scanning, count) {
    list.scanning = scanning;
    list.refresh.disabled = scanning;
    list.refresh.classList.toggle("scanning", scanning);
    list.refresh.title = scanning ? `Scanning ${count ?? ""}` : list.type === "tv" ? "Refresh TV shows" : "Refresh movies";
    list.refresh.setAttribute("aria-label", list.refresh.title);
    list.root.querySelector(".media-stats").textContent = scanning ? list.refresh.title :
      `${list.items.length.toLocaleString()} of ${list.total.toLocaleString()}`;
  }

  function mediaUrl(list, page, size, force) {
    const [sort, sort_order] = list.sort.value.split(":");
    const params = new URLSearchParams({page, page_size:size, sort, sort_order,
      status:list.status.value, q:list.search.value.trim()});
    if (force) params.set("refresh", "1");
    return `${API}/media/${list.key}?${params}`;
  }

  function clearSelection(list) {
    list.selected.clear();
    list.excluded.clear();
    list.all = false;
    list.anchor = null;
  }

  function isSelected(list, path) {
    return list.all ? !list.excluded.has(path) : list.selected.has(path);
  }

  function selectPaths(list, paths, checked) {
    const set = list.all ? list.excluded : list.selected;
    for (const path of paths) {
      if (checked !== list.all) set.add(path);
      else set.delete(path);
    }
    updateSelection(list);
  }

  function updateSelection(list) {
    const {root, items, all} = list;
    const count = all ? Math.max(0, list.total - list.excluded.size) : list.selected.size;
    const loaded = items.filter(i => isSelected(list, i.path));
    const checkbox = root.querySelector(".select-all");
    checkbox.disabled = !items.length;
    checkbox.checked = !!items.length && loaded.length === items.length;
    checkbox.indeterminate = !!loaded.length && !checkbox.checked;
    for (const cb of root.querySelectorAll(".row-select")) {
      const row = cb.closest("[data-row-key]");
      cb.checked = isSelected(list, row.dataset.rowKey);
      row.classList.toggle("selected", cb.checked);
    }
    root.querySelector(".bulk-actions").hidden = !count && !all;
    root.querySelector(".bulk-count").textContent = `${count.toLocaleString()} selected`;
    const more = root.querySelector(".select-matching");
    more.hidden = all || !checkbox.checked || list.total <= items.length;
    more.textContent = `Select all ${list.total.toLocaleString()} matching`;
    for (const b of root.querySelectorAll(".bulk-buttons button")) {
      const action = b.dataset.action;
      b.disabled = list.busy || !count || (!all && !loaded.some(item => eligibleFor(action,item))) ||
        (action === "transcode" && !workerStatus.can_accept);
    }
  }

  function eligibleFor(action, item) {
    if (action === "delete") return item.status === "ready";
    if (item.ignored) return false;
    if (action === "ignore") return item.status === "pending";
    return action === "enrich" || ["ready","pending"].includes(item.status);
  }

  function setLayout(list, mode) {
    list.mode = mode === "tile" ? "tile" : "table";
    list.table.hidden = list.mode === "tile";
    list.grid.hidden = !list.table.hidden;
    list.root.querySelectorAll(".view-toggle").forEach(b =>
      b.setAttribute("aria-pressed", String(b.dataset.view === list.mode)));
    renderList(list);
  }

  function actionHtml(item) {
    const button = (action, glyph, title, text = "") =>
      `<button class="btn btn-${action}" data-action="${action}" title="${title}" aria-label="${title}">${icon(glyph)}${text}</button>`;
    if (["queued","processing","re-encoding"].includes(item.status)) {
      return button("stop", "stop", "Stop this job", "Stop job");
    }
    if (item.status === "pending" && item.ignored) return button("ignore", "check", "Remove from ignore list", "Unignore");
    let html = button("transcode", "play", "Transcode with current settings", "Transcode");
    html += button("enrich", "metadata", "Get metadata");
    if (item.status === "pending") {
      html += button("subs", "subs", "Search subtitles");
      html += button("delete-subs", "trash", "Delete subtitles");
      html += button("ignore", "ignore", "Ignore automatic transcoding");
    }
    return html;
  }

  function statusHtml(item) {
    const status = item.status === "pending" && item.ignored ? "ignored" : item.status || "ready";
    if (status === "processing" || status === "re-encoding") {
      const pct = Math.max(0, Math.min(100, Math.round((status === "processing" ? item.progress : item.reencode_progress) || 0)));
      return `<span class="progress">${status === "processing" ? "Encoding" : "Re-encode"} ${pct}%
        <progress value="${pct}" max="100" aria-label="Transcode progress"></progress></span>`;
    }
    const labels = {ready:"Ready", pending:"Pending", queued:"Queued", ignored:"Ignored"};
    return `<span class="status-badge status-${escapeHtml(status)}">${labels[status] || escapeHtml(status)}</span>`;
  }

  function episodeLabel(item) {
    if (item.season == null || item.episode == null) return "";
    const pad = n => String(n).padStart(2,"0");
    const range = item.episodes?.length > 1 ? `${pad(item.episodes[0])}-E${pad(item.episodes.at(-1))}` : pad(item.episode);
    return `S${pad(item.season)}E${range}`;
  }

  function rowHtml(list, item) {
    const tile = list.mode === "tile";
    const tv = list.type === "tv";
    const title = escapeHtml((tv ? item.show : item.title) || "Untitled");
    const subtitle = tv ? episodeLabel(item) : item.year;
    const size = item.size_gb != null ? item.size_gb.toFixed(2) + "\u00a0GB" : "";
    const resolution = fmtRes(item.resolution);
    const details = [item.runtime_min && item.runtime_min + " min", item.vcodec].filter(Boolean);
    const summary = [subtitle, resolution, size].filter(Boolean);
    const elapsed = item.status === "processing" ? item.elapsed_fmt :
      item.status === "re-encoding" ? item.reencode_elapsed_fmt : null;
    if (elapsed) summary.push(elapsed);
    const date = elapsed || item.mtime_fmt || "";
    const key = `data-row-key="${escapeHtml(item.path)}"`;
    const select = `<input type="checkbox" class="row-select" aria-label="Select ${title} ${escapeHtml(subtitle)}">`;
    const poster = `<div class="poster">${icon(tv ? "tv" : "movies")}${item.poster ?
      `<img src="${escapeHtml(item.poster)}" loading="lazy" alt="">` : ""}</div>`;
    const info = `<button class="title-clickable" data-action="details">${title}</button>
      ${tv && item.title ? `<span class="episode-title">${escapeHtml(item.title)}</span>` : ""}
      <span class="title-summary">${escapeHtml(summary.join(" · "))}</span>
      <span class="title-meta">${escapeHtml(details.join(" · "))}</span>`;
    const actions = `<div class="action-btns">${actionHtml(item)}</div>`;
    if (tile) return `<article class="media-tile" ${key}>
      ${select}${poster}<div class="tile-body">${info}${statusHtml(item)}${actions}</div></article>`;
    return `<tr ${key}>
      <td class="select-cell">${select}</td><td class="poster-cell">${poster}</td>
      <td class="title-cell">${info}</td>
      <td class="detail-cell">${escapeHtml(subtitle)}</td>
      <td class="detail-cell">${escapeHtml(resolution)}</td>
      <td class="detail-cell">${size}</td>
      <td class="changed-cell">${escapeHtml(date)}</td>
      <td class="status-cell">${statusHtml(item)}</td>
      <td class="action-cell">${actions}</td></tr>`;
  }

  // Reuse rows by path, including the focused control during progress updates.
  function renderList(list) {
    const tile = list.mode === "tile";
    const container = tile ? list.grid : list.body;
    (tile ? list.body : list.grid).replaceChildren();
    const existing = new Map(Array.from(container.children, row => [row.dataset.rowKey, row]));
    let cursor = container.firstElementChild;
    const active = document.activeElement;
    for (const item of list.items) {
      let row = existing.get(item.path);
      existing.delete(item.path);
      if (row && row.mediaItem !== item && JSON.stringify(row.mediaItem) !== JSON.stringify(item)) {
        const focused = row.contains(active);
        row.insertAdjacentHTML("beforebegin", rowHtml(list,item));
        const fresh = row.previousElementSibling;
        if (cursor === row) cursor = fresh;
        row.remove();
        row = fresh;
        if (focused) {
          const selector = active.dataset.action ? `[data-action="${active.dataset.action}"]` : ".row-select";
          (row.querySelector(selector) || row.querySelector(".title-clickable")).focus({preventScroll:true});
        }
      }
      if (!row) {
        const fragment = document.createElement("template");
        fragment.innerHTML = rowHtml(list,item);
        row = fragment.content.firstElementChild;
      }
      if (row !== cursor) container.insertBefore(row,cursor);
      row.mediaItem = item;
      cursor = row.nextElementSibling;
    }
    existing.forEach(row => row.remove());
    const ready = list.items.filter(item => item.status === "ready");
    const gb = ready.reduce((sum,item) => sum + (item.size_gb || 0),0);
    const formatted = gb >= 1000 ? `${(gb/1000).toFixed(2)} TB` : `${gb.toFixed(1)} GB`;
    list.root.querySelector(".loaded-size").textContent = ready.length ?
      `${ready.length.toLocaleString()} ready in loaded results · ${formatted}` : "";
    updateSelection(list);
  }

  // Reset only on an explicit filter/sort change. Refresh the loaded range in
  // place for polling, scan completion and changes to stream membership.
  async function fetchPage(list, {append=false, force=false} = {}) {
    if (list.timer || (append && !list.hasMore)) return;
    if (list.inflight) {
      if (!append) {
        list.refreshPending = true;
        list.forcePending ||= force;
      }
      return;
    }
    const ctrl = new AbortController();
    list.inflight = ctrl;
    const page = append ? list.page + 1 : 1;
    const size = append ? pageSize : Math.max(1,list.page) * pageSize;
    if (!list.items.length || append) list.state.textContent = "Loading…";
    list.root.setAttribute("aria-busy","true");
    try {
      const response = await fetch(mediaUrl(list,page,size,force), {cache:"no-store", signal:ctrl.signal});
      if (!response.ok) throw Error();
      const data = await response.json();
      if (list.inflight !== ctrl) return;
      const rows = new Map((append ? list.items : []).map(item => [item.path,item]));
      for (const item of data.items) rows.set(item.path,item);
      list.items = [...rows.values()];
      list.page = append ? page : Math.max(1,Math.ceil(list.items.length / pageSize));
      list.total = data.total_count;
      list.hasMore = data.has_more;
      if (!append) {
        for (const path of list.selected) if (!rows.has(path)) list.selected.delete(path);
      }
      setScanning(list, !!data.scanning);
      list.state.textContent = list.items.length ? "" :
        data.scanning ? "Scanning library…" : list.search.value || list.status.value !== "all" ? "No matches" : "No media found";
      renderList(list);
      list.observer.unobserve(list.sentinel);
      list.observer.observe(list.sentinel);
    } catch (error) {
      if (list.inflight !== ctrl || error.name === "AbortError") return;
      list.state.innerHTML = 'Could not load media. <button class="btn">Retry</button>';
      list.state.querySelector("button").onclick = () => fetchPage(list,{append,force});
    } finally {
      if (list.inflight === ctrl) {
        list.inflight = null;
        list.root.removeAttribute("aria-busy");
        if (list.refreshPending) {
          const force = list.forcePending;
          list.refreshPending = list.forcePending = false;
          fetchPage(list,{force});
        }
      }
    }
  }

  function resetQuery(list, debounce=false) {
    list.queryVersion = (list.queryVersion || 0) + 1;
    clearTimeout(list.timer);
    list.timer = null;
    list.inflight?.abort();
    Object.assign(list,{inflight:null, refreshPending:false, forcePending:false, page:0, total:0, items:[], hasMore:false});
    clearSelection(list);
    renderList(list);
    list.state.textContent = "Loading…";
    list.root.querySelector(".media-stats").textContent = "";
    const [col,dir] = list.sort.value.split(":");
    list.root.querySelectorAll("[data-sort]").forEach(b => {
      const current = b.dataset.sort === col;
      b.querySelector("svg")?.remove();
      if (current) {
        b.insertAdjacentHTML("beforeend",icon(dir === "asc" ? "up" : "down"));
        b.parentElement.setAttribute("aria-sort",dir === "asc" ? "ascending" : "descending");
      } else b.parentElement.removeAttribute("aria-sort");
    });
    const count = Number(list.status.value !== "all") + Number(list.sort.value !== "mtime:desc");
    list.root.querySelector(".filter-toggle span").textContent = count || "";
    list.root.querySelector(".reset-filters").hidden = !count && !list.search.value;
    if (debounce) list.timer = setTimeout(() => { list.timer = null; fetchPage(list); },250);
    else fetchPage(list);
  }

  function _wireSentinel(list) {
    list.sentinel = list.root.querySelector(".paging-sentinel");
    list.observer = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting) && !list.root.hidden && !list.inflight) fetchPage(list,{append:true});
    },{rootMargin:"400px"});
    list.observer.observe(list.sentinel);
  }

  function initLibrary(list) {
    const {root,type} = list;
    const key = `transcodarr_${type}_view`;
    let saved;
    try { saved = localStorage.getItem(key); } catch {}
    setLayout(list,saved || (innerWidth < 768 ? "tile" : "table"));
    _wireSentinel(list);
    list.search.oninput = () => resetQuery(list,true);
    list.status.onchange = list.sort.onchange = () => resetQuery(list);
    list.refresh.onclick = () => fetchPage(list,{force:true});
    root.querySelector(".filter-toggle").onclick = e => {
      const expanded = root.classList.toggle("filters-open");
      e.currentTarget.setAttribute("aria-expanded",String(expanded));
      if (expanded) list.status.focus();
    };
    root.querySelector(".reset-filters").onclick = () => {
      list.search.value = "";
      list.status.value = "all";
      list.sort.value = "mtime:desc";
      list.search.focus();
      resetQuery(list);
    };
    root.querySelectorAll("[data-sort]").forEach(b => b.onclick = () => {
      const field = b.dataset.sort;
      list.sort.value = field + (list.sort.value === field + ":asc" ? ":desc" : ":asc");
      resetQuery(list);
    });
    root.querySelectorAll(".view-toggle").forEach(b => b.onclick = () => {
      setLayout(list,b.dataset.view);
      try { localStorage.setItem(key,list.mode); } catch {}
    });
    root.querySelector(".select-all").onchange = e => {
      if (!e.target.checked) { clearSelection(list); updateSelection(list); }
      else selectPaths(list,list.items.map(item => item.path),true);
    };
    root.querySelector(".select-matching").onclick = () => {
      clearSelection(list);
      list.all = true;
      updateSelection(list);
    };
    root.querySelector(".clear-selection").onclick = () => {
      clearSelection(list);
      updateSelection(list);
    };
    root.querySelector(".enrich-all").onclick = handleEnrichAll;
    root.addEventListener("error", e => { if (e.target.matches(".poster img")) e.target.remove(); },true);
    root.addEventListener("click", e => {
      const row = e.target.closest("[data-row-key]");
      if (row && e.target.matches(".row-select")) {
        const idx = list.items.indexOf(row.mediaItem);
        const prev = list.items.findIndex(item => item.path === list.anchor);
        const range = e.shiftKey && prev >= 0 ? list.items.slice(Math.min(idx,prev),Math.max(idx,prev)+1) : [row.mediaItem];
        list.anchor = row.mediaItem.path;
        selectPaths(list,range.map(item => item.path),e.target.checked);
      }
      const button = e.target.closest("button[data-action]");
      if (!button) return;
      const action = button.dataset.action;
      if (!row) { handleBulk(list,action,button); return; }
      const handlers = {details:showMediaModal, enrich:handleEnrichClick, transcode:handleTranscodeClick,
        stop:handleStopClick, ignore:handleIgnoreClick, subs:showSubtitleSearchModal, "delete-subs":handleDeleteSubsClick};
      handlers[action](row.mediaItem,type,button);
    });
    resetQuery(list);
  }


  function showToast(result) {
    $(".subs-toast")?.remove();
    const toast = document.createElement("div");
    const busy = result.searching || result.deleting || result._searching;
    let message = result.error || result._custom || result._custom_searching;
    let state = result.error ? "error" : busy ? "searching" : "success";
    if (!message) {
      if (result.searching) message = "Searching for subtitles…";
      else if (result.deleting) message = "Deleting subtitles…";
      else if (result.deleted !== undefined && result.count) message = `Deleted ${result.count} subtitle(s)`;
      else if (result.saved?.length) message = `Saved ${result.saved.length} subtitle(s)`;
      else {
        state = "warning";
        message = result.found ? `Found ${result.found} subtitles but none matched` : "No subtitles found";
      }
    }
    toast.className = "subs-toast " + state;
    toast.setAttribute("role",result.error ? "alert" : "status");
    toast.innerHTML = icon(busy ? "refresh" : state === "success" ? "check" : "warning");
    toast.append(maskCredentials(message));
    ($("dialog:modal:not(.sidebar)") || document.body).append(toast);
    if (!busy) setTimeout(() => toast.remove(), 4500);
  }

  async function writeMedia(path, payload, method="POST") {
    const response = await fetch(API + path, {
      method, headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload)
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error || "Media request failed");
    return result;
  }

  async function handleBulk(list, action, opener) {
    const {type,all,excluded} = list;
    const target = {media_type:type, filter:{q:list.search.value.trim(),status:list.status.value}};
    const label = {transcode:"Transcode", ignore:"Ignore", delete:"Delete", enrich:"Get metadata"}[action];
    const byFilter = all && !excluded.size && action !== "enrich";
    const selection = new Set(all ? excluded : list.selected);
    const version = list.queryVersion;
    list.busy = true;
    updateSelection(list);
    try {
      let items = list.items;
      // Only the unmodified all-matching selection can use a by-filter write.
      // Resolve exclusions and metadata against the full query before confirming.
      if (all && !byFilter) {
        const response = await fetch(mediaUrl(list,1,0,false),{cache:"no-store"});
        if (!response.ok) throw Error("Could not load matching items.");
        items = (await response.json()).items;
        if (version !== list.queryVersion) return;
      }
      const rows = items.filter(i => selection.has(i.path) !== all && eligibleFor(action,i));
      if (!byFilter && !rows.length) throw Error("No eligible items selected.");
      const count = byFilter ? list.total : rows.length;
      const scope = byFilter ? `All ${count} matches in ${type === "movie" ? "Movies" : "TV Shows"}. ` : `${count} eligible ${count === 1 ? "item" : "items"} selected. `;
      const description = {
        transcode:"Queue pending and ready items on one manual worker. Ignored files are skipped.",
        delete:"Delete ready output files and their companions, including subtitles and posters. Source files are kept.",
        ignore:"Skip pending items during automatic processing.",
        enrich:"Refresh metadata and posters for the selected files. Ignored files are skipped."
      }[action];
      if (!await confirmAction(label,scope + description,label,action === "delete",
          action === "delete" && !byFilter ? rows : [])) return;

      let failures = 0;
      let affected = 0;
      if (byFilter) {
        const paths = {transcode:"/transcode/batch-by-filter", ignore:"/media/ignore-by-filter", delete:"/media/output-by-filter"};
        const result = await writeMedia(paths[action], target);
        affected = result.affected ?? result.batch_size;
        failures = result.errors?.length || 0;
      } else if (action === "transcode") {
        const items = rows.map(({path,title,year,show,season,episode}) =>
          ({file_path:path,media_type:type,title,year,show,season,episode}));
        affected = (await writeMedia("/transcode/batch",{items})).batch_size;
      } else if (action === "delete") {
        const result = await writeMedia("/media/output",{paths:rows.map(i => i.path)},"DELETE");
        affected = result.count;
        failures = result.errors?.length || 0;
      } else {
        for (const item of rows) {
          showToast({_searching:true,_custom_searching:`${label} · ${affected+failures} of ${rows.length}`});
          try {
            if (action === "ignore") await writeMedia("/media/ignore",{file_path:item.path,action:"add"});
            else await writeMedia("/media/enrich",{path:item.path,force:true});
            affected++;
          } catch { failures++; }
        }
      }
      showToast(failures ? {error:`${affected} succeeded, ${failures} failed`} : {_custom:`${label} · ${affected} ${affected === 1 ? "item" : "items"}`});
      if (version === list.queryVersion) clearSelection(list);
      fetchPage(list,{force:action === "delete"});
      updateWorkerStatus();
    } catch (e) { showToast({error:e.message}); }
    finally {
      list.busy = false;
      updateSelection(list);
      if (document.activeElement === document.body && !list.root.hidden) {
        const target = opener.offsetWidth && !opener.disabled ? opener : list.root.querySelector(".select-all");
        target.focus({preventScroll:true});
      }
    }
  }

  async function handleEnrichAll() {
    if (!await confirmAction("Enrich both libraries?",
      "Refresh metadata for every movie and TV output, including files outside the current filters. Existing NFO files will be rewritten.","Enrich all")) return;
    const buttons = $$(".enrich-all");
    buttons.forEach(b => b.disabled = true);
    try {
      await writeMedia("/media/enrich-all",{force:true});
      while (true) {
        await new Promise(resolve => setTimeout(resolve,2000));
        const response = await fetch(API + "/media/enrich-status",{cache:"no-store"});
        if (!response.ok) throw Error("Could not read metadata progress.");
        const status = await response.json();
        if (!status.running) {
          showToast({_custom:`Metadata refreshed · ${status.nfo_written} NFOs, ${status.posters_downloaded} posters`});
          lists.forEach(list => fetchPage(list));
          break;
        }
        buttons.forEach(b => b.textContent = `${status.processed}/${status.total}`);
      }
    } catch (e) { showToast({error:e.message}); }
    finally {
      buttons.forEach(b => { b.disabled = false; b.innerHTML = icon("metadata") + "Enrich all"; });
    }
  }


  async function handleEnrichClick(item, type, btn) {
    const origText = btn.innerHTML;
    if (btn) { btn.textContent = "..."; btn.disabled = true; }

    try {
      const r = await fetch(`${API}/media/enrich`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({ path: item.path, force: true })
      });
      const result = await r.json();
      if (r.ok) {
        const parts = [];
        if (result.nfo_written) parts.push("NFO");
        if (result.poster_downloaded) parts.push("Poster");
        const msg = parts.length > 0 ? parts.join(" + ") + " saved" : "No new metadata found";
        showToast({ _custom: msg });
      } else {
        showToast({ error: result.error || "Enrichment failed" });
      }
    } catch (e) {
      showToast({ error: e.message });
    } finally {
      if (btn) { btn.innerHTML = origText; btn.disabled = false; }
    }
  }

  async function handleTranscodeClick(item, type) {
    if ((workerStatus.manual_workers || 0) <= 0) {
      showToast({error:workerStatus.manual_workers == null ? "Worker status unavailable." : "Enable manual workers in General settings to transcode files."});
      return;
    }
    if (!workerStatus.can_accept) {
      showToast({error:"All manual workers are busy. Please wait."});
      return;
    }

    const data = {
      file_path: item.path,
      media_type: type,
    };

    if (type === "movie") {
      data.title = item.title;
      data.year = item.year;
    } else {
      data.show = item.show;
      data.season = item.season;
      data.episode = item.episode;
      data.title = item.title;
    }

    try {
      const r = await fetch(`${API}/transcode/manual`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify(data)
      });
      const result = await r.json();

      if (r.ok) {
        // Refresh tables to show processing status
        fetchPage(lists.find(list => list.type === type));
        updateWorkerStatus();
      } else {
        showToast({error:`Failed to queue: ${result.error || "Unknown error"}`});
      }
    } catch (e) {
      showToast({error:`Failed to queue: ${e.message}`});
    }
  }

  async function handleStopClick(item, type) {
    const title = type === "tv" ? [item.show,episodeLabel(item)].filter(Boolean).join(" ") : item.title;
    if (!await confirmAction("Stop job?",
      `Stop processing ${title || item.path}? If this job belongs to a batch, the rest of that batch will also stop.`,
      "Stop job",true)) return;
    try {
      const r = await fetch(`${API}/transcode/stop`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({ file_path: item.source_path || item.path })
      });
      const result = await r.json();
      if (r.ok) {
        fetchPage(lists.find(list => list.type === type));
        updateWorkerStatus();
      } else {
        showToast({error:`Failed to stop: ${result.error || "Unknown error"}`});
      }
    } catch (e) {
      showToast({error:`Failed to stop: ${e.message}`});
    }
  }

  async function handleIgnoreClick(item, type) {
    try {
      const r = await fetch(`${API}/media/ignore`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({
          file_path: item.path,
          action: "toggle"
        })
      });
      const result = await r.json();

      if (r.ok) {
        // Refresh tables to show updated ignore status
        fetchPage(lists.find(list => list.type === type));
      } else {
        showToast({error:`Failed to toggle ignore: ${result.error || "Unknown error"}`});
      }
    } catch (e) {
      showToast({error:`Failed to toggle ignore: ${e.message}`});
    }
  }

  // ----- Manual Subtitle Search -----
  function showSubtitleSearchModal(item, type) {
    // Pre-fill values based on item type
    let defaultQuery = "";
    let defaultSeason = "";
    let defaultEpisodes = "";

    if (type === "movie") {
      defaultQuery = item.title || "";
      if (item.year) defaultQuery += ` ${item.year}`;
    } else {
      defaultQuery = item.show || "";
      defaultSeason = item.season != null ? String(item.season) : "";
      if (item.episodes && item.episodes.length > 0) {
        defaultEpisodes = item.episodes.join(", ");
      } else if (item.episode != null) {
        defaultEpisodes = String(item.episode);
      }
    }

    const modal = document.createElement("dialog");
    modal.className = "modal-overlay";
    modal.innerHTML = `
      <div class="modal-content subs-search-modal">
        <h3>Manual Subtitle Search</h3>
        <p class="modal-hint">Override search parameters for: <strong>${escapeHtml((type === "movie" ? item.title : item.show) || "Unknown")}</strong></p>
        <div class="modal-field">
          <label for="subs-query">Search Query</label>
          <input type="text" id="subs-query" value="${escapeHtml(defaultQuery)}" placeholder="Movie or show title" autocomplete="off">
        </div>
        <div class="modal-field-row">
          <div class="modal-field">
            <label for="subs-season">Season <span class="field-optional">(optional)</span></label>
            <input type="number" id="subs-season" value="${escapeHtml(defaultSeason)}" placeholder="e.g. 4" min="1" autocomplete="off">
          </div>
          <div class="modal-field">
            <label for="subs-episodes">Episodes <span class="field-optional">(optional)</span></label>
            <input type="text" id="subs-episodes" value="${escapeHtml(defaultEpisodes)}" placeholder="e.g. 28, 29, 30" autocomplete="off">
          </div>
        </div>
        <div class="modal-field">
          <label>Max Results</label>
          <div class="toggle-group" id="subs-max-results" role="group" aria-label="Max results">
            <button type="button" class="toggle-btn" data-value="1">1</button>
            <button type="button" class="toggle-btn active" data-value="3">3</button>
            <button type="button" class="toggle-btn" data-value="5">5</button>
            <button type="button" class="toggle-btn" data-value="8">8</button>
          </div>
        </div>
        <div class="modal-actions">
          <button class="btn btn-ghost modal-cancel">Cancel</button>
          <button class="btn btn-primary modal-confirm">Search</button>
        </div>
      </div>
    `;

    showDialog(modal);

    const queryInput = modal.querySelector("#subs-query");
    const seasonInput = modal.querySelector("#subs-season");
    const episodesInput = modal.querySelector("#subs-episodes");
    const confirmBtn = modal.querySelector(".modal-confirm");
    const toggleGroup = modal.querySelector("#subs-max-results");
    let maxResults = 3;

    // Toggle group handlers
    toggleGroup.querySelectorAll(".toggle-btn").forEach(btn => {
      btn.setAttribute("aria-pressed",String(btn.classList.contains("active")));
      btn.addEventListener("click", () => {
        toggleGroup.querySelectorAll(".toggle-btn").forEach(b => {
          b.classList.toggle("active", b === btn);
          b.setAttribute("aria-pressed",String(b === btn));
        });
        maxResults = parseInt(btn.dataset.value, 10);
      });
    });

    modal.querySelector(".modal-cancel").addEventListener("click", () => modal.close());

    confirmBtn.addEventListener("click", () => {
      const query = queryInput.value.trim();
      if (!query) {
        showToast({error:"Search query is required"});
        return;
      }

      // Close modal immediately
      modal.close();

      // Show searching toast and run search
      showToast({ searching: true });
      submitSubtitleSearch(item, query, seasonInput.value, episodesInput.value, maxResults);
    });

    queryInput.focus();
    queryInput.select();
  }

  function submitSubtitleSearch(item, query, seasonStr, episodesStr, maxResults) {
    const data = {
      file_path: item.path,
      search_query: query,
      max_downloads: maxResults || 3
    };

    // Parse season (optional)
    const season = parseInt(seasonStr, 10);
    if (!isNaN(season) && season > 0) {
      data.season = season;
    }

    // Parse episodes (optional, comma-separated)
    if (episodesStr && episodesStr.trim()) {
      const episodes = episodesStr.split(/[,\s]+/)
        .map(s => parseInt(s.trim(), 10))
        .filter(n => !isNaN(n) && n > 0);
      if (episodes.length > 0) {
        data.episodes = episodes;
      }
    }

    fetch(`${API}/subtitles/search`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify(data)
    })
      .then(r => r.json().then(result => ({ ok: r.ok, result })))
      .then(({ ok, result }) => {
        if (!ok) {
          showToast({ error: result.error || "Unknown error" });
        } else {
          showToast(result);
        }
      })
      .catch(e => {
        showToast({ error: e.message });
      });
  }

  async function handleDeleteSubsClick(item, type) {
    if (!await confirmAction("Delete subtitles?", "Delete all subtitle files for this media?", "Delete", true)) return;

    showToast({ deleting: true });

    try {
      const r = await fetch(`${API}/subtitles`, {
        method: "DELETE",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({ file_path: item.path })
      });
      const result = await r.json();

      if (!r.ok) {
        showToast({ error: result.error || "Failed to delete" });
      } else {
        showToast(result);
      }
    } catch (e) {
      showToast({ error: e.message });
    }
  }

  function showMediaModal(item, type) {
    const modal = $("#media-modal");
    const posterImg = $("#modal-poster-img");
    posterImg.onerror = () => posterImg.style.display = "none";

    // Set poster
    if (item.poster) {
      posterImg.src = item.poster;
      posterImg.style.display = "block";
    } else {
      posterImg.style.display = "none";
    }

    // Set title
    if (type === "movie") {
      $("#modal-title").textContent = item.title || "Unknown";
      $("#modal-subtitle").textContent = item.year ? `(${item.year})` : "";
    } else {
      const ep = episodeLabel(item);
      // Strip any leading episode codes from title (e.g., "E11 - Title" or "S03E10 - Title")
      let cleanTitle = (item.title || "").replace(/^[sS]?\d{0,2}[eE]\d{1,3}(?:[eE-]\d{1,3})*\s*[-–—]?\s*/g, "").trim();
      $("#modal-title").textContent = item.show || "Unknown";
      $("#modal-subtitle").textContent = [ep,cleanTitle].filter(Boolean).join(" · ");
    }

    // Reset and hide description section initially
    const descGroup = $("#modal-description-group");
    descGroup.style.display = "none";
    $("#modal-description").textContent = "";
    $("#modal-genres").textContent = "";
    $("#modal-rating").textContent = "";

    // Fetch metadata (description, genres, rating) asynchronously
    fetchMediaMetadata(item, type);

    // File info
    $("#modal-path").textContent = item.path || "-";
    $("#modal-path").title = item.path || "";
    $("#modal-size").textContent = item.size_gb != null ? `${item.size_gb.toFixed(2)} GB` : "-";
    $("#modal-container").textContent = item.container ? item.container.toUpperCase() : "-";
    $("#modal-mtime").textContent = item.mtime_fmt || "-";

    // Video info
    $("#modal-vcodec").textContent = item.vcodec || "-";
    $("#modal-resolution").textContent = fmtRes(item.resolution);
    $("#modal-fps").textContent = item.frame_rate ? `${item.frame_rate} fps` : "-";
    $("#modal-vbitrate").textContent = item.video_bitrate_fmt || item.total_bitrate_fmt || "-";

    // Audio info
    $("#modal-acodec").textContent = item.acodec || "-";
    $("#modal-channels").textContent = item.audio_channels_fmt || (item.audio_channels ? `${item.audio_channels} channels` : "-");
    $("#modal-abitrate").textContent = item.audio_bitrate_fmt || "-";

    // Transcode info (only show if we have data)
    const transcodeGroup = $("#modal-transcode-group");
    if (item.processed_at || item.processing_duration) {
      transcodeGroup.style.display = "block";
      $("#modal-processed").textContent = item.processed_at_fmt || "-";
      $("#modal-duration").textContent = item.processing_duration_fmt || "-";
      $("#modal-source-size").textContent = item.source_size_gb != null ? `${item.source_size_gb.toFixed(2)} GB` : "-";
      $("#modal-compression").textContent = item.compression_ratio ? `${item.compression_ratio}x` : "-";
    } else {
      transcodeGroup.style.display = "none";
    }

    modal.querySelector(".modal-close").onclick = () => modal.close();
    showDialog(modal);
  }

  async function fetchMediaMetadata(item, type) {
    try {
      let url;
      if (type === "movie") {
        // Try to fetch by title and year
        const params = new URLSearchParams();
        if (item.title) params.append("title", item.title);
        if (item.year) params.append("year", item.year);
        url = `${API}/media/metadata/movie?${params}`;
      } else {
        // TV - fetch series metadata by show name
        const params = new URLSearchParams();
        if (item.show) params.append("title", item.show);
        url = `${API}/media/metadata/series?${params}`;
      }

      const resp = await fetch(url);
      if (!resp.ok) return;

      const metadata = await resp.json();
      if ($("#modal-path").textContent === item.path && metadata && metadata.description) {
        const descGroup = $("#modal-description-group");
        $("#modal-description").textContent = metadata.description;
        descGroup.style.display = "block";

        // Show genres if available
        if (metadata.genres) {
          $("#modal-genres").textContent = metadata.genres;
        }

        // Show rating if available
        if (metadata.rating) {
          $("#modal-rating").textContent = `Rating: ${metadata.rating}`;
        }
      }
    } catch (e) {
      console.debug("Failed to fetch metadata:", e);
    }
  }

  // ----- Settings -----
  let settingsSchema = {};
  let settingsOriginal = {};
  let settingsModified = {};
  let currentSection = null;
  let encodingPresets = [];
  let activePresetId = null;

  async function loadSettings() {
    const container = $("#settings-container");
    const navContainer = $("#settings-subnav");
    container.innerHTML = `<div style="padding:40px;text-align:center;color:var(--muted)">Loading...</div>`;
    navContainer.innerHTML = "";

    try {
      const r = await fetch(`${API}/settings`, {headers:{Accept:"application/json"}});
      const data = await r.json();

      if (!r.ok || data.error) {
        throw new Error(data.error || `HTTP ${r.status}`);
      }

      settingsSchema = data.schema;
      settingsOriginal = {...data.values};
      settingsModified = {...data.values};
      encodingPresets = data.encoding_presets || [];
      activePresetId = data.active_preset_id || null;

      renderSettingsNav();
      // Show first section by default
      const firstSection = Object.keys(settingsSchema)[0];
      if (firstSection) showSettingsSection(settingsSchema[currentSection] ? currentSection : firstSection);
    } catch (e) {
      container.innerHTML = `<div style="padding:40px;text-align:center;color:var(--danger)">Failed to load: ${escapeHtml(e.message)}</div>`;
      $("#save-settings").disabled = true;
    }
  }

  function renderSettingsNav() {
    const navContainer = $("#settings-subnav");
    navContainer.innerHTML = "";
    $("#settings-picker").replaceChildren();

    for (const [sectionKey, section] of Object.entries(settingsSchema)) {
      const btn = document.createElement("button");
      btn.className = "nav-subitem";
      btn.dataset.section = sectionKey;
      btn.textContent = section.label;
      btn.onclick = () => showSettingsSection(sectionKey);
      navContainer.appendChild(btn);
      $("#settings-picker").add(new Option(section.label,sectionKey));
    }
  }
  $("#settings-picker").onchange = e => {
    showSettingsSection(e.target.value);
    window.scrollTo(0,0);
  };

  function showSettingsSection(sectionKey) {
    const section = settingsSchema[sectionKey];
    if (!section) return;
    currentSection = sectionKey;
    $("#settings-picker").value = sectionKey;
    $$(".nav-subitem").forEach(btn => {
      if (btn.dataset.section === sectionKey) btn.setAttribute("aria-current","page");
      else btn.removeAttribute("aria-current");
    });
    $("#settings-section-title").textContent = section.label;
    // Detached sections cannot overwrite a more recent selection on slow networks.
    const container = document.createElement("div");
    container.className = "settings-content";
    container.id = "settings-container";
    $("#settings-container").replaceWith(container);
    updateSettingsUI();

    // Special handling for integrations section
    if (section.type === "integrations") {
      renderIntegrationsSection(container, section);
      return;
    }

    // Special handling for general grouped section
    if (section.type === "general_grouped") {
      renderGeneralSection(container, section);
      return;
    }

    // Special handling for subtitle providers section
    if (section.type === "subtitle_providers") {
      renderSubtitleProvidersSection(container, section);
      return;
    }

    // Special handling for hardware transcoding — detection + read-only env
    if (section.type === "hardware") {
      renderHardwareSection(container, section);
      return;
    }

    // Special handling for encoding section — presets + two-column layout
    if (sectionKey === "encoding") {
      renderEncodingSection(container, section);
      return;
    }

    renderGenericFields(container, section);
  }

  function renderGenericFields(container, section) {
    const fieldsDiv = document.createElement("div");
    fieldsDiv.className = "settings-fields";

    for (const [fieldKey, field] of Object.entries(section.fields)) {
      if (fieldApplies(field)) renderSettingField(fieldsDiv, fieldKey, field);
    }

    container.appendChild(fieldsDiv);
  }

  // ----- General Grouped Section -----
  function renderGeneralSection(container, section) {
    const groups = section.groups || {};
    const grid = document.createElement("div");
    grid.className = "general-grid";
    const groupKeys = Object.keys(groups);

    for (const groupKey of groupKeys) {
      const groupDef = groups[groupKey];
      const fieldset = document.createElement("fieldset");
      fieldset.className = "general-fieldset";
      // Database spans full width below the top row
      if (groupKey === "database") fieldset.classList.add("general-grid-full");

      const legend = document.createElement("legend");
      legend.className = "general-group-title";
      legend.textContent = groupDef.label;
      fieldset.appendChild(legend);

      if (groupDef.hint) {
        const hint = document.createElement("p");
        hint.className = "general-group-hint";
        hint.textContent = groupDef.hint;
        fieldset.appendChild(hint);
      }

      const fieldsDiv = document.createElement("div");
      fieldsDiv.className = "settings-fields";
      for (const [fieldKey, field] of Object.entries(section.fields)) {
        if (field.group === groupKey && fieldApplies(field)) {
          renderSettingField(fieldsDiv, fieldKey, field);
        }
      }
      fieldset.appendChild(fieldsDiv);
      grid.appendChild(fieldset);
    }
    container.appendChild(grid);
  }

  // ----- Integrations Section -----
  const INTEGRATION_ICONS = {
    radarr:icon("movies"), sonarr:icon("tv"), jellyfin:icon("play"),
    tvdb:icon("table"), tmdb:icon("tiles"), omdb:icon("metadata")
  };

  function getIntegrationStatus(cardKey, card, connData) {
    if (card.has_webhook && connData && connData[cardKey]) {
      const conn = connData[cardKey];
      if (conn.error) return {cls:"conn-error",text:"Connection error"};
      if (conn.connected) return {cls: "conn-connected", text: "Connected"};
      if (conn.configured) return {cls: "conn-disconnected", text: "Not Connected"};
    }
    // Check if fields have values
    const hasValues = card.fields.some(fk => settingsModified[fk] && settingsModified[fk] !== "");
    if (hasValues) return {cls: "conn-configured", text: "Configured"};
    return {cls: "conn-not-configured", text: "Not Configured"};
  }

  let _integrationsConnData = null;

  async function renderIntegrationsSection(container, section) {
    container.innerHTML = `<div style="padding:40px;text-align:center;color:var(--text-muted)">Loading integrations...</div>`;

    try {
      const r = await fetch(`${API}/connections`, {headers:{Accept:"application/json"}, cache:"no-store"});
      _integrationsConnData = r.ok ? await r.json() : {};
    } catch (e) {
      _integrationsConnData = {};
    }

    container.innerHTML = "";
    const grid = document.createElement("div");
    grid.className = "integration-cards";

    for (const [cardKey, card] of Object.entries(section.cards)) {
      const status = getIntegrationStatus(cardKey, card, _integrationsConnData);
      const cardEl = document.createElement("button");
      cardEl.className = "integration-card";
      cardEl.dataset.card = cardKey;
      cardEl.innerHTML = `
        <div class="integration-card-icon">${INTEGRATION_ICONS[cardKey] || ""}</div>
        <div class="integration-card-name">${card.label}</div>
        <div class="integration-card-desc">${card.desc}</div>
        <span class="conn-badge ${status.cls}">${status.text}</span>
      `;
      cardEl.addEventListener("click", () => {
        showIntegrationModal(cardKey, card, section);
      });
      grid.appendChild(cardEl);
    }

    container.appendChild(grid);
  }

  function refreshIntegrationCards() {
    const section = settingsSchema.integrations;
    if (!section) return;
    const cards = document.querySelectorAll(".integration-card");
    cards.forEach(cardEl => {
      const cardKey = cardEl.dataset.card;
      const card = section.cards[cardKey];
      if (!card) return;
      const status = getIntegrationStatus(cardKey, card, _integrationsConnData);
      const badge = cardEl.querySelector(".conn-badge");
      if (badge) {
        badge.className = `conn-badge ${status.cls}`;
        badge.textContent = status.text;
      }
    });
  }

  function showIntegrationModal(cardKey, card, section) {
    const modal = document.createElement("dialog");
    modal.className = "modal-overlay";
    modal.innerHTML = `
      <div class="modal-content integration-modal">
        <div class="integration-modal-header">
          <div class="integration-modal-icon">${INTEGRATION_ICONS[cardKey] || ""}</div>
          <h3>${card.label}</h3>
        </div>
        <div class="integration-modal-fields"></div>
        ${card.has_webhook ? '<div class="integration-modal-webhook"></div>' : ''}
        ${["radarr","sonarr"].includes(cardKey) ? '<div class="integration-modal-extras"></div>' : ''}
        <div class="integration-modal-footer">
          <button class="btn btn-ghost modal-close-btn">Close</button>
        </div>
      </div>
    `;

    // Render settings fields
    const fieldsContainer = modal.querySelector(".integration-modal-fields");
    for (const fieldKey of card.fields) {
      const field = section.fields[fieldKey];
      if (field && fieldApplies(field)) renderSettingField(fieldsContainer, fieldKey, field);
    }

    // Render webhook controls if applicable
    if (card.has_webhook) {
      const webhookContainer = modal.querySelector(".integration-modal-webhook");
      const conn = _integrationsConnData ? _integrationsConnData[cardKey] : null;
      webhookContainer.innerHTML = `
        <h4 class="integration-webhook-title">Webhook</h4>
        <div class="connection-status">${renderConnectionStatus(conn)}</div>
        <div class="connection-actions">${renderConnectionActions(cardKey, conn)}</div>
      `;

      // The buttons change with the connection state. Keep the handler on the parent.
      webhookContainer.addEventListener("click", async event => {
        const button = event.target.closest("button[data-service]");
        if (!button) return;
        const disconnect = button.classList.contains("btn-disconnect");
        const test = button.classList.contains("btn-test");
        if (disconnect && !await confirmAction(`Disconnect ${card.label}?`,
            "The webhook will be removed.","Disconnect",true)) return;
        const label = button.textContent;
        button.disabled = true;
        button.textContent = test ? "Testing…" : disconnect ? "Disconnecting…" : "Connecting…";
        try {
          const response = await fetch(`${API}/connections/${cardKey}${test ? "/test" : ""}`,
            {method:disconnect ? "DELETE" : "POST"});
          if (!response.ok) throw Error((await response.json()).error || "Connection failed");
          if (test) {
            showToast({_custom:`${card.label} test successful`});
            return;
          }
          const result = await fetch(`${API}/connections`,{cache:"no-store"});
          if (!result.ok) throw Error("Could not refresh webhook status.");
          _integrationsConnData = await result.json();
          const connection = _integrationsConnData[cardKey];
          webhookContainer.querySelector(".connection-status").innerHTML = renderConnectionStatus(connection);
          const actions = webhookContainer.querySelector(".connection-actions");
          actions.innerHTML = renderConnectionActions(cardKey,connection);
          actions.querySelector("button")?.focus({preventScroll:true});
          refreshIntegrationCards();
        } catch (e) {
          showToast({error:e.message});
        } finally {
          button.disabled = false;
          button.textContent = label;
          if (modal.open && document.activeElement === document.body) button.focus({preventScroll:true});
        }
      });
    }

    // Extra file extensions (Radarr/Sonarr only)
    if (["radarr","sonarr"].includes(cardKey)) {
      const extrasContainer = modal.querySelector(".integration-modal-extras");
      const conn = _integrationsConnData ? _integrationsConnData[cardKey] : null;
      extrasContainer.innerHTML = `
        <h4 class="integration-webhook-title">Preserved File Extensions</h4>
        ${renderExtraExtensionsBlock(cardKey, conn || {configured: true})}
      `;
      const cardEl = extrasContainer.querySelector("[data-ext-service]");
      if (cardEl) loadExtraExtensions(cardKey, cardEl);
      extrasContainer.querySelectorAll(".btn-ext-apply").forEach(btn => {
        btn.addEventListener("click", () => applyExtraExtensions(btn.dataset.service));
      });
      extrasContainer.querySelectorAll(".btn-ext-recommended").forEach(btn => {
        btn.addEventListener("click", () => {
          const input = extrasContainer.querySelector(`#ext-input-${btn.dataset.service}`);
          if (input) input.value = input.dataset.recommended || ".srt,.nfo,.jpg";
        });
      });
    }

    modal.querySelector(".modal-close-btn").onclick = () => modal.close();
    showDialog(modal, () => { refreshIntegrationCards(); updateSettingsUI(); });
  }

  // A field may declare the values of another field it's relevant for, e.g. encoder
  // threads do nothing once the GPU is encoding, and VAAPI has no preset knob.
  // Hiding them keeps a hardware preset from showing software-only settings that
  // would silently do nothing.
  function fieldApplies(field) {
    if (!field || !field.show_if) return true;
    return Object.entries(field.show_if).every(([key, allowed]) => {
      const cur = (settingsModified[key] ?? settingsOriginal[key] ?? "");
      return Array.isArray(allowed) ? allowed.includes(cur) : allowed === cur;
    });
  }

  // Keys that other fields' visibility depends on — changing one re-renders the
  // section so the form reshapes immediately.
  function settingsDependencyKeys() {
    const keys = new Set();
    const scan = fields => Object.values(fields || {}).forEach(f => {
      if (f && f.show_if) Object.keys(f.show_if).forEach(k => keys.add(k));
    });
    for (const section of Object.values(settingsSchema || {})) {
      scan(section.fields);
      Object.values(section.groups || {}).forEach(g => scan(g.fields));
    }
    return keys;
  }

  function renderSettingField(parent, fieldKey, field) {
    const value = String(settingsModified[fieldKey] ?? "");
    const isModified = settingsModified[fieldKey] !== settingsOriginal[fieldKey];
    const isPassword = field.type === "password";
    const isSelect = field.type === "select";

    const fieldEl = document.createElement("div");
    fieldEl.className = `setting-field${isModified ? " modified" : ""}`;
    fieldEl.dataset.key = fieldKey;

    if (isSelect) {
      const optionsHtml = (field.options || []).map(opt =>
        `<option value="${escapeHtml(opt.value)}"${opt.value === value ? " selected" : ""}${opt.disabled && opt.value !== value ? " disabled" : ""}>${escapeHtml(opt.label)}</option>`
      ).join("");

      fieldEl.innerHTML = `
        <label for="set-${fieldKey}">${field.label}</label>
        <div class="input-wrap">
          <select id="set-${fieldKey}" data-key="${fieldKey}">${optionsHtml}</select>
        </div>
      `;
      parent.appendChild(fieldEl);

      const select = fieldEl.querySelector("select");
      select.addEventListener("change", (e) => {
        settingsModified[fieldKey] = e.target.value;
        // Reshape the form when this field gates others (e.g. Encode Backend).
        if (settingsDependencyKeys().has(fieldKey)) {
          showSettingsSection(currentSection);
          document.getElementById("set-" + fieldKey)?.focus({preventScroll:true});
          return;
        }
        updateSettingsUI();
      });
    } else {
      fieldEl.innerHTML = `
        <label for="set-${fieldKey}">${field.label}</label>
        <div class="input-wrap">
          <input type="${isPassword ? "password" : "text"}"
                 id="set-${fieldKey}"
                 data-key="${fieldKey}"
                 placeholder="${field.placeholder || ""}"
                 value="${escapeHtml(value)}"
                 autocomplete="off"
                 ${field.readonly ? "disabled" : ""}>
          ${isPassword ? `<button type="button" class="btn-reveal" data-for="set-${fieldKey}">Show</button>` : ""}
        </div>
      `;
      parent.appendChild(fieldEl);

      const input = fieldEl.querySelector("input");
      input.addEventListener("input", (e) => {
        settingsModified[fieldKey] = e.target.value;
        updateSettingsUI();
      });

      if (isPassword) {
        const revealBtn = fieldEl.querySelector(".btn-reveal");
        revealBtn.addEventListener("click", () => {
          const isHidden = input.type === "password";
          input.type = isHidden ? "text" : "password";
          revealBtn.textContent = isHidden ? "Hide" : "Show";
        });
      }
    }
  }

  // ----- Encoding Section with Presets -----

  function renderEncodingSection(container, section) {
    // 1. Preset strip
    const strip = document.createElement("div");
    strip.className = "preset-strip";
    strip.innerHTML = `
      <div class="preset-strip-header">
        <h3>Presets</h3>
        <div style="display:flex;gap:8px">
          <button type="button" class="btn btn-ghost" id="btn-restore-presets" style="font-size:12px">Restore Defaults</button>
          <button type="button" class="btn btn-ghost" id="btn-new-preset">${icon("add")}New preset</button>
        </div>
      </div>
      <div class="preset-cards" id="preset-cards"></div>
      <div class="new-preset-form" id="new-preset-form" style="display:none">
        <input type="text" class="new-preset-input" id="new-preset-name" placeholder="Preset name..." maxlength="40">
        <button type="button" class="btn btn-primary" id="btn-save-preset">Save</button>
        <button type="button" class="btn btn-ghost" id="btn-cancel-preset">Cancel</button>
      </div>
    `;
    container.appendChild(strip);

    renderPresetCards();

    // Wire preset form
    $("#btn-new-preset").addEventListener("click", () => {
      $("#new-preset-form").style.display = "flex";
      $("#new-preset-name").focus();
    });
    $("#btn-cancel-preset").addEventListener("click", () => {
      $("#new-preset-form").style.display = "none";
      $("#new-preset-name").value = "";
    });
    $("#btn-save-preset").addEventListener("click", () => createPreset());
    $("#new-preset-name").addEventListener("keydown", (e) => {
      if (e.key === "Enter") createPreset();
    });
    $("#btn-restore-presets").addEventListener("click", () => restoreDefaultPresets());

    // 2. Content area — Auto rules editor OR encoding fields
    const contentArea = document.createElement("div");
    contentArea.id = "encoding-content-area";
    container.appendChild(contentArea);

    const isAutoActive = _isAutoPresetActive();
    if (isAutoActive) {
      renderAutoRulesPanel(contentArea);
    } else {
      renderEncodingFields(contentArea, section);
    }
  }

  function _isAutoPresetActive() {
    const autoPreset = encodingPresets.find(p => p.auto_rules);
    return autoPreset && autoPreset.id === activePresetId;
  }

  function renderEncodingFields(container, section) {
    const groups = {video: [], audio: [], advanced: []};
    for (const [fieldKey, field] of Object.entries(section.fields)) {
      // Skip settings that don't apply to this preset's backend — a hardware
      // preset showing "Encoder Threads" implies a knob that does nothing.
      if (!fieldApplies(field)) continue;
      const group = field.group || "advanced";
      if (groups[group]) groups[group].push([fieldKey, field]);
    }

    const columns = document.createElement("div");
    columns.className = "encoding-columns";

    const videoGroup = document.createElement("div");
    videoGroup.className = "encoding-group";
    videoGroup.innerHTML = `<div class="encoding-group-title">Video</div>`;
    const videoFields = document.createElement("div");
    videoFields.className = "settings-fields";
    for (const [key, field] of groups.video) renderSettingField(videoFields, key, field);
    videoGroup.appendChild(videoFields);
    columns.appendChild(videoGroup);

    const audioGroup = document.createElement("div");
    audioGroup.className = "encoding-group";
    audioGroup.innerHTML = `<div class="encoding-group-title">Audio</div>`;
    const audioFields = document.createElement("div");
    audioFields.className = "settings-fields";
    for (const [key, field] of groups.audio) renderSettingField(audioFields, key, field);
    audioGroup.appendChild(audioFields);
    columns.appendChild(audioGroup);

    if (groups.advanced.length > 0) {
      const advGroup = document.createElement("div");
      advGroup.className = "encoding-group encoding-advanced";
      advGroup.innerHTML = `<div class="encoding-group-title">Advanced</div>`;
      const advFields = document.createElement("div");
      advFields.className = "settings-fields";
      for (const [key, field] of groups.advanced) renderSettingField(advFields, key, field);
      advGroup.appendChild(advFields);
      columns.appendChild(advGroup);
    }

    container.appendChild(columns);
  }

  function renderPresetCards() {
    const cardsDiv = $("#preset-cards");
    if (!cardsDiv) return;
    cardsDiv.innerHTML = "";

    // Sort: Auto first, then other defaults, then custom
    const sorted = [...encodingPresets].sort((a, b) => {
      if (a.auto_rules && !b.auto_rules) return -1;
      if (!a.auto_rules && b.auto_rules) return 1;
      if (a.is_default && !b.is_default) return -1;
      if (!a.is_default && b.is_default) return 1;
      return a.name.localeCompare(b.name);
    });

    for (const preset of sorted) {
      const isAuto = !!preset.auto_rules;
      const card = document.createElement("div");
      card.className = `preset-card${preset.id === activePresetId ? " active" : ""}${isAuto ? " preset-auto" : ""}`;
      card.dataset.presetId = preset.id;

      let badge = preset.is_default ? "Built-in" : "Custom";
      if (isAuto) badge = "Dynamic";

      let html = `
        <button class="preset-card-name" aria-pressed="${preset.id === activePresetId}">${escapeHtml(preset.name)}</button>
        <div class="preset-card-badge">${badge}</div>
      `;
      if (preset.id === activePresetId) {
        html += `<div class="preset-card-active">Active</div>`;
      }
      if (!preset.is_default) {
        html += `<button type="button" class="preset-card-delete" aria-label="Delete preset ${escapeHtml(preset.name)}" title="Delete preset">${icon("close")}</button>`;
      }
      card.innerHTML = html;

      card.addEventListener("click", (e) => {
        if (e.target.classList.contains("preset-card-delete")) return;
        activatePreset(preset);
      });

      const delBtn = card.querySelector(".preset-card-delete");
      if (delBtn) {
        delBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          deletePreset(preset.id, preset.name);
        });
      }

      cardsDiv.appendChild(card);
    }
  }

  function detectActivePreset() {
    // Update card active states from activePresetId (set by backend)
    $$(".preset-card").forEach(card => {
      const id = parseInt(card.dataset.presetId);
      const isActive = id === activePresetId;
      card.classList.toggle("active", isActive);
      const dot = card.querySelector(".preset-card-active");
      if (isActive && !dot) {
        const d = document.createElement("div");
        d.className = "preset-card-active";
        d.textContent = "Active";
        card.appendChild(d);
      } else if (!isActive && dot) {
        dot.remove();
      }
    });
  }

  async function activatePreset(preset) {
    try {
      const r = await fetch(`${API}/presets/activate`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({preset_id: preset.id}),
      });
      if (!r.ok) throw Error(`HTTP ${r.status}`);
      activePresetId = preset.id;

      // For non-Auto presets, update form fields
      if (!preset.auto_rules && preset.settings) {
        for (const [key, val] of Object.entries(preset.settings)) {
          settingsModified[key] = val;
          settingsOriginal[key] = val;
          const el = document.querySelector(`#set-${key}`);
          if (el) el.value = val;
        }
      }

      // Re-render encoding section to swap between rules editor and fields
      if (currentSection === "encoding") {
        showSettingsSection("encoding");
        $(".preset-card.active .preset-card-name")?.focus({preventScroll:true});
      }
    } catch (e) {
      showToast({error:"Failed to activate preset: " + e.message});
    }
  }

  async function createPreset() {
    const nameInput = $("#new-preset-name");
    const name = nameInput.value.trim();
    if (!name) return;

    // Collect current encoding values
    const encodingFields = settingsSchema.encoding ? Object.keys(settingsSchema.encoding.fields) : [];
    const settings = {};
    for (const key of encodingFields) {
      settings[key] = settingsModified[key] || "";
    }

    try {
      const r = await fetch(`${API}/encoding-presets`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({name, settings}),
      });
      const data = await r.json();
      if (!r.ok) {
        showToast({error:data.error || "Failed to create preset"});
        return;
      }
      encodingPresets.push(data.preset);
      renderPresetCards();
      detectActivePreset();
      $("#new-preset-form").style.display = "none";
      nameInput.value = "";
    } catch (e) {
      showToast({error:"Failed to create preset: " + e.message});
    }
  }

  async function deletePreset(id, name) {
    if (!await confirmAction("Delete preset?",name,"Delete",true)) return;
    try {
      const r = await fetch(`${API}/encoding-presets/${id}`, {method: "DELETE"});
      if (r.ok) {
        encodingPresets = encodingPresets.filter(p => p.id !== id);
        renderPresetCards();
        detectActivePreset();
      }
    } catch (e) {
      showToast({error:"Failed to delete preset: " + e.message});
    }
  }

  async function restoreDefaultPresets() {
    try {
      const r = await fetch(`${API}/encoding-presets/restore`, {method: "POST"});
      const data = await r.json();
      if (r.ok) {
        // Refresh full preset list
        const pr = await fetch(`${API}/encoding-presets`);
        const pd = await pr.json();
        encodingPresets = pd.presets || [];
        renderPresetCards();
        detectActivePreset();
      }
    } catch (e) {
      showToast({error:"Failed to restore presets: " + e.message});
    }
  }

  // ----- Auto Rules Editor -----
  async function renderAutoRulesPanel(container) {
    container.innerHTML = `<div style="padding:20px;text-align:center;color:var(--muted)">Loading rules...</div>`;

    let rulesData;
    try {
      const r = await fetch(`${API}/auto-rules`, {headers:{Accept:"application/json"}, cache:"no-store"});
      rulesData = r.ok ? await r.json() : {rules:[], fallback_preset_id: null, target_presets:[]};
    } catch(e) {
      rulesData = {rules:[], fallback_preset_id: null, target_presets:[]};
    }

    let rules = rulesData.rules || [];
    let fallbackId = rulesData.fallback_preset_id;
    const targetPresets = rulesData.target_presets || [];

    const RESOLUTION_OPTIONS = [
      {value: "", label: "Any"},
      {value: "sd_below", label: "SD and below (\u2264480p)"},
      {value: "720p_below", label: "720p and below"},
      {value: "1080p_below", label: "1080p and below"},
      {value: "above_1080p", label: "Above 1080p"},
      {value: "4k_above", label: "4K+ (\u22652160p)"},
    ];

    const CODEC_OPTIONS = [
      {value: "h264", label: "H.264"},
      {value: "hevc", label: "H.265 (HEVC)"},
      {value: "mpeg2video", label: "MPEG-2"},
      {value: "mpeg4", label: "MPEG-4"},
      {value: "wmv3", label: "WMV3"},
      {value: "vc1", label: "VC-1"},
      {value: "vp9", label: "VP9"},
      {value: "av1", label: "AV1"},
    ];

    function presetSelect(selected, idx, field) {
      let html = `<select class="rule-select" aria-label="${idx < 0 ? "Fallback preset" : "Use preset"}" data-idx="${idx}" data-field="${field}">`;
      for (const p of targetPresets) {
        html += `<option value="${p.id}"${p.id === selected ? " selected" : ""}>${escapeHtml(p.name)}</option>`;
      }
      html += `</select>`;
      return html;
    }

    function codecCheckboxes(selected, idx) {
      const sel = new Set(selected || []);
      return CODEC_OPTIONS.map(c =>
        `<label class="codec-label"><input type="checkbox" class="rule-codec" data-idx="${idx}" value="${c.value}"${sel.has(c.value) ? " checked" : ""}> ${c.label}</label>`
      ).join("");
    }

    function renderRules() {
      let html = `
        <div class="auto-rules-header">
          <h4>Auto Rules</h4>
          <p class="auto-rules-desc">Rules are evaluated top-to-bottom. The first matching rule determines which preset to use. All conditions within a rule must match (AND logic).</p>
        </div>
      `;

      if (rules.length === 0) {
        html += `<div class="auto-rules-empty">No rules configured. All files will use the fallback preset.</div>`;
      }

      rules.forEach((rule, i) => {
        const c = rule.conditions || {};
        html += `
          <div class="auto-rule-card" data-idx="${i}">
            <div class="auto-rule-header">
              <span class="auto-rule-number">${i + 1}</span>
              <input type="text" aria-label="Rule name" class="auto-rule-name" data-idx="${i}" value="${escapeHtml(rule.name || "")}" placeholder="Rule name...">
              <div class="auto-rule-actions">
                ${i > 0 ? `<button class="btn-rule-move" data-idx="${i}" data-dir="up" aria-label="Move up" title="Move up">${icon("up")}</button>` : ""}
                ${i < rules.length - 1 ? `<button class="btn-rule-move" data-idx="${i}" data-dir="down" aria-label="Move down" title="Move down">${icon("down")}</button>` : ""}
                <button class="btn-rule-delete" data-idx="${i}" aria-label="Delete rule" title="Delete rule">${icon("trash")}</button>
              </div>
            </div>
            <div class="auto-rule-body">
              <div class="auto-rule-conditions">
                <div class="auto-rule-condition">
                  <label>Resolution</label>
                  <select class="rule-select" aria-label="Resolution" data-idx="${i}" data-field="resolution">
                    ${RESOLUTION_OPTIONS.map(o => `<option value="${o.value}"${(c.resolution || "") === o.value ? " selected" : ""}>${o.label}</option>`).join("")}
                  </select>
                </div>
                <div class="auto-rule-condition">
                  <label>Media Type</label>
                  <select class="rule-select" aria-label="Media type" data-idx="${i}" data-field="media_type">
                    <option value=""${!c.media_type ? " selected" : ""}>Any</option>
                    <option value="movie"${c.media_type === "movie" ? " selected" : ""}>Movie</option>
                    <option value="tv"${c.media_type === "tv" ? " selected" : ""}>TV</option>
                  </select>
                </div>
                <div class="auto-rule-condition auto-rule-codecs">
                  <label>Video Codec</label>
                  <div class="codec-checkboxes">${codecCheckboxes(c.video_codec, i)}</div>
                </div>
              </div>
              <div class="auto-rule-target">
                <label>Use Preset</label>
                ${presetSelect(rule.target_preset_id, i, "target_preset_id")}
              </div>
            </div>
          </div>
        `;
      });

      html += `
        <div class="auto-rules-fallback">
          <label>Fallback Preset</label>
          <span class="auto-rules-fallback-hint">(used when no rule matches)</span>
          ${presetSelect(fallbackId, -1, "fallback")}
        </div>
        <div class="auto-rules-actions">
          <button class="btn btn-ghost" id="btn-add-rule">${icon("add")}Add rule</button>
          <button class="btn btn-primary" id="btn-save-rules">Save Rules</button>
          <span class="auto-rules-status" id="auto-rules-status"></span>
        </div>
      `;

      container.innerHTML = html;

      // Wire name inputs
      container.querySelectorAll(".auto-rule-name").forEach(el => {
        el.addEventListener("input", () => {
          rules[parseInt(el.dataset.idx)].name = el.value;
        });
      });

      // Wire condition selects
      container.querySelectorAll(".rule-select").forEach(el => {
        el.addEventListener("change", () => {
          const idx = parseInt(el.dataset.idx);
          const field = el.dataset.field;
          if (field === "fallback") {
            fallbackId = parseInt(el.value);
          } else if (field === "target_preset_id") {
            rules[idx].target_preset_id = parseInt(el.value);
          } else if (field === "media_type") {
            if (!rules[idx].conditions) rules[idx].conditions = {};
            rules[idx].conditions.media_type = el.value || null;
          } else if (field === "resolution") {
            if (!rules[idx].conditions) rules[idx].conditions = {};
            rules[idx].conditions.resolution = el.value || null;
          }
        });
      });

      // Wire codec checkboxes
      container.querySelectorAll(".rule-codec").forEach(el => {
        el.addEventListener("change", () => {
          const idx = parseInt(el.dataset.idx);
          if (!rules[idx].conditions) rules[idx].conditions = {};
          const checked = [];
          container.querySelectorAll(`.rule-codec[data-idx="${idx}"]:checked`).forEach(c => checked.push(c.value));
          rules[idx].conditions.video_codec = checked.length > 0 ? checked : null;
        });
      });

      // Wire move buttons
      container.querySelectorAll(".btn-rule-move").forEach(btn => {
        btn.addEventListener("click", () => {
          const idx = parseInt(btn.dataset.idx);
          const dir = btn.dataset.dir;
          const newIdx = dir === "up" ? idx - 1 : idx + 1;
          if (newIdx < 0 || newIdx >= rules.length) return;
          [rules[idx], rules[newIdx]] = [rules[newIdx], rules[idx]];
          renderRules();
        });
      });

      // Wire delete buttons
      container.querySelectorAll(".btn-rule-delete").forEach(btn => {
        btn.addEventListener("click", () => {
          rules.splice(parseInt(btn.dataset.idx), 1);
          renderRules();
        });
      });

      // Add rule
      const addBtn = container.querySelector("#btn-add-rule");
      if (addBtn) {
        addBtn.addEventListener("click", () => {
          rules.push({
            name: "",
            conditions: {resolution: null, video_codec: null, media_type: null},
            target_preset_id: targetPresets.length > 0 ? targetPresets[0].id : null,
          });
          renderRules();
        });
      }

      // Save rules
      const saveBtn = container.querySelector("#btn-save-rules");
      if (saveBtn) {
        saveBtn.addEventListener("click", async () => {
          const statusEl = container.querySelector("#auto-rules-status");
          statusEl.textContent = "Saving...";
          statusEl.className = "auto-rules-status";
          try {
            const r = await fetch(`${API}/auto-rules`, {
              method: "POST",
              headers: {"Content-Type": "application/json"},
              body: JSON.stringify({rules, fallback_preset_id: fallbackId}),
            });
            const result = await r.json();
            if (r.ok) {
              statusEl.textContent = "Saved!";
              statusEl.className = "auto-rules-status success";
            } else {
              statusEl.textContent = result.error || "Save failed";
              statusEl.className = "auto-rules-status error";
            }
          } catch(e) {
            statusEl.textContent = "Network error";
            statusEl.className = "auto-rules-status error";
          }
          setTimeout(() => {
            const s = container.querySelector("#auto-rules-status");
            if (s) s.textContent = "";
          }, 3000);
        });
      }
    }

    renderRules();
  }

  // ----- Connections Section -----
  function renderConnectionStatus(conn) {
    if (!conn) return `<span class="conn-badge conn-unknown">Unknown</span>`;
    if (!conn.configured) {
      return `<span class="conn-badge conn-not-configured">Not Configured</span><p class="conn-hint">Configure URL and API key in settings first</p>`;
    }
    if (conn.error) {
      return `<span class="conn-badge conn-error">Error</span><p class="conn-hint">${escapeHtml(maskCredentials(conn.error))}</p>`;
    }
    if (conn.connected) {
      return `<span class="conn-badge conn-connected">Connected</span><p class="conn-hint">Webhook registered</p>`;
    }
    return `<span class="conn-badge conn-disconnected">Not Connected</span><p class="conn-hint">Webhook not registered</p>`;
  }

  function renderConnectionActions(service, conn) {
    if (!conn || !conn.configured) {
      return `<button class="btn" disabled>Connect</button>`;
    }
    if (conn.connected) {
      return `
        <button class="btn btn-ghost btn-test" data-service="${service}">Test</button>
        <button class="btn btn-danger btn-disconnect" data-service="${service}">Disconnect</button>
      `;
    }
    return `<button class="btn btn-primary btn-connect" data-service="${service}">Connect</button>`;
  }

  function renderExtraExtensionsBlock(service, conn) {
    if (!conn || !conn.configured) return "";
    return `
      <div class="connection-extras" data-ext-service="${service}">
        <label class="connection-extras-label" for="ext-input-${service}">File extensions</label>
        <div class="connection-extras-row">
          <input type="text" class="connection-extras-input" id="ext-input-${service}"
                 placeholder="loading..." disabled>
          <button class="btn btn-ghost btn-ext-recommended" data-service="${service}"
                  title="Fill with recommended value" disabled>Recommended</button>
          <button class="btn btn-primary btn-ext-apply" data-service="${service}"
                  title="Push to ${service}" disabled>Apply</button>
        </div>
        <p class="conn-hint" id="ext-hint-${service}">
          During a disk scan, ${service} keeps files with these extensions and deletes other extras.
        </p>
      </div>
    `;
  }

  async function loadExtraExtensions(service, card) {
    const input = card.querySelector(`#ext-input-${service}`);
    const applyBtn = card.querySelector(`.btn-ext-apply[data-service="${service}"]`);
    const recBtn = card.querySelector(`.btn-ext-recommended[data-service="${service}"]`);
    try {
      const r = await fetch(`${API}/connections/${service}/extra-extensions`);
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || "Load failed");
      input.value = data.extraFileExtensions || "";
      input.dataset.recommended = data.recommended || ".srt,.nfo,.jpg";
      input.placeholder = data.recommended || ".srt,.nfo,.jpg";
      input.disabled = false;
      applyBtn.disabled = false;
      recBtn.disabled = false;
    } catch (e) {
      input.placeholder = "Unavailable";
      card.querySelector(".conn-hint").textContent = maskCredentials(e.message);
    }
  }

  async function applyExtraExtensions(service) {
    const input = document.querySelector(`#ext-input-${service}`);
    const btn = document.querySelector(`.btn-ext-apply[data-service="${service}"]`);
    const hint = document.querySelector(`#ext-hint-${service}`);
    if (!input || !btn) return;
    const value = input.value.trim();
    btn.disabled = true;
    const oldText = btn.textContent;
    btn.textContent = "Applying...";
    try {
      const r = await fetch(`${API}/connections/${service}/extra-extensions`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({extraFileExtensions: value}),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      input.value = data.extraFileExtensions || value;
      if (hint) hint.textContent = `Applied: ${data.extraFileExtensions}`;
    } catch (e) {
      showToast({error:`Failed to apply: ${e.message}`});
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  // ----- Subtitle Providers Section -----
  async function renderSubtitleProvidersSection(container, section) {
    container.innerHTML = `<div style="padding:20px;text-align:center;color:var(--muted)">Loading providers...</div>`;

    try {
      const r = await fetch(`${API}/subtitle-providers`, {headers:{Accept:"application/json"}, cache:"no-store"});
      if (!r.ok) throw Error(`HTTP ${r.status}`);
      const data = await r.json();

      let providersHtml = "";
      for (const [providerId, provider] of Object.entries(data.providers)) {
        // All providers get a toggle; auth providers also get account management
        const toggleHtml = renderProviderToggle(providerId, provider);
        const accountsHtml = provider.requires_auth && provider.supports_multiple_accounts
          ? renderProviderAccounts(providerId, provider)
          : "";

        providersHtml += `
          <div class="provider-card" data-provider="${providerId}">
            <div class="provider-header">
              <h3>${escapeHtml(provider.name)}</h3>
              <span class="provider-status ${provider.enabled ? 'enabled' : 'disabled'}">
                ${provider.enabled ? 'Enabled' : 'Disabled'}
              </span>
            </div>
            <div class="provider-content">
              ${toggleHtml}
              ${accountsHtml}
            </div>
          </div>
        `;
      }

      container.innerHTML = `
        <div class="subtitle-providers-section">
          <div class="providers-grid">
            ${providersHtml}
          </div>
          <div class="settings-fields subtitle-settings-fields"></div>
          <div class="providers-info">
            <p>Add multiple accounts for OpenSubtitles.com to rotate through when download limits are reached.</p>
            <p>Enable Podnapisi as a fallback provider (no account required).</p>
          </div>
        </div>
      `;

      const fields = container.querySelector(".subtitle-settings-fields");
      for (const [key, field] of Object.entries(section.fields || {})) {
        if (fieldApplies(field)) renderSettingField(fields,key,field);
      }

      // Add event listeners for provider actions
      container.querySelectorAll(".btn-add-account").forEach(btn => {
        btn.addEventListener("click", () => showAddAccountModal(btn.dataset.provider));
      });
      container.querySelectorAll(".btn-remove-account").forEach(btn => {
        btn.addEventListener("click", () => removeProviderAccount(btn.dataset.provider, btn.dataset.username));
      });
      container.querySelectorAll(".provider-toggle").forEach(toggle => {
        toggle.addEventListener("change", (e) => toggleProvider(e.target.dataset.provider, e.target.checked));
      });

    } catch (e) {
      container.innerHTML = `<div style="padding:20px;color:var(--danger)">Failed to load providers: ${escapeHtml(e.message)}</div>`;
    }
  }

  function renderProviderAccounts(providerId, provider) {
    let accountsListHtml = "";
    if (provider.accounts && provider.accounts.length > 0) {
      for (const acc of provider.accounts) {
        accountsListHtml += `
          <div class="account-item">
            <span class="account-user">${escapeHtml(acc.user)}</span>
            <span class="account-status">${acc.has_pass ? 'Password saved' : 'No password'}</span>
            <button class="btn btn-sm btn-danger btn-remove-account" data-provider="${providerId}" data-username="${escapeHtml(acc.user)}" aria-label="Remove account" title="Remove account">${icon("trash")}</button>
          </div>
        `;
      }
    } else {
      accountsListHtml = `<div class="no-accounts">No accounts configured</div>`;
    }

    return `
      <div class="provider-accounts">
        <div class="accounts-list">
          ${accountsListHtml}
        </div>
        <button class="btn btn-sm btn-add-account" data-provider="${providerId}">${icon("add")}Add account</button>
      </div>
    `;
  }

  function renderProviderToggle(providerId, provider) {
    return `
      <div class="provider-toggle-wrap">
        <label class="toggle-label">
          <input type="checkbox" class="provider-toggle" role="switch" aria-label="Enable ${escapeHtml(provider.name)}" data-provider="${providerId}" ${provider.enabled ? 'checked' : ''}>
          <span class="toggle-text">${provider.enabled ? 'Enabled' : 'Disabled'}</span>
        </label>
      </div>
    `;
  }

  function showAddAccountModal(providerId) {
    // Create modal
    const modal = document.createElement("dialog");
    modal.className = "modal-overlay";
    modal.innerHTML = `
      <div class="modal-content add-account-modal">
        <h3>Add Account</h3>
        <div class="modal-field">
          <label for="new-account-user">Username</label>
          <input type="text" id="new-account-user" placeholder="username" autocomplete="off">
        </div>
        <div class="modal-field">
          <label for="new-account-pass">Password</label>
          <input type="password" id="new-account-pass" placeholder="password" autocomplete="off">
        </div>
        <div class="modal-actions">
          <button class="btn btn-ghost modal-cancel">Cancel</button>
          <button class="btn btn-primary modal-confirm">Add</button>
        </div>
      </div>
    `;

    showDialog(modal);

    const userInput = modal.querySelector("#new-account-user");
    const passInput = modal.querySelector("#new-account-pass");

    modal.querySelector(".modal-cancel").addEventListener("click", () => modal.close());
    modal.querySelector(".modal-confirm").addEventListener("click", async () => {
      const user = userInput.value.trim();
      const pass = passInput.value.trim();

      if (!user || !pass) {
        showToast({error:"Username and password are required"});
        return;
      }

      try {
        const r = await fetch(`${API}/subtitle-providers/${providerId}/accounts`, {
          method: "POST",
          headers: {"Content-Type": "application/json"},
          body: JSON.stringify({user, pass})
        });
        const data = await r.json();

        if (r.ok) {
          modal.close();
          // Refresh the section
          if (currentSection === "subtitles") showSettingsSection("subtitles");
        } else {
          showToast({error:data.error || "Failed to add account"});
        }
      } catch (e) {
        showToast({error:"Failed to add account: " + e.message});
      }
    });

    userInput.focus();
  }

  async function removeProviderAccount(providerId, username) {
    if (!await confirmAction("Remove account?",username,"Remove",true)) return;

    try {
      const r = await fetch(`${API}/subtitle-providers/${providerId}/accounts/${encodeURIComponent(username)}`, {
        method: "DELETE"
      });
      const data = await r.json();

      if (r.ok) {
        // Refresh the section
        if (currentSection === "subtitles") showSettingsSection("subtitles");
      } else {
        showToast({error:data.error || "Failed to remove account"});
      }
    } catch (e) {
      showToast({error:"Failed to remove account: " + e.message});
    }
  }

  async function toggleProvider(providerId, enabled) {
    try {
      const r = await fetch(`${API}/subtitle-providers/${providerId}/toggle`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({enabled})
      });
      const data = await r.json();

      if (r.ok) {
        // Refresh the section
        if (currentSection === "subtitles") showSettingsSection("subtitles");
      } else {
        showToast({error:data.error || "Failed to toggle provider"});
      }
    } catch (e) {
      showToast({error:"Failed to toggle provider: " + e.message});
    }
  }

  function fmtRes(res) {
    if (!res) return "-";
    const map = {"3840x2160":"4K","2560x1440":"1440p","1920x1080":"1080p","1280x720":"720p","720x480":"480p","640x480":"480p"};
    if (map[res]) return map[res];
    const m = res.match(/\d+x(\d+)/);
    return m ? m[1] + "p" : res;
  }

  function escapeHtml(val) {
    if (val === null || val === undefined) return "";
    const str = String(val);
    return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  let savingSettings = false;

  function modifiedKeys() {
    return Object.keys(settingsModified).filter(key => settingsModified[key] !== settingsOriginal[key]);
  }

  function updateSettingsUI() {
    // Update modified indicators for visible fields
    $$(".setting-field[data-key]").forEach(fieldEl => {
      const key = fieldEl.dataset.key;
      const isModified = settingsModified[key] !== settingsOriginal[key];
      fieldEl.classList.toggle("modified", isModified);
    });

    const modifiedCount = modifiedKeys().length;
    const status = $("#settings-status");
    status.className = "settings-status";
    status.textContent = modifiedCount ? `${modifiedCount} unsaved` : "";
    const save = $("#save-settings");
    save.disabled = savingSettings || !modifiedCount;
    save.hidden = !modifiedCount && (currentSection === "hardware" ||
      (currentSection === "encoding" && _isAutoPresetActive()));

    // Update active preset indicator
    if (currentSection === "encoding") detectActivePreset();
  }

  async function saveSettings() {
    const btn = $("#save-settings");
    const status = $("#settings-status");

    // Send only the edits shown in the form, preserving later edits during the request.
    const changes = Object.fromEntries(modifiedKeys().map(key => [key,settingsModified[key]]));
    savingSettings = true;
    btn.disabled = true;
    btn.textContent = "Saving…";
    let failed = false;
    try {
      const r = await fetch(`${API}/settings`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify(changes)
      });
      const data = await r.json();
      if (!r.ok || !Array.isArray(data.updated)) throw Error();
      for (const key of data.updated) settingsOriginal[key] = changes[key];
      failed = data.status === "partial" || data.updated.length !== Object.keys(changes).length;
      updateStatus();
      updateWorkerStatus();
    } catch {
      failed = true;
    } finally {
      savingSettings = false;
      btn.textContent = "Save";
      updateSettingsUI();
      if (failed) {
        status.className = "settings-status error";
        status.textContent = "Could not save all changes";
      } else if (!modifiedKeys().length) {
        status.textContent = "Saved";
        status.className = "settings-status success";
        setTimeout(() => {
          if (status.classList.contains("success")) status.textContent = "";
        },3000);
      }
    }
  }

  $("#save-settings").addEventListener("click", saveSettings);

  // ----- System Stats -----
  let statsData = null;
  let storageHistory = null;
  let statsViewActive = false;

  async function updateSystemStats() {
    if (!statsViewActive) return;
    try {
      const r = await fetch(`${API}/system/stats`, {cache:"no-store"});
      if (!r.ok) throw Error();
      _applyStats(await r.json());
    } catch {
      if (!statsData) $$(".stat-live").forEach(el => el.textContent = "Unavailable");
    }
  }

  // ----- Settings → Hardware: detection + read-only passthrough env -----
  function _hwBackendRow(b) {
    const ok = b.available;
    // An unavailable backend's reason is the actionable part — surface it.
    const detail = ok ? [b.device, b.driver].filter(Boolean).join(" · ")
                      : (b.reason || "unavailable");
    const codecs = ok && (b.codecs || []).length
      ? b.codecs.map(c => `<span class="hw-codec">${escapeHtml(c)}</span>`).join("") : "";
    const decode = ok && (b.decode_codecs || []).length
      ? `<div class="hw-detail">decode: ${b.decode_codecs.map(escapeHtml).join(", ")}</div>` : "";
    const sessions = ok && b.max_sessions ? `max ${b.max_sessions} concurrent` : "";
    return `
      <div class="hw-row${ok ? " hw-on" : " hw-off"}">
        <div class="hw-status">${icon(ok ? "check" : "ignore")}</div>
        <div class="hw-main">
          <div class="hw-name">${escapeHtml(b.label || b.id)}</div>
          <div class="hw-detail">${escapeHtml(detail)}</div>${decode}
        </div>
        <div class="hw-codecs">${codecs}</div>
        <div class="hw-sessions">${escapeHtml(sessions)}</div>
      </div>`;
  }

  function _hwEnvRows(env) {
    const rows = [
      ["GPU_DEVICE", "GPU device"],
      ["RENDER_GID", "Render group GID"],
      ["VIDEO_GID", "Video group GID"],
      ["NVIDIA_VISIBLE_DEVICES", "NVIDIA devices"],
    ];
    return rows.map(([k, label]) => {
      const v = (env || {})[k] || "";
      return `<div class="setting-field">
        <label>${label} <span class="hw-envkey">${k}</span></label>
        <div class="input-wrap">
          <input type="text" value="${escapeHtml(v)}" placeholder="(not set)" disabled>
        </div></div>`;
    }).join("");
  }

  async function renderHardwareSection(container) {
    container.innerHTML = `<div class="hw-note">Detecting hardware…</div>`;
    let caps;
    try {
      const r = await fetch(`${API}/system/capabilities`, {cache: "no-store"});
      caps = await r.json();
    } catch {
      container.innerHTML = `<div class="hw-note">Could not load hardware info.</div>`;
      return;
    }

    const active = !!caps.hardware_available;
    const backends = (caps.backends || []).map(_hwBackendRow).join("");
    const envRows = _hwEnvRows(caps.env);

    if (!active) {
      // No GPU reached the container — grey everything and point at setup.
      container.innerHTML = `
        <div class="hw-disabled">
          <div class="hw-empty-head">No GPU detected — encoding on CPU</div>
          <p>Hardware transcoding isn't configured. Start the container with a GPU overlay
             on top of the base compose file:</p>
          <pre>docker compose -f docker-compose.yml -f docker-compose.gpu.yml up -d</pre>
          <p><b>Intel / AMD:</b> set <code>RENDER_GID</code> in <code>.env</code>
             (<code>getent group render | cut -d: -f3</code>).<br>
             <b>NVIDIA:</b> install the NVIDIA Container Toolkit and use
             <code>-f docker-compose.gpu-nvidia.yml</code>.</p>
        </div>
        <div class="hw-subhead">Detected backends</div>
        <div class="hw-body">${backends}</div>
        <div class="hw-subhead">Passthrough configuration <span class="hw-ro">(read-only · empty)</span></div>
        <div class="hw-env greyed">${envRows}</div>`;
      return;
    }

    container.innerHTML = `
      <div class="hw-active-banner">Hardware available on <b>${escapeHtml(caps.node_id)}</b></div>
      <div class="hw-subhead">Detected backends</div>
      <div class="hw-body">${backends}</div>
      <div class="hw-subhead">Passthrough configuration <span class="hw-ro">(read-only · set via compose / .env)</span></div>
      <div class="hw-env">${envRows}</div>
      <div class="hw-enable">
        <b>To use it:</b> select a hardware encoding preset (e.g. <b>4K Downscale (QSV)</b>),
        or point an Auto rule at one.
        <button class="btn btn-sm" id="hw-goto-encoding">Open encoding presets ${icon("right")}</button>
      </div>`;
    const goto = container.querySelector("#hw-goto-encoding");
    if (goto) goto.addEventListener("click", () => {
      showSettingsSection("encoding");
      window.scrollTo(0,0);
      $("#btn-new-preset")?.focus({preventScroll:true});
    });
  }

  async function loadStorageHistory() {
    if (!statsViewActive) return;
    try {
      const r = await fetch(`${API}/system/stats/storage`, {cache:"no-store"});
      if (!r.ok) return;
      const d = await r.json();
      storageHistory = d.history || [];
      renderStorageChart();
    } catch {}
  }

  function renderStatGauges() {
    if (!statsData) return;
    const c = statsData.current;
    const cpuEl = $("#cpu-live");
    const ramEl = $("#ram-live");
    const diskEl = $("#disk-live");
    if (cpuEl) cpuEl.textContent = `${Math.round(c.cpu_percent)}%`;
    if (ramEl) ramEl.textContent = `${Math.round(c.ram_percent)}%`;
    if (diskEl && c.disk) {
      const used = (c.disk.used / 1e12).toFixed(2);
      const total = (c.disk.total / 1e12).toFixed(2);
      // Use GB if < 1 TB
      if (c.disk.total < 1e12) {
        const usedG = (c.disk.used / 1e9).toFixed(1);
        const totalG = (c.disk.total / 1e9).toFixed(1);
        diskEl.textContent = `${usedG} / ${totalG} GB`;
      } else {
        diskEl.textContent = `${used} / ${total} TB`;
      }
    }
  }

  function renderDiskMiniChart() {
    if (!statsData || !statsData.current.disk) return;
    const d = statsData.current.disk;
    const pct = d.percent;
    const container = $("#disk-chart");
    if (!container) return;
    // Simple usage bar for disk
    container.innerHTML = `
      <div style="display:flex;flex-direction:column;justify-content:center;height:100%;gap:8px">
        <div style="font-size:13px;color:var(--muted)">${Math.round(pct)}% used</div>
        <div style="background:var(--border);border-radius:6px;height:24px;overflow:hidden">
          <div style="height:100%;width:${pct}%;background:${pct > 90 ? 'var(--danger)' : 'var(--ok)'};border-radius:6px;transition:width 0.5s"></div>
        </div>
        <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--muted)">
          <span>Free: ${_fmtBytes(d.free)}</span>
          <span>Total: ${_fmtBytes(d.total)}</span>
        </div>
      </div>`;
  }

  function _fmtBytes(b) {
    if (b >= 1e12) return (b / 1e12).toFixed(2) + " TB";
    if (b >= 1e9) return (b / 1e9).toFixed(1) + " GB";
    if (b >= 1e6) return (b / 1e6).toFixed(0) + " MB";
    return b + " B";
  }

  function renderLineChart(containerId, timestamps, values, opts) {
    const container = $(`#${containerId}`);
    if (!container || !timestamps || timestamps.length < 2) {
      if (container && (!timestamps || timestamps.length < 2)) {
        container.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--muted);font-size:13px">Collecting data...</div>`;
      }
      return;
    }

    const W = container.clientWidth || 600, H = container.clientHeight || 160, PAD_L = 36, PAD_R = 20, PAD_T = 10, PAD_B = 24;
    const plotW = W - PAD_L - PAD_R;
    const plotH = H - PAD_T - PAD_B;
    const maxY = opts.maxY || Math.max(...values, 1);

    const tMin = timestamps[0], tMax = timestamps[timestamps.length - 1];
    const tRange = tMax - tMin || 1;

    function x(i) { return PAD_L + ((timestamps[i] - tMin) / tRange) * plotW; }
    function y(v) { return PAD_T + plotH - (v / maxY) * plotH; }

    // Grid lines
    let gridLines = "";
    for (let pct of [25, 50, 75, 100]) {
      const gy = y(pct * maxY / 100);
      gridLines += `<line x1="${PAD_L}" y1="${gy}" x2="${W - PAD_R}" y2="${gy}" class="chart-grid"/>`;
      gridLines += `<text x="${PAD_L - 4}" y="${gy + 3}" text-anchor="end" class="chart-label">${pct}${opts.suffix || ""}</text>`;
    }

    // Data polyline
    const points = values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
    // Area polygon
    const areaPoints = `${x(0).toFixed(1)},${y(0).toFixed(1)} ${points} ${x(values.length - 1).toFixed(1)},${(PAD_T + plotH).toFixed(1)} ${x(0).toFixed(1)},${(PAD_T + plotH).toFixed(1)}`;

    // Time labels (show ~4-6 labels)
    let timeLabels = "";
    const labelCount = Math.min(W < 360 ? 3 : 6, timestamps.length);
    const step = Math.max(1, Math.ceil(timestamps.length / labelCount));
    for (let i = 0; i < timestamps.length; i += step) {
      const d = new Date(timestamps[i] * 1000);
      const lbl = `${d.getHours().toString().padStart(2, "0")}:${d.getMinutes().toString().padStart(2, "0")}`;
      timeLabels += `<text x="${x(i).toFixed(1)}" y="${H - 2}" text-anchor="middle" class="chart-label">${lbl}</text>`;
    }

    container.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="width:100%;height:100%">
        ${gridLines}
        <polygon points="${areaPoints}" fill="${opts.color}" class="chart-area"/>
        <polyline points="${points}" stroke="${opts.color}" class="chart-line"/>
        ${timeLabels}
      </svg>`;

    // Tooltip on hover
    const svg = container.querySelector("svg");
    let tooltip = container.querySelector(".chart-tooltip");
    if (!tooltip) {
      tooltip = document.createElement("div");
      tooltip.className = "chart-tooltip";
      tooltip.style.display = "none";
      container.appendChild(tooltip);
    }

    svg.addEventListener("mousemove", (e) => {
      const rect = svg.getBoundingClientRect();
      const mx = (e.clientX - rect.left) / rect.width * W;
      // Find nearest point
      let closest = 0, minDist = Infinity;
      for (let i = 0; i < timestamps.length; i++) {
        const dist = Math.abs(x(i) - mx);
        if (dist < minDist) { minDist = dist; closest = i; }
      }
      const d = new Date(timestamps[closest] * 1000);
      const timeStr = `${d.getHours().toString().padStart(2, "0")}:${d.getMinutes().toString().padStart(2, "0")}:${d.getSeconds().toString().padStart(2, "0")}`;
      tooltip.textContent = `${opts.label}: ${values[closest].toFixed(1)}${opts.suffix || ""} at ${timeStr}`;
      tooltip.style.display = "block";
      // Position tooltip near cursor
      const pxX = (e.clientX - rect.left);
      const pxY = (e.clientY - rect.top);
      tooltip.style.left = `${Math.min(pxX + 10, rect.width - 160)}px`;
      tooltip.style.top = `${Math.max(pxY - 30, 0)}px`;
    });

    svg.addEventListener("mouseleave", () => { tooltip.style.display = "none"; });
  }

  function renderStorageChart() {
    const container = $("#storage-chart");
    if (!container || !storageHistory || storageHistory.length < 2) {
      if (container && (!storageHistory || storageHistory.length < 2)) {
        container.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--muted);font-size:13px">No storage history yet</div>`;
      }
      return;
    }

    // Filter by range
    const rangeEl = $("#storage-range");
    const range = rangeEl ? rangeEl.value : "30d";
    let data = storageHistory;
    if (range !== "all") {
      const days = parseInt(range) || 30;
      const cutoff = Date.now() / 1000 - days * 86400;
      data = storageHistory.filter(r => r.recorded_at >= cutoff);
    }
    if (data.length < 2) {
      container.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--muted);font-size:13px">Not enough data for this range</div>`;
      return;
    }

    renderStorageChartTo("storage-chart", data, container.clientWidth, container.clientHeight);
  }

  // ----- Chart Modal -----
  let _chartModalOpen = null; // null or { type, range }

  function showChartModal(type) {
    // Remove existing modal if any
    const existing = $(".modal-overlay.chart-modal-overlay");
    if (existing) existing.remove();

    const isCpuRam = (type === "cpu" || type === "ram");
    const title = type === "cpu" ? "CPU Usage" : type === "ram" ? "Memory Usage" : "Storage Over Time";
    const ranges = isCpuRam
      ? [{ label: "1h", sec: 3600 }, { label: "2h", sec: 7200 }, { label: "6h", sec: 21600 }, { label: "12h", sec: 43200 }, { label: "24h", sec: 86400 }]
      : [{ label: "7d", sec: 604800 }, { label: "30d", sec: 2592000 }, { label: "90d", sec: 7776000 }, { label: "All", sec: 0 }];
    const defaultSec = isCpuRam ? 21600 : (parseInt($("#storage-range").value,10) || 0) * 86400;

    const overlay = document.createElement("dialog");
    overlay.className = "modal-overlay chart-modal-overlay";
    overlay.innerHTML = `
      <div class="chart-modal">
        <div class="chart-modal-header">
          <h3>${title}</h3>
          <button class="icon-button modal-close chart-modal-close" aria-label="Close chart">${icon("close")}</button>
        </div>
        <div class="chart-modal-body">
          <div class="toggle-group chart-range-group" role="group" aria-label="Time range">
            ${ranges.map(r => `<button class="toggle-btn${r.sec === defaultSec ? ' active' : ''}" aria-pressed="${r.sec === defaultSec}" data-sec="${r.sec}">${r.label}</button>`).join("")}
          </div>
          <div class="chart-modal-chart" id="chart-modal-canvas"></div>
        </div>
      </div>`;
    showDialog(overlay, () => { _chartModalOpen = null; });

    _chartModalOpen = { type, range: defaultSec };

    // Render initial chart
    renderModalChart(type, defaultSec);

    // Range button clicks
    overlay.querySelectorAll(".chart-range-group .toggle-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        overlay.querySelectorAll(".chart-range-group .toggle-btn").forEach(b => {
          b.classList.toggle("active",b === btn);
          b.setAttribute("aria-pressed",String(b === btn));
        });
        const sec = parseInt(btn.dataset.sec, 10);
        _chartModalOpen = { type, range: sec };
        renderModalChart(type, sec);
      });
    });

    overlay.querySelector(".chart-modal-close").onclick = () => overlay.close();
  }

  function renderModalChart(type, rangeSec) {
    const container = $("#chart-modal-canvas");
    if (!container) return;

    if (type === "cpu" || type === "ram") {
      if (!statsData || !statsData.history) {
        container.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--muted);font-size:13px">Collecting data...</div>`;
        return;
      }
      const allTs = statsData.history.timestamps;
      const allVals = type === "cpu" ? statsData.history.cpu : statsData.history.ram;
      const color = type === "cpu" ? "var(--accent)" : "var(--accent-2)";
      const label = type === "cpu" ? "CPU" : "RAM";

      // Filter by range
      let ts, vals;
      if (rangeSec > 0) {
        const cutoff = Date.now() / 1000 - rangeSec;
        const startIdx = allTs.findIndex(t => t >= cutoff);
        if (startIdx < 0 || startIdx >= allTs.length - 1) {
          ts = allTs; vals = allVals; // show all if range exceeds data
        } else {
          ts = allTs.slice(startIdx); vals = allVals.slice(startIdx);
        }
      } else {
        ts = allTs; vals = allVals;
      }

      renderLineChart("chart-modal-canvas", ts, vals, {
        color, maxY: 100, suffix: "%", label, W: 900, H: 380
      });
    } else {
      // Storage
      if (!storageHistory || storageHistory.length < 2) {
        container.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--muted);font-size:13px">No storage history yet</div>`;
        return;
      }
      let data = storageHistory;
      if (rangeSec > 0) {
        const cutoff = Date.now() / 1000 - rangeSec;
        data = storageHistory.filter(r => r.recorded_at >= cutoff);
      }
      if (data.length < 2) {
        container.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--muted);font-size:13px">Not enough data for this range</div>`;
        return;
      }
      renderStorageChartTo("chart-modal-canvas", data, container.clientWidth, container.clientHeight);
    }
  }

  function renderStorageChartTo(containerId, data, W, H) {
    const container = $(`#${containerId}`);
    if (!container) return;
    const PAD_L = 50, PAD_R = 20, PAD_T = 10, PAD_B = 28;
    const plotW = W - PAD_L - PAD_R;
    const plotH = H - PAD_T - PAD_B;
    const timestamps = data.map(r => r.recorded_at);
    const usedVals = data.map(r => r.used_bytes);
    const maxTotal = Math.max(...data.map(r => r.total_bytes), 1);
    const tMin = timestamps[0], tMax = timestamps[timestamps.length - 1];
    const tRange = tMax - tMin || 1;

    function x(i) { return PAD_L + ((timestamps[i] - tMin) / tRange) * plotW; }
    function y(v) { return PAD_T + plotH - (v / maxTotal) * plotH; }

    let gridLines = "";
    for (let pct of [25, 50, 75, 100]) {
      const val = pct / 100 * maxTotal;
      const gy = y(val);
      gridLines += `<line x1="${PAD_L}" y1="${gy}" x2="${W - PAD_R}" y2="${gy}" class="chart-grid"/>`;
      gridLines += `<text x="${PAD_L - 4}" y="${gy + 3}" text-anchor="end" class="chart-label">${_fmtBytes(val)}</text>`;
    }

    const points = usedVals.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
    const areaPoints = `${x(0).toFixed(1)},${y(0).toFixed(1)} ${points} ${x(usedVals.length - 1).toFixed(1)},${(PAD_T + plotH).toFixed(1)} ${x(0).toFixed(1)},${(PAD_T + plotH).toFixed(1)}`;

    let dateLabels = "";
    const labelCount = Math.min(8, Math.max(2, Math.floor(plotW / 55)), timestamps.length);
    const step = Math.max(1, Math.ceil(timestamps.length / labelCount));
    for (let i = 0; i < timestamps.length; i += step) {
      const d = new Date(timestamps[i] * 1000);
      const lbl = `${d.getMonth() + 1}/${d.getDate()}`;
      dateLabels += `<text x="${x(i).toFixed(1)}" y="${H - 2}" text-anchor="middle" class="chart-label">${lbl}</text>`;
    }

    container.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="width:100%;height:100%">
        ${gridLines}
        <polygon points="${areaPoints}" fill="var(--ok)" class="chart-area"/>
        <polyline points="${points}" stroke="var(--ok)" class="chart-line"/>
        ${dateLabels}
      </svg>`;

    const svg = container.querySelector("svg");
    let tooltip = container.querySelector(".chart-tooltip");
    if (!tooltip) {
      tooltip = document.createElement("div");
      tooltip.className = "chart-tooltip";
      tooltip.style.display = "none";
      container.appendChild(tooltip);
    }
    svg.addEventListener("mousemove", (e) => {
      const rect = svg.getBoundingClientRect();
      const mx = (e.clientX - rect.left) / rect.width * W;
      let closest = 0, minDist = Infinity;
      for (let i = 0; i < timestamps.length; i++) {
        const dist = Math.abs(x(i) - mx);
        if (dist < minDist) { minDist = dist; closest = i; }
      }
      const d = new Date(timestamps[closest] * 1000);
      const dateStr = d.toLocaleDateString() + " " + d.toLocaleTimeString();
      tooltip.textContent = `Used: ${_fmtBytes(usedVals[closest])} / ${_fmtBytes(data[closest].total_bytes)} — ${dateStr}`;
      tooltip.style.display = "block";
      const pxX = (e.clientX - rect.left);
      const pxY = (e.clientY - rect.top);
      tooltip.style.left = `${Math.min(pxX + 10, rect.width - 240)}px`;
      tooltip.style.top = `${Math.max(pxY - 30, 0)}px`;
    });
    svg.addEventListener("mouseleave", () => { tooltip.style.display = "none"; });
  }
  function _applyStatus(d) {
    const running = (d.status || d.running) === "running" || d.running === true;
    setRunningUI(running);
  }

  function _applyLogChunk(d) {
    if (d.reset || (tailInode && d.inode && d.inode !== tailInode)) {
      logOut.textContent = "";
    }
    if (typeof d.text === "string" && d.text.length) appendText(d.text);
    if (typeof d.pos === "number") tailPos = d.pos;
    if (d.inode) tailInode = d.inode;
  }

  function _applyStats(payload) {
    statsData = payload;
    if (!statsViewActive) return;
    renderStatGauges();
    renderLineChart("cpu-chart", statsData.history.timestamps, statsData.history.cpu, {
      color: "var(--accent)", maxY: 100, suffix: "%", label: "CPU"
    });
    renderLineChart("ram-chart", statsData.history.timestamps, statsData.history.ram, {
      color: "var(--accent-2)", maxY: 100, suffix: "%", label: "RAM"
    });
    renderDiskMiniChart();
    if (_chartModalOpen && (_chartModalOpen.type === "cpu" || _chartModalOpen.type === "ram")) {
      renderModalChart(_chartModalOpen.type, _chartModalOpen.range);
    }
  }

  // A progress event updates only rows already in this query. REST resolves
  // arrivals, removals and order changes, including matches on paths or metadata.
  function overlayDelta(list, delta) {
    const changed = new Map((delta.changed || []).map(item => [item.path,item]));
    let refresh = !!delta.removed?.length;
    const field = list.sort.value.split(":")[0];
    let repaint = false;
    list.items = list.items.map(item => {
      const next = changed.get(item.path);
      if (!next) return item;
      changed.delete(item.path);
      if (next.status !== item.status || next.ignored !== item.ignored ||
          (field in next && next[field] !== item[field])) refresh = true;
      repaint = true;
      return {...item,...next};
    });
    if (repaint) renderList(list);
    if (refresh || changed.size) fetchPage(list);
  }

  function cacheProgress(data) {
    for (const list of lists) {
      const scanning = data[list.key + "_scanning"];
      const finished = list.scanning && !scanning;
      setScanning(list,scanning,data[list.key + "_count"]);
      if (finished) fetchPage(list);
    }
  }

  function checkStatsView() {
    if ((currentView === "stats") === statsViewActive) return;
    statsViewActive = !statsViewActive;
    if (statsViewActive) {
      updateSystemStats();
      loadStorageHistory();
      systemStream = openStream("/events/system",{stats:_applyStats},() => {
        statsPoll = setInterval(updateSystemStats,5000);
      });
    } else {
      systemStream?.close();
      clearInterval(statsPoll);
    }
  }

  let systemStream, statsPoll, resizeTimer;
  $("#storage-range").onchange = renderStorageChart;
  $$("[data-chart]").forEach(button => button.onclick = () => showChartModal(button.dataset.chart));
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!statsViewActive) return;
      if (statsData) _applyStats(statsData);
      renderStorageChart();
      if (_chartModalOpen) renderModalChart(_chartModalOpen.type,_chartModalOpen.range);
    },150);
  });

  lists.forEach(initLibrary);
  updateStatus();
  updateWorkerStatus();
  loadSettings();
  setInterval(loadStorageHistory,300000);
  openStream("/events/status",{status:_applyStatus, workers:_applyWorkers},() => {
    setInterval(updateStatus,2000);
    setInterval(updateWorkerStatus,2000);
  });
  let mediaPolling = false;
  openStream("/events/media",{
    movies_delta:d => overlayDelta(lists[0],d),
    tv_delta:d => overlayDelta(lists[1],d),
    cache_progress:cacheProgress,
  },() => {
    mediaPolling = true;
    setInterval(() => {
      for (const list of lists) {
        const busy = workerStatus.active_auto_jobs || workerStatus.active_manual_jobs || workerStatus.queued_jobs;
        if (list.scanning || (busy && !list.root.hidden) ||
            list.items.some(i => ["processing","queued","pending","re-encoding"].includes(i.status))) {
          if (!list.inflight) fetchPage(list);
        }
      }
    },3000);
  });
  openStream("/events/logs",{log_chunk:_applyLogChunk},() => {
    pollLogs();
    setInterval(pollLogs,1500);
  });
})();
