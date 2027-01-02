/* PitchIQ Frontend Controller — Simple UI + Live Match Lifecycle */

// Deployed Cloudflare Worker URL for live cross-user presence on GitHub Pages
const PRESENCE_WORKER_URL = window.PITCHIQ_PRESENCE_URL || "https://pitchiq-presence.ikiere.workers.dev";

const state = {
  staticMode: false,
  ratings: null,
  espnSlugs: null,
  teamAliases: null,
  overview: null,
  leagues: [],
  upcoming: [],
  recentResults: [],
  picks: { value_picks: [], high_probability: [] },
  sportybet: { singles: [], safe_legs: [], suggested_tickets: [] },
  rollingAccuracy: null,
  lineupsCache: {},
  teams: {},
  logos: {},
  tables: {},
  backtest: null,
  currentTab: "upcoming",
  statsSubtab: "results",
  timeFilter: "all",
  picksMode: "all",
  picksTimeFilter: "all",
  matchesPage: 1,
  picksPage: 1,
  resultsPage: 1,
  filterLeague: "ALL",
  picksLeague: "ALL",
  tableLeague: "E0",
  predLeague: "E0",
  slipOpen: false,
  savedScrollY: 0,
  lastRenderedDay: "",
  budget: localStorage.getItem("pitchiq_budget") || "",
  slip: JSON.parse(localStorage.getItem("pitchiq_slip") || "[]"),
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove("show"), 2600);
}

async function apiGet(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

async function apiSend(url, method, body) {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

/* ---------- Real-Time Online Presence (FastAPI + Cloudflare Durable Object) ---------- */
const _presence = {
  started: false,
  mode: "idle",
  ws: null,
  pingTimer: null,
  hbTimer: null,
  retryTimer: null,
  retryDelayMs: 2000,
};

function getOrCreateClientId() {
  try {
    const existing = localStorage.getItem("pitchiq_client_id");
    if (existing && /^[a-zA-Z0-9_-]{8,64}$/.test(existing)) return existing;
    let fresh = "";
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      fresh = crypto.randomUUID();
    } else if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      fresh = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    } else {
      fresh = `u_${Date.now().toString(36)}_${performance.now().toString(36).replace(".", "")}`;
    }
    localStorage.setItem("pitchiq_client_id", fresh);
    return fresh;
  } catch (_) {
    return `sess_${Date.now().toString(36)}_${Math.floor(performance.now() * 1000).toString(36)}`;
  }
}

function setOnlineCountUI(count, mode) {
  const kpi = $("#kpi-online");
  const dot = $("#dot-online");
  const chip = $("#online-chip");
  if (!kpi || !dot || !chip) return;
  if (typeof count === "number" && Number.isFinite(count) && count >= 0) {
    kpi.textContent = String(count);
    dot.classList.add("is-live");
    chip.title =
      mode === "cloudflare"
        ? `${count} active user(s) analyzing matches right now (real-time edge presence)`
        : `${count} active user(s) analyzing matches right now`;
  } else {
    kpi.textContent = "—";
    dot.classList.remove("is-live");
    chip.title =
      mode === "unconfigured"
        ? "Deploy presence_worker/ and configure PRESENCE_WORKER_URL for real-time cross-user presence on GitHub Pages"
        : "Connecting to live presence server...";
  }
}

async function sendFastApiHeartbeat() {
  if (state.staticMode) return;
  try {
    const res = await apiSend("api/presence/heartbeat", "POST", {
      client_id: getOrCreateClientId(),
      tab: state.currentTab || "upcoming",
    });
    if (res && typeof res.online === "number") {
      setOnlineCountUI(res.online, "fastapi");
    }
  } catch (_) {
    // Keep last known count until next heartbeat.
  }
}

function connectCloudflarePresenceWS() {
  const base = String(PRESENCE_WORKER_URL || "").trim().replace(/\/+$/, "");
  if (!base) {
    setOnlineCountUI(null, "unconfigured");
    return;
  }
  const wsBase = base.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
  const cid = encodeURIComponent(getOrCreateClientId());
  const tab = encodeURIComponent(state.currentTab || "upcoming");
  const url = `${wsBase}/ws?client_id=${cid}&tab=${tab}`;

  if (_presence.ws && (_presence.ws.readyState === WebSocket.OPEN || _presence.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  let ws;
  try {
    ws = new WebSocket(url);
  } catch (_) {
    return;
  }
  _presence.ws = ws;

  ws.addEventListener("open", () => {
    _presence.retryDelayMs = 2000;
    clearInterval(_presence.pingTimer);
    _presence.pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send("ping");
      }
    }, 25000);
  });

  ws.addEventListener("message", (evt) => {
    if (evt.data === "pong") return;
    try {
      const msg = JSON.parse(evt.data);
      if (msg && msg.type === "presence" && typeof msg.online === "number") {
        setOnlineCountUI(msg.online, "cloudflare");
      }
    } catch (_) {}
  });

  const scheduleReconnect = () => {
    clearInterval(_presence.pingTimer);
    _presence.ws = null;
    if (_presence.closing) return;
    clearTimeout(_presence.retryTimer);
    _presence.retryTimer = setTimeout(connectCloudflarePresenceWS, _presence.retryDelayMs);
    _presence.retryDelayMs = Math.min(30000, _presence.retryDelayMs * 2);
  };

  ws.addEventListener("close", scheduleReconnect);
  ws.addEventListener("error", () => {
    try { ws.close(); } catch (_) {}
  });
}

function notifyPresenceTab(tab) {
  if (!state.staticMode) {
    sendFastApiHeartbeat();
    return;
  }
  if (_presence.ws && _presence.ws.readyState === WebSocket.OPEN) {
    try {
      _presence.ws.send(JSON.stringify({ type: "tab", tab: String(tab || "upcoming").slice(0, 24) }));
    } catch (_) {}
  }
}

function initPresence() {
  if (_presence.started) return;
  _presence.started = true;
  _presence.closing = false;

  if (!state.staticMode) {
    _presence.mode = "fastapi";
    sendFastApiHeartbeat();
    _presence.hbTimer = setInterval(() => {
      if (document.visibilityState === "visible") {
        sendFastApiHeartbeat();
      }
    }, 25000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        sendFastApiHeartbeat();
      }
    });
    window.addEventListener("pagehide", () => {
      if (typeof navigator.sendBeacon === "function") {
        const payload = JSON.stringify({ client_id: getOrCreateClientId() });
        navigator.sendBeacon("api/presence/leave", new Blob([payload], { type: "application/json" }));
      }
    });
    return;
  }

  _presence.mode = "cloudflare";
  if (!PRESENCE_WORKER_URL) {
    setOnlineCountUI(null, "unconfigured");
    return;
  }
  connectCloudflarePresenceWS();
  window.addEventListener("pagehide", () => {
    _presence.closing = true;
    clearTimeout(_presence.retryTimer);
    clearInterval(_presence.pingTimer);
    if (_presence.ws) {
      try { _presence.ws.close(1000, "pagehide"); } catch (_) {}
    }
  });
}

/* ---------- Date & Plain-Language Helpers ---------- */
function localIsoDate(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatMatchDate(dateStr, timeStr) {
  const today = localIsoDate(0);
  const tomorrow = localIsoDate(1);
  let dayLabel = dateStr;
  if (dateStr === today) dayLabel = "Today";
  else if (dateStr === tomorrow) dayLabel = "Tomorrow";
  else {
    const dt = new Date(`${dateStr}T12:00:00`);
    if (!Number.isNaN(dt.getTime())) {
      dayLabel = dt.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
    }
  }
  return timeStr ? `${dayLabel} · ${timeStr}` : dayLabel;
}

function plainPickLabel(market, label) {
  return label;
}

function gradePick(code, hg, ag) {
  if (hg === null || ag === null || hg === undefined || ag === undefined) return null;
  const tot = hg + ag;
  if (code === "H") return hg > ag;
  if (code === "D") return hg === ag;
  if (code === "A") return ag > hg;
  if (code === "1X") return hg >= ag;
  if (code === "X2") return ag >= hg;
  if (code === "12") return hg !== ag;
  if (code === "O1.5") return tot >= 2;
  if (code === "O2.5") return tot >= 3;
  if (code === "U2.5") return tot <= 2;
  if (code === "U3.5") return tot <= 3;
  if (code === "Yes" || code === "GG") return hg > 0 && ag > 0;
  if (code === "No" || code === "NG") return hg === 0 || ag === 0;
  if (code === "DNB_H" || code === "H0") return hg === ag ? null : hg > ag;
  if (code === "DNB_A" || code === "A0") return hg === ag ? null : ag > hg;
  if (code === "H-1.5") return (hg - ag) >= 2;
  if (code === "A+1.5") return (hg - ag) <= 1;
  if (code === "A-1.5") return (ag - hg) >= 2;
  if (code === "H+1.5") return (ag - hg) <= 1;
  return null;
}

/* ---------- Init & Bootstrap ---------- */
const AGE_GATE_STORAGE_KEY = "pitchiq_age_gate_date";

function isAgeGateConfirmedToday() {
  try {
    return localStorage.getItem(AGE_GATE_STORAGE_KEY) === localIsoDate(0);
  } catch (_) {
    return false;
  }
}

function saveAgeGateConfirmedToday() {
  try {
    localStorage.setItem(AGE_GATE_STORAGE_KEY, localIsoDate(0));
  } catch (_) {
    // Ignore storage errors in restricted browsing modes
  }
}

function clearAgeGateConfirmed() {
  try {
    localStorage.removeItem(AGE_GATE_STORAGE_KEY);
  } catch (_) {
    // Ignore storage errors in restricted browsing modes
  }
}

function initAgeGate() {
  const gate = $("#age-gate");
  const shell = $("#app-shell");
  const scrollBox = $("#age-gate-scroll");
  const hint = $("#age-gate-scroll-hint");
  const check = $("#age-gate-check");
  const btnConfirm = $("#btn-age-confirm");
  const btnLeave = $("#btn-age-leave");
  const btnReopen = $("#btn-reopen-gate");
  if (!gate || !scrollBox || !check || !btnConfirm) return;

  const updateControls = () => {
    check.disabled = false;
    btnConfirm.disabled = !check.checked;
    if (hint) {
      if (check.checked) {
        hint.textContent = "Confirmed — tap \"I Confirm (18+) & Enter\" below.";
        hint.classList.add("is-ready");
      } else {
        hint.textContent = "Read the 5 warnings above, then tick the box below.";
        hint.classList.remove("is-ready");
      }
    }
  };

  const unlockGate = () => {
    document.body.classList.remove("gate-locked");
    if (shell) shell.removeAttribute("aria-hidden");
    gate.hidden = true;
  };

  const openGate = () => {
    check.checked = false;
    check.disabled = false;
    document.body.classList.add("gate-locked");
    if (shell) shell.setAttribute("aria-hidden", "true");
    gate.hidden = false;
    scrollBox.scrollTop = 0;
    updateControls();
  };

  check.addEventListener("change", updateControls);

  btnConfirm.addEventListener("click", () => {
    if (!check.checked) return;
    saveAgeGateConfirmedToday();
    unlockGate();
  });

  if (btnLeave) {
    btnLeave.addEventListener("click", () => {
      clearAgeGateConfirmed();
      const card = gate.querySelector(".gate-card");
      if (card) {
        card.innerHTML = `
          <div class="gate-head">
            <span class="gate-pill">Access Restricted (18+ Only)</span>
            <h2>You Cannot Access This Site</h2>
            <p class="muted" style="margin-top:8px;">PitchIQ is strictly for adults aged 18 and older. Please close this tab or leave this website.</p>
          </div>
          <div class="gate-actions">
            <button type="button" class="btn-ghost" onclick="location.reload()">Reload Page</button>
          </div>
        `;
      }
    });
  }

  if (btnReopen) {
    btnReopen.addEventListener("click", openGate);
  }

  if (isAgeGateConfirmedToday()) {
    unlockGate();
  } else {
    openGate();
  }
}

async function loadBootstrapPayload(cacheBust = false) {
  try {
    const data = await apiGet("api/bootstrap");
    state.staticMode = false;
    return data;
  } catch (_) {
    state.staticMode = true;
    const suffix = cacheBust ? `?t=${Date.now()}` : "";
    return apiGet(`api_data/bootstrap.json${suffix}`);
  }
}

const UI_STATE_KEY = "pitchiq_ui_state";

function applyHashToState() {
  const rawHash = (window.location.hash || "").replace(/^#/, "");
  if (!rawHash) return;
  const [tab, sub] = rawHash.split("/");
  if (["upcoming", "picks", "predictor", "stats"].includes(tab)) {
    state.currentTab = tab;
    if (tab === "stats" && ["results", "slips", "tables", "accuracy"].includes(sub)) {
      state.statsSubtab = sub;
    }
  }
}

function updateUrlHash() {
  try {
    const targetHash = state.currentTab === "stats"
      ? `#stats/${state.statsSubtab}`
      : `#${state.currentTab}`;
    if (window.location.hash !== targetHash) {
      history.replaceState(null, "", targetHash);
    }
  } catch (_) {}
}

function loadUiState() {
  try {
    const raw = JSON.parse(localStorage.getItem(UI_STATE_KEY) || "{}");
    if (raw && typeof raw === "object") {
      if (["upcoming", "picks", "predictor", "stats"].includes(raw.currentTab)) state.currentTab = raw.currentTab;
      if (["results", "slips", "tables", "accuracy"].includes(raw.statsSubtab)) state.statsSubtab = raw.statsSubtab;
      if (["all", "live", "today", "tomorrow", "future"].includes(raw.timeFilter)) state.timeFilter = raw.timeFilter;
      if (raw.picksMode) state.picksMode = raw.picksMode;
      if (["all", "today", "tomorrow", "future"].includes(raw.picksTimeFilter)) state.picksTimeFilter = raw.picksTimeFilter;
      if (Number.isInteger(raw.matchesPage) && raw.matchesPage >= 1) state.matchesPage = raw.matchesPage;
      if (Number.isInteger(raw.picksPage) && raw.picksPage >= 1) state.picksPage = raw.picksPage;
      if (Number.isInteger(raw.resultsPage) && raw.resultsPage >= 1) state.resultsPage = raw.resultsPage;
      if (typeof raw.filterLeague === "string" && raw.filterLeague) state.filterLeague = raw.filterLeague;
      if (typeof raw.picksLeague === "string" && raw.picksLeague) state.picksLeague = raw.picksLeague;
      if (typeof raw.tableLeague === "string" && raw.tableLeague) state.tableLeague = raw.tableLeague;
      if (typeof raw.predLeague === "string" && raw.predLeague) state.predLeague = raw.predLeague;
      if (typeof raw.slipOpen === "boolean") state.slipOpen = raw.slipOpen;
      if (typeof raw.scrollY === "number" && raw.scrollY >= 0) state.savedScrollY = raw.scrollY;
    }
  } catch (_) {}
  applyHashToState();
}

function saveUiState() {
  try {
    localStorage.setItem(UI_STATE_KEY, JSON.stringify({
      currentTab: state.currentTab,
      statsSubtab: state.statsSubtab,
      timeFilter: state.timeFilter,
      picksMode: state.picksMode,
      picksTimeFilter: state.picksTimeFilter,
      matchesPage: state.matchesPage,
      picksPage: state.picksPage,
      resultsPage: state.resultsPage,
      filterLeague: state.filterLeague,
      picksLeague: state.picksLeague,
      tableLeague: state.tableLeague,
      predLeague: state.predLeague,
      slipOpen: state.slipOpen,
      scrollY: Math.round(window.scrollY || 0),
    }));
  } catch (_) {}
}

function openSlipDrawer() {
  const drawer = $("#slip-drawer");
  if (!drawer) return;
  drawer.hidden = false;
  drawer.scrollTop = 0;
  state.slipOpen = true;
  saveUiState();
}

function closeSlipDrawer() {
  const drawer = $("#slip-drawer");
  if (!drawer) return;
  drawer.hidden = true;
  state.slipOpen = false;
  saveUiState();
}

function syncUiControlsFromState() {
  $$(".nav-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === state.currentTab));
  $$(".m-nav-btn[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === state.currentTab));
  $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${state.currentTab}`));

  $$("#stats-subtabs .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.subtab === state.statsSubtab));
  $$(".subview").forEach((v) => v.classList.toggle("active", v.id === `subview-${state.statsSubtab}`));

  $$("#time-filter .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.time === state.timeFilter));
  $$("#picks-mode .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === state.picksMode));
  $$("#picks-time-filter .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.ptime === state.picksTimeFilter));
  updateUrlHash();
}

async function init(cacheBust = false) {
  if (!init._bound) {
    loadUiState();
    syncUiControlsFromState();
    initAgeGate();
    bindEvents();
    if (state.slipOpen && state.slip.length) {
      openSlipDrawer();
    }
    init._bound = true;
  }
  renderSlip();
  try {
    const boot = await loadBootstrapPayload(cacheBust);
    state.overview = boot.overview;
    state.leagues = boot.overview.leagues || [];
    state.upcoming = filterOutStaleMatches(boot.upcoming || []);
    state.recentResults = mergeStoredResults(boot.recent_results || []);
    state.rollingAccuracy = boot.rolling_accuracy || null;
    state.picks = boot.picks || { value_picks: [], high_probability: [] };
    state.sportybet = boot.sportybet || { singles: [], safe_legs: [], suggested_tickets: [] };
    state.teams = boot.teams || {};
    state.logos = boot.logos || {};
    state.tables = boot.tables || {};
    state.backtest = boot.backtest || null;

    if (!state.upcoming.length && state.staticMode) {
      rebuildDerivedPicks();
    }
    state.lastRenderedDay = localIsoDate(0);

    renderAll();
    initPresence();
    if (state.currentTab === "predictor" && !$("#pred-home").options.length) {
      await loadPredictorTeams($("#pred-league").value || state.predLeague || "E0");
    }
    if (state.currentTab === "stats") {
      await loadStatsSubtabContent(state.statsSubtab);
    }
    if (state.savedScrollY > 0) {
      requestAnimationFrame(() => window.scrollTo(0, state.savedScrollY));
      state.savedScrollY = 0;
    }

    // Immediately sync live games & new fixtures from ESPN, then auto-poll every 60s
    syncLiveWithESPN(true);
    if (!init._poller) {
      init._poller = setInterval(() => {
        const curDay = localIsoDate(0);
        if (state.lastRenderedDay && curDay !== state.lastRenderedDay) {
          state.lastRenderedDay = curDay;
          initAgeGate();
        }
        syncLiveWithESPN(true);
      }, 60000);
    }
  } catch (e) {
    toast("Could not load match data");
    console.error(e);
  }
}

function filterOutStaleMatches(list) {
  const today = localIsoDate(0);
  return (list || []).filter((m) => {
    if (m.status === "post") return false;
    if (m.status === "in") return true;
    return (m.date || "") >= today;
  });
}

function mergeStoredResults(serverResults) {
  let local = [];
  try {
    local = JSON.parse(localStorage.getItem("pitchiq_recent_results") || "[]");
  } catch (_) {
    local = [];
  }
  const byKey = new Map();
  [...serverResults, ...local].forEach((r) => {
    const k = `${r.league}|${r.date}|${r.home}|${r.away}`;
    byKey.set(k, r);
  });
  return Array.from(byKey.values())
    .sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`))
    .slice(0, 30);
}

function saveFinishedToLocalHistory(finishedItems) {
  if (!finishedItems.length) return;
  const existing = mergeStoredResults([]);
  const byKey = new Map(existing.map((r) => [`${r.league}|${r.date}|${r.home}|${r.away}`, r]));
  let added = 0;
  finishedItems.forEach((item) => {
    const k = `${item.league}|${item.date}|${item.home}|${item.away}`;
    if (!byKey.has(k)) added += 1;
    byKey.set(k, item);

    // Also update in-memory team form so predictions immediately reuse finished matches
    if (state.ratings && state.ratings[item.league]) {
      const lg = state.ratings[item.league];
      const ht = lg.teams[item.home];
      const at = lg.teams[item.away];
      if (ht && ht.form && ht.form.games) {
        const already = ht.form.games.some((g) => g.date === item.date && g.opponent === item.away);
        if (!already) {
          const hRes = item.home_score > item.away_score ? "W" : (item.home_score === item.away_score ? "D" : "L");
          ht.form.games.unshift({ date: item.date, opponent: item.away, venue: "H", score: `${item.home_score}-${item.away_score}`, result: hRes });
          ht.form.games = ht.form.games.slice(0, 5);
          ht.form.badges = ht.form.games.map((g) => g.result).reverse();
        }
      }
      if (at && at.form && at.form.games) {
        const already = at.form.games.some((g) => g.date === item.date && g.opponent === item.home);
        if (!already) {
          const aRes = item.away_score > item.home_score ? "W" : (item.away_score === item.home_score ? "D" : "L");
          at.form.games.unshift({ date: item.date, opponent: item.home, venue: "A", score: `${item.away_score}-${item.home_score}`, result: aRes });
          at.form.games = at.form.games.slice(0, 5);
          at.form.badges = at.form.games.map((g) => g.result).reverse();
        }
      }
    }
  });
  const merged = Array.from(byKey.values())
    .sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`))
    .slice(0, 30);
  localStorage.setItem("pitchiq_recent_results", JSON.stringify(merged));
  state.recentResults = merged;
  return added;
}

function renderAll() {
  renderHeaderStatus();
  populateLeagueSelectors();
  renderMatches();
  renderRecentStrip();
  if (state.upcoming.length) {
    rebuildDerivedPicks();
  }
  renderSportyBetTickets();
  renderPicks();
  renderRollingAccuracy();
  renderFullResults();
  renderSlip();
  if (state.currentTab === "stats" && state.statsSubtab === "slips") {
    loadSavedSlips();
  }
}

function bindEvents() {
  $$(".nav-tab, .m-nav-btn[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  if ($("#mobile-open-slip")) {
    $("#mobile-open-slip").addEventListener("click", openSlipDrawer);
  }

  $$("#stats-subtabs .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchStatsSubtab(btn.dataset.subtab));
  });

  $$("#time-filter .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      $$("#time-filter .seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.timeFilter = btn.dataset.time;
      state.matchesPage = 1;
      saveUiState();
      renderMatches();
    });
  });

  $$("#picks-time-filter .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      $$("#picks-time-filter .seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.picksTimeFilter = btn.dataset.ptime;
      state.picksPage = 1;
      saveUiState();
      if (state.upcoming.length) rebuildDerivedPicks();
      renderSportyBetTickets();
      renderPicks();
    });
  });

  if ($("#picks-league")) {
    $("#picks-league").addEventListener("change", () => {
      state.picksLeague = $("#picks-league").value || "ALL";
      state.picksPage = 1;
      saveUiState();
      if (state.upcoming.length) rebuildDerivedPicks();
      renderSportyBetTickets();
      renderPicks();
    });
  }

  if ($("#picks-search")) {
    $("#picks-search").addEventListener("input", () => {
      state.picksPage = 1;
      saveUiState();
      if (state.upcoming.length) rebuildDerivedPicks();
      renderSportyBetTickets();
      renderPicks();
    });
  }

  $$("#picks-mode .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      $$("#picks-mode .seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.picksMode = btn.dataset.mode;
      state.picksPage = 1;
      saveUiState();
      renderPicks();
    });
  });

  $("#filter-league").addEventListener("change", () => {
    state.filterLeague = $("#filter-league").value || "ALL";
    state.matchesPage = 1;
    saveUiState();
    renderMatches();
  });
  $("#search-team").addEventListener("input", () => {
    state.matchesPage = 1;
    saveUiState();
    renderMatches();
  });

  $("#pred-league").addEventListener("change", () => {
    state.predLeague = $("#pred-league").value || "E0";
    saveUiState();
    loadPredictorTeams(state.predLeague);
  });
  $("#btn-run-predict").addEventListener("click", runCustomPrediction);
  $("#table-league").addEventListener("change", () => {
    state.tableLeague = $("#table-league").value || "E0";
    saveUiState();
    loadStandings(state.tableLeague);
  });

  window.addEventListener("hashchange", () => {
    applyHashToState();
    syncUiControlsFromState();
  });
  let scrollTimer = null;
  window.addEventListener("scroll", () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(saveUiState, 160);
  }, { passive: true });
  window.addEventListener("pagehide", saveUiState);

  $("#btn-close-modal").addEventListener("click", closeModal);
  $("#match-modal").addEventListener("click", (e) => {
    if (e.target.id === "match-modal") closeModal();
  });

  if ($("#btn-build-custom-slip")) {
    $("#btn-build-custom-slip").addEventListener("click", buildCustomSlip);
  }
  if ($("#slip-budget")) {
    $("#slip-budget").value = state.budget;
    $("#slip-budget").addEventListener("input", (e) => {
      state.budget = e.target.value;
      try { localStorage.setItem("pitchiq_budget", state.budget); } catch (_) {}
      updateSlipTotals();
    });
  }
  if ($("#btn-copy-slip")) {
    $("#btn-copy-slip").addEventListener("click", copySlipText);
  }
  if ($("#btn-share-slip-png")) {
    $("#btn-share-slip-png").addEventListener("click", shareSlipImage);
  }

  $("#btn-open-slip").addEventListener("click", openSlipDrawer);
  $("#btn-close-slip").addEventListener("click", closeSlipDrawer);
  $("#slip-stake").addEventListener("input", updateSlipTotals);
  $("#slip-currency").addEventListener("change", updateSlipTotals);
  $("#btn-clear-slip").addEventListener("click", () => {
    state.slip = [];
    saveSlipLocal();
    renderSlip();
  });
  $("#btn-save-slip").addEventListener("click", saveSlipToServer);
  $("#btn-refresh").addEventListener("click", () => refreshData(false));

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeModal();
      closeSlipDrawer();
    }
  });
}

async function switchTab(tab) {
  state.currentTab = tab;
  updateUrlHash();
  saveUiState();
  notifyPresenceTab(tab);
  $$(".nav-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $$(".m-nav-btn[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${tab}`));
  window.scrollTo({ top: 0, behavior: "smooth" });

  if (tab === "predictor" && !$("#pred-home").options.length) {
    await loadPredictorTeams($("#pred-league").value || state.predLeague || "E0");
  }
  if (tab === "stats") {
    await loadStatsSubtabContent(state.statsSubtab);
  }
}

