/* PitchIQ Frontend Controller */

const state = {
  staticMode: false,
  ratings: null,
  overview: null,
  leagues: [],
  upcoming: [],
  picks: { value_picks: [], high_probability: [] },
  sportybet: { singles: [], safe_legs: [], suggested_tickets: [] },
  teams: {},
  tables: {},
  backtest: null,
  slips: [],
  currentTab: "upcoming",
  marketView: "1x2",
  picksMode: "safe_legs",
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
  toast._t = setTimeout(() => el.classList.remove("show"), 2400);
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

/* ---------- Init ---------- */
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

async function init(cacheBust = false) {
  if (!init._bound) {
    bindEvents();
    init._bound = true;
  }
  renderSlip();
  try {
    const boot = await loadBootstrapPayload(cacheBust);
    state.overview = boot.overview;
    state.leagues = boot.overview.leagues || [];
    state.upcoming = boot.upcoming || [];
    state.picks = boot.picks || { value_picks: [], high_probability: [] };
    state.sportybet = boot.sportybet || { singles: [], safe_legs: [], suggested_tickets: [] };
    state.teams = boot.teams || {};
    state.tables = boot.tables || {};
    state.backtest = boot.backtest || null;

    if (state.overview.last_updated && $("#brand-sub")) {
      const modeTag = state.staticMode ? "Static Build" : "Live Server";
      $("#brand-sub").textContent = `Dixon-Coles & Elo · ${modeTag} (${state.overview.last_updated})`;
    }

    renderOverviewKPIs();
    populateLeagueSelectors();
    renderUpcoming();
    renderSportyBetTickets();
    renderPicks();
  } catch (e) {
    toast("Failed to load data from server");
    console.error(e);
  }
}

function bindEvents() {
  // Navigation tabs
  $$(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // Market view toggle
  $$("#market-toggle .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      $$("#market-toggle .seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.marketView = btn.dataset.market;
      renderUpcoming();
    });
  });

  // Picks mode toggle
  $$("#picks-mode .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      $$("#picks-mode .seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.picksMode = btn.dataset.mode;
      renderPicks();
    });
  });

  // Upcoming filters
  $("#filter-league").addEventListener("change", renderUpcoming);
  $("#filter-value-only").addEventListener("change", renderUpcoming);
  $("#search-team").addEventListener("input", renderUpcoming);

  // Predictor controls
  $("#pred-league").addEventListener("change", () => loadPredictorTeams($("#pred-league").value));
  $("#btn-run-predict").addEventListener("click", runCustomPrediction);

  // Standings league selector
  $("#table-league").addEventListener("change", () => loadStandings($("#table-league").value));

  // Modal close
  $("#btn-close-modal").addEventListener("click", closeModal);
  $("#match-modal").addEventListener("click", (e) => {
    if (e.target.id === "match-modal") closeModal();
  });

  // Slip drawer
  $("#btn-open-slip").addEventListener("click", () => { $("#slip-drawer").hidden = false; });
  $("#btn-close-slip").addEventListener("click", () => { $("#slip-drawer").hidden = true; });
  $("#slip-stake").addEventListener("input", updateSlipTotals);
  $("#slip-currency").addEventListener("change", updateSlipTotals);
  $("#btn-clear-slip").addEventListener("click", () => {
    state.slip = [];
    saveSlipLocal();
    renderSlip();
  });
  $("#btn-save-slip").addEventListener("click", saveSlipToServer);

  // Refresh button
  $("#btn-refresh").addEventListener("click", refreshData);

  // Escape key
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeModal();
      $("#slip-drawer").hidden = true;
    }
  });
}