async function switchStatsSubtab(subtab) {
  state.statsSubtab = subtab;
  updateUrlHash();
  saveUiState();
  $$("#stats-subtabs .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.subtab === subtab));
  $$(".subview").forEach((v) => v.classList.toggle("active", v.id === `subview-${subtab}`));
  await loadStatsSubtabContent(subtab);
}

async function loadStatsSubtabContent(subtab) {
  if (subtab === "results") renderFullResults();
  if (subtab === "slips") await loadSavedSlips();
  if (subtab === "tables" && !$("#standings-tbody").children.length) {
    await loadStandings($("#table-league").value || "E0");
  }
  if (subtab === "accuracy" && !$("#bt-kpi-grid").children.length) {
    await loadBacktest();
  }
}

/* ---------- Header & Selectors ---------- */
function renderHeaderStatus() {
  const ov = state.overview || {};
  const bh = ov.backtest_headline || {};
  const liveCount = state.upcoming.filter((m) => m.status === "in").length;
  const upCount = state.upcoming.filter((m) => m.status !== "in").length;

  $("#kpi-live").textContent = liveCount;
  $("#kpi-upcoming").textContent = upCount;
  $("#kpi-dc").textContent = bh.acc_dc ? `${bh.acc_dc}%` : "—";

  if ($("#brand-sub")) {
    const nowTime = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    $("#brand-sub").textContent = liveCount > 0
      ? `${liveCount} Live Game${liveCount > 1 ? "s" : ""} · Auto-updated ${nowTime}`
      : `Simple Football Picks · Updated ${nowTime}`;
  }
}

function populateLeagueSelectors() {
  const counts = {};
  state.upcoming.forEach((m) => { counts[m.league] = (counts[m.league] || 0) + 1; });

  const fillLeagueFilter = (el, desired) => {
    if (!el) return;
    el.innerHTML = `<option value="ALL">All Leagues (${state.upcoming.length})</option>`;
    state.leagues.forEach((l) => {
      const cnt = counts[l.code] || 0;
      if (cnt > 0) {
        el.innerHTML += `<option value="${l.code}">${esc(l.name)} (${cnt})</option>`;
      }
    });
    el.value = Array.from(el.options).some((o) => o.value === desired) ? desired : "ALL";
  };

  fillLeagueFilter($("#filter-league"), state.filterLeague);
  fillLeagueFilter($("#picks-league"), state.picksLeague);

  const predEl = $("#pred-league");
  const tblEl = $("#table-league");
  if (!predEl.options.length) {
    const opts = state.leagues.map((l) => `<option value="${l.code}">${esc(l.name)}</option>`).join("");
    predEl.innerHTML = opts;
    tblEl.innerHTML = opts;
    predEl.value = Array.from(predEl.options).some((o) => o.value === state.predLeague) ? state.predLeague : "E0";
    tblEl.value = Array.from(tblEl.options).some((o) => o.value === state.tableLeague) ? state.tableLeague : "E0";
  }
}

function fixtureDayTier(m, today = localIsoDate(0), tomorrow = localIsoDate(1)) {
  if (m.status === "in") return 3;
  if (m.date === today) return 2;
  if (m.date === tomorrow) return 1;
  return 0;
}

function matchesTimingFilter(m, mode, today = localIsoDate(0), tomorrow = localIsoDate(1)) {
  if (mode === "live") return m.status === "in";
  if (mode === "today") return m.status === "in" || m.date === today;
  if (mode === "tomorrow") return m.date === tomorrow;
  if (mode === "future") return m.date >= today;
  return true;
}

function dayBadgeHTML(item) {
  const today = localIsoDate(0);
  if (item.status === "in") return `<span class="day-tag day-live">LIVE</span>`;
  if (item.date === today) return `<span class="day-tag day-today">Today</span>`;
  return "";
}

function formatKickoffLabel(item) {
  if (!item) return "";
  if (item.status === "in") {
    return item.time ? `Live · started ${item.time}` : "Live right now";
  }
  if (!item.date) return item.time ? `Starts ${item.time}` : "";
  return `Starts ${formatMatchDate(item.date, item.time)}`;
}

/* ---------- Matches View (Live + Upcoming) ---------- */
function buildPageNumbers(current, total) {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const pages = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  if (start > 2) pages.push("...");
  for (let p = start; p <= end; p++) pages.push(p);
  if (end < total - 1) pages.push("...");
  pages.push(total);
  return pages;
}

function paginateAndRender(containerEl, items, currentPage, pageSize, onPageChange) {
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(1, Math.min(currentPage, totalPages));
  const start = (safePage - 1) * pageSize;
  const pageItems = items.slice(start, start + pageSize);

  if (!containerEl) return { pageItems, safePage, totalPages };
  if (total <= pageSize) {
    containerEl.hidden = true;
    containerEl.innerHTML = "";
    return { pageItems, safePage, totalPages };
  }

  const fromNum = start + 1;
  const toNum = Math.min(start + pageItems.length, total);
  const nums = buildPageNumbers(safePage, totalPages);

  containerEl.hidden = false;
  containerEl.innerHTML = `
    <span class="pagination-info">Showing ${fromNum}–${toNum} of ${total} · Page ${safePage} of ${totalPages}</span>
    <nav class="pagination-controls" aria-label="Pagination">
      <button type="button" class="page-btn" data-page="${safePage - 1}" ${safePage <= 1 ? "disabled" : ""}>Prev</button>
      ${nums.map((n) => (n === "..."
        ? `<span class="page-ellipsis" aria-hidden="true">…</span>`
        : `<button type="button" class="page-btn ${n === safePage ? "active" : ""}" data-page="${n}" ${n === safePage ? 'aria-current="page"' : ""}>${n}</button>`)).join("")}
      <button type="button" class="page-btn" data-page="${safePage + 1}" ${safePage >= totalPages ? "disabled" : ""}>Next</button>
    </nav>
  `;

  containerEl.querySelectorAll("[data-page]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = Number(btn.dataset.page);
      if (!Number.isFinite(next) || next < 1 || next > totalPages || next === safePage) return;
      onPageChange(next);
    });
  });

  return { pageItems, safePage, totalPages };
}

function renderMatches() {
  const league = $("#filter-league").value;
  const q = ($("#search-team").value || "").trim().toLowerCase();
  const today = localIsoDate(0);
  const tomorrow = localIsoDate(1);

  const baseMatches = state.upcoming.filter((m) => {
    if (league !== "ALL" && m.league !== league) return false;
    if (q) {
      const hay = `${m.home} ${m.away} ${m.league_name} ${m.league}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const liveAll = baseMatches.filter((m) => m.status === "in");
  const todayAll = baseMatches.filter((m) => m.status === "in" || m.date === today);
  const tomorrowAll = baseMatches.filter((m) => m.date === tomorrow);
  const futureAll = baseMatches.filter((m) => m.date >= today);

  if ($("#cnt-all")) $("#cnt-all").textContent = baseMatches.length;
  if ($("#cnt-live")) $("#cnt-live").textContent = liveAll.length;
  if ($("#cnt-today")) $("#cnt-today").textContent = todayAll.length;
  if ($("#cnt-tomorrow")) $("#cnt-tomorrow").textContent = tomorrowAll.length;
  if ($("#cnt-future")) $("#cnt-future").textContent = futureAll.length;

  const filtered = baseMatches.filter((m) => matchesTimingFilter(m, state.timeFilter, today, tomorrow));

  const liveGames = filtered.filter((m) => m.status === "in");
  const preGames = filtered.filter((m) => m.status !== "in");

  const liveSec = $("#live-section");
  const liveGrid = $("#live-grid");
  if (liveGames.length && state.timeFilter !== "live") {
    liveSec.hidden = false;
    liveGrid.innerHTML = liveGames.map((m) => matchCardHTML(m)).join("");
    wireMatchCards(liveGrid, liveGames);
  } else {
    liveSec.hidden = true;
    liveGrid.innerHTML = "";
  }

  const targetList = state.timeFilter === "live" ? liveGames : preGames;
  $("#upcoming-heading").querySelector("h2").textContent = state.timeFilter === "live" ? "Playing Right Now" : "Present & Upcoming Matches";
  $("#upcoming-subtitle").textContent = `${targetList.length} match${targetList.length === 1 ? "" : "es"} found`;

  const grid = $("#upcoming-grid");
  const pagEl = $("#upcoming-pagination");
  if (!targetList.length) {
    if (pagEl) {
      pagEl.hidden = true;
      pagEl.innerHTML = "";
    }
    const nextMatch = state.upcoming.find((m) => m.date >= today);
    const nextHint = nextMatch
      ? ` Next scheduled kickoff: <strong>${esc(formatMatchDate(nextMatch.date, nextMatch.time))}</strong>.`
      : "";
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">${
      state.timeFilter === "live"
        ? `No matches are currently live in these 12 leagues.${nextHint} Switch to <strong>All</strong> to browse upcoming games.`
        : state.timeFilter === "today"
          ? `No matches are scheduled for today across these 12 leagues.${nextHint} Switch to <strong>All</strong> or <strong>Tomorrow</strong>.`
          : "No upcoming matches match your search. Click <strong>Check Live</strong> or clear filters."
    }</div>`;
    return;
  }

  const { pageItems, safePage } = paginateAndRender(pagEl, targetList, state.matchesPage, 12, (nextPage) => {
    state.matchesPage = nextPage;
    saveUiState();
    renderMatches();
    const hd = $("#upcoming-heading");
    if (hd) hd.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  state.matchesPage = safePage;

  grid.innerHTML = pageItems.map((m) => matchCardHTML(m)).join("");
  wireMatchCards(grid, pageItems);
}

function wireMatchCards(container, list) {
  container.querySelectorAll("[data-open-match]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const fx = list.find((x) => x.id === btn.dataset.openMatch);
      if (fx) openMatchModal(fx);
    });
  });
  container.querySelectorAll("[data-quick-slip]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const fx = list.find((x) => x.id === btn.dataset.quickSlip);
      if (!fx) return;
      const bp = fx.best_pick;
      const mo = fx.market_odds || {};
      const mktOdds = bp.code === "H" ? mo.H : (bp.code === "A" ? mo.A : (bp.code === "O2.5" ? mo.O25 : null));
      addToSlip({
        fixture_id: fx.id,
        code: bp.code,
        date: fx.date,
        time: fx.time,
        status: fx.status,
        league_code: fx.league,
        home: fx.home,
        away: fx.away,
        home_logo: fx.home_logo || "",
        away_logo: fx.away_logo || "",
        match: `${fx.home} vs ${fx.away}`,
        league: fx.league_name,
        market: bp.market,
        selection: plainPickLabel(bp.market, bp.label, fx.home, fx.away),
        prob_pct: bp.prob_pct,
        fair_odds: bp.fair_odds,
        odds: mktOdds || bp.fair_odds,
      });
    });
  });
}

function livePickStatusBadge(m) {
  if (m.status !== "in" || m.home_score === null || m.away_score === null) return "";
  const wonNow = gradePick(m.best_pick.code, m.home_score, m.away_score);
  if (wonNow === true) return `<span class="live-status-pill live-win">Winning now</span>`;
  if (wonNow === null) return `<span class="live-status-pill live-draw">Tied</span>`;
  return `<span class="live-status-pill live-lose">Needs goal</span>`;
}

function getTeamLogo(league, teamName, explicitUrl = null) {
  if (explicitUrl) return explicitUrl;
  return (state.logos && state.logos[league] && state.logos[league][teamName]) || "";
}

function teamBadgeHTML(league, teamName, explicitUrl = null, size = 24) {
  const url = getTeamLogo(league, teamName, explicitUrl);
  const initials = String(teamName || "?")
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0] || "")
    .join("")
    .toUpperCase()
    .slice(0, 2);
  if (!url) {
    return `<span class="team-fallback" style="width:${size}px;height:${size}px;" aria-hidden="true">${esc(initials)}</span>`;
  }
  return `<img class="team-logo" crossorigin="anonymous" src="${esc(url)}" alt="" loading="lazy" width="${size}" height="${size}" style="width:${size}px;height:${size}px;" onerror="this.style.display='none';this.nextElementSibling.style.display='grid'" /><span class="team-fallback" style="display:none;width:${size}px;height:${size}px;" aria-hidden="true">${esc(initials)}</span>`;
}

function teamStackHTML(league, teamName, explicitUrl = null, size = 48, extraClass = "") {
  const cls = extraClass ? `team-stack ${extraClass}` : "team-stack";
  return `<div class="${cls}">${teamBadgeHTML(league, teamName, explicitUrl, size)}<span class="team-stack-name">${esc(teamName)}</span></div>`;
}

function resolveItemTeams(it) {
  const matched = it.fixture_id
    ? (state.upcoming || []).find((m) => m.id === it.fixture_id)
    : null;
  const parts = String(it.match || "").split(" vs ");
  const home = (matched && matched.home) || it.home || parts[0] || "";
  const away = (matched && matched.away) || it.away || parts[1] || "";
  let leagueCode = (matched && matched.league) || it.league_code || "";
  if (!leagueCode && it.league && state.leagues) {
    const found = state.leagues.find((l) => l.name === it.league || l.code === it.league);
    if (found) leagueCode = found.code;
  }
  return {
    leagueCode,
    home,
    away,
    homeLogo: (matched && matched.home_logo) || it.home_logo || "",
    awayLogo: (matched && matched.away_logo) || it.away_logo || "",
  };
}

function matchCardHTML(m) {
  const mk = m.markets;
  const pH = mk["1x2"].H;
  const pD = mk["1x2"].D;
  const pA = mk["1x2"].A;
  const dc = mk.double_chance;
  const bestDc = dc["1X"].prob >= dc.X2.prob ? ["1X", dc["1X"].pct] : ["X2", dc.X2.pct];
  const ou25 = mk.over_under["2.5"];
  const bestOu = ou25.over.prob >= ou25.under.prob ? ["O2.5", ou25.over.pct] : ["U2.5", ou25.under.pct];
  const btts = mk.btts;
  const bestGg = btts.yes.prob >= btts.no.prob ? ["GG", btts.yes.pct] : ["NG", btts.no.pct];
  const top1x2 = pH.prob >= pA.prob ? (pH.prob >= pD.prob ? ["1", pH.pct] : ["X", pD.pct]) : (pA.prob >= pD.prob ? ["2", pA.pct] : ["X", pD.pct]);

  const isLive = m.status === "in";
  const confLabel = m.confidence.label === "High" ? "Strong Pick" : (m.confidence.label === "Medium" ? "Good Pick" : "Close Game");
  const confCls = `conf-${m.confidence.label.toLowerCase()}`;
  const friendlyPick = plainPickLabel(m.best_pick.market, m.best_pick.label);

  const topRight = isLive
    ? `<span class="live-pill"><span class="dot-live" aria-hidden="true"></span>LIVE ${esc(m.clock || m.status_detail || "")}</span>`
    : `<span class="conf-badge ${confCls}">${confLabel}</span>`;

  const centerBlock = isLive && m.home_score !== null && m.away_score !== null
    ? `<div class="center-score tabular">${m.home_score} - ${m.away_score}</div>`
    : `<div class="center-vs">VS</div>`;

  return `
    <article class="match-card ${isLive ? "is-live" : ""}">
      <div class="card-meta">
        <span class="league-tag">${esc(m.league_name)} · ${esc(isLive ? "Playing Now" : formatMatchDate(m.date, m.time))}</span>
        ${topRight}
      </div>

      <div class="matchup-row">
        <div class="team-label">
          ${teamBadgeHTML(m.league, m.home, m.home_logo, 52)}
          <span>${esc(m.home)}</span>
        </div>
        ${centerBlock}
        <div class="team-label away">
          ${teamBadgeHTML(m.league, m.away, m.away_logo, 52)}
          <span>${esc(m.away)}</span>
        </div>
      </div>

      <div class="chance-wrap">
        <div class="prob-bar" aria-label="1X2 chances">
          <div class="prob-seg-h" style="width:${pH.pct}%"></div>
          <div class="prob-seg-d" style="width:${pD.pct}%"></div>
          <div class="prob-seg-a" style="width:${pA.pct}%"></div>
        </div>
        <div class="chance-labels">
          <span>1: ${pH.pct}%</span>
          <span>X: ${pD.pct}%</span>
          <span>2: ${pA.pct}%</span>
        </div>
      </div>

      <div class="card-market-pills">
        <div class="cm-pill"><span class="cm-pill-label">1X2</span><span class="cm-pill-val">${top1x2[0]} (${top1x2[1]}%)</span></div>
        <div class="cm-pill"><span class="cm-pill-label">Double Ch.</span><span class="cm-pill-val">${bestDc[0]} (${bestDc[1]}%)</span></div>
        <div class="cm-pill"><span class="cm-pill-label">Over/Under</span><span class="cm-pill-val">${bestOu[0]} (${bestOu[1]}%)</span></div>
        <div class="cm-pill"><span class="cm-pill-label">GG / NG</span><span class="cm-pill-val">${bestGg[0]} (${bestGg[1]}%)</span></div>
      </div>

      <div class="pick-strip">
        <div>
          <div class="pick-sub">${esc(m.best_pick.market)} Pick</div>
          <div class="pick-title">${esc(friendlyPick)}</div>
        </div>
        <div style="display:flex; align-items:center; gap:8px;">
          ${livePickStatusBadge(m)}
          <span class="pick-pct">${m.best_pick.prob_pct}%</span>
        </div>
      </div>

      ${m.ai && m.ai.news_alert ? `<div class="news-alert">${esc(m.ai.news_alert)}</div>` : ""}
      ${m.ai && m.ai.summary ? `<p class="ai-note">${esc(m.ai.summary)}</p>` : ""}

      <div class="card-actions">
        <button class="btn-mini" data-open-match="${esc(m.id)}">Full Analysis &amp; Handicap</button>
        <button class="btn-mini" data-quick-slip="${esc(m.id)}">+ Add to Slip</button>
      </div>
    </article>
  `;
}

/* ---------- Recent Results (Removed from Upcoming, Added to History) ---------- */
function resultCardHTML(r) {
  const verdict = r.won === true
    ? `<span class="ev-badge ev-pos">WON</span>`
    : (r.won === false ? `<span class="ev-badge ev-neg">LOST</span>` : `<span class="ev-badge ev-mid">VOID</span>`);
  const friendlyPick = plainPickLabel("", r.pick_label, r.home, r.away);
  return `
    <div class="result-card">
      <div class="result-top">
        <span>${esc(r.league_name)}</span>
        <span>${esc(formatMatchDate(r.date, ""))} · FT</span>
      </div>
      <div class="result-matchup">
        ${teamStackHTML(r.league, r.home, null, 42)}
        <span class="center-score tabular">${r.home_score} - ${r.away_score}</span>
        ${teamStackHTML(r.league, r.away, null, 42)}
      </div>
      <div class="result-grade">
        <span>Pick: <strong>${esc(friendlyPick)}</strong> (${r.pick_prob_pct}%)</span>
        ${verdict}
      </div>
    </div>
  `;
}

function renderRecentStrip() {
  const sec = $("#recent-strip");
  const grid = $("#recent-strip-grid");
  if (!state.recentResults.length) {
    sec.hidden = true;
    return;
  }
  sec.hidden = false;
  grid.innerHTML = state.recentResults.slice(0, 6).map(resultCardHTML).join("");
}

function renderRollingAccuracy() {
  const wrap = $("#rolling-accuracy-panel");
  if (!wrap) return;
  const ra = state.rollingAccuracy;
  if (!ra || !ra.last_30d) {
    wrap.innerHTML = "";
    return;
  }

  const fmtBox = (title, obj, sub) => `
    <div class="kpi-box">
      <div class="kpi-label">${esc(title)}</div>
      <div class="kpi-val text-emerald">${obj.games ? `${obj.pct}%` : "—"}</div>
      <div class="kpi-sub tabular">${obj.games ? `${obj.won}/${obj.games} won · ${sub}` : `0 graded · ${sub}`}</div>
    </div>
  `;

  const mkts = (ra.by_market || []).map((m) => `
    <span class="status-chip"><strong>${esc(m.market)}</strong> ${m.games ? `${m.pct}% (${m.won}/${m.games})` : "—"}</span>
  `).join("");

  wrap.innerHTML = `
    <div class="kpi-grid" style="margin-bottom:0;">
      ${fmtBox("Yesterday Picks", ra.yesterday || { games: 0, won: 0, pct: 0 }, "Last 24h")}
      ${fmtBox("Last 7 Days", ra.last_7d || { games: 0, won: 0, pct: 0 }, "Weekly form")}
      ${fmtBox("Last 30 Days", ra.last_30d || { games: 0, won: 0, pct: 0 }, "Monthly tracker")}
    </div>
    ${mkts ? `<div class="rolling-markets-row">${mkts}</div>` : ""}
  `;
}

function renderFullResults() {
  const grid = $("#results-full-grid");
  const pagEl = $("#results-pagination");
  if (!grid) return;
  if (!state.recentResults.length) {
    if (pagEl) {
      pagEl.hidden = true;
      pagEl.innerHTML = "";
    }
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">No finished games recorded in the last few days yet.</div>`;
    return;
  }
  const { pageItems, safePage } = paginateAndRender(pagEl, state.recentResults, state.resultsPage, 12, (nextPage) => {
    state.resultsPage = nextPage;
    saveUiState();
    renderFullResults();
    grid.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  state.resultsPage = safePage;
  grid.innerHTML = pageItems.map(resultCardHTML).join("");
}

/* ---------- Best Bets & Ready-Made Slips ---------- */
function renderSportyBetTickets() {
  const wrap = $("#sportybet-tickets");
  if (!wrap) return;
  const tickets = (state.sportybet && state.sportybet.suggested_tickets) || [];
  if (!tickets.length) {
    wrap.innerHTML = "";
    return;
  }
  wrap.innerHTML = tickets.map((t, idx) => `
    <div class="ticket-card">
      <div class="ticket-card-head">
        <div>
          <h3 style="font-size:16px; font-weight:800;">${esc(t.title)}</h3>
          <p class="muted small">${t.legs_count} games · ${esc(t.subtitle || `${t.combined_prob_pct}% chance all win`)}</p>
        </div>
        <span class="conf-badge conf-high tabular">${t.combined_prob_pct}%</span>
      </div>
      <div class="ticket-legs">
        ${t.items.map((it) => {
          const meta = resolveItemTeams(it);
          const clubsRow = meta.home && meta.away
            ? `<div class="ticket-leg-crests">${teamStackHTML(meta.leagueCode, meta.home, meta.homeLogo, 38, "compact")}<span class="center-vs">vs</span>${teamStackHTML(meta.leagueCode, meta.away, meta.awayLogo, 38, "compact")}</div>`
            : `<span class="muted small">${esc(it.match)}</span>`;
          return `
          <div class="ticket-leg-row">
            <div class="ticket-leg-info">
              ${clubsRow}
              <div class="ticket-leg-pick-row">
                <span>${dayBadgeHTML(it)}<strong>${esc(plainPickLabel(it.market, it.selection, "", ""))}</strong></span>
                <span class="tabular text-emerald" style="flex-shrink:0;">${it.prob_pct}%</span>
              </div>
              <span class="ticket-leg-meta">${esc(formatKickoffLabel(it))}${it.league ? ` · ${esc(it.league)}` : ""}</span>
            </div>
          </div>`;
        }).join("")}
      </div>
      <div class="ticket-foot">
        <span class="small muted">Good if SportyBet total odds &gt; <strong class="tabular text-emerald">${t.breakeven_odds}</strong></span>
        <button class="btn-mini" data-load-ticket="${idx}">Use This Slip</button>
      </div>
    </div>
  `).join("");

  wrap.querySelectorAll("[data-load-ticket]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const t = tickets[Number(btn.dataset.loadTicket)];
      if (!t) return;
      state.slip = t.items.map((it) => ({ ...it }));
      saveSlipLocal();
      renderSlip();
      openSlipDrawer();
      toast(`Added ${t.title} to your slip`);
    });
  });
}

function formatPickVerdict(prob, odds, sharpProb) {
  if (!odds || odds <= 1.0) return `<span class="muted small">Type SportyBet odds</span>`;
  const ev = (prob * odds - 1) * 100;
  const edge = (prob - 1 / odds) * 100;
  const sharpEv = sharpProb ? (sharpProb * odds - 1) * 100 : null;
  if (ev >= 5 && edge >= 3 && (sharpEv === null || sharpEv >= -2)) {
    return `<span class="ev-badge ev-pos">Great Odds (+${ev.toFixed(0)}%)</span>`;
  }
  if (ev >= 3 && edge >= 2) {
    return `<span class="ev-badge ev-pos">Good Odds (+${ev.toFixed(0)}%)</span>`;
  }
  if (ev >= 0) {
    return `<span class="ev-badge ev-mid">Fair Odds</span>`;
  }
  return `<span class="ev-badge ev-neg">Too Low — Skip</span>`;
}

function renderPicks() {
  const sb = state.sportybet || {};
  let list = [];
  if (state.picksMode === "value") {
    const sbSingles = sb.singles || [];
    list = sbSingles.length ? sbSingles : (state.picks.value_picks || []);
  } else if (state.picksMode === "all") {
    list = sb.safe_legs || [];
  } else if (sb.by_market && sb.by_market[state.picksMode]) {
    list = sb.by_market[state.picksMode];
  } else {
    list = (sb.safe_legs || []).filter((p) => p.market === state.picksMode);
  }

  const tbody = $("#picks-tbody");
  const mobileWrap = $("#picks-mobile-list");
  const pagEl = $("#picks-pagination");

  if (!list || !list.length) {
    if (pagEl) {
      pagEl.hidden = true;
      pagEl.innerHTML = "";
    }
    const emptyMsg = state.picksTimeFilter === "today"
      ? `No qualifying picks for live or today's matches yet. Switch to <strong>All (Today First)</strong> or <strong>Tomorrow</strong>.`
      : `No picks found for <strong>${esc(state.picksMode)}</strong> with these filters. Try <strong>All Markets</strong> or <strong>All (Today First)</strong>.`;
    tbody.innerHTML = `<tr><td colspan="9" class="muted" style="text-align:center; padding:28px;">${emptyMsg}</td></tr>`;
    if (mobileWrap) {
      mobileWrap.innerHTML = `<div class="empty-state">${emptyMsg}</div>`;
    }
    return;
  }

  const { pageItems, safePage } = paginateAndRender(pagEl, list, state.picksPage, 15, (nextPage) => {
    state.picksPage = nextPage;
    saveUiState();
    renderPicks();
    const bar = $("#picks-mode");
    if (bar) bar.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  state.picksPage = safePage;

  tbody.innerHTML = pageItems.map((p, idx) => {
    const selLabel = p.selection || p.label;
    const prob = (p.prob_pct || 0) / 100;
    const sharpProb = p.sharp_pct ? p.sharp_pct / 100 : null;
    const initOdds = (p.has_market_odds === false) ? "" : (p.odds ? Number(p.odds).toFixed(2) : "");
    const evHTML = initOdds ? formatPickVerdict(prob, Number(initOdds), sharpProb) : `<span class="muted small">Type SportyBet odds</span>`;

    return `
      <tr>
        <td>
          <div class="small">${dayBadgeHTML(p)}<strong>${esc(formatKickoffLabel(p))}</strong></div>
          <div class="muted small">${esc(p.league_name)}</div>
        </td>
        <td>
          <div class="table-matchup-stack">
            ${teamStackHTML(p.league, p.home, p.home_logo, 44, "compact")}
            <span class="center-vs">vs</span>
            ${teamStackHTML(p.league, p.away, p.away_logo, 44, "compact")}
          </div>
        </td>
        <td><span class="mkt-tag">${esc(p.market)}</span></td>
        <td><strong>${esc(selLabel)}</strong></td>
        <td class="num tabular"><strong>${p.prob_pct}%</strong></td>
        <td class="num tabular">${p.fair_odds}</td>
        <td class="num">
          <input type="number" step="0.01" min="1.01" placeholder="e.g. 1.65" value="${initOdds}" class="sb-odds-inline" data-pick-odds="${idx}" aria-label="SportyBet odds for ${esc(selLabel)}" />
        </td>
        <td class="num" data-pick-verdict="${idx}">${evHTML}</td>
        <td class="num">
          <button class="btn-mini" data-add-pick="${idx}">+ Slip</button>
        </td>
      </tr>
    `;
  }).join("");

  if (mobileWrap) {
    mobileWrap.innerHTML = pageItems.map((p, idx) => {
      const selLabel = p.selection || p.label;
      const prob = (p.prob_pct || 0) / 100;
      const sharpProb = p.sharp_pct ? p.sharp_pct / 100 : null;
      const initOdds = (p.has_market_odds === false) ? "" : (p.odds ? Number(p.odds).toFixed(2) : "");
      const evHTML = initOdds ? formatPickVerdict(prob, Number(initOdds), sharpProb) : `<span class="muted small">Enter odds</span>`;

      return `
        <article class="pick-mobile-card">
          <div class="pick-mobile-top">
            <span>${dayBadgeHTML(p)}${esc(p.league_name)}</span>
            <span class="mkt-tag">${esc(p.market)}</span>
          </div>
          <div class="pick-mobile-time">${esc(formatKickoffLabel(p))}</div>
          <div class="pick-mobile-teams">
            ${teamStackHTML(p.league, p.home, p.home_logo, 54)}
            <span class="center-vs">VS</span>
            ${teamStackHTML(p.league, p.away, p.away_logo, 54)}
          </div>
          <div class="pick-mobile-pick">
            <div>
              <div class="pick-sub">Recommended Pick</div>
              <div class="pick-title">${esc(selLabel)}</div>
            </div>
            <div style="text-align:right;">
              <div class="pick-pct">${p.prob_pct}%</div>
              <div class="small muted tabular">Fair ${p.fair_odds}</div>
            </div>
          </div>
          <div class="pick-mobile-controls">
            <input type="number" step="0.01" min="1.01" placeholder="SportyBet odds" value="${initOdds}" class="sb-odds-inline" style="width:100%; text-align:left;" data-m-pick-odds="${idx}" aria-label="SportyBet odds for ${esc(selLabel)}" />
            <div data-m-pick-verdict="${idx}">${evHTML}</div>
            <button class="btn-mini" data-add-pick="${idx}">+ Slip</button>
          </div>
        </article>
      `;
    }).join("");
  }

  const wireOddsInput = (inp, verdictAttr) => {
    const idx = Number(inp.dataset.pickOdds ?? inp.dataset.mPickOdds);
    const p = pageItems[idx];
    const od = parseFloat(inp.value);
    const sharpProb = p.sharp_pct ? p.sharp_pct / 100 : null;
    const html = formatPickVerdict((p.prob_pct || 0) / 100, od, sharpProb);
    const cell = document.querySelector(`[${verdictAttr}="${idx}"]`);
    if (cell) cell.innerHTML = html;
  };

  tbody.querySelectorAll("[data-pick-odds]").forEach((inp) => {
    inp.addEventListener("input", () => wireOddsInput(inp, "data-pick-verdict"));
  });
  if (mobileWrap) {
    mobileWrap.querySelectorAll("[data-m-pick-odds]").forEach((inp) => {
      inp.addEventListener("input", () => wireOddsInput(inp, "data-m-pick-verdict"));
    });
  }

  $$("#view-picks [data-add-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.addPick);
      const p = pageItems[idx];
      const dInp = tbody.querySelector(`[data-pick-odds="${idx}"]`);
      const mInp = mobileWrap ? mobileWrap.querySelector(`[data-m-pick-odds="${idx}"]`) : null;
      const od = parseFloat(mInp?.value) || parseFloat(dInp?.value) || p.odds || p.fair_odds;
      addToSlip({
        fixture_id: p.fixture_id,
        code: p.code,
        date: p.date,
        time: p.time,
        status: p.status,
        league_code: p.league,
        home: p.home,
        away: p.away,
        home_logo: p.home_logo || "",
        away_logo: p.away_logo || "",
        match: `${p.home} vs ${p.away}`,
        league: p.league_name,
        market: p.market,
        selection: p.selection || p.label,
        prob_pct: p.prob_pct,
        fair_odds: p.fair_odds,
        odds: od,
      });
    });
  });
}