async function switchTab(tab) {
  state.currentTab = tab;
  $$(".nav-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${tab}`));

  if (tab === "predictor" && !$("#pred-home").options.length) {
    await loadPredictorTeams($("#pred-league").value || "E0");
  }
  if (tab === "tables" && !$("#standings-tbody").children.length) {
    await loadStandings($("#table-league").value || "E0");
  }
  if (tab === "backtest" && !$("#bt-kpi-grid").children.length) {
    await loadBacktest();
  }
  if (tab === "history") {
    await loadSavedSlips();
  }
}

/* ---------- KPI & Selectors ---------- */
function renderOverviewKPIs() {
  const ov = state.overview;
  const bh = ov.backtest_headline || {};
  $("#kpi-upcoming").textContent = ov.upcoming_count;
  $("#kpi-trained").textContent = ov.total_matches.toLocaleString();
  if ($("#kpi-trained-sub")) {
    $("#kpi-trained-sub").textContent = ov.history_span || "";
  }
  $("#kpi-value").textContent = ov.value_signals_count;
  $("#kpi-dc").textContent = `${bh.acc_dc}%`;
  $("#kpi-o25").textContent = `${bh.acc_o25}%`;
  $("#kpi-btts").textContent = `${bh.acc_btts}%`;
}

function populateLeagueSelectors() {
  const filterEl = $("#filter-league");
  const prevFilter = filterEl.value || "ALL";
  filterEl.innerHTML = `<option value="ALL">All Leagues (${state.upcoming.length})</option>`;
  state.leagues
    .filter((l) => l.upcoming > 0)
    .forEach((l) => {
      filterEl.innerHTML += `<option value="${l.code}">${l.flag} ${esc(l.name)} (${l.upcoming})</option>`;
    });
  filterEl.value = prevFilter;

  const predEl = $("#pred-league");
  const tblEl = $("#table-league");
  const opts = state.leagues
    .map((l) => `<option value="${l.code}">${l.flag} ${esc(l.name)}</option>`)
    .join("");
  predEl.innerHTML = opts;
  tblEl.innerHTML = opts;
  predEl.value = "E0";
  tblEl.value = "E0";
}

/* ---------- Upcoming Matches ---------- */
function formBadgesHTML(badges) {
  return (badges || [])
    .slice(-5)
    .map((r) => `<span class="form-dot form-${r}">${r}</span>`)
    .join("");
}

function renderUpcoming() {
  const league = $("#filter-league").value;
  const valOnly = $("#filter-value-only").checked;
  const q = ($("#search-team").value || "").trim().toLowerCase();

  const filtered = state.upcoming.filter((m) => {
    if (league !== "ALL" && m.league !== league) return false;
    if (valOnly && (!m.value_bets || m.value_bets.length === 0)) return false;
    if (q) {
      const hay = `${m.home} ${m.away} ${m.league_name} ${m.league}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const grid = $("#upcoming-grid");
  if (!filtered.length) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">No fixtures match your filters. Try clearing the search or turning off <strong>Value Only</strong>.</div>`;
    return;
  }

  grid.innerHTML = filtered.map((m) => matchCardHTML(m)).join("");
  grid.querySelectorAll(".match-card").forEach((card) => {
    card.addEventListener("click", () => {
      const fx = state.upcoming.find((x) => x.id === card.dataset.id);
      if (fx) openMatchModal(fx);
    });
  });
}

function matchCardHTML(m) {
  const mk = m.markets;
  const pH = mk["1x2"].H;
  const pD = mk["1x2"].D;
  const pA = mk["1x2"].A;
  const confCls = `conf-${m.confidence.label.toLowerCase()}`;
  const hasVal = m.value_bets && m.value_bets.length > 0;
  const topVal = hasVal ? m.value_bets[0] : null;
  const mo = m.market_odds || {};

  let cellsHTML = "";
  if (state.marketView === "1x2") {
    const topCode = [
      ["H", pH.prob], ["D", pD.prob], ["A", pA.prob],
    ].sort((a, b) => b[1] - a[1])[0][0];
    cellsHTML = `<div class="market-cells">
      <div class="m-cell ${topCode === "H" ? "is-top" : ""}">
        <div class="m-cell-top"><span>1 (Home)</span><span>${mo.H ? mo.H.toFixed(2) : ""}</span></div>
        <div class="m-cell-prob mono">${pH.pct}%</div>
        <div class="m-cell-odds mono">Fair ${pH.fair_odds}</div>
      </div>
      <div class="m-cell ${topCode === "D" ? "is-top" : ""}">
        <div class="m-cell-top"><span>X (Draw)</span><span>${mo.D ? mo.D.toFixed(2) : ""}</span></div>
        <div class="m-cell-prob mono">${pD.pct}%</div>
        <div class="m-cell-odds mono">Fair ${pD.fair_odds}</div>
      </div>
      <div class="m-cell ${topCode === "A" ? "is-top" : ""}">
        <div class="m-cell-top"><span>2 (Away)</span><span>${mo.A ? mo.A.toFixed(2) : ""}</span></div>
        <div class="m-cell-prob mono">${pA.pct}%</div>
        <div class="m-cell-odds mono">Fair ${pA.fair_odds}</div>
      </div>
    </div>`;
  } else if (state.marketView === "dc") {
    const dc = mk.double_chance;
    const top = Object.entries(dc).sort((a, b) => b[1].prob - a[1].prob)[0][0];
    cellsHTML = `<div class="market-cells">
      <div class="m-cell ${top === "1X" ? "is-top" : ""}">
        <div class="m-cell-top"><span>1X</span><span>Home/Draw</span></div>
        <div class="m-cell-prob mono">${dc["1X"].pct}%</div>
        <div class="m-cell-odds mono">Fair ${dc["1X"].fair_odds}</div>
      </div>
      <div class="m-cell ${top === "12" ? "is-top" : ""}">
        <div class="m-cell-top"><span>12</span><span>Either</span></div>
        <div class="m-cell-prob mono">${dc["12"].pct}%</div>
        <div class="m-cell-odds mono">Fair ${dc["12"].fair_odds}</div>
      </div>
      <div class="m-cell ${top === "X2" ? "is-top" : ""}">
        <div class="m-cell-top"><span>X2</span><span>Draw/Away</span></div>
        <div class="m-cell-prob mono">${dc["X2"].pct}%</div>
        <div class="m-cell-odds mono">Fair ${dc["X2"].fair_odds}</div>
      </div>
    </div>`;
  } else if (state.marketView === "ou") {
    const ou = mk.over_under;
    cellsHTML = `<div class="market-cells">
      <div class="m-cell ${ou["1.5"].over.prob >= 0.65 ? "is-top" : ""}">
        <div class="m-cell-top"><span>Over 1.5</span><span></span></div>
        <div class="m-cell-prob mono">${ou["1.5"].over.pct}%</div>
        <div class="m-cell-odds mono">Fair ${ou["1.5"].over.fair_odds}</div>
      </div>
      <div class="m-cell ${ou["2.5"].over.prob >= 0.52 ? "is-top" : ""}">
        <div class="m-cell-top"><span>O/U 2.5</span><span>${mo.O25 ? mo.O25.toFixed(2) : ""}</span></div>
        <div class="m-cell-prob mono">${ou["2.5"].over.pct}% / ${ou["2.5"].under.pct}%</div>
        <div class="m-cell-odds mono">O ${ou["2.5"].over.fair_odds} · U ${ou["2.5"].under.fair_odds}</div>
      </div>
      <div class="m-cell ${ou["3.5"].under.prob >= 0.65 ? "is-top" : ""}">
        <div class="m-cell-top"><span>Under 3.5</span><span></span></div>
        <div class="m-cell-prob mono">${ou["3.5"].under.pct}%</div>
        <div class="m-cell-odds mono">Fair ${ou["3.5"].under.fair_odds}</div>
      </div>
    </div>`;
  } else {
    const btts = mk.btts;
    cellsHTML = `<div class="market-cells cols-2">
      <div class="m-cell ${btts.yes.prob >= 0.5 ? "is-top" : ""}">
        <div class="m-cell-top"><span>BTTS: Yes</span><span>Both Score</span></div>
        <div class="m-cell-prob mono">${btts.yes.pct}%</div>
        <div class="m-cell-odds mono">Fair ${btts.yes.fair_odds}</div>
      </div>
      <div class="m-cell ${btts.no.prob > 0.5 ? "is-top" : ""}">
        <div class="m-cell-top"><span>BTTS: No</span><span>Clean Sheet</span></div>
        <div class="m-cell-prob mono">${btts.no.pct}%</div>
        <div class="m-cell-odds mono">Fair ${btts.no.fair_odds}</div>
      </div>
    </div>`;
  }

  return `
    <article class="match-card" data-id="${esc(m.id)}">
      <div class="match-card-top">
        <span class="league-tag">${esc(m.league_name)} · ${esc(m.date.slice(5))} ${esc(m.time)}</span>
        <div style="display:flex; gap:5px; align-items:center;">
          ${hasVal ? `<span class="value-pill">+${topVal.ev_pct}% EV</span>` : ""}
          <span class="conf-badge ${confCls}">${m.confidence.label}</span>
        </div>
      </div>

      <div class="teams-row">
        <div class="team-side">
          <div class="team-name">${esc(m.home)}</div>
          <div class="form-strip">${formBadgesHTML(m.form.home_all.badges)}</div>
        </div>
        <div class="xg-center">
          <div class="xg-val mono">${mk.xg_home.toFixed(1)}–${mk.xg_away.toFixed(1)}</div>
          <div class="xg-lbl">Model xG</div>
        </div>
        <div class="team-side away">
          <div class="team-name">${esc(m.away)}</div>
          <div class="form-strip">${formBadgesHTML(m.form.away_all.badges)}</div>
        </div>
      </div>

      <div class="prob-bar" title="Home ${pH.pct}% · Draw ${pD.pct}% · Away ${pA.pct}%">
        <div class="prob-seg-h" style="width:${pH.pct}%"></div>
        <div class="prob-seg-d" style="width:${pD.pct}%"></div>
        <div class="prob-seg-a" style="width:${pA.pct}%"></div>
      </div>

      ${cellsHTML}

      <div class="card-foot">
        <span class="best-pick-line">Top Lean: <strong>${esc(m.best_pick.label)}</strong> (${m.best_pick.prob_pct}%)</span>
        <span class="muted mono">Score ${esc(mk.top_scores[0].score)}</span>
      </div>
    </article>
  `;
}

/* ---------- Top Picks & SportyBet Tickets ---------- */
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
          <span class="league-tag">${t.legs_count} Independent Legs</span>
          <h3 style="font-size:15px; margin-top:2px;">${esc(t.title)}</h3>
          <p class="muted small">${esc(t.subtitle)}</p>
        </div>
        <span class="conf-badge conf-high mono">${t.combined_prob_pct}%</span>
      </div>
      <div class="ticket-legs">
        ${t.items.map((it) => `
          <div class="ticket-leg-row">
            <span><strong>${esc(it.selection)}</strong> <span class="muted">(${esc(it.match)})</span></span>
            <span class="mono text-emerald">${it.prob_pct}%</span>
          </div>
        `).join("")}
      </div>
      <div class="ticket-foot">
        <span class="small muted">Need SportyBet odds &gt; <strong class="mono text-emerald">${t.breakeven_odds}</strong></span>
        <button class="btn-mini" data-load-ticket="${idx}">Load into Slip</button>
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
      $("#slip-drawer").hidden = false;
      toast(`Loaded ${t.title} into Slip`);
    });
  });
}