/* ---------- Match Detail Modal & Custom Predictor ---------- */
function formBadgesHTML(badges) {
  return (badges || [])
    .slice(-5)
    .map((r) => `<span class="form-dot form-${r}">${r}</span>`)
    .join("");
}

function buildDetailHTML(p, containerId) {
  const mk = p.markets;
  const mo = p.market_odds || {};
  const sp = p.sharp_probs || {};
  const maxMat = Math.max(...mk.score_matrix.flat());

  const hc = mk.handicap || {};
  const marketRows = [
    { market: "1X2", code: "H", label: `${p.home} Win (1)`, prob: mk["1x2"].H.prob, pct: mk["1x2"].H.pct, fair: mk["1x2"].H.fair_odds, sharp: sp.H ? sp.H / 100 : null, odds: mo.H || "" },
    { market: "1X2", code: "D", label: `Draw (X)`, prob: mk["1x2"].D.prob, pct: mk["1x2"].D.pct, fair: mk["1x2"].D.fair_odds, sharp: sp.D ? sp.D / 100 : null, odds: mo.D || "" },
    { market: "1X2", code: "A", label: `${p.away} Win (2)`, prob: mk["1x2"].A.prob, pct: mk["1x2"].A.pct, fair: mk["1x2"].A.fair_odds, sharp: sp.A ? sp.A / 100 : null, odds: mo.A || "" },
    { market: "Double Chance", code: "1X", label: `${p.home} or Draw (1X)`, prob: mk.double_chance["1X"].prob, pct: mk.double_chance["1X"].pct, fair: mk.double_chance["1X"].fair_odds, sharp: sp["1X"] ? sp["1X"] / 100 : null, odds: "" },
    { market: "Double Chance", code: "X2", label: `Draw or ${p.away} (X2)`, prob: mk.double_chance["X2"].prob, pct: mk.double_chance["X2"].pct, fair: mk.double_chance["X2"].fair_odds, sharp: sp.X2 ? sp.X2 / 100 : null, odds: "" },
    { market: "Double Chance", code: "12", label: `${p.home} or ${p.away} (12)`, prob: mk.double_chance["12"].prob, pct: mk.double_chance["12"].pct, fair: mk.double_chance["12"].fair_odds, sharp: sp["12"] ? sp["12"] / 100 : null, odds: "" },
    { market: "Over/Under", code: "O1.5", label: "Over 1.5 Goals", prob: mk.over_under["1.5"].over.prob, pct: mk.over_under["1.5"].over.pct, fair: mk.over_under["1.5"].over.fair_odds, sharp: null, odds: "" },
    { market: "Over/Under", code: "O2.5", label: "Over 2.5 Goals", prob: mk.over_under["2.5"].over.prob, pct: mk.over_under["2.5"].over.pct, fair: mk.over_under["2.5"].over.fair_odds, sharp: sp.O25 ? sp.O25 / 100 : null, odds: mo.O25 || "" },
    { market: "Over/Under", code: "U2.5", label: "Under 2.5 Goals", prob: mk.over_under["2.5"].under.prob, pct: mk.over_under["2.5"].under.pct, fair: mk.over_under["2.5"].under.fair_odds, sharp: sp.U25 ? sp.U25 / 100 : null, odds: mo.U25 || "" },
    { market: "Over/Under", code: "U3.5", label: "Under 3.5 Goals", prob: mk.over_under["3.5"].under.prob, pct: mk.over_under["3.5"].under.pct, fair: mk.over_under["3.5"].under.fair_odds, sharp: null, odds: "" },
    { market: "GG / NG", code: "GG", label: "GG (Both Teams Score)", prob: mk.btts.yes.prob, pct: mk.btts.yes.pct, fair: mk.btts.yes.fair_odds, sharp: null, odds: "" },
    { market: "GG / NG", code: "NG", label: "NG (Clean Sheet / No GG)", prob: mk.btts.no.prob, pct: mk.btts.no.pct, fair: mk.btts.no.fair_odds, sharp: null, odds: "" },
    { market: "Handicap", code: "H0", label: `${p.home} (0 Handicap / DNB)`, prob: mk.dnb.H.prob, pct: mk.dnb.H.pct, fair: mk.dnb.H.fair_odds, sharp: sp.DNB_H ? sp.DNB_H / 100 : null, odds: "" },
    { market: "Handicap", code: "A0", label: `${p.away} (0 Handicap / DNB)`, prob: mk.dnb.A.prob, pct: mk.dnb.A.pct, fair: mk.dnb.A.fair_odds, sharp: sp.DNB_A ? sp.DNB_A / 100 : null, odds: "" },
    ...(hc["H-1.5"] ? [
      { market: "Handicap", code: "H-1.5", label: `${p.home} -1.5 Handicap`, prob: hc["H-1.5"].prob, pct: hc["H-1.5"].pct, fair: hc["H-1.5"].fair_odds, sharp: null, odds: "" },
      { market: "Handicap", code: "A+1.5", label: `${p.away} +1.5 Handicap`, prob: hc["A+1.5"].prob, pct: hc["A+1.5"].pct, fair: hc["A+1.5"].fair_odds, sharp: null, odds: "" },
      { market: "Handicap", code: "H+1.5", label: `${p.home} +1.5 Handicap`, prob: hc["H+1.5"].prob, pct: hc["H+1.5"].pct, fair: hc["H+1.5"].fair_odds, sharp: null, odds: "" },
      { market: "Handicap", code: "A-1.5", label: `${p.away} -1.5 Handicap`, prob: hc["A-1.5"].prob, pct: hc["A-1.5"].pct, fair: hc["A-1.5"].fair_odds, sharp: null, odds: "" },
    ] : []),
  ];

  const rowsHTML = marketRows.map((r, i) => {
    const evCell = formatPickVerdict(r.prob, Number(r.odds), r.sharp);
    return `
      <div class="mkt-row" data-row="${i}">
        <div>
          <div class="small muted">${esc(r.market)}</div>
          <strong>${esc(r.label)}</strong>
        </div>
        <div class="tabular"><strong>${r.pct}%</strong><div class="small muted">Fair ${r.fair}</div></div>
        <div class="hide-sm">
          <input type="number" step="0.01" min="1.01" placeholder="Odds" class="mkt-odds-input" value="${r.odds}" data-odds-idx="${i}" aria-label="SportyBet odds for ${esc(r.label)}" />
        </div>
        <div class="ev-cell" data-ev-idx="${i}">${evCell}</div>
        <button class="btn-mini" data-slip-idx="${i}">+ Slip</button>
      </div>
    `;
  }).join("");

  let matHTML = `<table class="matrix-table"><thead><tr><th>H \\ A</th>${[0,1,2,3,4,5].map(j => `<th>${j}</th>`).join("")}</tr></thead><tbody>`;
  for (let i = 0; i < 6; i++) {
    matHTML += `<tr><th>${i}</th>`;
    for (let j = 0; j < 6; j++) {
      const val = mk.score_matrix[i][j];
      const alpha = maxMat > 0 ? Math.min(0.82, (val / maxMat) * 0.78 + 0.05) : 0.05;
      matHTML += `<td style="background:rgba(181,246,3,${alpha.toFixed(2)}); color:${alpha > 0.45 ? "#071302" : "#f4f7f3"}; font-weight:${alpha > 0.45 ? 700 : 400};">${(val * 100).toFixed(0)}%</td>`;
    }
    matHTML += `</tr>`;
  }
  matHTML += `</tbody></table>`;

  const h2hHTML = (p.h2h && p.h2h.length)
    ? p.h2h.map((g) => `<div style="display:flex; justify-content:space-between; font-size:13px; padding:5px 0; border-bottom:1px solid var(--border);"><span class="muted tabular">${g.date}</span><span>${esc(g.home)} <strong>${g.score}</strong> ${esc(g.away)}</span></div>`).join("")
    : `<p class="muted small">No recent head-to-head games in the last 10 seasons.</p>`;

  const ai = p.ai || null;
  const newsHeadlines = (ai && ai.news_headlines) || [];
  const newsHTML = newsHeadlines.length
    ? `<div class="news-list">${newsHeadlines.map((n) => `
        <a class="news-link" href="${esc(n.url || "#")}" target="_blank" rel="noopener noreferrer">
          <span>${esc(n.headline)}</span>
          <span class="small muted" style="flex-shrink:0;">${esc(n.source || "News")}</span>
        </a>
      `).join("")}</div>`
    : `<p class="muted small">No recent team headlines found for this matchup.</p>`;

  const aiBoxHTML = ai ? `
    <div class="detail-box">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:8px;">
        <h4 style="margin-bottom:0;">Match Outlook &amp; News Check</h4>
        <span class="ev-badge ${ai.risk_level === "High" ? "ev-neg" : (ai.risk_level === "Medium" ? "ev-mid" : "ev-pos")}">Risk: ${esc(ai.risk_level || "Low")}</span>
      </div>
      <p style="font-size:14px; color:var(--text); margin-bottom:8px;">${esc(ai.summary)}</p>
      ${ai.news_alert ? `<div class="news-alert" style="margin-bottom:10px;">${esc(ai.news_alert)}</div>` : ""}
      ${newsHTML}
    </div>
  ` : "";

  const html = `
    <div class="kpi-grid" style="margin-bottom:0;">
      <div class="kpi-box"><div class="kpi-label">Matchup</div><div class="modal-matchup-stack" style="margin-top:8px;">${teamStackHTML(p.league, p.home, p.home_logo, 48)}<span class="center-vs">VS</span>${teamStackHTML(p.league, p.away, p.away_logo, 48)}</div></div>
      <div class="kpi-box"><div class="kpi-label">Expected Score</div><div class="kpi-val text-emerald">${mk.top_scores[0].score}</div><div class="kpi-sub">${(mk.top_scores[0].prob*100).toFixed(0)}% most likely result</div></div>
      <div class="kpi-box"><div class="kpi-label">Expected Total Goals</div><div class="kpi-val">${mk.xg_total.toFixed(1)}</div><div class="kpi-sub">${esc(p.home)} ${mk.xg_home.toFixed(1)} – ${mk.xg_away.toFixed(1)} ${esc(p.away)}</div></div>
      <div class="kpi-box"><div class="kpi-label">Our Top Pick</div><div class="kpi-val" style="font-size:18px; color:var(--emerald);">${esc(plainPickLabel(p.best_pick.market, p.best_pick.label, p.home, p.away))}</div><div class="kpi-sub">${p.best_pick.prob_pct}% chance to win</div></div>
    </div>

    ${aiBoxHTML}

    <div class="detail-box" id="${containerId}-lineups-box">
      <h4>Lineups &amp; Injury Report</h4>
      <p class="muted small">Checking ESPN pre-match lineups &amp; injuries...</p>
    </div>

    <div class="detail-grid">
      <div class="detail-box">
        <h4>All Bet Options &amp; SportyBet Odds Checker</h4>
        <div class="mkt-rows" id="${containerId}-rows">${rowsHTML}</div>
      </div>

      <div style="display:flex; flex-direction:column; gap:14px;">
        <div class="detail-box">
          <h4>Recent Form (Last 5 Games)</h4>
          <div style="display:flex; flex-direction:column; gap:10px;">
            <div>
              <div style="display:flex; justify-content:space-between; margin-bottom:4px;"><strong>${esc(p.home)}</strong><span class="small muted">Avg ${p.form.home_all.gf_avg} goals scored</span></div>
              <div class="form-strip">${formBadgesHTML(p.form.home_all.badges)}</div>
            </div>
            <div>
              <div style="display:flex; justify-content:space-between; margin-bottom:4px;"><strong>${esc(p.away)}</strong><span class="small muted">Avg ${p.form.away_all.gf_avg} goals scored</span></div>
              <div class="form-strip">${formBadgesHTML(p.form.away_all.badges)}</div>
            </div>
          </div>
        </div>

        <div class="detail-box">
          <h4>Chance of Each Exact Score (%)</h4>
          ${matHTML}
        </div>

        <div class="detail-box">
          <h4>Past Meetings (Head-to-Head)</h4>
          ${h2hHTML}
        </div>
      </div>
    </div>
  `;

  return { html, marketRows };
}

function wireDetailInteractions(containerEl, p, marketRows) {
  containerEl.querySelectorAll("[data-odds-idx]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const idx = Number(inp.dataset.oddsIdx);
      const r = marketRows[idx];
      const od = parseFloat(inp.value);
      const cell = containerEl.querySelector(`[data-ev-idx="${idx}"]`);
      cell.innerHTML = formatPickVerdict(r.prob, od, r.sharp);
    });
  });

  containerEl.querySelectorAll("[data-slip-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.slipIdx);
      const r = marketRows[idx];
      const inp = containerEl.querySelector(`[data-odds-idx="${idx}"]`);
      const od = parseFloat(inp?.value) || r.fair;
      addToSlip({
        fixture_id: p.id || null,
        code: r.code,
        date: p.date || "",
        time: p.time || "",
        status: p.status || "pre",
        league_code: p.league || "",
        home: p.home,
        away: p.away,
        home_logo: p.home_logo || "",
        away_logo: p.away_logo || "",
        match: `${p.home} vs ${p.away}`,
        league: p.league_name,
        market: r.market,
        selection: r.label,
        prob_pct: r.pct,
        fair_odds: r.fair,
        odds: od,
      });
    });
  });
}

function parseEspnSummaryJS(data) {
  const rosters = { home: null, away: null };
  (data.rosters || []).forEach((tr) => {
    const side = (tr.homeAway || "").toLowerCase();
    if (side !== "home" && side !== "away") return;
    const starters = [];
    (tr.roster || []).forEach((entry) => {
      const ath = entry.athlete || {};
      const name = (ath.shortName || ath.displayName || "").trim();
      if (!name) return;
      if (entry.starter) {
        starters.push({
          name,
          jersey: String(entry.jersey || ""),
          pos: ((entry.position || {}).abbreviation || "").trim(),
        });
      }
    });
    rosters[side] = { formation: (tr.formation || "").trim(), starters: starters.slice(0, 11) };
  });
  const injuries = [];
  (data.injuries || []).forEach((grp) => {
    const tName = ((grp.team || {}).displayName || "").trim();
    (grp.injuries || []).forEach((inj) => {
      const ath = inj.athlete || {};
      const pname = (ath.shortName || ath.displayName || "").trim();
      if (pname) injuries.push({ team: tName, player: pname, status: inj.status || "Out / Doubtful" });
    });
  });
  const homeOk = Boolean(rosters.home && rosters.home.starters.length >= 7);
  const awayOk = Boolean(rosters.away && rosters.away.starters.length >= 7);
  return { lineups_confirmed: homeOk && awayOk, rosters, injuries: injuries.slice(0, 12) };
}