function formatPickVerdict(prob, odds, sharpProb) {
  if (!odds || odds <= 1.0) return `<span class="muted small">Enter odds</span>`;
  const ev = (prob * odds - 1) * 100;
  const edge = (prob - 1 / odds) * 100;
  const sharpEv = sharpProb ? (sharpProb * odds - 1) * 100 : null;
  let tag = "SKIP";
  let cls = "ev-neg";
  if (ev >= 5 && edge >= 3 && (sharpEv === null || sharpEv >= -2)) {
    tag = "STRONG";
    cls = "ev-pos";
  } else if (ev >= 3 && edge >= 2) {
    tag = "VALUE";
    cls = "ev-pos";
  } else if (ev >= 0) {
    tag = "FAIR";
    cls = "";
  }
  return `<span class="ev-badge ${cls} mono">${ev >= 0 ? "+" : ""}${ev.toFixed(1)}% · ${tag}</span>`;
}

function renderPicks() {
  let list = [];
  if (state.picksMode === "safe_legs") {
    list = (state.sportybet && state.sportybet.safe_legs) || [];
  } else if (state.picksMode === "value") {
    const sbSingles = (state.sportybet && state.sportybet.singles) || [];
    list = sbSingles.length ? sbSingles : (state.picks.value_picks || []);
  } else {
    list = state.picks.high_probability || [];
  }

  const tbody = $("#picks-tbody");
  if (!list || !list.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="muted" style="text-align:center; padding:26px;">No picks available in this category right now.</td></tr>`;
    return;
  }

  tbody.innerHTML = list.map((p, idx) => {
    const selLabel = p.selection || p.label;
    const prob = (p.prob_pct || 0) / 100;
    const sharpProb = p.sharp_pct ? p.sharp_pct / 100 : null;
    const sharpFair = p.sharp_fair_odds || (p.sharp_pct ? (100 / Math.max(1, p.sharp_pct)).toFixed(2) : null);
    const initOdds = (p.has_market_odds === false) ? "" : (p.odds ? Number(p.odds).toFixed(2) : "");
    const evHTML = initOdds ? formatPickVerdict(prob, Number(initOdds), sharpProb) : `<span class="muted small">Enter odds</span>`;
    const sharpBadge = p.sharp_aligned && sharpFair ? `<span class="sharp-badge" title="Model aligns with Betfair Exchange">BFE ✓</span>` : "";

    return `
      <tr>
        <td>
          <div class="mono small">${esc(p.date.slice(5))} ${esc(p.time)}</div>
          <div class="muted small">${esc(p.league_name)}</div>
        </td>
        <td><strong>${esc(p.home)}</strong> vs ${esc(p.away)}</td>
        <td>
          <div class="small muted">${esc(p.market)}${sharpBadge}</div>
          <strong>${esc(selLabel)}</strong>
        </td>
        <td class="num mono">${esc(p.xg || "—")}</td>
        <td class="num mono"><strong>${p.prob_pct}%</strong><div class="small muted">Fair ${p.fair_odds}</div></td>
        <td class="num mono">${sharpFair ? `${sharpFair}<div class="small muted">${p.sharp_pct}%</div>` : "—"}</td>
        <td class="num">
          <input type="number" step="0.01" min="1.01" placeholder="Odds" value="${initOdds}" class="sb-odds-inline" data-pick-odds="${idx}" aria-label="SportyBet odds for ${esc(selLabel)}" />
        </td>
        <td class="num" data-pick-verdict="${idx}">${evHTML}</td>
        <td class="num">
          <button class="btn-mini" data-add-pick="${idx}">+ Slip</button>
        </td>
      </tr>
    `;
  }).join("");

  tbody.querySelectorAll("[data-pick-odds]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const idx = Number(inp.dataset.pickOdds);
      const p = list[idx];
      const od = parseFloat(inp.value);
      const cell = tbody.querySelector(`[data-pick-verdict="${idx}"]`);
      const sharpProb = p.sharp_pct ? p.sharp_pct / 100 : null;
      cell.innerHTML = formatPickVerdict((p.prob_pct || 0) / 100, od, sharpProb);
    });
  });

  tbody.querySelectorAll("[data-add-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.addPick);
      const p = list[idx];
      const inp = tbody.querySelector(`[data-pick-odds="${idx}"]`);
      const od = parseFloat(inp?.value) || p.odds || p.fair_odds;
      addToSlip({
        fixture_id: p.fixture_id,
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

/* ---------- Detail Builder (reused by Modal & Custom Predictor) ---------- */
function buildDetailHTML(p, containerId) {
  const mk = p.markets;
  const mo = p.market_odds || {};
  const sp = p.sharp_probs || {};
  const maxMat = Math.max(...mk.score_matrix.flat());

  const marketRows = [
    { market: "1X2", label: `${p.home} Win (1)`, prob: mk["1x2"].H.prob, pct: mk["1x2"].H.pct, fair: mk["1x2"].H.fair_odds, sharp: sp.H ? sp.H / 100 : null, odds: mo.H || "" },
    { market: "1X2", label: `Draw (X)`, prob: mk["1x2"].D.prob, pct: mk["1x2"].D.pct, fair: mk["1x2"].D.fair_odds, sharp: sp.D ? sp.D / 100 : null, odds: mo.D || "" },
    { market: "1X2", label: `${p.away} Win (2)`, prob: mk["1x2"].A.prob, pct: mk["1x2"].A.pct, fair: mk["1x2"].A.fair_odds, sharp: sp.A ? sp.A / 100 : null, odds: mo.A || "" },
    { market: "Double Chance", label: `${p.home} or Draw (1X)`, prob: mk.double_chance["1X"].prob, pct: mk.double_chance["1X"].pct, fair: mk.double_chance["1X"].fair_odds, sharp: sp["1X"] ? sp["1X"] / 100 : null, odds: "" },
    { market: "Double Chance", label: `Draw or ${p.away} (X2)`, prob: mk.double_chance["X2"].prob, pct: mk.double_chance["X2"].pct, fair: mk.double_chance["X2"].fair_odds, sharp: sp.X2 ? sp.X2 / 100 : null, odds: "" },
    { market: "Double Chance", label: `${p.home} or ${p.away} (12)`, prob: mk.double_chance["12"].prob, pct: mk.double_chance["12"].pct, fair: mk.double_chance["12"].fair_odds, sharp: sp["12"] ? sp["12"] / 100 : null, odds: "" },
    { market: "Over/Under", label: "Over 1.5 Goals", prob: mk.over_under["1.5"].over.prob, pct: mk.over_under["1.5"].over.pct, fair: mk.over_under["1.5"].over.fair_odds, sharp: null, odds: "" },
    { market: "Over/Under", label: "Over 2.5 Goals", prob: mk.over_under["2.5"].over.prob, pct: mk.over_under["2.5"].over.pct, fair: mk.over_under["2.5"].over.fair_odds, sharp: sp.O25 ? sp.O25 / 100 : null, odds: mo.O25 || "" },
    { market: "Over/Under", label: "Under 2.5 Goals", prob: mk.over_under["2.5"].under.prob, pct: mk.over_under["2.5"].under.pct, fair: mk.over_under["2.5"].under.fair_odds, sharp: sp.U25 ? sp.U25 / 100 : null, odds: mo.U25 || "" },
    { market: "Over/Under", label: "Under 3.5 Goals", prob: mk.over_under["3.5"].under.prob, pct: mk.over_under["3.5"].under.pct, fair: mk.over_under["3.5"].under.fair_odds, sharp: null, odds: "" },
    { market: "BTTS", label: "BTTS: Yes", prob: mk.btts.yes.prob, pct: mk.btts.yes.pct, fair: mk.btts.yes.fair_odds, sharp: null, odds: "" },
    { market: "BTTS", label: "BTTS: No", prob: mk.btts.no.prob, pct: mk.btts.no.pct, fair: mk.btts.no.fair_odds, sharp: null, odds: "" },
    { market: "Draw No Bet", label: `${p.home} (DNB)`, prob: mk.dnb.H.prob, pct: mk.dnb.H.pct, fair: mk.dnb.H.fair_odds, sharp: sp.DNB_H ? sp.DNB_H / 100 : null, odds: "" },
    { market: "Draw No Bet", label: `${p.away} (DNB)`, prob: mk.dnb.A.prob, pct: mk.dnb.A.pct, fair: mk.dnb.A.fair_odds, sharp: sp.DNB_A ? sp.DNB_A / 100 : null, odds: "" },
  ];

  const rowsHTML = marketRows.map((r, i) => {
    const evCell = formatPickVerdict(r.prob, Number(r.odds), r.sharp);
    const sharpNote = r.sharp ? ` · BFE ${(1 / r.sharp).toFixed(2)}` : "";
    return `
      <div class="mkt-row" data-row="${i}" data-prob="${r.prob}">
        <div>
          <div class="small muted">${esc(r.market)}</div>
          <strong>${esc(r.label)}</strong>
        </div>
        <div class="mono"><strong>${r.pct}%</strong><div class="small muted">Fair ${r.fair}${sharpNote}</div></div>
        <div class="hide-sm">
          <input type="number" step="0.01" min="1.01" placeholder="Odds" class="mkt-odds-input" value="${r.odds}" data-odds-idx="${i}" aria-label="SportyBet odds for ${esc(r.label)}" />
        </div>
        <div class="ev-cell" data-ev-idx="${i}">${evCell}</div>
        <button class="btn-mini" data-slip-idx="${i}">+ Slip</button>
      </div>
    `;
  }).join("");

  // Heatmap matrix
  let matHTML = `<table class="matrix-table"><thead><tr><th>H \\ A</th>${[0,1,2,3,4,5].map(j => `<th>${j}</th>`).join("")}</tr></thead><tbody>`;
  for (let i = 0; i < 6; i++) {
    matHTML += `<tr><th>${i}</th>`;
    for (let j = 0; j < 6; j++) {
      const val = mk.score_matrix[i][j];
      const alpha = maxMat > 0 ? Math.min(0.82, (val / maxMat) * 0.78 + 0.05) : 0.05;
      matHTML += `<td style="background:rgba(34,197,94,${alpha.toFixed(2)}); color:${alpha > 0.45 ? "#062110" : "#edf3f0"}; font-weight:${alpha > 0.45 ? 700 : 400};">${(val * 100).toFixed(1)}</td>`;
    }
    matHTML += `</tr>`;
  }
  matHTML += `</tbody></table>`;

  const topScoresHTML = mk.top_scores
    .map((s) => `<span class="m-cell" style="padding:5px 9px;"><span class="mono" style="font-weight:700;">${s.score}</span><span class="small muted mono">${(s.prob*100).toFixed(1)}%</span></span>`)
    .join("");

  const h2hHTML = (p.h2h && p.h2h.length)
    ? p.h2h.map((g) => `<div style="display:flex; justify-content:space-between; font-size:12px; padding:5px 0; border-bottom:1px solid var(--border);"><span class="muted mono">${g.date}</span><span>${esc(g.home)} <strong>${g.score}</strong> ${esc(g.away)}</span></div>`).join("")
    : `<p class="muted small">No recent head-to-head meetings in dataset.</p>`;

  const html = `
    <div class="bt-kpi-grid" style="margin-bottom:0;">
      <div class="bt-kpi"><span class="stat-label">${esc(p.home)} xG</span><div class="stat-value mono text-emerald">${mk.xg_home.toFixed(2)}</div><div class="sub">Elo ${p.ratings.home_elo} · Att ${p.ratings.home_attack} / Def ${p.ratings.home_defense}</div></div>
      <div class="bt-kpi"><span class="stat-label">${esc(p.away)} xG</span><div class="stat-value mono" style="color:var(--blue);">${mk.xg_away.toFixed(2)}</div><div class="sub">Elo ${p.ratings.away_elo} · Att ${p.ratings.away_attack} / Def ${p.ratings.away_defense}</div></div>
      <div class="bt-kpi"><span class="stat-label">Expected Total</span><div class="stat-value mono">${mk.xg_total.toFixed(2)}</div><div class="sub">Top Score: ${mk.top_scores[0].score} (${(mk.top_scores[0].prob*100).toFixed(1)}%)</div></div>
      <div class="bt-kpi"><span class="stat-label">Top Lean</span><div class="stat-value" style="font-size:16px; color:var(--emerald);">${esc(p.best_pick.label)}</div><div class="sub">${p.best_pick.prob_pct}% · Fair ${p.best_pick.fair_odds}</div></div>
    </div>

    <div class="detail-grid">
      <div class="detail-box">
        <h4>All Markets &amp; SportyBet Odds Checker</h4>
        <div class="mkt-rows" id="${containerId}-rows">${rowsHTML}</div>
      </div>

      <div style="display:flex; flex-direction:column; gap:14px;">
        <div class="detail-box">
          <h4>Scoreline Probability Matrix (%)</h4>
          ${matHTML}
          <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:10px;">${topScoresHTML}</div>
        </div>

        <div class="detail-box">
          <h4>Recent Form (Last 5)</h4>
          <div style="display:flex; flex-direction:column; gap:10px;">
            <div>
              <div style="display:flex; justify-content:space-between; margin-bottom:4px;"><strong>${esc(p.home)}</strong><span class="mono small muted">${p.form.home_all.ppg} PPG · O2.5 ${p.form.home_all.o25_pct}% · BTTS ${p.form.home_all.btts_pct}%</span></div>
              <div class="form-strip">${formBadgesHTML(p.form.home_all.badges)}</div>
            </div>
            <div>
              <div style="display:flex; justify-content:space-between; margin-bottom:4px;"><strong>${esc(p.away)}</strong><span class="mono small muted">${p.form.away_all.ppg} PPG · O2.5 ${p.form.away_all.o25_pct}% · BTTS ${p.form.away_all.btts_pct}%</span></div>
              <div class="form-strip">${formBadgesHTML(p.form.away_all.badges)}</div>
            </div>
          </div>
        </div>

        <div class="detail-box">
          <h4>Head-to-Head History</h4>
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
      if (!od || od <= 1.0) {
        cell.innerHTML = `<span class="muted small">Enter odds</span>`;
        return;
      }
      const edge = (r.prob - 1 / od) * 100;
      cell.innerHTML = `${formatPickVerdict(r.prob, od, r.sharp)}<div class="small muted mono">${edge >= 0 ? "+" : ""}${edge.toFixed(1)}% edge</div>`;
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

function openMatchModal(p) {
  $("#modal-league").textContent = `${p.league_name} · ${p.date} ${p.time}`;
  $("#modal-title").textContent = `${p.home} vs ${p.away}`;
  $("#modal-meta").textContent = p.referee ? `Referee: ${p.referee}` : "Model Confidence: " + p.confidence.label;
  const body = $("#modal-body");
  const { html, marketRows } = buildDetailHTML(p, "modal");
  body.innerHTML = html;
  wireDetailInteractions(body, p, marketRows);
  $("#match-modal").hidden = false;
}

function closeModal() {
  $("#match-modal").hidden = true;
}

/* ---------- Custom Predictor Tab ---------- */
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

/* ---------- Static-Mode Dixon-Coles Predictor ---------- */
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

async function predictStatic(league, home, away) {
  if (!state.ratings) {
    const data = await apiGet("api_data/ratings.json");
    state.ratings = data.leagues || {};
  }
  const lg = state.ratings[league];
  if (!lg || !lg.teams[home] || !lg.teams[away]) {
    throw new Error("Ratings unavailable for selected teams");
  }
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
  let pH = 0, pD = 0, pA = 0, pBtts = 0;
  const ou = { "0.5": 0, "1.5": 0, "2.5": 0, "3.5": 0, "4.5": 0 };
  const scores = [];
  for (let i = 0; i <= maxG; i++) {
    for (let j = 0; j <= maxG; j++) {
      const p = total > 0 ? mat[i][j] / total : 0;
      mat[i][j] = p;
      if (i > j) pH += p;
      else if (i === j) pD += p;
      else pA += p;
      if (i > 0 && j > 0) pBtts += p;
      const tot = i + j;
      for (const line of Object.keys(ou)) {
        if (tot > Number(line)) ou[line] += p;
      }
      if (i <= 5 && j <= 5) {
        scores.push({ score: `${i}-${j}`, home: i, away: j, prob: Number(p.toFixed(4)) });
      }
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
    over_under: Object.fromEntries(
      Object.entries(ou).map(([ln, p]) => [ln, { over: entry(p), under: entry(1 - p) }])
    ),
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

  const pairKey = [home, away].sort().join("||");
  return {
    league,
    league_name: lg.name,
    home,
    away,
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

async function runCustomPrediction() {
  const league = $("#pred-league").value;
  const home = $("#pred-home").value;
  const away = $("#pred-away").value;
  if (home === away) {
    toast("Choose two different teams");
    return;
  }
  const container = $("#predictor-result");
  container.innerHTML = `<div class="empty-state">Running Dixon-Coles &amp; Elo projection...</div>`;
  try {
    const p = state.staticMode
      ? await predictStatic(league, home, away)
      : await apiGet(`api/predict?league=${encodeURIComponent(league)}&home=${encodeURIComponent(home)}&away=${encodeURIComponent(away)}`);
    const { html, marketRows } = buildDetailHTML(p, "pred");
    container.innerHTML = `<div style="display:flex; flex-direction:column; gap:16px;">${html}</div>`;
    wireDetailInteractions(container, p, marketRows);
  } catch (e) {
    container.innerHTML = `<div class="empty-state">Could not generate prediction.</div>`;
  }
}

/* ---------- Standings Tab ---------- */
async function loadStandings(league) {
  const tbody = $("#standings-tbody");
  try {
    let data = state.tables[league];
    if (!data) {
      tbody.innerHTML = `<tr><td colspan="15" class="muted" style="text-align:center; padding:24px;">Loading table...</td></tr>`;
      data = await apiGet(`api/table?league=${encodeURIComponent(league)}`);
      state.tables[league] = data;
    }
    tbody.innerHTML = data.rows.map((r) => `
      <tr>
        <td class="mono muted">${r.pos}</td>
        <td><strong>${esc(r.team)}</strong></td>
        <td class="num mono">${r.p}</td>
        <td class="num mono">${r.w}</td>
        <td class="num mono">${r.d}</td>
        <td class="num mono">${r.l}</td>
        <td class="num mono">${r.gf}:${r.ga}</td>
        <td class="num mono">${r.gd > 0 ? "+" : ""}${r.gd}</td>
        <td class="num mono"><strong>${r.pts}</strong></td>
        <td class="num mono">${r.elo}</td>
        <td class="num mono ${r.attack >= 1.15 ? "text-emerald" : ""}">${r.attack}</td>
        <td class="num mono ${r.defense <= 0.85 ? "text-emerald" : r.defense >= 1.2 ? "text-red" : ""}">${r.defense}</td>
        <td class="num mono">${r.o25_pct}%</td>
        <td class="num mono">${r.btts_pct}%</td>
        <td><div class="form-strip">${formBadgesHTML(r.form)}</div></td>
      </tr>
    `).join("");
  } catch (e) {
    tbody.innerHTML = `<tr><td colspan="15" class="muted" style="text-align:center; padding:24px;">Failed to load standings.</td></tr>`;
  }
}

/* ---------- Backtest Tab ---------- */
async function loadBacktest() {
  try {
    const bt = state.backtest || await apiGet("api/backtest");
    state.backtest = bt;
    $("#bt-subtitle").textContent = `${bt.period} · ${bt.matches_tested.toLocaleString()} out-of-sample matches across 12 leagues.`;

    const vs = bt.value_summary;
    $("#bt-kpi-grid").innerHTML = `
      <div class="bt-kpi"><span class="stat-label">1X2 Accuracy</span><div class="stat-value mono">${bt.acc_1x2}%</div><div class="sub">vs ${bt.baseline_home_acc}% always-home</div></div>
      <div class="bt-kpi"><span class="stat-label">Double Chance</span><div class="stat-value mono text-emerald">${bt.acc_dc}%</div><div class="sub">Best 1X / X2 pick</div></div>
      <div class="bt-kpi"><span class="stat-label">Over 1.5 Goals</span><div class="stat-value mono text-emerald">${bt.acc_o15}%</div><div class="sub">Threshold 50%</div></div>
      <div class="bt-kpi"><span class="stat-label">Over/Under 2.5</span><div class="stat-value mono">${bt.acc_o25}%</div><div class="sub">Balanced goals line</div></div>
      <div class="bt-kpi"><span class="stat-label">BTTS</span><div class="stat-value mono">${bt.acc_btts}%</div><div class="sub">Both teams to score</div></div>
      <div class="bt-kpi"><span class="stat-label">Brier / Log-Loss</span><div class="stat-value mono" style="font-size:19px;">${bt.brier_score} / ${bt.log_loss}</div><div class="sub">Lower is sharper</div></div>
    `;

    // Calibration chart
    $("#calibration-chart").innerHTML = bt.calibration.map((c) => `
      <div class="cal-row">
        <span class="mono muted">${c.range}</span>
        <div class="cal-track" title="Predicted ${c.predicted}% · Actual ${c.actual}% (n=${c.n})">
          <div class="cal-actual" style="width:${c.actual}%"></div>
          <div class="cal-pred-mark" style="left:${c.predicted}%"></div>
        </div>
        <span class="mono small">${c.actual}% <span class="muted">(${c.predicted}%)</span></span>
      </div>
    `).join("") + `<div class="small muted" style="margin-top:6px;">Green bar = actual hit rate · White tick = model predicted probability</div>`;

    // Equity curve SVG
    renderEquitySVG(bt.equity_curve || []);

    // Per-league table
    $("#bt-league-tbody").innerHTML = bt.by_league.map((l) => `
      <tr>
        <td><strong>${esc(l.name)}</strong> <span class="muted small">(${l.league})</span></td>
        <td class="num mono">${l.matches.toLocaleString()}</td>
        <td class="num mono">${l.acc_1x2}%</td>
        <td class="num mono">${l.acc_o25}%</td>
        <td class="num mono">${l.acc_btts}%</td>
        <td class="num mono text-emerald">${l.acc_dc}%</td>
        <td class="num mono">${l.value_bets.toLocaleString()}</td>
        <td class="num mono ${l.value_roi_pct >= 0 ? "text-emerald" : "text-red"}">${l.value_roi_pct >= 0 ? "+" : ""}${l.value_roi_pct}%</td>
      </tr>
    `).join("");

    // Per-year table
    const yearBody = $("#bt-year-tbody");
    if (yearBody && bt.by_year) {
      yearBody.innerHTML = bt.by_year.map((y) => `
        <tr>
          <td class="mono"><strong>${y.year}</strong></td>
          <td class="num mono">${y.matches.toLocaleString()}</td>
          <td class="num mono">${y.acc_1x2}%</td>
          <td class="num mono text-emerald">${y.acc_dc}%</td>
          <td class="num mono">${y.acc_o25}%</td>
          <td class="num mono">${y.value_bets.toLocaleString()}</td>
          <td class="num mono ${y.value_roi_pct >= 0 ? "text-emerald" : "text-red"}">${y.value_roi_pct >= 0 ? "+" : ""}${y.value_roi_pct}%</td>
        </tr>
      `).join("");
    }
  } catch (e) {
    toast("Failed to load backtest data");
  }
}

function renderEquitySVG(pts) {
  const el = $("#equity-chart");
  if (!pts.length) {
    el.innerHTML = `<div class="empty-state">No curve data.</div>`;
    return;
  }
  const w = 540, h = 210, pad = 28;
  const vals = [0, ...pts.map((p) => p.pnl)];
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const range = Math.max(10, maxV - minV);
  const sx = (i) => pad + (i / Math.max(1, pts.length - 1)) * (w - pad * 2);
  const sy = (v) => pad + ((maxV - v) / range) * (h - pad * 2);
  const zeroY = sy(0);
  const d = pts.map((p, i) => `${i === 0 ? "M" : "L"}${sx(i).toFixed(1)},${sy(p.pnl).toFixed(1)}`).join(" ");
  const last = pts[pts.length - 1];
  const color = last.pnl >= 0 ? "#22c55e" : "#ef4444";

  el.innerHTML = `
    <svg viewBox="0 0 ${w} ${h}" width="100%" height="100%">
      <line x1="${pad}" y1="${zeroY.toFixed(1)}" x2="${w - pad}" y2="${zeroY.toFixed(1)}" stroke="rgba(255,255,255,0.2)" stroke-dasharray="4 4" />
      <path d="${d}" fill="none" stroke="${color}" stroke-width="2.2" />
      <text x="${pad}" y="16" fill="#8fa399" font-size="11" font-family="JetBrains Mono">Max: ${maxV.toFixed(0)}u</text>
      <text x="${w - pad}" y="16" text-anchor="end" fill="${color}" font-size="11" font-weight="700" font-family="JetBrains Mono">Final: ${last.pnl > 0 ? "+" : ""}${last.pnl}u</text>
      <text x="${pad}" y="${h - 6}" fill="#64786e" font-size="10" font-family="JetBrains Mono">${pts[0].date}</text>
      <text x="${w - pad}" y="${h - 6}" text-anchor="end" fill="#64786e" font-size="10" font-family="JetBrains Mono">${last.date}</text>
    </svg>
  `;
}

/* ---------- Slip Drawer ---------- */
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
  toast(`Added ${item.selection}`);
}

function renderSlip() {
  $("#slip-count").textContent = state.slip.length;
  const wrap = $("#slip-items");
  if (!state.slip.length) {
    wrap.innerHTML = `<div class="empty-state">No selections yet.<br/><span class="small">Click <strong>+ Slip</strong> on any pick or inside a match card.</span></div>`;
    updateSlipTotals();
    return;
  }
  wrap.innerHTML = state.slip.map((it, i) => `
    <div class="slip-item">
      <div class="slip-item-top">
        <div>
          <div class="small muted">${esc(it.match)} · ${esc(it.market)}</div>
          <strong>${esc(it.selection)}</strong>
        </div>
        <button class="btn-icon" style="width:24px;height:24px;font-size:11px;" data-rm-slip="${i}">✕</button>
      </div>
      <div class="slip-item-controls">
        <span class="mono muted">${it.prob_pct}% · Fair ${it.fair_odds}</span>
        <div style="display:flex;align-items:center;gap:6px;">
          <span class="small muted">Odds</span>
          <input type="number" step="0.01" min="1.01" value="${it.odds}" class="mkt-odds-input" style="width:72px;" data-slip-odds="${i}" />
        </div>
      </div>
    </div>
  `).join("");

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
  evEl.textContent = `${ev >= 0 ? "+" : ""}${ev.toFixed(1)}%`;
  evEl.className = `mono ${ev >= 0 ? "text-emerald" : "text-red"}`;
}

function readStaticSlips() {
  try {
    return JSON.parse(localStorage.getItem("pitchiq_saved_slips") || "[]");
  } catch (_) {
    return [];
  }
}

function writeStaticSlips(slips) {
  localStorage.setItem("pitchiq_saved_slips", JSON.stringify(slips));
}

async function saveSlipToServer() {
  if (!state.slip.length) {
    toast("Add at least one selection first");
    return;
  }
  const stake = parseFloat($("#slip-stake").value) || 0;
  const currency = $("#slip-currency").value || "₦";
  if (stake <= 0) {
    toast("Enter a valid stake");
    return;
  }
  try {
    if (state.staticMode) {
      let combOdds = 1.0;
      let combProb = 1.0;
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
    $("#slip-drawer").hidden = true;
    toast("Slip saved to tracker");
    if (state.currentTab === "history") loadSavedSlips();
  } catch (e) {
    toast("Could not save slip");
  }
}

/* ---------- Saved Slips Tab ---------- */
async function loadSavedSlips() {
  try {
    const slips = state.staticMode ? readStaticSlips() : ((await apiGet("api/slips")).slips || []);
    const settled = slips.filter((s) => s.status === "won" || s.status === "lost");
    const won = slips.filter((s) => s.status === "won");
    const staked = settled.reduce((a, s) => a + s.stake, 0);
    const returned = won.reduce((a, s) => a + s.potential_return, 0);
    const pnl = returned - staked;

    $("#slips-summary").innerHTML = `
      <div class="bt-kpi"><span class="stat-label">Saved Slips</span><div class="stat-value mono">${slips.length}</div></div>
      <div class="bt-kpi"><span class="stat-label">Settled W / L</span><div class="stat-value mono">${won.length} / ${settled.length - won.length}</div></div>
      <div class="bt-kpi"><span class="stat-label">Total Staked</span><div class="stat-value mono">${staked.toLocaleString(undefined, { maximumFractionDigits: 0 })}</div></div>
      <div class="bt-kpi"><span class="stat-label">Net P&amp;L</span><div class="stat-value mono ${pnl >= 0 ? "text-emerald" : "text-red"}">${pnl >= 0 ? "+" : ""}${pnl.toLocaleString(undefined, { maximumFractionDigits: 0 })}</div></div>
    `;

    const listEl = $("#saved-slips-list");
    if (!slips.length) {
      listEl.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">No saved slips yet. Add selections to your Slip and click <strong>Save to Tracker</strong>.</div>`;
      return;
    }

    listEl.innerHTML = slips.map((s) => `
      <div class="saved-slip-card">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <span class="mono small muted">#${s.id} · ${s.created_at}</span>
          <span class="conf-badge ${s.status === "won" ? "conf-high" : s.status === "lost" ? "" : "conf-medium"}" style="${s.status === "lost" ? "background:var(--red-dim);color:var(--red);" : ""}">${s.status.toUpperCase()}</span>
        </div>
        <div style="display:flex; flex-direction:column; gap:5px;">
          ${s.items.map((it) => `<div style="font-size:12.5px; display:flex; justify-content:space-between; gap:8px;"><span><strong>${esc(it.selection)}</strong> <span class="muted small">(${esc(it.match)})</span></span><span class="mono">${Number(it.odds).toFixed(2)}</span></div>`).join("")}
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12px; padding-top:8px; border-top:1px solid var(--border);">
          <span class="mono">Stake: ${esc(s.currency)}${s.stake}</span>
          <span class="mono">Odds: ${s.combined_odds}</span>
          <span class="mono text-emerald">Ret: ${esc(s.currency)}${s.potential_return}</span>
        </div>
        <div style="display:flex; gap:6px; justify-content:flex-end;">
          <button class="btn-mini" data-status-slip="${s.id}" data-status="won">Won</button>
          <button class="btn-mini" data-status-slip="${s.id}" data-status="lost">Lost</button>
          <button class="btn-mini" data-status-slip="${s.id}" data-status="void">Void</button>
          <button class="btn-mini" style="color:var(--red);" data-del-slip="${s.id}">Delete</button>
        </div>
      </div>
    `).join("");

    listEl.querySelectorAll("[data-status-slip]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (state.staticMode) {
          const updated = readStaticSlips().map((s) =>
            s.id === btn.dataset.statusSlip ? { ...s, status: btn.dataset.status } : s
          );
          writeStaticSlips(updated);
        } else {
          await apiSend(`api/slips/${btn.dataset.statusSlip}`, "PATCH", { status: btn.dataset.status });
        }
        toast(`Marked as ${btn.dataset.status.toUpperCase()}`);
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

/* ---------- Refresh Data ---------- */
async function refreshData() {
  const btn = $("#btn-refresh");
  btn.disabled = true;
  btn.querySelector("span:last-child").textContent = "Updating...";
  try {
    if (state.staticMode) {
      state.backtest = null;
      state.ratings = null;
      await init(true);
      toast("Synced latest GitHub Pages build (auto-updated daily)");
    } else {
      const res = await apiSend("api/refresh", "POST");
      toast(`Refreshed ${res.leagues_refreshed} leagues · ${res.upcoming_count} fixtures`);
      state.backtest = null;
      await init();
    }
    if (state.currentTab === "backtest") loadBacktest();
    if (state.currentTab === "tables") loadStandings($("#table-league").value);
  } catch (e) {
    toast("Refresh failed — keeping existing data");
  } finally {
    btn.disabled = false;
    btn.querySelector("span:last-child").textContent = "Refresh Data";
  }
}

init();