async function fetchAndRenderMatchLineups(p) {
  const box = $("#modal-lineups-box");
  if (!box) return;
  const parts = String(p.id || "").split("-");
  const espnId = parts[parts.length - 1];
  if (!/^\d{5,}$/.test(espnId)) {
    box.innerHTML = `<h4>Lineups &amp; Injury Report</h4><p class="muted small">Lineups are released ~45–60 minutes before kickoff.</p>`;
    return;
  }
  const cacheKey = `${p.league}:${espnId}`;
  try {
    let summary = state.lineupsCache[cacheKey];
    if (!summary) {
      if (!state.staticMode) {
        summary = await apiGet(`api/event_summary?league=${encodeURIComponent(p.league)}&event_id=${encodeURIComponent(espnId)}`);
      } else {
        await ensureRatingsLoaded();
        const slug = (state.espnSlugs || {})[p.league];
        if (!slug) throw new Error("No slug");
        const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/summary?event=${espnId}`);
        if (!res.ok) throw new Error("Summary HTTP " + res.status);
        summary = parseEspnSummaryJS(await res.json());
      }
      state.lineupsCache[cacheKey] = summary;
    }
    if (!box.isConnected) return;
    if (!summary.lineups_confirmed && !(summary.injuries && summary.injuries.length)) {
      box.innerHTML = `<h4>Lineups &amp; Injury Report</h4><p class="muted small">Confirmed Starting XIs are not published yet (usually released 45–60 mins before kickoff).</p>`;
      return;
    }
    const renderSide = (title, info) => {
      if (!info || !info.starters.length) return `<div class="lineup-col"><h5>${esc(title)}</h5><p class="muted small">Pending</p></div>`;
      return `
        <div class="lineup-col">
          <h5>${esc(title)} ${info.formation ? `<span class="mkt-tag">${esc(info.formation)}</span>` : ""}</h5>
          <ul class="lineup-list">
            ${info.starters.map((pl) => `<li>${pl.jersey ? `#${esc(pl.jersey)} ` : ""}${esc(pl.name)} ${pl.pos ? `<span class="muted">(${esc(pl.pos)})</span>` : ""}</li>`).join("")}
          </ul>
        </div>
      `;
    };
    const injHTML = summary.injuries && summary.injuries.length
      ? `<div class="news-alert" style="margin-top:10px;">Absences / Injuries: ${summary.injuries.map((x) => `${esc(x.player)} (${esc(x.status)})`).join(", ")}</div>`
      : "";
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">
        <h4 style="margin-bottom:0;">Starting Lineups &amp; Injuries</h4>
        ${summary.lineups_confirmed ? `<span class="day-tag day-today">Lineups Confirmed</span>` : `<span class="conf-badge conf-low">Early Team Notes</span>`}
      </div>
      <div class="lineup-grid">
        ${renderSide(p.home, summary.rosters && summary.rosters.home)}
        ${renderSide(p.away, summary.rosters && summary.rosters.away)}
      </div>
      ${injHTML}
    `;
  } catch (_) {
    if (box.isConnected) {
      box.innerHTML = `<h4>Lineups &amp; Injury Report</h4><p class="muted small">Lineups are not available yet for this fixture.</p>`;
    }
  }
}

function openMatchModal(p) {
  $("#modal-league").textContent = `${p.league_name} · ${p.status === "in" ? `LIVE ${p.clock || ""}` : formatMatchDate(p.date, p.time)}`;
  $("#modal-title").textContent = p.status === "in" && p.home_score !== null
    ? `${p.home} ${p.home_score} - ${p.away_score} ${p.away}`
    : `${p.home} vs ${p.away}`;
  $("#modal-meta").textContent = p.referee ? `Referee: ${p.referee}` : `Confidence: ${p.confidence.label}`;
  const body = $("#modal-body");
  const { html, marketRows } = buildDetailHTML(p, "modal");
  body.innerHTML = html;
  wireDetailInteractions(body, p, marketRows);
  $("#match-modal").hidden = false;
  fetchAndRenderMatchLineups(p);
}

function closeModal() {
  $("#match-modal").hidden = true;
}

/* ---------- Client-Side Predictor & Live ESPN Sync ---------- */
function poissonPmf(k, lam) {
  if (lam <= 0) return k === 0 ? 1 : 0;
  let fact = 1;
  for (let i = 2; i <= k; i++) fact *= i;
  return Math.exp(-lam) * Math.pow(lam, k) / fact;
}

function dixonColesTau(x, y, lam, mu, rho) {
  if (x === 0 && y === 0) return 1 - lam * mu * rho;
  if (x === 0 && y === 1) return 1 + lam * rho;
  if (x === 1 && y === 0) return 1 + mu * rho;
  if (x === 1 && y === 1) return 1 - rho;
  return 1;
}

async function ensureRatingsLoaded() {
  if (state.ratings) return;
  const data = await apiGet("api_data/ratings.json");
  state.ratings = data.leagues || {};
  state.espnSlugs = data.espn_slugs || {};
  state.teamAliases = data.team_aliases || {};
}

function buildPredictionFromRatings(league, home, away, odds = null) {
  const lg = state.ratings && state.ratings[league];
  if (!lg || !lg.teams[home] || !lg.teams[away]) return null;
  const ht = lg.teams[home];
  const at = lg.teams[away];
  const ah = 0.60 * ht.att_h + 0.40 * ht.att_all;
  const dh = 0.60 * ht.def_h + 0.40 * ht.def_all;
  const aa = 0.60 * at.att_a + 0.40 * at.att_all;
  const da = 0.60 * at.def_a + 0.40 * at.def_all;

  const eloDiff = (ht.elo - at.elo) / 400.0;
  const eloFactor = Math.exp(0.035 * Math.max(-1.8, Math.min(1.8, eloDiff)));
  const lamH = Math.max(0.25, Math.min(4.2, ah * da * lg.avg_home_goals * eloFactor));
  const lamA = Math.max(0.20, Math.min(3.8, (aa * dh * lg.avg_away_goals) / eloFactor));

  const maxG = 8;
  const pmfH = Array.from({ length: maxG + 1 }, (_, i) => poissonPmf(i, lamH));
  const pmfA = Array.from({ length: maxG + 1 }, (_, j) => poissonPmf(j, lamA));
  const mat = [];
  let total = 0;
  for (let i = 0; i <= maxG; i++) {
    const row = [];
    for (let j = 0; j <= maxG; j++) {
      const p = Math.max(0, pmfH[i] * pmfA[j] * dixonColesTau(i, j, lamH, lamA, lg.rho));
      row.push(p);
      total += p;
    }
    mat.push(row);
  }
  let pH = 0, pD = 0, pA = 0, pBtts = 0, pHMinus15 = 0, pAMinus15 = 0;
  const ou = { "0.5": 0, "1.5": 0, "2.5": 0, "3.5": 0, "4.5": 0 };
  const scores = [];
  for (let i = 0; i <= maxG; i++) {
    for (let j = 0; j <= maxG; j++) {
      const p = total > 0 ? mat[i][j] / total : 0;
      mat[i][j] = p;
      if (i > j) pH += p;
      else if (i === j) pD += p;
      else pA += p;
      if (i - j >= 2) pHMinus15 += p;
      if (j - i >= 2) pAMinus15 += p;
      if (i > 0 && j > 0) pBtts += p;
      const tot = i + j;
      for (const line of Object.keys(ou)) {
        if (tot > Number(line)) ou[line] += p;
      }
      if (i <= 5 && j <= 5) scores.push({ score: `${i}-${j}`, home: i, away: j, prob: Number(p.toFixed(4)) });
    }
  }
  scores.sort((a, b) => b.prob - a.prob);
  const entry = (p) => {
    const pc = Math.max(0.001, Math.min(0.999, p));
    return { prob: Number(pc.toFixed(4)), pct: Number((pc * 100).toFixed(1)), fair_odds: Number((1 / pc).toFixed(2)) };
  };
  const pDnbH = (pH + pA) > 0 ? pH / (pH + pA) : 0.5;
  const pDnbA = (pH + pA) > 0 ? pA / (pH + pA) : 0.5;
  const markets = {
    xg_home: Number(lamH.toFixed(2)),
    xg_away: Number(lamA.toFixed(2)),
    xg_total: Number((lamH + lamA).toFixed(2)),
    "1x2": { H: entry(pH), D: entry(pD), A: entry(pA) },
    double_chance: { "1X": entry(pH + pD), X2: entry(pD + pA), "12": entry(pH + pA) },
    btts: { yes: entry(pBtts), no: entry(1 - pBtts) },
    dnb: { H: entry(pDnbH), A: entry(pDnbA) },
    handicap: {
      "H-1.5": entry(pHMinus15),
      "A+1.5": entry(1 - pHMinus15),
      "A-1.5": entry(pAMinus15),
      "H+1.5": entry(1 - pAMinus15),
      H0: entry(pDnbH),
      A0: entry(pDnbA),
    },
    over_under: Object.fromEntries(Object.entries(ou).map(([ln, p]) => [ln, { over: entry(p), under: entry(1 - p) }])),
    top_scores: scores.slice(0, 6),
    score_matrix: mat.slice(0, 6).map((r) => r.slice(0, 6).map((v) => Number(v.toFixed(4)))),
  };

  const cands = [
    ["1X2", "H", `${home} Win`, markets["1x2"].H.prob],
    ["1X2", "D", "Draw", markets["1x2"].D.prob],
    ["1X2", "A", `${away} Win`, markets["1x2"].A.prob],
    ["Double Chance", "1X", `${home} or Draw (1X)`, markets.double_chance["1X"].prob],
    ["Double Chance", "X2", `Draw or ${away} (X2)`, markets.double_chance.X2.prob],
    ["Over/Under", "O2.5", "Over 2.5 Goals", markets.over_under["2.5"].over.prob],
    ["Over/Under", "U2.5", "Under 2.5 Goals", markets.over_under["2.5"].under.prob],
    ["BTTS", "Yes", "BTTS: Yes", markets.btts.yes.prob],
    ["BTTS", "No", "BTTS: No", markets.btts.no.prob],
  ];
  let pool = cands.filter((c) => c[3] >= 0.58);
  if (!pool.length) pool = cands;
  pool.sort((a, b) => b[3] - a[3]);
  const best = pool[0];

  const probs = [markets["1x2"].H.prob, markets["1x2"].D.prob, markets["1x2"].A.prob].sort((a, b) => b - a);
  const minW = Math.min(ht.w, at.w);
  let confLabel = "Low", confScore = Math.max(32, Math.round(35 + probs[0] * 35));
  if (probs[0] >= 0.56 && minW >= 6) {
    confLabel = "High";
    confScore = Math.min(95, Math.round(55 + probs[0] * 40));
  } else if (probs[0] >= 0.46 && (probs[0] - probs[1]) >= 0.12 && minW >= 3) {
    confLabel = "Medium";
    confScore = Math.min(82, Math.round(45 + probs[0] * 38));
  }

  const valueBets = [];
  if (odds) {
    const checkMap = [
      ["1X2", "H", `${home} Win`, markets["1x2"].H.prob, odds.H],
      ["1X2", "D", "Draw", markets["1x2"].D.prob, odds.D],
      ["1X2", "A", `${away} Win`, markets["1x2"].A.prob, odds.A],
    ];
    checkMap.forEach(([mkt, code, label, prob, od]) => {
      if (!od || od <= 1.0) return;
      const ev = prob * od - 1;
      const edge = prob - 1 / od;
      if (ev >= 0.035 && edge >= 0.02) {
        valueBets.push({
          market: mkt,
          code,
          label,
          prob_pct: Number((prob * 100).toFixed(1)),
          fair_odds: Number((1 / Math.max(0.01, prob)).toFixed(2)),
          odds: Number(od.toFixed(2)),
          ev_pct: Number((ev * 100).toFixed(1)),
          edge_pct: Number((edge * 100).toFixed(1)),
          sharp_aligned: true,
          is_value: true,
        });
      }
    });
  }

  const pairKey = [home, away].sort().join("||");
  return {
    league,
    league_name: lg.name,
    home,
    away,
    min_team_weight: minW,
    markets,
    sharp_probs: {},
    confidence: { label: confLabel, score: confScore },
    best_pick: {
      market: best[0],
      code: best[1],
      label: best[2],
      prob_pct: Number((best[3] * 100).toFixed(1)),
      fair_odds: Number((1 / Math.max(0.01, best[3])).toFixed(2)),
    },
    value_bets: valueBets,
    ratings: {
      home_elo: ht.elo,
      away_elo: at.elo,
      home_attack: Number(ht.att_all.toFixed(2)),
      home_defense: Number(ht.def_all.toFixed(2)),
      away_attack: Number(at.att_all.toFixed(2)),
      away_defense: Number(at.def_all.toFixed(2)),
    },
    form: { home_all: ht.form, away_all: at.form },
    h2h: (lg.h2h && lg.h2h[pairKey]) || [],
  };
}

function cleanTeamKey(name) {
  return String(name || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s&-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function mapEspnTeamJS(rawName, leagueTeams) {
  if (!rawName) return rawName;
  if (leagueTeams && leagueTeams.includes(rawName)) return rawName;
  const key = cleanTeamKey(rawName);
  if (state.teamAliases && state.teamAliases[key]) {
    const mapped = state.teamAliases[key];
    if (!leagueTeams || leagueTeams.includes(mapped)) return mapped;
  }
  if (leagueTeams) {
    const byClean = new Map(leagueTeams.map((t) => [cleanTeamKey(t), t]));
    if (byClean.has(key)) return byClean.get(key);
    const stripped = key.replace(/\b(fc|afc|sc|cf|as|aj|rc|sv|tsg|vfb|pec|city|united|town|rovers|wanderers|athletic|albion)\b/g, "").replace(/\s+/g, " ").trim();
    if (byClean.has(stripped)) return byClean.get(stripped);
    for (const [kc, orig] of byClean.entries()) {
      if (stripped.length >= 4 && (stripped === kc || key.includes(kc))) return orig;
    }
  }
  return rawName;
}

function americanToDecimalJS(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim().toUpperCase();
  if (!s) return null;
  if (s === "EVEN" || s === "EV") return 2.0;
  const num = Number(s);
  if (Number.isNaN(num)) return null;
  if (num >= 100) return Number((1 + num / 100).toFixed(2));
  if (num <= -100) return Number((1 + 100 / Math.abs(num)).toFixed(2));
  return null;
}

function rebuildDerivedPicks() {
  const today = localIsoDate(0);
  const tomorrow = localIsoDate(1);
  const leagueFilter = $("#picks-league") ? $("#picks-league").value : "ALL";
  const searchQ = $("#picks-search") ? ($("#picks-search").value || "").trim().toLowerCase() : "";

  const activePool = (state.upcoming || []).filter((m) => {
    if (m.status === "post") return false;
    if (m.status === "pre" && (m.date || "") < today) return false;
    if (leagueFilter !== "ALL" && m.league !== leagueFilter) return false;
    if (searchQ) {
      const hay = `${m.home} ${m.away} ${m.league_name} ${m.league}`.toLowerCase();
      if (!hay.includes(searchQ)) return false;
    }
    return true;
  });

  const todayCount = activePool.filter((m) => matchesTimingFilter(m, "today", today, tomorrow)).length;
  const tomorrowCount = activePool.filter((m) => matchesTimingFilter(m, "tomorrow", today, tomorrow)).length;
  const futureCount = activePool.filter((m) => matchesTimingFilter(m, "future", today, tomorrow)).length;
  if ($("#picks-cnt-today")) $("#picks-cnt-today").textContent = todayCount;
  if ($("#picks-cnt-tomorrow")) $("#picks-cnt-tomorrow").textContent = tomorrowCount;
  if ($("#picks-cnt-future")) $("#picks-cnt-future").textContent = futureCount;

  const badge = $("#picks-daily-badge");
  if (badge) {
    const niceDate = new Date(`${today}T12:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
    badge.textContent = todayCount > 0
      ? `Today · ${niceDate} (${todayCount} live/today)`
      : `Daily Picks · ${niceDate}`;
  }

  const byMarket = {
    "1X2": [],
    "Double Chance": [],
    "Over/Under": [],
    "GG / NG": [],
    Handicap: [],
  };
  const singles = [];
  const preds = activePool.filter((m) => matchesTimingFilter(m, state.picksTimeFilter, today, tomorrow));

  preds.forEach((p) => {
    const minW = p.min_team_weight ?? 8.0;
    if (minW < 4.0) return;

    const dayTier = fixtureDayTier(p, today, tomorrow);
    const mk = p.markets;
    const sp = p.sharp_probs || {};
    const mo = p.market_odds || {};
    const hc = mk.handicap || {};

    (p.value_bets || []).forEach((vb) => {
      const valScore = (vb.ev_pct || 0) + (vb.sharp_aligned === false ? -8.0 : 5.0) + (minW >= 8.0 ? 2.0 : 0.0);
      singles.push({
        fixture_id: p.id, date: p.date, time: p.time, status: p.status || "pre", day_tier: dayTier,
        league: p.league, league_name: p.league_name, home: p.home, away: p.away,
        match: `${p.home} vs ${p.away}`,
        score: valScore,
        ...vb,
      });
    });

    const marketDefs = {
      "1X2": [
        ["H", `${p.home} Win (1)`, mk["1x2"].H.prob, sp.H ?? null, mo.H || null, 0.52],
        ["A", `${p.away} Win (2)`, mk["1x2"].A.prob, sp.A ?? null, mo.A || null, 0.52],
      ],
      "Double Chance": [
        ["1X", `${p.home} or Draw (1X)`, mk.double_chance["1X"].prob, sp["1X"] ?? null, null, 0.72],
        ["X2", `Draw or ${p.away} (X2)`, mk.double_chance.X2.prob, sp.X2 ?? null, null, 0.72],
      ],
      "Over/Under": [
        ["O1.5", "Over 1.5 Goals", mk.over_under["1.5"].over.prob, null, null, 0.72],
        ["O2.5", "Over 2.5 Goals", mk.over_under["2.5"].over.prob, sp.O25 ?? null, mo.O25 || null, 0.56],
        ["U2.5", "Under 2.5 Goals", mk.over_under["2.5"].under.prob, sp.U25 ?? null, mo.U25 || null, 0.56],
        ["U3.5", "Under 3.5 Goals", mk.over_under["3.5"].under.prob, null, null, 0.72],
      ],
      "GG / NG": [
        ["GG", "GG (Both Teams Score)", mk.btts.yes.prob, null, null, 0.56],
        ["NG", "NG (Clean Sheet / No GG)", mk.btts.no.prob, null, null, 0.56],
      ],
      Handicap: [
        ["H-1.5", `${p.home} -1.5 Handicap`, (hc["H-1.5"] || {}).prob || 0, null, null, 0.46],
        ["A+1.5", `${p.away} +1.5 Handicap`, (hc["A+1.5"] || {}).prob || 0, null, null, 0.72],
        ["A-1.5", `${p.away} -1.5 Handicap`, (hc["A-1.5"] || {}).prob || 0, null, null, 0.46],
        ["H+1.5", `${p.home} +1.5 Handicap`, (hc["H+1.5"] || {}).prob || 0, null, null, 0.72],
        ["H0", `${p.home} (0 Handicap / DNB)`, mk.dnb.H.prob, sp.DNB_H ?? null, null, 0.65],
        ["A0", `${p.away} (0 Handicap / DNB)`, mk.dnb.A.prob, sp.DNB_A ?? null, null, 0.65],
      ],
    };

    Object.entries(marketDefs).forEach(([mktName, opts]) => {
      let best = null;
      let bestScore = -1.0;
      opts.forEach(([code, sel, prob, sharpPct, mktOd, minP]) => {
        if (prob < minP) return;
        const sharpP = sharpPct !== null && sharpPct !== undefined ? sharpPct / 100.0 : null;
        const calProb = sharpP !== null ? (0.65 * prob + 0.35 * sharpP) : prob;
        if (calProb < minP) return;
        const sharpBonus = (sharpP !== null && Math.abs(prob - sharpP) <= 0.05) ? 0.02 : 0.0;
        const sc = calProb + sharpBonus + (minW >= 8.0 ? 0.01 : 0.0);
        if (sc > bestScore) {
          bestScore = sc;
          best = { code, sel, calProb, sharpPct, mktOd, sc };
        }
      });
      if (best) {
        byMarket[mktName].push({
          fixture_id: p.id, date: p.date, time: p.time, status: p.status || "pre", day_tier: dayTier,
          league: p.league, league_name: p.league_name, home: p.home, away: p.away,
          home_logo: p.home_logo || "", away_logo: p.away_logo || "",
          match: `${p.home} vs ${p.away}`,
          market: mktName, code: best.code, selection: best.sel,
          prob_pct: Number((best.calProb * 100.0).toFixed(1)),
          sharp_pct: best.sharpPct,
          fair_odds: Number((1 / Math.max(0.01, best.calProb)).toFixed(2)),
          odds: best.mktOd || Number((1 / Math.max(0.01, best.calProb)).toFixed(2)),
          has_market_odds: best.mktOd !== null,
          _score: best.sc,
        });
      }
    });
  });

  Object.keys(byMarket).forEach((m) => {
    byMarket[m].sort((a, b) => (b.day_tier - a.day_tier) || (b._score - a._score));
    byMarket[m] = byMarket[m].slice(0, 40);
  });

  const safeLegs = [];
  const usedFixtures = new Set();
  const order = ["1X2", "Over/Under", "GG / NG", "Handicap", "Double Chance"];
  const idxs = Object.fromEntries(order.map((m) => [m, 0]));
  while (safeLegs.length < 50) {
    let added = false;
    for (const mkt of order) {
      const lst = byMarket[mkt];
      while (idxs[mkt] < lst.length && usedFixtures.has(lst[idxs[mkt]].fixture_id)) idxs[mkt] += 1;
      if (idxs[mkt] < lst.length) {
        const pick = lst[idxs[mkt]];
        idxs[mkt] += 1;
        usedFixtures.add(pick.fixture_id);
        safeLegs.push(pick);
        added = true;
        if (safeLegs.length >= 50) break;
      }
    }
    if (!added) break;
  }

  safeLegs.sort((a, b) => (b.day_tier - a.day_tier) || (b.prob_pct - a.prob_pct));
  singles.sort((a, b) => (b.day_tier - a.day_tier) || (b.score - a.score));

  const buildT = (baseTitle, legs) => {
    const combProb = legs.reduce((a, l) => a * (l.prob_pct / 100), 1);
    const hasPresent = legs.some((l) => l.day_tier >= 2);
    const allPresent = legs.every((l) => l.day_tier >= 2);
    const title = allPresent ? `Today's ${baseTitle}` : baseTitle;
    const subLabel = allPresent
      ? "Built from today's live & upcoming games"
      : (hasPresent ? "Today's games first + next upcoming" : "Upcoming schedule");
    return {
      title,
      subtitle: `${subLabel} · ${Number((combProb * 100).toFixed(1))}% chance all win`,
      legs_count: legs.length,
      combined_prob_pct: Number((combProb * 100).toFixed(1)),
      breakeven_odds: Number((1 / Math.max(0.01, combProb)).toFixed(2)),
      items: legs.map((lg) => ({
        fixture_id: lg.fixture_id, date: lg.date, time: lg.time, status: lg.status,
        code: lg.code,
        league_code: lg.league, home: lg.home, away: lg.away,
        home_logo: lg.home_logo || "", away_logo: lg.away_logo || "",
        match: lg.match, league: lg.league_name,
        market: lg.market, selection: lg.selection, prob_pct: lg.prob_pct,
        fair_odds: lg.fair_odds, odds: lg.odds,
      })),
    };
  };

  const bankerPool = [...byMarket["Double Chance"], ...byMarket["Over/Under"].filter((x) => x.code === "O1.5" || x.code === "U3.5")]
    .sort((a, b) => (b.day_tier - a.day_tier) || (b.prob_pct - a.prob_pct));
  const bankerLegs = [];
  const bSeen = new Set();
  for (const lg of bankerPool) {
    if (!bSeen.has(lg.fixture_id)) {
      bSeen.add(lg.fixture_id);
      bankerLegs.push(lg);
    }
    if (bankerLegs.length === 2) break;
  }

  const tickets = [];
  if (bankerLegs.length >= 2) tickets.push(buildT("2-Game Safe Slip", bankerLegs));
  if (safeLegs.length >= 3) tickets.push(buildT("3-Game Mixed Slip", safeLegs.slice(0, 3)));
  if (safeLegs.length >= 4) tickets.push(buildT("4-Game Multi-Market Slip", safeLegs.slice(0, 4)));

  state.sportybet = { singles: singles.slice(0, 25), safe_legs: safeLegs, by_market: byMarket, suggested_tickets: tickets };
}

function buildCustomSlip() {
  const risk = $("#csb-risk") ? $("#csb-risk").value : "balanced";
  const count = Math.max(2, Math.min(5, Number($("#csb-count") ? $("#csb-count").value : 3) || 3));
  const timing = $("#csb-timing") ? $("#csb-timing").value : "all";
  const today = localIsoDate(0);
  const tomorrow = localIsoDate(1);

  const poolMatches = (state.upcoming || []).filter((m) => {
    if (m.status === "post") return false;
    if (m.status === "pre" && (m.date || "") < today) return false;
    return matchesTimingFilter(m, timing, today, tomorrow);
  });

  if (!poolMatches.length) {
    toast("No matches found for that timing window");
    return;
  }

  const candidates = [];
  poolMatches.forEach((p) => {
    const mk = p.markets;
    const hc = mk.handicap || {};
    const mo = p.market_odds || {};
    const tier = fixtureDayTier(p, today, tomorrow);
    let opts = [];
    if (risk === "safe") {
      opts = [
        ["Double Chance", "1X", `${p.home} or Draw (1X)`, mk.double_chance["1X"].prob, null],
        ["Double Chance", "X2", `Draw or ${p.away} (X2)`, mk.double_chance.X2.prob, null],
        ["Over/Under", "O1.5", "Over 1.5 Goals", mk.over_under["1.5"].over.prob, null],
        ["Over/Under", "U3.5", "Under 3.5 Goals", mk.over_under["3.5"].under.prob, null],
        ["Handicap", "H+1.5", `${p.home} +1.5 Handicap`, (hc["H+1.5"] || {}).prob || 0, null],
        ["Handicap", "A+1.5", `${p.away} +1.5 Handicap`, (hc["A+1.5"] || {}).prob || 0, null],
      ].filter((o) => o[3] >= 0.72);
    } else if (risk === "upside") {
      opts = [
        ["1X2", "H", `${p.home} Win (1)`, mk["1x2"].H.prob, mo.H || null],
        ["1X2", "A", `${p.away} Win (2)`, mk["1x2"].A.prob, mo.A || null],
        ["Over/Under", "O2.5", "Over 2.5 Goals", mk.over_under["2.5"].over.prob, mo.O25 || null],
        ["GG / NG", "GG", "GG (Both Teams Score)", mk.btts.yes.prob, null],
        ["Handicap", "H-1.5", `${p.home} -1.5 Handicap`, (hc["H-1.5"] || {}).prob || 0, null],
        ["Handicap", "A-1.5", `${p.away} -1.5 Handicap`, (hc["A-1.5"] || {}).prob || 0, null],
      ].filter((o) => o[3] >= 0.44);
    } else {
      opts = [
        ["1X2", "H", `${p.home} Win (1)`, mk["1x2"].H.prob, mo.H || null],
        ["1X2", "A", `${p.away} Win (2)`, mk["1x2"].A.prob, mo.A || null],
        ["Double Chance", "1X", `${p.home} or Draw (1X)`, mk.double_chance["1X"].prob, null],
        ["Double Chance", "X2", `Draw or ${p.away} (X2)`, mk.double_chance.X2.prob, null],
        ["Over/Under", "O1.5", "Over 1.5 Goals", mk.over_under["1.5"].over.prob, null],
        ["Over/Under", "O2.5", "Over 2.5 Goals", mk.over_under["2.5"].over.prob, mo.O25 || null],
        ["GG / NG", "GG", "GG (Both Teams Score)", mk.btts.yes.prob, null],
        ["Handicap", "H0", `${p.home} (0 Handicap / DNB)`, mk.dnb.H.prob, null],
        ["Handicap", "A0", `${p.away} (0 Handicap / DNB)`, mk.dnb.A.prob, null],
      ].filter((o) => o[3] >= 0.56);
    }

    if (!opts.length) return;
    opts.sort((a, b) => (risk === "upside" ? Math.abs(b[3] - 0.55) - Math.abs(a[3] - 0.55) : b[3] - a[3]));
    const best = risk === "upside"
      ? opts.reduce((top, cur) => (cur[3] >= 0.45 && cur[3] <= 0.68 && (!top || cur[3] > top[3]) ? cur : top), opts[0])
      : opts[0];
    const prob = best[3];
    const fair = Number((1 / Math.max(0.01, prob)).toFixed(2));
    candidates.push({
      fixture_id: p.id,
      code: best[1],
      date: p.date,
      time: p.time,
      status: p.status || "pre",
      day_tier: tier,
      league_code: p.league,
      home: p.home,
      away: p.away,
      home_logo: p.home_logo || "",
      away_logo: p.away_logo || "",
      match: `${p.home} vs ${p.away}`,
      league: p.league_name,
      market: best[0],
      selection: best[2],
      prob_pct: Number((prob * 100).toFixed(1)),
      fair_odds: fair,
      odds: best[4] || fair,
    });
  });

  candidates.sort((a, b) => (b.day_tier - a.day_tier) || (risk === "upside" ? b.odds - a.odds : b.prob_pct - a.prob_pct));
  const picked = [];
  const used = new Set();
  for (const c of candidates) {
    if (used.has(c.fixture_id)) continue;
    used.add(c.fixture_id);
    picked.push(c);
    if (picked.length >= count) break;
  }

  if (!picked.length) {
    toast("No qualifying picks matched your custom rules");
    return;
  }
  state.slip = picked;
  saveSlipLocal();
  renderSlip();
  openSlipDrawer();
  toast(`Built ${picked.length}-game ${risk} slip`);
}

async function syncLiveWithESPN(silent = false) {
  if (syncLiveWithESPN._busy) return;
  syncLiveWithESPN._busy = true;
  try {
    if (!state.staticMode) {
      const live = await apiGet("api/live");
      if (live.logos) state.logos = { ...state.logos, ...live.logos };
      state.upcoming = filterOutStaleMatches(live.upcoming || []);
      state.recentResults = mergeStoredResults(live.recent_results || []);
      state.picks = live.picks || state.picks;
      state.sportybet = live.sportybet || state.sportybet;
      if (live.rolling_accuracy) {
        state.rollingAccuracy = live.rolling_accuracy;
      }
      renderAll();
      if (!silent) {
        toast(live.new_results_ingested > 0
          ? `Updated live scores & moved ${live.new_results_ingested} finished game(s) to history`
          : "Live games and schedule are up to date");
      }
      return;
    }

    // Static / GitHub Pages mode: query ESPN CORS API directly from browser
    await ensureRatingsLoaded();
    const slugs = state.espnSlugs || {};
    const dateParams = [-1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((off) => localIsoDate(off).replace(/-/g, ""));
    const tasks = [];
    Object.entries(slugs).forEach(([code, slug]) => {
      dateParams.forEach((ds) => {
        tasks.push(
          fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard?dates=${ds}`)
            .then((r) => (r.ok ? r.json() : { events: [] }))
            .then((d) => (d.events || []).map((ev) => ({ ev, code })))
            .catch(() => [])
        );
      });
    });

    const batches = await Promise.all(tasks);
    const seenIds = new Set();
    const activeMap = new Map();
    const finishedList = [];
    const existingByMatch = new Map(state.upcoming.map((m) => [`${m.league}|${m.date}|${m.home}|${m.away}`, m]));
    const today = localIsoDate(0);

    batches.flat().forEach(({ ev, code }) => {
      if (!ev || !ev.id || seenIds.has(ev.id)) return;
      seenIds.add(ev.id);
      const comp = (ev.competitions || [])[0];
      if (!comp) return;
      const comps = comp.competitors || [];
      const hComp = comps.find((c) => c.homeAway === "home");
      const aComp = comps.find((c) => c.homeAway === "away");
      if (!hComp || !aComp) return;

      const leagueTeams = state.teams[code] || Object.keys((state.ratings[code] || {}).teams || {});
      const home = mapEspnTeamJS(hComp.team?.displayName || "", leagueTeams);
      const away = mapEspnTeamJS(aComp.team?.displayName || "", leagueTeams);
      const homeLogo = hComp.team?.logo || "";
      const awayLogo = aComp.team?.logo || "";
      if (homeLogo) { state.logos[code] = state.logos[code] || {}; state.logos[code][home] = homeLogo; }
      if (awayLogo) { state.logos[code] = state.logos[code] || {}; state.logos[code][away] = awayLogo; }

      const dtObj = new Date(ev.date || comp.date);
      if (Number.isNaN(dtObj.getTime())) return;
      const mDate = `${dtObj.getFullYear()}-${String(dtObj.getMonth() + 1).padStart(2, "0")}-${String(dtObj.getDate()).padStart(2, "0")}`;
      const mTime = `${String(dtObj.getHours()).padStart(2, "0")}:${String(dtObj.getMinutes()).padStart(2, "0")}`;

      const st = (ev.status?.type?.state || "pre").toLowerCase();
      const clock = ev.status?.displayClock || "";
      const stDetail = ev.status?.type?.shortDetail || "";
      const hScore = hComp.score !== undefined && hComp.score !== "" ? Number(hComp.score) : null;
      const aScore = aComp.score !== undefined && aComp.score !== "" ? Number(aComp.score) : null;

      let oddsH = null, oddsD = null, oddsA = null;
      if (comp.odds && comp.odds[0]?.moneyline) {
        const ml = comp.odds[0].moneyline;
        oddsH = americanToDecimalJS(ml.home?.close?.odds || ml.home?.open?.odds);
        oddsD = americanToDecimalJS(ml.draw?.close?.odds || ml.draw?.open?.odds);
        oddsA = americanToDecimalJS(ml.away?.close?.odds || ml.away?.open?.odds);
      }

      const key = `${code}|${mDate}|${home}|${away}`;
      const existing = existingByMatch.get(key);

      if (st === "post" && hScore !== null && aScore !== null) {
        const pred = existing || buildPredictionFromRatings(code, home, away);
        if (pred) {
          finishedList.push({
            league: code,
            league_name: pred.league_name,
            date: mDate,
            time: mTime,
            home,
            away,
            home_score: hScore,
            away_score: aScore,
            pick_label: pred.best_pick.label,
            pick_code: pred.best_pick.code,
            pick_prob_pct: pred.best_pick.prob_pct,
            won: gradePick(pred.best_pick.code, hScore, aScore),
          });
        }
        return;
      }

      if (st === "pre" && mDate < today) return;

      const mergedOdds = existing ? { ...existing.market_odds } : {};
      if (!mergedOdds.H && oddsH) mergedOdds.H = oddsH;
      if (!mergedOdds.D && oddsD) mergedOdds.D = oddsD;
      if (!mergedOdds.A && oddsA) mergedOdds.A = oddsA;

      const pred = buildPredictionFromRatings(code, home, away, mergedOdds) || existing;
      if (!pred) return;

      activeMap.set(key, {
        ...pred,
        id: existing?.id || `${code}-${mDate}-${ev.id}`,
        date: mDate,
        time: mTime,
        status: st,
        status_detail: stDetail,
        clock,
        home_score: hScore,
        away_score: aScore,
        home_logo: homeLogo || existing?.home_logo || "",
        away_logo: awayLogo || existing?.away_logo || "",
        ai: existing?.ai || pred.ai || null,
        market_odds: mergedOdds,
      });
    });

    // Keep any CSV-only future matches not marked finished
    const finishedKeys = new Set(finishedList.map((r) => `${r.league}|${r.date}|${r.home}|${r.away}`));
    const storedFinishedKeys = new Set(state.recentResults.map((r) => `${r.league}|${r.date}|${r.home}|${r.away}`));
    existingByMatch.forEach((m, key) => {
      if (!activeMap.has(key) && !finishedKeys.has(key) && !storedFinishedKeys.has(key) && m.date >= today) {
        activeMap.set(key, m);
      }
    });

    const newAdded = saveFinishedToLocalHistory(finishedList);
    state.upcoming = Array.from(activeMap.values()).sort((a, b) => {
      if ((a.status === "in") !== (b.status === "in")) return a.status === "in" ? -1 : 1;
      return `${a.date} ${a.time} ${a.league}`.localeCompare(`${b.date} ${b.time} ${b.league}`);
    });
    rebuildDerivedPicks();
    renderAll();

    if (!silent) {
      toast(newAdded > 0
        ? `Updated live scores & moved ${newAdded} finished game(s) to history`
        : "Live scores and upcoming games updated");
    }
  } catch (e) {
    if (!silent) toast("Could not reach live scoreboard right now");
    console.error(e);
  } finally {
    syncLiveWithESPN._busy = false;
  }
}

/* ---------- Custom Compare Teams ---------- */
async function loadPredictorTeams(league) {
  try {
    let teamList = state.teams[league];
    if (!teamList) {
      const data = await apiGet(`api/teams?league=${encodeURIComponent(league)}`);
      teamList = data.teams;
      state.teams[league] = teamList;
    }
    const opts = teamList.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join("");
    $("#pred-home").innerHTML = opts;
    $("#pred-away").innerHTML = opts;
    if (teamList.length > 1) {
      $("#pred-home").selectedIndex = 0;
      $("#pred-away").selectedIndex = 1;
    }
  } catch (e) {
    toast("Could not load teams");
  }
}

async function runCustomPrediction() {
  const league = $("#pred-league").value;
  const home = $("#pred-home").value;
  const away = $("#pred-away").value;
  if (home === away) {
    toast("Please choose two different teams");
    return;
  }
  const container = $("#predictor-result");
  container.innerHTML = `<div class="empty-state">Calculating match chances...</div>`;
  try {
    let p;
    if (state.staticMode) {
      await ensureRatingsLoaded();
      p = buildPredictionFromRatings(league, home, away);
    } else {
      p = await apiGet(`api/predict?league=${encodeURIComponent(league)}&home=${encodeURIComponent(home)}&away=${encodeURIComponent(away)}`);
    }
    const { html, marketRows } = buildDetailHTML(p, "pred");
    container.innerHTML = `<div style="display:flex; flex-direction:column; gap:16px;">${html}</div>`;
    wireDetailInteractions(container, p, marketRows);
  } catch (e) {
    container.innerHTML = `<div class="empty-state">Could not generate prediction.</div>`;
  }
}

/* ---------- Standings & Accuracy ---------- */
async function loadStandings(league) {
  const tbody = $("#standings-tbody");
  try {
    let data = state.tables[league];
    if (!data) {
      data = await apiGet(`api/table?league=${encodeURIComponent(league)}`);
      state.tables[league] = data;
    }
    const leagueCode = $("#table-league").value || "E0";
    tbody.innerHTML = data.rows.map((r) => `
      <tr>
        <td class="muted tabular">${r.pos}</td>
        <td>${teamStackHTML(leagueCode, r.team, null, 36, "compact")}</td>
        <td class="num tabular">${r.p}</td>
        <td class="num tabular hide-xs">${r.w}</td>
        <td class="num tabular hide-xs">${r.d}</td>
        <td class="num tabular hide-xs">${r.l}</td>
        <td class="num tabular hide-xs">${r.gf}:${r.ga}</td>
        <td class="num tabular">${r.gd > 0 ? "+" : ""}${r.gd}</td>
        <td class="num tabular"><strong>${r.pts}</strong></td>
        <td><div class="form-strip">${formBadgesHTML(r.form)}</div></td>
      </tr>
    `).join("");
  } catch (e) {
    tbody.innerHTML = `<tr><td colspan="10" class="muted" style="text-align:center; padding:24px;">Could not load league table.</td></tr>`;
  }
}

async function loadBacktest() {
  try {
    const bt = state.backtest || await apiGet("api/backtest");
    state.backtest = bt;

    $("#bt-kpi-grid").innerHTML = `
      <div class="kpi-box"><div class="kpi-label">Matches Tested</div><div class="kpi-val">${bt.matches_tested.toLocaleString()}</div><div class="kpi-sub">${esc(bt.period)}</div></div>
      <div class="kpi-box"><div class="kpi-label">Safe Pick (Win or Draw)</div><div class="kpi-val text-emerald">${bt.acc_dc}%</div><div class="kpi-sub">Double Chance accuracy</div></div>
      <div class="kpi-box"><div class="kpi-label">At Least 2 Goals (O1.5)</div><div class="kpi-val text-emerald">${bt.acc_o15}%</div><div class="kpi-sub">Across 12 leagues</div></div>
      <div class="kpi-box"><div class="kpi-label">Exact Match Winner</div><div class="kpi-val">${bt.acc_1x2}%</div><div class="kpi-sub">vs ${bt.baseline_home_acc}% picking home</div></div>
      <div class="kpi-box"><div class="kpi-label">Over / Under 2.5 Goals</div><div class="kpi-val">${bt.acc_o25}%</div><div class="kpi-sub">Both Teams Score: ${bt.acc_btts}%</div></div>
    `;

    $("#bt-league-tbody").innerHTML = bt.by_league.map((l) => `
      <tr>
        <td><strong>${esc(l.name)}</strong></td>
        <td class="num tabular">${l.matches.toLocaleString()}</td>
        <td class="num tabular">${l.acc_1x2}%</td>
        <td class="num tabular text-emerald">${l.acc_dc}%</td>
        <td class="num tabular">${l.acc_o25}%</td>
      </tr>
    `).join("");

    const yearBody = $("#bt-year-tbody");
    if (yearBody && bt.by_year) {
      yearBody.innerHTML = bt.by_year.slice().reverse().map((y) => `
        <tr>
          <td><strong>${y.year}</strong></td>
          <td class="num tabular">${y.matches.toLocaleString()}</td>
          <td class="num tabular">${y.acc_1x2}%</td>
          <td class="num tabular text-emerald">${y.acc_dc}%</td>
          <td class="num tabular">${y.acc_o25}%</td>
        </tr>
      `).join("");
    }
  } catch (e) {
    toast("Failed to load accuracy stats");
  }
}

/* ---------- Slip Drawer & Saved Slips ---------- */
function saveSlipLocal() {
  localStorage.setItem("pitchiq_slip", JSON.stringify(state.slip));
}

function addToSlip(item) {
  const exists = state.slip.some((s) => s.match === item.match && s.selection === item.selection);
  if (exists) {
    toast("Already on your slip");
    return;
  }
  state.slip.push(item);
  saveSlipLocal();
  renderSlip();
  toast(`Added "${item.selection}" to your slip`);
}

function inferPickCode(it) {
  if (it.code) return it.code;
  const sel = String(it.selection || "");
  if (sel.includes("(1X)")) return "1X";
  if (sel.includes("(X2)")) return "X2";
  if (sel.includes("(12)")) return "12";
  if (sel.includes("Over 1.5")) return "O1.5";
  if (sel.includes("Over 2.5")) return "O2.5";
  if (sel.includes("Under 2.5")) return "U2.5";
  if (sel.includes("Under 3.5")) return "U3.5";
  if (sel.startsWith("GG")) return "GG";
  if (sel.startsWith("NG")) return "NG";
  if (sel.includes("Draw (X)")) return "D";
  const meta = resolveItemTeams(it);
  if (sel.includes("-1.5")) return meta.away && sel.includes(meta.away) ? "A-1.5" : "H-1.5";
  if (sel.includes("+1.5")) return meta.away && sel.includes(meta.away) ? "A+1.5" : "H+1.5";
  if (sel.includes("DNB")) return meta.away && sel.includes(meta.away) ? "A0" : "H0";
  if (sel.includes("(1)")) return "H";
  if (sel.includes("(2)")) return "A";
  return null;
}

function evaluateSlipLeg(it) {
  const code = inferPickCode(it);
  const meta = resolveItemTeams(it);
  const matchKey = `${meta.home}|${meta.away}`.toLowerCase();

  const liveMatch = (state.upcoming || []).find((m) =>
    (it.fixture_id && m.id === it.fixture_id) ||
    (`${m.home}|${m.away}`.toLowerCase() === matchKey && (!it.date || m.date === it.date))
  );
  if (liveMatch && liveMatch.status === "in" && liveMatch.home_score !== null && liveMatch.away_score !== null) {
    const wonNow = code ? gradePick(code, liveMatch.home_score, liveMatch.away_score) : null;
    const scoreStr = `${liveMatch.home_score}-${liveMatch.away_score} ${liveMatch.clock || "LIVE"}`;
    if (wonNow === true) return { state: "won", isFinal: false, text: `LIVE ${scoreStr} · Winning` };
    if (wonNow === false) return { state: "lost", isFinal: false, text: `LIVE ${scoreStr} · Needs goal` };
    return { state: "draw", isFinal: false, text: `LIVE ${scoreStr} · Tied` };
  }

  const finishedMatch = (state.recentResults || []).find((r) =>
    `${r.home}|${r.away}`.toLowerCase() === matchKey && (!it.date || r.date === it.date)
  );
  if (finishedMatch && finishedMatch.home_score !== null && finishedMatch.away_score !== null) {
    const wonFinal = code ? gradePick(code, finishedMatch.home_score, finishedMatch.away_score) : null;
    const scoreStr = `${finishedMatch.home_score}-${finishedMatch.away_score} FT`;
    if (wonFinal === true) return { state: "won", isFinal: true, text: `WON (${scoreStr})` };
    if (wonFinal === false) return { state: "lost", isFinal: true, text: `LOST (${scoreStr})` };
    return { state: "void", isFinal: true, text: `VOID (${scoreStr})` };
  }

  return { state: "pending", isFinal: false, text: formatKickoffLabel(it) || "Scheduled" };
}

function legStatusBadgeHTML(legEval) {
  if (legEval.state === "won") return `<span class="ev-badge ev-pos">${esc(legEval.text)}</span>`;
  if (legEval.state === "lost") return `<span class="ev-badge ev-neg">${esc(legEval.text)}</span>`;
  if (legEval.state === "void" || legEval.state === "draw") return `<span class="ev-badge ev-mid">${esc(legEval.text)}</span>`;
  return `<span class="muted small">${esc(legEval.text)}</span>`;
}

function renderSlip() {
  $("#slip-count").textContent = state.slip.length;
  if ($("#mobile-slip-count")) $("#mobile-slip-count").textContent = state.slip.length;
  const wrap = $("#slip-items");
  if (!state.slip.length) {
    wrap.innerHTML = `<div class="empty-state">Your slip is empty.<br/><span class="small">Click <strong>+ Add to Slip</strong> on any match or ready-made ticket.</span></div>`;
    updateSlipTotals();
    return;
  }
  wrap.innerHTML = state.slip.map((it, i) => {
    const meta = resolveItemTeams(it);
    const legEval = evaluateSlipLeg(it);
    const teamsBlock = meta.home && meta.away
      ? `
        <div class="slip-item-teams">
          <div class="slip-team-side">
            ${teamBadgeHTML(meta.leagueCode, meta.home, meta.homeLogo, 50)}
            <span class="slip-team-name">${esc(meta.home)}</span>
          </div>
          <span class="center-vs">VS</span>
          <div class="slip-team-side">
            ${teamBadgeHTML(meta.leagueCode, meta.away, meta.awayLogo, 50)}
            <span class="slip-team-name">${esc(meta.away)}</span>
          </div>
        </div>
      `
      : `<div class="small muted">${esc(it.match)}</div>`;

    return `
      <div class="slip-item">
        <div class="slip-item-top">
          <span class="small muted">${esc(it.league || "")}${(it.date || it.time) ? ` · ${esc(formatKickoffLabel(it))}` : ""}</span>
          <button class="btn-icon" style="width:26px;height:26px;flex-shrink:0;" data-rm-slip="${i}" aria-label="Remove selection">×</button>
        </div>
        ${teamsBlock}
        <div class="slip-item-pick">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
            <span>${it.market ? `<span class="muted small">${esc(it.market)} · </span>` : ""}<strong>${esc(it.selection)}</strong></span>
            ${legEval.state !== "pending" ? legStatusBadgeHTML(legEval) : ""}
          </div>
        </div>
        <div class="slip-item-controls">
          <span class="tabular muted">${it.prob_pct}% chance · Fair ${it.fair_odds}</span>
          <div style="display:flex;align-items:center;gap:6px;">
            <span class="small muted">Odds</span>
            <input type="number" step="0.01" min="1.01" value="${it.odds}" class="mkt-odds-input" style="width:74px;" data-slip-odds="${i}" />
          </div>
        </div>
      </div>
    `;
  }).join("");

  wrap.querySelectorAll("[data-rm-slip]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.slip.splice(Number(btn.dataset.rmSlip), 1);
      saveSlipLocal();
      renderSlip();
    });
  });

  wrap.querySelectorAll("[data-slip-odds]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const i = Number(inp.dataset.slipOdds);
      state.slip[i].odds = parseFloat(inp.value) || 1.01;
      saveSlipLocal();
      updateSlipTotals();
    });
  });

  updateSlipTotals();
}

function updateSlipTotals() {
  const stake = parseFloat($("#slip-stake").value) || 0;
  const budget = parseFloat(state.budget) || 0;
  const cur = $("#slip-currency").value || "₦";
  let combOdds = 1.0;
  let combProb = state.slip.length ? 1.0 : 0.0;
  state.slip.forEach((it) => {
    combOdds *= Math.max(1.01, Number(it.odds) || 1.01);
    combProb *= Math.max(0.01, Math.min(0.99, it.prob_pct / 100));
  });
  if (!state.slip.length) combOdds = 1.0;
  const ev = state.slip.length ? (combProb * combOdds - 1) * 100 : 0;
  $("#slip-comb-odds").textContent = combOdds.toFixed(2);
  $("#slip-comb-prob").textContent = `${(combProb * 100).toFixed(1)}%`;
  $("#slip-return").textContent = `${cur}${(stake * combOdds).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
  const evEl = $("#slip-ev");
  evEl.textContent = !state.slip.length ? "—" : (ev >= 3 ? `Good (+${ev.toFixed(0)}%)` : (ev >= 0 ? "Fair" : `Low (${ev.toFixed(0)}%)`));
  evEl.className = `tabular ${ev >= 0 ? "text-emerald" : "text-red"}`;

  const hintEl = $("#slip-stake-hint");
  if (hintEl) {
    if (budget > 0 && state.slip.length) {
      const pct = combProb >= 0.45 ? 0.05 : (combProb >= 0.20 ? 0.03 : 0.015);
      const rec = Math.max(1, Math.round(budget * pct));
      hintEl.textContent = `(Try ${cur}${rec.toLocaleString()})`;
    } else {
      hintEl.textContent = "";
    }
  }

  const riskEl = $("#slip-risk-banner");
  if (riskEl) {
    if (!state.slip.length) {
      riskEl.hidden = true;
    } else {
      const pctStr = (combProb * 100).toFixed(1);
      riskEl.hidden = false;
      if (budget > 0 && stake > budget * 0.25) {
        riskEl.className = "slip-risk-banner slip-risk-high";
        riskEl.textContent = `Stake Alert: ${cur}${stake.toLocaleString()} is over 25% of your weekly budget (${cur}${budget.toLocaleString()}).`;
      } else if (combProb >= 0.45) {
        riskEl.className = "slip-risk-banner slip-risk-safe";
        riskEl.textContent = `Lower Risk (${pctStr}% chance) — still never guaranteed.`;
      } else if (combProb >= 0.20) {
        riskEl.className = "slip-risk-banner slip-risk-mid";
        riskEl.textContent = `Moderate Risk (${pctStr}% chance) — pick games selectively.`;
      } else {
        riskEl.className = "slip-risk-banner slip-risk-high";
        riskEl.textContent = `High-Risk Long Shot (${pctStr}% chance) — stake only spare money.`;
      }
    }
  }
}

async function copySlipText() {
  if (!state.slip.length) {
    toast("Add games to your slip first");
    return;
  }
  const stake = parseFloat($("#slip-stake").value) || 0;
  const cur = $("#slip-currency").value || "₦";
  const combOdds = $("#slip-comb-odds").textContent;
  const ret = $("#slip-return").textContent;
  const lines = [
    `PitchIQ Daily Slip (${localIsoDate(0)})`,
    "--------------------------------",
    ...state.slip.map((it, i) => `${i + 1}. ${it.match} — ${it.selection} @ ${Number(it.odds).toFixed(2)} (${formatKickoffLabel(it)})`),
    "--------------------------------",
    `Total Odds: ${combOdds} | Stake: ${cur}${stake} | Est. Payout: ${ret}`,
    "18+ Only · AI Beta — bet only what you can afford to lose.",
  ];
  const txt = lines.join("\n");
  try {
    await navigator.clipboard.writeText(txt);
    toast("Copied slip to clipboard");
  } catch (_) {
    const ta = document.createElement("textarea");
    ta.value = txt;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    toast("Copied slip text");
  }
}

function drawRoundRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function truncateCanvasText(ctx, text, maxWidth) {
  const raw = String(text || "").trim();
  if (!raw || ctx.measureText(raw).width <= maxWidth) return raw;
  let cut = raw;
  while (cut.length > 1 && ctx.measureText(`${cut}…`).width > maxWidth) {
    cut = cut.slice(0, -1);
  }
  return `${cut}…`;
}

async function _fetchCanvasImageOnce(src, timeoutMs) {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = setTimeout(() => ctrl && ctrl.abort(), timeoutMs);
  try {
    const isExternal = /^https?:\/\//i.test(src) && !src.startsWith(window.location.origin);
    const resp = await fetch(src, {
      mode: isExternal ? "cors" : "same-origin",
      signal: ctrl ? ctrl.signal : undefined,
    });
    if (!resp.ok) return null;
    const blob = await resp.blob();
    const objUrl = URL.createObjectURL(blob);
    return await new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(objUrl);
        resolve(img.naturalWidth > 0 ? img : null);
      };
      img.onerror = () => {
        URL.revokeObjectURL(objUrl);
        resolve(null);
      };
      img.src = objUrl;
    });
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function loadCanvasImage(src, timeoutMs = 8000) {
  if (!src) return null;
  const first = await _fetchCanvasImageOnce(src, timeoutMs);
  if (first) return first;
  return await _fetchCanvasImageOnce(src, timeoutMs);
}

function drawClubCrestOrBadge(ctx, img, teamName, cx, cy, size) {
  const r = size / 2;
  ctx.save();
  // Frosted circular glass well behind crest
  ctx.beginPath();
  ctx.arc(cx, cy, r + 4, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
  ctx.fill();
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
  ctx.stroke();

  if (img) {
    const pad = 4;
    const box = size - pad * 2;
    const scale = Math.min(box / img.naturalWidth, box / img.naturalHeight);
    const dw = img.naturalWidth * scale;
    const dh = img.naturalHeight * scale;
    ctx.beginPath();
    ctx.arc(cx, cy, r + 2, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(img, cx - dw / 2, cy - dh / 2, dw, dh);
  } else {
    const words = String(teamName || "?").trim().split(/\s+/).filter(Boolean);
    const initials =
      words.length >= 2
        ? `${words[0][0]}${words[1][0]}`.toUpperCase()
        : String(teamName || "?").slice(0, 2).toUpperCase();
    ctx.fillStyle = "rgba(181, 246, 3, 0.16)";
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#d9fc7a";
    ctx.font = "700 18px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(initials, cx, cy + 1);
  }
  ctx.restore();
}

async function shareSlipImage() {
  if (!state.slip.length) {
    toast("Add games to your slip first");
    return;
  }

  const shareBtn = $("#btn-share-slip-png");
  const prevLabel = shareBtn ? shareBtn.textContent : "";
  if (shareBtn) {
    shareBtn.disabled = true;
    shareBtn.textContent = "Creating PNG...";
  }

  try {
    const cur = $("#slip-currency")?.value || "₦";
    const stake = parseFloat($("#slip-stake")?.value) || 0;
    const combOdds = $("#slip-comb-odds")?.textContent || "-";
    const combProb = $("#slip-comb-prob")?.textContent || "-";
    const ret = $("#slip-return")?.textContent || "-";
    const fontFamily = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";

    const legMeta = state.slip.map((it) => {
      const teams = resolveItemTeams(it);
      const homeUrl = getTeamLogo(teams.leagueCode, teams.home, teams.homeLogo);
      const awayUrl = getTeamLogo(teams.leagueCode, teams.away, teams.awayLogo);
      return { it, teams, homeUrl, awayUrl };
    });

    const [siteLogoImg, legLogos] = await Promise.all([
      loadCanvasImage("static/logo.png", 8000),
      Promise.all(
        legMeta.map(async (m) => ({
          homeImg: await loadCanvasImage(m.homeUrl, 8000),
          awayImg: await loadCanvasImage(m.awayUrl, 8000),
        }))
      ),
    ]);

    const w = 900;
    const padX = 36;
    const cardW = w - padX * 2;
    const headerH = 114;
    const rowH = 166;
    const rowGap = 16;
    const summaryH = 172;
    const footerPad = 30;
    const rowsBlockH = legMeta.length * rowH + Math.max(0, legMeta.length - 1) * rowGap;
    const h = 32 + headerH + 18 + rowsBlockH + 24 + summaryH + footerPad;

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");

    // Deep obsidian green base gradient
    const bgGrad = ctx.createLinearGradient(0, 0, w, h);
    bgGrad.addColorStop(0, "#070c08");
    bgGrad.addColorStop(0.5, "#0b140d");
    bgGrad.addColorStop(1, "#070c09");
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    // Ambient iPhone-glass radial glows
    const limeGlow = ctx.createRadialGradient(140, 90, 10, 140, 90, 420);
    limeGlow.addColorStop(0, "rgba(181, 246, 3, 0.20)");
    limeGlow.addColorStop(1, "rgba(181, 246, 3, 0)");
    ctx.fillStyle = limeGlow;
    ctx.fillRect(0, 0, w, h);

    const skyGlow = ctx.createRadialGradient(w - 110, h - 140, 10, w - 110, h - 140, 380);
    skyGlow.addColorStop(0, "rgba(56, 189, 248, 0.14)");
    skyGlow.addColorStop(1, "rgba(56, 189, 248, 0)");
    ctx.fillStyle = skyGlow;
    ctx.fillRect(0, 0, w, h);

    // Outer frosted glass frame
    const frameX = 18;
    const frameY = 18;
    const frameW = w - 36;
    const frameH = h - 36;
    drawRoundRect(ctx, frameX, frameY, frameW, frameH, 30);
    ctx.fillStyle = "rgba(255, 255, 255, 0.035)";
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
    ctx.stroke();

    // Header glass bar
    const hdrY = 34;
    drawRoundRect(ctx, padX, hdrY, cardW, headerH, 22);
    const hdrGrad = ctx.createLinearGradient(padX, hdrY, padX, hdrY + headerH);
    hdrGrad.addColorStop(0, "rgba(255, 255, 255, 0.10)");
    hdrGrad.addColorStop(1, "rgba(255, 255, 255, 0.03)");
    ctx.fillStyle = hdrGrad;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.18)";
    ctx.stroke();

    // Top specular catch-light on header
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(padX + 24, hdrY + 1);
    ctx.lineTo(padX + cardW - 24, hdrY + 1);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.36)";
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();

    // Site Logo
    if (siteLogoImg) {
      const targetLogoH = 62;
      const logoW = targetLogoH * (siteLogoImg.naturalWidth / siteLogoImg.naturalHeight);
      ctx.drawImage(siteLogoImg, padX + 24, hdrY + 14, logoW, targetLogoH);
      ctx.fillStyle = "#b4c6b4";
      ctx.font = `500 14px ${fontFamily}`;
      ctx.textBaseline = "middle";
      ctx.fillText("AI Match Slip · 18+ Responsible Play", padX + 26, hdrY + 93);
    } else {
      ctx.fillStyle = "#b5f603";
      ctx.font = `800 32px ${fontFamily}`;
      ctx.textBaseline = "middle";
      ctx.fillText("PitchIQ", padX + 24, hdrY + 46);
      ctx.fillStyle = "#b4c6b4";
      ctx.font = `500 14px ${fontFamily}`;
      ctx.fillText("AI Match Slip · 18+ Responsible Play", padX + 24, hdrY + 84);
    }

    // Header right glass pill (date + selections count)
    const countLabel = `${state.slip.length} ${state.slip.length === 1 ? "Match" : "Matches"}`;
    const pillW = 216;
    const pillH = 62;
    const pillX = padX + cardW - pillW - 22;
    const pillY = hdrY + (headerH - pillH) / 2;
    drawRoundRect(ctx, pillX, pillY, pillW, pillH, 16);
    ctx.fillStyle = "rgba(181, 246, 3, 0.12)";
    ctx.fill();
    ctx.strokeStyle = "rgba(181, 246, 3, 0.35)";
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textAlign = "right";
    ctx.fillStyle = "#d9fc7a";
    ctx.font = `700 18px ${fontFamily}`;
    ctx.fillText(countLabel, pillX + pillW - 18, pillY + 23);
    ctx.fillStyle = "#b4c6b4";
    ctx.font = `500 14px ${fontFamily}`;
    ctx.fillText(localIsoDate(0), pillX + pillW - 18, pillY + 45);
    ctx.textAlign = "left";

    // Match selection frosted glass cards
    let y = hdrY + headerH + 18;
    legMeta.forEach(({ it, teams }, idx) => {
      const { homeImg, awayImg } = legLogos[idx];

      drawRoundRect(ctx, padX, y, cardW, rowH, 22);
      const cardGrad = ctx.createLinearGradient(padX, y, padX, y + rowH);
      cardGrad.addColorStop(0, "rgba(255, 255, 255, 0.085)");
      cardGrad.addColorStop(1, "rgba(255, 255, 255, 0.03)");
      ctx.fillStyle = cardGrad;
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
      ctx.stroke();

      // Subtle top catch-light
      ctx.beginPath();
      ctx.moveTo(padX + 22, y + 1);
      ctx.lineTo(padX + cardW - 22, y + 1);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.28)";
      ctx.lineWidth = 1;
      ctx.stroke();

      // Top strip: #index, league & kickoff left; chance badge right
      const leagueTag = it.league ? `${it.league} · ` : "";
      const metaText = truncateCanvasText(ctx, `#${idx + 1} · ${leagueTag}${formatKickoffLabel(it)}`, cardW - 190);
      ctx.fillStyle = "#b4c6b4";
      ctx.font = `600 14px ${fontFamily}`;
      ctx.textBaseline = "middle";
      ctx.fillText(metaText, padX + 22, y + 24);

      if (it.prob_pct != null && Number.isFinite(Number(it.prob_pct))) {
        const probLabel = `${Math.round(Number(it.prob_pct))}% AI Chance`;
        const bW = 128;
        const bH = 26;
        const bX = padX + cardW - bW - 20;
        const bY = y + 11;
        drawRoundRect(ctx, bX, bY, bW, bH, 13);
        ctx.fillStyle = "rgba(56, 189, 248, 0.14)";
        ctx.fill();
        ctx.strokeStyle = "rgba(56, 189, 248, 0.34)";
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = "#bae6fd";
        ctx.font = `700 12px ${fontFamily}`;
        ctx.textAlign = "center";
        ctx.fillText(probLabel, bX + bW / 2, bY + 14);
        ctx.textAlign = "left";
      }

      // Middle matchup row: Home Crest + Name  | VS |  Away Name + Crest
      const rowMidY = y + 72;
      const crestSize = 48;
      const homeName = teams.home || String(it.match || "").split(" vs ")[0] || "Home";
      const awayName = teams.away || String(it.match || "").split(" vs ")[1] || "";

      if (awayName) {
        const homeCx = padX + 48;
        const awayCx = padX + cardW - 48;
        const centerX = padX + cardW / 2;

        drawClubCrestOrBadge(ctx, homeImg, homeName, homeCx, rowMidY, crestSize);
        drawClubCrestOrBadge(ctx, awayImg, awayName, awayCx, rowMidY, crestSize);

        // VS pill
        drawRoundRect(ctx, centerX - 22, rowMidY - 14, 44, 28, 14);
        ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
        ctx.fill();
        ctx.strokeStyle = "rgba(255, 255, 255, 0.18)";
        ctx.stroke();
        ctx.fillStyle = "#9eb3a0";
        ctx.font = `700 12px ${fontFamily}`;
        ctx.textAlign = "center";
        ctx.fillText("VS", centerX, rowMidY + 1);

        // Team names
        const maxTeamW = cardW / 2 - 122;
        ctx.fillStyle = "#f4f7f3";
        ctx.font = `700 19px ${fontFamily}`;
        ctx.textAlign = "left";
        ctx.fillText(truncateCanvasText(ctx, homeName, maxTeamW), homeCx + 36, rowMidY + 1);

        ctx.textAlign = "right";
        ctx.fillText(truncateCanvasText(ctx, awayName, maxTeamW), awayCx - 36, rowMidY + 1);
        ctx.textAlign = "left";
      } else {
        const homeCx = padX + 48;
        drawClubCrestOrBadge(ctx, homeImg, homeName, homeCx, rowMidY, crestSize);
        ctx.fillStyle = "#f4f7f3";
        ctx.font = `700 20px ${fontFamily}`;
        ctx.fillText(truncateCanvasText(ctx, it.match || homeName, cardW - 140), homeCx + 38, rowMidY + 1);
      }

      // Bottom recessed glass pick bar
      const pickBarY = y + 110;
      const pickBarH = 40;
      drawRoundRect(ctx, padX + 18, pickBarY, cardW - 36, pickBarH, 13);
      ctx.fillStyle = "rgba(0, 0, 0, 0.28)";
      ctx.fill();
      ctx.strokeStyle = "rgba(255, 255, 255, 0.10)";
      ctx.stroke();

      const pickLabel = it.market ? `${it.market}: ${it.selection}` : String(it.selection || "");
      ctx.fillStyle = "#f4f7f3";
      ctx.font = `700 16px ${fontFamily}`;
      ctx.fillText(truncateCanvasText(ctx, pickLabel, cardW - 190), padX + 34, pickBarY + 21);

      ctx.fillStyle = "#b5f603";
      ctx.font = `800 19px ${fontFamily}`;
      ctx.textAlign = "right";
      ctx.fillText(`@ ${Number(it.odds).toFixed(2)}`, padX + cardW - 34, pickBarY + 21);
      ctx.textAlign = "left";

      y += rowH + rowGap;
    });

    // Summary 4-tile glass footer
    y += 8;
    drawRoundRect(ctx, padX, y, cardW, summaryH, 22);
    const sumGrad = ctx.createLinearGradient(padX, y, padX, y + summaryH);
    sumGrad.addColorStop(0, "rgba(255, 255, 255, 0.09)");
    sumGrad.addColorStop(1, "rgba(255, 255, 255, 0.03)");
    ctx.fillStyle = sumGrad;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.18)";
    ctx.stroke();

    const stats = [
      { label: "TOTAL ODDS", value: combOdds, accent: false },
      { label: "WIN CHANCE", value: combProb, accent: false },
      { label: "STAKE", value: `${cur}${stake}`, accent: false },
      { label: "EST. PAYOUT", value: ret, accent: true },
    ];
    const tileGap = 12;
    const tileW = (cardW - 44 - tileGap * 3) / 4;
    const tileY = y + 18;
    const tileH = 88;
    stats.forEach((st, i) => {
      const tx = padX + 22 + i * (tileW + tileGap);
      drawRoundRect(ctx, tx, tileY, tileW, tileH, 14);
      ctx.fillStyle = st.accent ? "rgba(181, 246, 3, 0.13)" : "rgba(255, 255, 255, 0.05)";
      ctx.fill();
      ctx.strokeStyle = st.accent ? "rgba(181, 246, 3, 0.42)" : "rgba(255, 255, 255, 0.12)";
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = "#9eb3a0";
      ctx.font = `700 12px ${fontFamily}`;
      ctx.fillText(st.label, tx + 16, tileY + 26);

      ctx.fillStyle = st.accent ? "#b5f603" : "#f4f7f3";
      ctx.font = `800 22px ${fontFamily}`;
      ctx.fillText(truncateCanvasText(ctx, st.value, tileW - 28), tx + 16, tileY + 58);
    });

    ctx.fillStyle = "#8ca08d";
    ctx.font = `500 13px ${fontFamily}`;
    ctx.fillText(
      "AI Beta predictions are never guaranteed. 18+ only — bet selectively with spare funds you can afford to lose.",
      padX + 22,
      y + 138
    );

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) {
      toast("Could not generate slip PNG");
      return;
    }

    const filename = `pitchiq-slip-${localIsoDate(0)}.png`;
    if (navigator.canShare && typeof File !== "undefined") {
      try {
        const file = new File([blob], filename, { type: "image/png" });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: "PitchIQ Bet Slip" });
          return;
        }
      } catch (_) {}
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`Saved ${filename}`);
  } finally {
    if (shareBtn) {
      shareBtn.disabled = false;
      shareBtn.textContent = prevLabel || "Save Card PNG";
    }
  }
}

function readStaticSlips() {
  try { return JSON.parse(localStorage.getItem("pitchiq_saved_slips") || "[]"); }
  catch (_) { return []; }
}

function writeStaticSlips(slips) {
  localStorage.setItem("pitchiq_saved_slips", JSON.stringify(slips));
}

async function saveSlipToServer() {
  if (!state.slip.length) {
    toast("Add at least one game to your slip first");
    return;
  }
  const stake = parseFloat($("#slip-stake").value) || 0;
  const currency = $("#slip-currency").value || "₦";
  if (stake <= 0) {
    toast("Enter a valid stake amount");
    return;
  }
  try {
    if (state.staticMode) {
      let combOdds = 1.0, combProb = 1.0;
      state.slip.forEach((it) => {
        combOdds *= Math.max(1.01, Number(it.odds) || 1.01);
        combProb *= Math.max(0.01, Math.min(0.99, it.prob_pct / 100));
      });
      const slipObj = {
        id: Math.random().toString(36).slice(2, 10),
        created_at: new Date().toISOString().slice(0, 16).replace("T", " "),
        stake: Number(stake.toFixed(2)),
        currency,
        combined_odds: Number(combOdds.toFixed(2)),
        combined_prob_pct: Number((combProb * 100).toFixed(2)),
        potential_return: Number((stake * combOdds).toFixed(2)),
        ev_pct: Number(((combProb * combOdds - 1) * 100).toFixed(1)),
        status: "pending",
        items: state.slip.map((it) => ({ ...it })),
      };
      const slips = readStaticSlips();
      slips.unshift(slipObj);
      writeStaticSlips(slips);
    } else {
      await apiSend("api/slips", "POST", { stake, currency, items: state.slip });
    }
    state.slip = [];
    saveSlipLocal();
    renderSlip();
    closeSlipDrawer();
    toast("Slip saved! Track it under Results & Stats.");
    if (state.currentTab === "stats" && state.statsSubtab === "slips") loadSavedSlips();
  } catch (e) {
    toast("Could not save slip");
  }
}

async function loadSavedSlips() {
  try {
    const slips = state.staticMode ? readStaticSlips() : ((await apiGet("api/slips")).slips || []);

    // Auto-settle any pending slips using live/finished ESPN scores
    let changedStatic = false;
    for (const s of slips) {
      if (s.status !== "pending" || !s.items || !s.items.length) continue;
      const evals = s.items.map(evaluateSlipLeg);
      let newStatus = null;
      if (evals.some((ev) => ev.state === "lost" && ev.isFinal)) {
        newStatus = "lost";
      } else if (evals.every((ev) => ev.isFinal)) {
        newStatus = evals.some((ev) => ev.state === "won") ? "won" : "void";
      }
      if (newStatus) {
        s.status = newStatus;
        s.auto_settled = true;
        if (state.staticMode) {
          changedStatic = true;
        } else {
          await apiSend(`api/slips/${s.id}`, "PATCH", { status: newStatus }).catch(() => {});
        }
      }
    }
    if (state.staticMode && changedStatic) {
      writeStaticSlips(slips);
    }

    const settled = slips.filter((s) => s.status === "won" || s.status === "lost");
    const won = slips.filter((s) => s.status === "won");
    const staked = settled.reduce((a, s) => a + s.stake, 0);
    const returned = won.reduce((a, s) => a + s.potential_return, 0);
    const pnl = returned - staked;

    $("#slips-summary").innerHTML = `
      <div class="kpi-box"><div class="kpi-label">Saved Slips</div><div class="kpi-val">${slips.length}</div></div>
      <div class="kpi-box"><div class="kpi-label">Won / Lost</div><div class="kpi-val">${won.length} / ${settled.length - won.length}</div></div>
      <div class="kpi-box"><div class="kpi-label">Total Staked</div><div class="kpi-val">${staked.toLocaleString(undefined, { maximumFractionDigits: 0 })}</div></div>
      <div class="kpi-box"><div class="kpi-label">Profit / Loss</div><div class="kpi-val ${pnl >= 0 ? "text-emerald" : "text-red"}">${pnl >= 0 ? "+" : ""}${pnl.toLocaleString(undefined, { maximumFractionDigits: 0 })}</div></div>
    `;

    const listEl = $("#saved-slips-list");
    if (!slips.length) {
      listEl.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">No saved slips yet. Add picks to your Slip and click <strong>Save Slip</strong>.</div>`;
      return;
    }

    listEl.innerHTML = slips.map((s) => `
      <div class="saved-slip-card">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <span class="small muted tabular">#${s.id} · ${s.created_at}${s.auto_settled ? " · Auto-settled" : ""}</span>
          <span class="conf-badge ${s.status === "won" ? "conf-high" : s.status === "lost" ? "" : "conf-medium"}" style="${s.status === "lost" ? "background:var(--red-dim);color:#fca5a5;" : ""}">${s.status.toUpperCase()}</span>
        </div>
        <div style="display:flex; flex-direction:column; gap:6px;">
          ${s.items.map((it) => {
            const ev = evaluateSlipLeg(it);
            return `<div style="font-size:13px; display:flex; justify-content:space-between; align-items:center; gap:8px;"><span><strong>${esc(it.selection)}</strong> <span class="muted small">(${esc(it.match)})</span></span><span style="display:flex;align-items:center;gap:6px;flex-shrink:0;">${legStatusBadgeHTML(ev)}<span class="tabular">${Number(it.odds).toFixed(2)}</span></span></div>`;
          }).join("")}
        </div>
        <div style="display:flex; justify-content:space-between; font-size:13px; padding-top:8px; border-top:1px solid var(--border);">
          <span class="tabular">Stake: ${esc(s.currency)}${s.stake}</span>
          <span class="tabular">Odds: ${s.combined_odds}</span>
          <span class="tabular text-emerald">Payout: ${esc(s.currency)}${s.potential_return}</span>
        </div>
        <div style="display:flex; gap:6px; justify-content:flex-end;">
          <button class="btn-mini" data-status-slip="${s.id}" data-status="won">Mark Won</button>
          <button class="btn-mini" data-status-slip="${s.id}" data-status="lost">Mark Lost</button>
          <button class="btn-mini" style="color:var(--red);" data-del-slip="${s.id}">Delete</button>
        </div>
      </div>
    `).join("");

    listEl.querySelectorAll("[data-status-slip]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (state.staticMode) {
          writeStaticSlips(readStaticSlips().map((s) => (s.id === btn.dataset.statusSlip ? { ...s, status: btn.dataset.status } : s)));
        } else {
          await apiSend(`api/slips/${btn.dataset.statusSlip}`, "PATCH", { status: btn.dataset.status });
        }
        toast(`Marked slip as ${btn.dataset.status.toUpperCase()}`);
        loadSavedSlips();
      });
    });

    listEl.querySelectorAll("[data-del-slip]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (state.staticMode) {
          writeStaticSlips(readStaticSlips().filter((s) => s.id !== btn.dataset.delSlip));
        } else {
          await apiSend(`api/slips/${btn.dataset.delSlip}`, "DELETE");
        }
        toast("Slip deleted");
        loadSavedSlips();
      });
    });
  } catch (e) {
    toast("Failed to load saved slips");
  }
}

/* ---------- Refresh Button ---------- */
async function refreshData(silent = false) {
  const btn = $("#btn-refresh");
  btn.disabled = true;
  btn.querySelector("span").textContent = "Checking...";
  try {
    await syncLiveWithESPN(silent);
  } finally {
    btn.disabled = false;
    btn.querySelector("span").textContent = "Check Live Games";
  }
}

init();
