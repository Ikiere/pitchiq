"""
PitchIQ Football Prediction Engine.

Pure-Python implementation of:
- Multi-decade (20+ seasons) chronological Elo rating system with inter-season mean regression
- Time-weighted, opponent-adjusted iterative Dixon-Coles Poisson goal model
- Per-league Dixon-Coles low-score correlation (rho) estimation
- Optional xG blending (when HxG/AxG columns are present in source data)
- Full market probability derivation (1X2, Double Chance, Over/Under 0.5-4.5, BTTS, DNB, Exact Score)
- Sharp Betfair Exchange (BFE) devigged benchmark & SportyBet EV / Ticket recommender
- Multi-year chronological walk-forward backtester with disk cache (zero look-ahead bias)
"""

from __future__ import annotations

import csv
import datetime as dt
import json
import math
import os
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
BACKTEST_CACHE_PATH = os.path.join(DATA_DIR, "backtest_cache.json")
MODEL_VERSION = "2.0.0"

LEAGUE_META: Dict[str, Dict[str, str]] = {
    "E0": {"name": "Premier League", "country": "England", "flag": "🏴󠁧󠁢󠁥󠁮󠁧󠁿"},
    "E1": {"name": "Championship", "country": "England", "flag": "🏴󠁧󠁢󠁥󠁮󠁧󠁿"},
    "E2": {"name": "League One", "country": "England", "flag": "🏴󠁧󠁢󠁥󠁮󠁧󠁿"},
    "E3": {"name": "League Two", "country": "England", "flag": "🏴󠁧󠁢󠁥󠁮󠁧󠁿"},
    "EC": {"name": "National League", "country": "England", "flag": "🏴󠁧󠁢󠁥󠁮󠁧󠁿"},
    "SC0": {"name": "Scottish Premiership", "country": "Scotland", "flag": "🏴󠁧󠁢󠁳󠁣󠁴󠁿"},
    "P1": {"name": "Primeira Liga", "country": "Portugal", "flag": "🇵🇹"},
    "SP1": {"name": "La Liga", "country": "Spain", "flag": "🇪🇸"},
    "I1": {"name": "Serie A", "country": "Italy", "flag": "🇮🇹"},
    "D1": {"name": "Bundesliga", "country": "Germany", "flag": "🇩🇪"},
    "F1": {"name": "Ligue 1", "country": "France", "flag": "🇫🇷"},
    "N1": {"name": "Eredivisie", "country": "Netherlands", "flag": "🇳🇱"},
}

# 21 seasons (2006/07 through 2026/27 — 20+ years)
SEASONS = [f"{yr % 100:02d}{(yr + 1) % 100:02d}" for yr in range(2006, 2027)]
CURRENT_SEASON = SEASONS[-1]

MAX_GOALS = 8
HALF_LIFE_DAYS = 280.0
POISSON_WINDOW_DAYS = 1825  # ~5 years (~99% of time-decay weight)
SHRINKAGE_WEIGHT = 8.0      # Bayesian prior weight toward league mean
XG_BLEND = 0.40             # weight on xG when available
DIXON_COLES_RHO_DEFAULT = -0.06
ELO_SEASON_RETAIN = 0.75    # retain 75% of deviation from 1500 across seasons
ELO_PROMOTED_START = 1465.0


def _parse_date(s: str) -> Optional[dt.date]:
    s = (s or "").strip()
    if not s:
        return None
    for fmt in ("%d/%m/%Y", "%d/%m/%y", "%Y-%m-%d"):
        try:
            return dt.datetime.strptime(s, fmt).date()
        except ValueError:
            continue
    return None


def _to_float(val: Any) -> Optional[float]:
    if val is None:
        return None
    s = str(val).strip()
    if not s:
        return None
    try:
        v = float(s)
        if math.isnan(v) or math.isinf(v):
            return None
        return v
    except ValueError:
        return None


def _to_int(val: Any) -> Optional[int]:
    f = _to_float(val)
    if f is None:
        return None
    return int(round(f))


@dataclass
class MatchRecord:
    league: str
    season: str
    date: dt.date
    time: str
    home: str
    away: str
    fthg: int
    ftag: int
    ftr: str
    hxg: Optional[float] = None
    axg: Optional[float] = None
    hs: Optional[int] = None
    as_: Optional[int] = None
    hst: Optional[int] = None
    ast: Optional[int] = None
    hc: Optional[int] = None
    ac: Optional[int] = None
    avg_h: Optional[float] = None
    avg_d: Optional[float] = None
    avg_a: Optional[float] = None
    avg_o25: Optional[float] = None
    avg_u25: Optional[float] = None
    b365_h: Optional[float] = None
    b365_d: Optional[float] = None
    b365_a: Optional[float] = None
    bfe_h: Optional[float] = None
    bfe_d: Optional[float] = None
    bfe_a: Optional[float] = None
    bfe_o25: Optional[float] = None
    bfe_u25: Optional[float] = None
    status: str = "pre"  # pre | in
    status_detail: str = ""
    clock: str = ""
    home_score: Optional[int] = None
    away_score: Optional[int] = None
    kickoff_iso: str = ""
    source: str = "csv"


@dataclass
class Fixture:
    id: str
    league: str
    date: dt.date
    time: str
    home: str
    away: str
    referee: str
    odds_h: Optional[float] = None
    odds_d: Optional[float] = None
    odds_a: Optional[float] = None
    odds_o25: Optional[float] = None
    odds_u25: Optional[float] = None
    b365_h: Optional[float] = None
    b365_d: Optional[float] = None
    b365_a: Optional[float] = None
    bfe_h: Optional[float] = None
    bfe_d: Optional[float] = None
    bfe_a: Optional[float] = None
    bfe_o25: Optional[float] = None
    bfe_u25: Optional[float] = None
    status: str = "pre"  # pre | in
    status_detail: str = ""
    clock: str = ""
    home_score: Optional[int] = None
    away_score: Optional[int] = None
    kickoff_iso: str = ""
    source: str = "csv"


def _poisson_pmf(k: int, lam: float) -> float:
    if lam <= 0.0:
        return 1.0 if k == 0 else 0.0
    return math.exp(-lam) * (lam ** k) / math.factorial(k)


def _dixon_coles_tau(x: int, y: int, lam: float, mu: float, rho: float) -> float:
    if x == 0 and y == 0:
        return 1.0 - lam * mu * rho
    if x == 0 and y == 1:
        return 1.0 + lam * rho
    if x == 1 and y == 0:
        return 1.0 + mu * rho
    if x == 1 and y == 1:
        return 1.0 - rho
    return 1.0


def devig_odds(odds_list: List[Optional[float]]) -> Optional[List[float]]:
    """Convert a complete set of decimal odds (2-way or 3-way) to margin-free probabilities."""
    if any(o is None or o <= 1.0 for o in odds_list):
        return None
    inv = [1.0 / float(o) for o in odds_list]  # type: ignore[arg-type]
    total = sum(inv)
    if total <= 0:
        return None
    return [p / total for p in inv]


def build_score_matrix(lam_h: float, lam_a: float, rho: float = DIXON_COLES_RHO_DEFAULT) -> List[List[float]]:
    pmf_h = [_poisson_pmf(i, lam_h) for i in range(MAX_GOALS + 1)]
    pmf_a = [_poisson_pmf(j, lam_a) for j in range(MAX_GOALS + 1)]
    mat = []
    total = 0.0
    for i in range(MAX_GOALS + 1):
        row = []
        for j in range(MAX_GOALS + 1):
            tau = _dixon_coles_tau(i, j, lam_h, lam_a, rho)
            p = max(0.0, pmf_h[i] * pmf_a[j] * tau)
            row.append(p)
            total += p
        mat.append(row)
    if total > 0:
        for i in range(MAX_GOALS + 1):
            for j in range(MAX_GOALS + 1):
                mat[i][j] /= total
    return mat


def compute_fast_probs(lam_h: float, lam_a: float, rho: float = DIXON_COLES_RHO_DEFAULT) -> Tuple[float, float, float, float, float, float, float, float]:
    """Fast scalar market probabilities without allocating exact-score tables (used in backtesting)."""
    mat = build_score_matrix(lam_h, lam_a, rho)
    p_h = p_d = p_a = p_btts = p_o25 = p_o15 = 0.0
    for i in range(MAX_GOALS + 1):
        row = mat[i]
        for j in range(MAX_GOALS + 1):
            p = row[j]
            if i > j:
                p_h += p
            elif i == j:
                p_d += p
            else:
                p_a += p
            if i > 0 and j > 0:
                p_btts += p
            tot = i + j
            if tot >= 3:
                p_o25 += p
            if tot >= 2:
                p_o15 += p
    return p_h, p_d, p_a, p_o25, p_o15, p_btts, p_h + p_d, p_d + p_a


def compute_markets(lam_h: float, lam_a: float, rho: float = DIXON_COLES_RHO_DEFAULT) -> Dict[str, Any]:
    mat = build_score_matrix(lam_h, lam_a, rho)
    p_h = p_d = p_a = 0.0
    p_btts_yes = 0.0
    p_h_minus_15 = p_a_minus_15 = 0.0
    ou = {0.5: 0.0, 1.5: 0.0, 2.5: 0.0, 3.5: 0.0, 4.5: 0.0}
    scores = []

    for i in range(MAX_GOALS + 1):
        for j in range(MAX_GOALS + 1):
            p = mat[i][j]
            if i > j:
                p_h += p
            elif i == j:
                p_d += p
            else:
                p_a += p
            if i - j >= 2:
                p_h_minus_15 += p
            if j - i >= 2:
                p_a_minus_15 += p
            if i > 0 and j > 0:
                p_btts_yes += p
            tot = i + j
            for line in ou:
                if tot > line:
                    ou[line] += p
            if i <= 5 and j <= 5:
                scores.append({"score": f"{i}-{j}", "home": i, "away": j, "prob": round(p, 4)})

    scores.sort(key=lambda x: x["prob"], reverse=True)
    p_dnb_h = p_h / (p_h + p_a) if (p_h + p_a) > 0 else 0.5
    p_dnb_a = p_a / (p_h + p_a) if (p_h + p_a) > 0 else 0.5

    def _entry(p: float) -> Dict[str, Any]:
        p_c = max(0.001, min(0.999, p))
        return {"prob": round(p_c, 4), "pct": round(p_c * 100.0, 1), "fair_odds": round(1.0 / p_c, 2)}

    return {
        "xg_home": round(lam_h, 2),
        "xg_away": round(lam_a, 2),
        "xg_total": round(lam_h + lam_a, 2),
        "1x2": {"H": _entry(p_h), "D": _entry(p_d), "A": _entry(p_a)},
        "double_chance": {"1X": _entry(p_h + p_d), "X2": _entry(p_d + p_a), "12": _entry(p_h + p_a)},
        "btts": {"yes": _entry(p_btts_yes), "no": _entry(1.0 - p_btts_yes)},
        "dnb": {"H": _entry(p_dnb_h), "A": _entry(p_dnb_a)},
        "handicap": {
            "H-1.5": _entry(p_h_minus_15),
            "A+1.5": _entry(1.0 - p_h_minus_15),
            "A-1.5": _entry(p_a_minus_15),
            "H+1.5": _entry(1.0 - p_a_minus_15),
            "H0": _entry(p_dnb_h),
            "A0": _entry(p_dnb_a),
        },
        "over_under": {
            f"{line}": {"over": _entry(p), "under": _entry(1.0 - p)}
            for line, p in ou.items()
        },
        "top_scores": scores[:6],
        "score_matrix": [[round(mat[i][j], 4) for j in range(6)] for i in range(6)],
    }


def evaluate_odds(
    prob: float,
    odds: Optional[float],
    sharp_prob: Optional[float] = None,
) -> Optional[Dict[str, Any]]:
    if odds is None or odds <= 1.0 or prob <= 0.0:
        return None
    implied = 1.0 / odds
    edge = prob - implied
    ev = prob * odds - 1.0
    b = odds - 1.0
    kelly_full = (prob * b - (1.0 - prob)) / b if b > 0 else 0.0
    kelly_q = max(0.0, min(0.05, kelly_full * 0.25))  # quarter Kelly, capped at 5%

    sharp_ev = (sharp_prob * odds - 1.0) if sharp_prob is not None else None
    sharp_aligned = True if sharp_prob is None else (prob >= sharp_prob - 0.045)

    if ev >= 0.05 and edge >= 0.03 and (sharp_prob is None or sharp_ev >= -0.02):
        verdict = "STRONG VALUE"
    elif ev >= 0.03 and edge >= 0.02:
        verdict = "VALUE PLAY" if sharp_aligned else "MODEL-ONLY VALUE"
    elif ev >= 0.0:
        verdict = "FAIR ODDS"
    else:
        verdict = "SKIP (-EV)"

    return {
        "odds": round(odds, 2),
        "implied_pct": round(implied * 100.0, 1),
        "edge_pct": round(edge * 100.0, 1),
        "ev_pct": round(ev * 100.0, 1),
        "kelly_pct": round(kelly_q * 100.0, 2),
        "sharp_pct": round(sharp_prob * 100.0, 1) if sharp_prob is not None else None,
        "sharp_fair_odds": round(1.0 / max(0.01, sharp_prob), 2) if sharp_prob is not None else None,
        "sharp_aligned": sharp_aligned,
        "verdict": verdict,
        "is_value": ev >= 0.035 and edge >= 0.02,
    }


def _advance_elo(
    elo: Dict[str, float],
    m: MatchRecord,
    first_season: str,
    prev_season: Optional[str],
) -> str:
    """Apply inter-season mean regression on season boundary and update Elo for one match."""
    if prev_season is not None and m.season != prev_season:
        for t in list(elo.keys()):
            elo[t] = 1500.0 + ELO_SEASON_RETAIN * (elo[t] - 1500.0)
    default_elo = 1500.0 if m.season == first_season else ELO_PROMOTED_START
    rh = elo.get(m.home, default_elo)
    ra = elo.get(m.away, default_elo)
    exp_h = 1.0 / (1.0 + 10.0 ** ((ra - (rh + 65.0)) / 400.0))
    actual_h = 1.0 if m.fthg > m.ftag else (0.5 if m.fthg == m.ftag else 0.0)
    gd = abs(m.fthg - m.ftag)
    margin_mult = math.log(gd + 1.0) * 0.7 + 1.0 if gd > 1 else 1.0
    delta = 22.0 * margin_mult * (actual_h - exp_h)
    elo[m.home] = rh + delta
    elo[m.away] = ra - delta
    return m.season


@dataclass
class LeagueModel:
    league: str
    matches: List[MatchRecord]
    ref_date: dt.date
    avg_home_goals: float = 1.48
    avg_away_goals: float = 1.18
    rho: float = DIXON_COLES_RHO_DEFAULT
    attack_home: Dict[str, float] = field(default_factory=dict)
    defense_home: Dict[str, float] = field(default_factory=dict)
    attack_away: Dict[str, float] = field(default_factory=dict)
    defense_away: Dict[str, float] = field(default_factory=dict)
    attack_all: Dict[str, float] = field(default_factory=dict)
    defense_all: Dict[str, float] = field(default_factory=dict)
    team_weight: Dict[str, float] = field(default_factory=dict)
    elo: Dict[str, float] = field(default_factory=dict)
    teams: List[str] = field(default_factory=list)
    by_team: Dict[str, List[MatchRecord]] = field(default_factory=dict)
    seasons_present: List[str] = field(default_factory=list)

    def fit(
        self,
        n_iter: int = 20,
        init_attack: Optional[Dict[str, float]] = None,
        init_defense: Optional[Dict[str, float]] = None,
        fit_rho: bool = True,
        precomputed_elo: Optional[Dict[str, float]] = None,
        is_sorted_window: bool = False,
    ) -> None:
        if not self.matches:
            return

        if is_sorted_window and precomputed_elo is not None:
            window_matches = self.matches
            elo = precomputed_elo
            by_team: Dict[str, List[MatchRecord]] = {}
            seasons_set: set[str] = set()
        else:
            sorted_matches = sorted(self.matches, key=lambda m: (m.date, m.time))
            by_team = defaultdict(list)
            seasons_set = set()
            elo = {}
            first_season = sorted_matches[0].season
            prev_season: Optional[str] = None
            for m in sorted_matches:
                by_team[m.home].append(m)
                by_team[m.away].append(m)
                seasons_set.add(m.season)
                prev_season = _advance_elo(elo, m, first_season, prev_season)

            cutoff_date = self.ref_date - dt.timedelta(days=POISSON_WINDOW_DAYS)
            window_matches = [m for m in sorted_matches if m.date >= cutoff_date]
            if len(window_matches) < 120:
                window_matches = sorted_matches[-min(len(sorted_matches), 1200):]

        # 2. Time-weighted opponent-adjusted Poisson fit over active decay window
        decay_k = math.log(2.0) / HALF_LIFE_DAYS

        total_w = 0.0
        sum_hg = 0.0
        sum_ag = 0.0
        weighted_obs: List[Tuple[str, str, float, float, float, int, int]] = []
        active_teams = set()

        for m in window_matches:
            days_ago = max(0, (self.ref_date - m.date).days)
            w = math.exp(-decay_k * days_ago)
            hg = float(m.fthg)
            ag = float(m.ftag)
            if m.hxg is not None and m.axg is not None:
                hg = (1.0 - XG_BLEND) * hg + XG_BLEND * m.hxg
                ag = (1.0 - XG_BLEND) * ag + XG_BLEND * m.axg
            total_w += w
            sum_hg += w * hg
            sum_ag += w * ag
            weighted_obs.append((m.home, m.away, w, hg, ag, m.fthg, m.ftag))
            active_teams.add(m.home)
            active_teams.add(m.away)

        if total_w > 0:
            self.avg_home_goals = max(0.8, sum_hg / total_w)
            self.avg_away_goals = max(0.6, sum_ag / total_w)

        mu_h = self.avg_home_goals
        mu_a = self.avg_away_goals
        avg_all = 0.5 * (mu_h + mu_a)

        # Accumulate raw weighted team goals & weights once
        t_gf = defaultdict(float)
        t_ga = defaultdict(float)
        t_w = defaultdict(float)
        t_hg = defaultdict(float)
        t_hga = defaultdict(float)
        t_hw = defaultdict(float)
        t_ag = defaultdict(float)
        t_aga = defaultdict(float)
        t_aw = defaultdict(float)

        for home, away, w, hg, ag, _, _ in weighted_obs:
            t_gf[home] += w * hg
            t_ga[home] += w * ag
            t_w[home] += w
            t_gf[away] += w * ag
            t_ga[away] += w * hg
            t_w[away] += w

            t_hg[home] += w * hg
            t_hga[home] += w * ag
            t_hw[home] += w
            t_ag[away] += w * ag
            t_aga[away] += w * hg
            t_aw[away] += w

        att: Dict[str, float] = {}
        dfn: Dict[str, float] = {}
        for t in active_teams:
            att[t] = init_attack.get(t, 1.0) if init_attack else 1.0
            dfn[t] = init_defense.get(t, 1.0) if init_defense else 1.0

        prior_num = SHRINKAGE_WEIGHT * avg_all

        # Iterative fixed-point solution for penalized Poisson log-likelihood
        for _ in range(n_iter):
            att_denom = defaultdict(float)
            def_denom = defaultdict(float)
            for home, away, w, _, _, _, _ in weighted_obs:
                att_denom[home] += w * dfn[away] * mu_h
                def_denom[home] += w * att[away] * mu_a
                att_denom[away] += w * dfn[home] * mu_a
                def_denom[away] += w * att[home] * mu_h

            new_att: Dict[str, float] = {}
            new_dfn: Dict[str, float] = {}
            for t in active_teams:
                raw_a = (t_gf[t] + prior_num) / max(1e-6, att_denom[t] + prior_num)
                raw_d = (t_ga[t] + prior_num) / max(1e-6, def_denom[t] + prior_num)
                new_att[t] = max(0.35, min(2.6, 0.7 * raw_a + 0.3 * att[t]))
                new_dfn[t] = max(0.35, min(2.6, 0.7 * raw_d + 0.3 * dfn[t]))

            # Normalize weighted mean to 1.0 to keep parameters identifiable
            w_sum = sum(t_w[t] for t in active_teams) or 1.0
            mean_a = sum(t_w[t] * new_att[t] for t in active_teams) / w_sum
            mean_d = sum(t_w[t] * new_dfn[t] for t in active_teams) / w_sum
            scale_a = mean_a if mean_a > 0 else 1.0
            scale_d = mean_d if mean_d > 0 else 1.0
            for t in active_teams:
                att[t] = max(0.35, min(2.6, new_att[t] / scale_a))
                dfn[t] = max(0.35, min(2.6, new_dfn[t] / scale_d))

        # Venue-specific attack/defense shrunk toward opponent-adjusted overall strength
        att_h_denom = defaultdict(float)
        def_h_denom = defaultdict(float)
        att_a_denom = defaultdict(float)
        def_a_denom = defaultdict(float)
        for home, away, w, _, _, _, _ in weighted_obs:
            att_h_denom[home] += w * dfn[away] * mu_h
            def_h_denom[home] += w * att[away] * mu_a
            att_a_denom[away] += w * dfn[home] * mu_a
            def_a_denom[away] += w * att[home] * mu_h

        target_teams = sorted(by_team.keys()) if by_team else sorted(active_teams)
        for team in target_teams:
            a_all = att.get(team, 1.0)
            d_all = dfn.get(team, 1.0)
            self.attack_all[team] = a_all
            self.defense_all[team] = d_all

            att_h = (t_hg[team] + SHRINKAGE_WEIGHT * a_all * mu_h) / max(
                1e-6, att_h_denom[team] + SHRINKAGE_WEIGHT * mu_h
            )
            def_h = (t_hga[team] + SHRINKAGE_WEIGHT * d_all * mu_a) / max(
                1e-6, def_h_denom[team] + SHRINKAGE_WEIGHT * mu_a
            )
            self.attack_home[team] = max(0.35, min(2.6, att_h))
            self.defense_home[team] = max(0.35, min(2.6, def_h))

            att_a = (t_ag[team] + SHRINKAGE_WEIGHT * a_all * mu_a) / max(
                1e-6, att_a_denom[team] + SHRINKAGE_WEIGHT * mu_a
            )
            def_a = (t_aga[team] + SHRINKAGE_WEIGHT * d_all * mu_h) / max(
                1e-6, def_a_denom[team] + SHRINKAGE_WEIGHT * mu_h
            )
            self.attack_away[team] = max(0.35, min(2.6, att_a))
            self.defense_away[team] = max(0.35, min(2.6, def_a))

            self.team_weight[team] = t_w.get(team, 0.0)
            self.elo[team] = round(elo.get(team, 1500.0), 1)

        # 3. Fit league-specific Dixon-Coles low-score correlation rho
        if fit_rho and weighted_obs:
            low_obs: List[Tuple[int, int, float, float, float]] = []
            for home, away, w, _, _, fh, fa in weighted_obs:
                if fh <= 1 and fa <= 1:
                    lh = max(0.25, min(4.0, (0.6 * self.attack_home[home] + 0.4 * att.get(home, 1.0))
                             * (0.6 * self.defense_away[away] + 0.4 * dfn.get(away, 1.0)) * mu_h))
                    la = max(0.20, min(3.8, (0.6 * self.attack_away[away] + 0.4 * att.get(away, 1.0))
                             * (0.6 * self.defense_home[home] + 0.4 * dfn.get(home, 1.0)) * mu_a))
                    low_obs.append((fh, fa, lh, la, w))

            best_rho = DIXON_COLES_RHO_DEFAULT
            best_ll = -1e18
            for step in range(-18, 5, 2):
                cand_rho = step / 100.0
                ll = 0.0
                valid = True
                for fh, fa, lh, la, w in low_obs:
                    tau = _dixon_coles_tau(fh, fa, lh, la, cand_rho)
                    if tau <= 0.05:
                        valid = False
                        break
                    ll += w * math.log(tau)
                if valid and ll > best_ll:
                    best_ll = ll
                    best_rho = cand_rho
            self.rho = best_rho

        self.teams = target_teams
        self.by_team = by_team
        self.seasons_present = sorted(seasons_set)

    def expected_goals(self, home: str, away: str) -> Tuple[float, float]:
        ah = 0.60 * self.attack_home.get(home, 1.0) + 0.40 * self.attack_all.get(home, 1.0)
        dh = 0.60 * self.defense_home.get(home, 1.0) + 0.40 * self.defense_all.get(home, 1.0)
        aa = 0.60 * self.attack_away.get(away, 1.0) + 0.40 * self.attack_all.get(away, 1.0)
        da = 0.60 * self.defense_away.get(away, 1.0) + 0.40 * self.defense_all.get(away, 1.0)

        lam_h = ah * da * self.avg_home_goals
        lam_a = aa * dh * self.avg_away_goals

        # Gentle Elo adjustment (kept small to avoid double-counting Poisson strength)
        elo_diff = (self.elo.get(home, 1500.0) - self.elo.get(away, 1500.0)) / 400.0
        elo_factor = math.exp(0.035 * max(-1.8, min(1.8, elo_diff)))
        lam_h = max(0.25, min(4.2, lam_h * elo_factor))
        lam_a = max(0.20, min(3.8, lam_a / elo_factor))
        return lam_h, lam_a

    def team_form(self, team: str, n: int = 5, venue: Optional[str] = None) -> Dict[str, Any]:
        games = self.by_team.get(team, [])
        if venue == "home":
            games = [g for g in games if g.home == team]
        elif venue == "away":
            games = [g for g in games if g.away == team]
        recent = games[-n:]
        results = []
        gf = ga = pts = btts = o25 = 0
        for g in recent:
            is_home = g.home == team
            tg = g.fthg if is_home else g.ftag
            og = g.ftag if is_home else g.fthg
            opp = g.away if is_home else g.home
            gf += tg
            ga += og
            if tg > 0 and og > 0:
                btts += 1
            if tg + og >= 3:
                o25 += 1
            if tg > og:
                res = "W"
                pts += 3
            elif tg == og:
                res = "D"
                pts += 1
            else:
                res = "L"
            results.append({
                "date": g.date.isoformat(),
                "opponent": opp,
                "venue": "H" if is_home else "A",
                "score": f"{tg}-{og}",
                "result": res,
            })
        cnt = len(recent)
        return {
            "games": results[::-1],  # newest first
            "badges": [r["result"] for r in results],
            "played": cnt,
            "points": pts,
            "ppg": round(pts / cnt, 2) if cnt else 0.0,
            "gf_avg": round(gf / cnt, 2) if cnt else 0.0,
            "ga_avg": round(ga / cnt, 2) if cnt else 0.0,
            "btts_pct": round(100.0 * btts / cnt, 0) if cnt else 0.0,
            "o25_pct": round(100.0 * o25 / cnt, 0) if cnt else 0.0,
        }

    def h2h(self, home: str, away: str, n: int = 10) -> List[Dict[str, Any]]:
        games = [
            g for g in self.by_team.get(home, [])
            if (g.home == home and g.away == away) or (g.home == away and g.away == home)
        ]
        games = sorted(games, key=lambda g: g.date, reverse=True)[:n]
        return [
            {
                "date": g.date.isoformat(),
                "season": g.season,
                "home": g.home,
                "away": g.away,
                "score": f"{g.fthg}-{g.ftag}",
                "ftr": g.ftr,
            }
            for g in games
        ]

    def current_season_table(self, season: str = CURRENT_SEASON) -> List[Dict[str, Any]]:
        stats: Dict[str, Dict[str, Any]] = {}
        season_matches = [m for m in self.matches if m.season == season]
        if not season_matches:
            latest = max((m.season for m in self.matches), default="")
            season_matches = [m for m in self.matches if m.season == latest]

        for m in sorted(season_matches, key=lambda x: x.date):
            for t in (m.home, m.away):
                if t not in stats:
                    stats[t] = {
                        "team": t, "p": 0, "w": 0, "d": 0, "l": 0,
                        "gf": 0, "ga": 0, "gd": 0, "pts": 0,
                        "o25": 0, "btts": 0, "form": [],
                        "elo": self.elo.get(t, 1500.0),
                        "attack": round(self.attack_all.get(t, 1.0), 2),
                        "defense": round(self.defense_all.get(t, 1.0), 2),
                    }
            h, a = stats[m.home], stats[m.away]
            h["p"] += 1
            a["p"] += 1
            h["gf"] += m.fthg
            h["ga"] += m.ftag
            a["gf"] += m.ftag
            a["ga"] += m.fthg
            if m.fthg + m.ftag >= 3:
                h["o25"] += 1
                a["o25"] += 1
            if m.fthg > 0 and m.ftag > 0:
                h["btts"] += 1
                a["btts"] += 1
            if m.fthg > m.ftag:
                h["w"] += 1; h["pts"] += 3; h["form"].append("W")
                a["l"] += 1; a["form"].append("L")
            elif m.fthg == m.ftag:
                h["d"] += 1; h["pts"] += 1; h["form"].append("D")
                a["d"] += 1; a["pts"] += 1; a["form"].append("D")
            else:
                a["w"] += 1; a["pts"] += 3; a["form"].append("W")
                h["l"] += 1; h["form"].append("L")

        rows = []
        for s in stats.values():
            s["gd"] = s["gf"] - s["ga"]
            s["form"] = s["form"][-5:]
            s["o25_pct"] = round(100.0 * s["o25"] / s["p"], 0) if s["p"] else 0
            s["btts_pct"] = round(100.0 * s["btts"] / s["p"], 0) if s["p"] else 0
            s["gf_avg"] = round(s["gf"] / s["p"], 2) if s["p"] else 0
            s["ga_avg"] = round(s["ga"] / s["p"], 2) if s["p"] else 0
            rows.append(s)

        rows.sort(key=lambda r: (r["pts"], r["gd"], r["gf"]), reverse=True)
        for idx, r in enumerate(rows, start=1):
            r["pos"] = idx
        return rows

    def predict(
        self,
        home: str,
        away: str,
        odds: Optional[Dict[str, Optional[float]]] = None,
        sharp_odds: Optional[Dict[str, Optional[float]]] = None,
    ) -> Dict[str, Any]:
        lam_h, lam_a = self.expected_goals(home, away)
        markets = compute_markets(lam_h, lam_a, rho=self.rho)

        # Devig sharp market odds (prefer Betfair Exchange BFE*, fallback to Avg*)
        sharp_probs: Dict[str, Optional[float]] = {}
        src_1x2 = sharp_odds or odds or {}
        d_1x2 = devig_odds([src_1x2.get("H"), src_1x2.get("D"), src_1x2.get("A")])
        if d_1x2:
            sharp_probs["H"], sharp_probs["D"], sharp_probs["A"] = d_1x2
            sharp_probs["1X"] = d_1x2[0] + d_1x2[1]
            sharp_probs["X2"] = d_1x2[1] + d_1x2[2]
            sharp_probs["12"] = d_1x2[0] + d_1x2[2]
            if (d_1x2[0] + d_1x2[2]) > 0:
                sharp_probs["DNB_H"] = d_1x2[0] / (d_1x2[0] + d_1x2[2])
                sharp_probs["DNB_A"] = d_1x2[2] / (d_1x2[0] + d_1x2[2])
        d_ou = devig_odds([src_1x2.get("O25"), src_1x2.get("U25")])
        if d_ou:
            sharp_probs["O25"], sharp_probs["U25"] = d_ou

        # Confidence rating based on strongest 1X2 / DC separation & sample weight
        p1x2 = markets["1x2"]
        top_1x2 = max(p1x2.items(), key=lambda kv: kv[1]["prob"])
        sorted_probs = sorted([v["prob"] for v in p1x2.values()], reverse=True)
        gap = sorted_probs[0] - sorted_probs[1]
        min_w = min(self.team_weight.get(home, 0.0), self.team_weight.get(away, 0.0))

        candidates = [
            ("1X2", "H", f"{home} Win", p1x2["H"]["prob"], (odds or {}).get("H")),
            ("1X2", "D", "Draw", p1x2["D"]["prob"], (odds or {}).get("D")),
            ("1X2", "A", f"{away} Win", p1x2["A"]["prob"], (odds or {}).get("A")),
            ("Double Chance", "1X", f"{home} or Draw (1X)", markets["double_chance"]["1X"]["prob"], None),
            ("Double Chance", "X2", f"Draw or {away} (X2)", markets["double_chance"]["X2"]["prob"], None),
            ("Over/Under", "O1.5", "Over 1.5 Goals", markets["over_under"]["1.5"]["over"]["prob"], None),
            ("Over/Under", "O2.5", "Over 2.5 Goals", markets["over_under"]["2.5"]["over"]["prob"], (odds or {}).get("O25")),
            ("Over/Under", "U2.5", "Under 2.5 Goals", markets["over_under"]["2.5"]["under"]["prob"], (odds or {}).get("U25")),
            ("Over/Under", "U3.5", "Under 3.5 Goals", markets["over_under"]["3.5"]["under"]["prob"], None),
            ("BTTS", "Yes", "BTTS: Yes", markets["btts"]["yes"]["prob"], None),
            ("BTTS", "No", "BTTS: No", markets["btts"]["no"]["prob"], None),
        ]

        safe_pool = [c for c in candidates if c[3] >= 0.58 and c[1] not in ("O1.5", "U3.5")]
        if not safe_pool:
            safe_pool = [c for c in candidates if c[1] not in ("O1.5", "U3.5")]
        safe_pool.sort(key=lambda c: c[3], reverse=True)
        best = safe_pool[0]

        odds_eval: Dict[str, Any] = {}
        value_bets: List[Dict[str, Any]] = []
        if odds:
            mapping = {
                "H": ("1X2", f"{home} Win", p1x2["H"]["prob"], odds.get("H"), sharp_probs.get("H")),
                "D": ("1X2", "Draw", p1x2["D"]["prob"], odds.get("D"), sharp_probs.get("D")),
                "A": ("1X2", f"{away} Win", p1x2["A"]["prob"], odds.get("A"), sharp_probs.get("A")),
                "O25": ("Over/Under", "Over 2.5 Goals", markets["over_under"]["2.5"]["over"]["prob"], odds.get("O25"), sharp_probs.get("O25")),
                "U25": ("Over/Under", "Under 2.5 Goals", markets["over_under"]["2.5"]["under"]["prob"], odds.get("U25"), sharp_probs.get("U25")),
            }
            for code, (mkt, label, prob, od, sp) in mapping.items():
                ev = evaluate_odds(prob, od, sharp_prob=sp)
                if ev:
                    odds_eval[code] = ev
                    if ev["is_value"]:
                        value_bets.append({
                            "market": mkt,
                            "code": code,
                            "label": label,
                            "prob_pct": round(prob * 100.0, 1),
                            "fair_odds": round(1.0 / max(0.01, prob), 2),
                            **ev,
                        })
        value_bets.sort(key=lambda v: (v["sharp_aligned"], v["ev_pct"]), reverse=True)

        if top_1x2[1]["prob"] >= 0.56 and min_w >= 6:
            conf_label, conf_score = "High", min(95, int(round(55 + top_1x2[1]["prob"] * 40)))
        elif top_1x2[1]["prob"] >= 0.46 and gap >= 0.12 and min_w >= 3:
            conf_label, conf_score = "Medium", min(82, int(round(45 + top_1x2[1]["prob"] * 38)))
        else:
            conf_label, conf_score = "Low", max(32, int(round(35 + top_1x2[1]["prob"] * 35)))

        return {
            "league": self.league,
            "league_name": LEAGUE_META.get(self.league, {}).get("name", self.league),
            "home": home,
            "away": away,
            "min_team_weight": round(min_w, 2),
            "rho": round(self.rho, 3),
            "markets": markets,
            "sharp_probs": {k: round(v * 100.0, 1) for k, v in sharp_probs.items() if v is not None},
            "confidence": {"label": conf_label, "score": conf_score},
            "best_pick": {
                "market": best[0],
                "code": best[1],
                "label": best[2],
                "prob_pct": round(best[3] * 100.0, 1),
                "fair_odds": round(1.0 / max(0.01, best[3]), 2),
            },
            "top_1x2_pick": {
                "code": top_1x2[0],
                "label": f"{home} Win" if top_1x2[0] == "H" else ("Draw" if top_1x2[0] == "D" else f"{away} Win"),
                "prob_pct": top_1x2[1]["pct"],
                "fair_odds": top_1x2[1]["fair_odds"],
            },
            "odds_eval": odds_eval,
            "value_bets": value_bets,
            "ratings": {
                "home_elo": self.elo.get(home, 1500.0),
                "away_elo": self.elo.get(away, 1500.0),
                "home_attack": round(self.attack_all.get(home, 1.0), 2),
                "home_defense": round(self.defense_all.get(home, 1.0), 2),
                "away_attack": round(self.attack_all.get(away, 1.0), 2),
                "away_defense": round(self.defense_all.get(away, 1.0), 2),
            },
            "form": {
                "home_all": self.team_form(home, 5),
                "away_all": self.team_form(away, 5),
                "home_venue": self.team_form(home, 5, "home"),
                "away_venue": self.team_form(away, 5, "away"),
            },
            "h2h": self.h2h(home, away, 10),
        }


def _season_for_date(d: dt.date) -> str:
    start_year = d.year if d.month >= 7 else d.year - 1
    return f"{start_year % 100:02d}{(start_year + 1) % 100:02d}"


def grade_pick(code: str, fthg: int, ftag: int) -> Optional[bool]:
    """Return True if pick code won, False if lost, None if unknown."""
    tot = fthg + ftag
    if code == "H":
        return fthg > ftag
    if code == "D":
        return fthg == ftag
    if code == "A":
        return ftag > fthg
    if code == "1X":
        return fthg >= ftag
    if code == "X2":
        return ftag >= fthg
    if code == "12":
        return fthg != ftag
    if code == "O1.5":
        return tot >= 2
    if code == "O2.5":
        return tot >= 3
    if code == "U2.5":
        return tot <= 2
    if code == "U3.5":
        return tot <= 3
    if code in ("Yes", "GG"):
        return fthg > 0 and ftag > 0
    if code in ("No", "NG"):
        return fthg == 0 or ftag == 0
    if code in ("DNB_H", "H0"):
        return None if fthg == ftag else fthg > ftag
    if code in ("DNB_A", "A0"):
        return None if fthg == ftag else ftag > fthg
    if code == "H-1.5":
        return (fthg - ftag) >= 2
    if code == "A+1.5":
        return (fthg - ftag) <= 1
    if code == "A-1.5":
        return (ftag - fthg) >= 2
    if code == "H+1.5":
        return (ftag - fthg) <= 1
    return None


def load_all_matches() -> Dict[str, List[MatchRecord]]:
    by_league: Dict[str, List[MatchRecord]] = defaultdict(list)
    seen_keys: set[Tuple[str, str, str, str]] = set()
    for code in LEAGUE_META:
        for season in SEASONS:
            path = os.path.join(DATA_DIR, f"{code}_{season}.csv")
            if not os.path.exists(path):
                continue
            with open(path, encoding="utf-8-sig", errors="replace", newline="") as f:
                reader = csv.DictReader(f)
                for row in reader:
                    home = (row.get("HomeTeam") or "").strip()
                    away = (row.get("AwayTeam") or "").strip()
                    fthg = _to_int(row.get("FTHG"))
                    ftag = _to_int(row.get("FTAG"))
                    d = _parse_date(row.get("Date") or "")
                    if not home or not away or fthg is None or ftag is None or d is None:
                        continue
                    ftr = (row.get("FTR") or "").strip()
                    if not ftr:
                        ftr = "H" if fthg > ftag else ("D" if fthg == ftag else "A")
                    rec = MatchRecord(
                        league=code,
                        season=season,
                        date=d,
                        time=(row.get("Time") or "").strip(),
                        home=home,
                        away=away,
                        fthg=fthg,
                        ftag=ftag,
                        ftr=ftr,
                        hxg=_to_float(row.get("HxG")),
                        axg=_to_float(row.get("AxG")),
                        hs=_to_int(row.get("HS")),
                        as_=_to_int(row.get("AS")),
                        hst=_to_int(row.get("HST")),
                        ast=_to_int(row.get("AST")),
                        hc=_to_int(row.get("HC")),
                        ac=_to_int(row.get("AC")),
                        avg_h=_to_float(row.get("AvgH")) or _to_float(row.get("BbAvH")),
                        avg_d=_to_float(row.get("AvgD")) or _to_float(row.get("BbAvD")),
                        avg_a=_to_float(row.get("AvgA")) or _to_float(row.get("BbAvA")),
                        avg_o25=_to_float(row.get("Avg>2.5")) or _to_float(row.get("BbAv>2.5")) or _to_float(row.get("B365>2.5")),
                        avg_u25=_to_float(row.get("Avg<2.5")) or _to_float(row.get("BbAv<2.5")) or _to_float(row.get("B365<2.5")),
                        b365_h=_to_float(row.get("B365H")),
                        b365_d=_to_float(row.get("B365D")),
                        b365_a=_to_float(row.get("B365A")),
                        bfe_h=_to_float(row.get("BFEH")),
                        bfe_d=_to_float(row.get("BFED")),
                        bfe_a=_to_float(row.get("BFEA")),
                        bfe_o25=_to_float(row.get("BFE>2.5")),
                        bfe_u25=_to_float(row.get("BFE<2.5")),
                    )
                    by_league[code].append(rec)
                    seen_keys.add((code, d.isoformat(), home, away))

    # Merge any newly completed live results not yet published in football-data CSVs
    live_path = os.path.join(DATA_DIR, "live_results.json")
    if os.path.exists(live_path):
        try:
            with open(live_path, "r", encoding="utf-8") as f:
                live_rows = json.load(f)
            if isinstance(live_rows, list):
                for lr in live_rows:
                    code = (lr.get("league") or "").strip()
                    home = (lr.get("home") or "").strip()
                    away = (lr.get("away") or "").strip()
                    d = _parse_date(lr.get("date") or "")
                    fthg = _to_int(lr.get("fthg"))
                    ftag = _to_int(lr.get("ftag"))
                    if code not in LEAGUE_META or not home or not away or d is None or fthg is None or ftag is None:
                        continue
                    key = (code, d.isoformat(), home, away)
                    if key in seen_keys:
                        continue
                    seen_keys.add(key)
                    ftr = "H" if fthg > ftag else ("D" if fthg == ftag else "A")
                    by_league[code].append(
                        MatchRecord(
                            league=code,
                            season=_season_for_date(d),
                            date=d,
                            time=(lr.get("time") or "").strip(),
                            home=home,
                            away=away,
                            fthg=fthg,
                            ftag=ftag,
                            ftr=ftr,
                            avg_h=_to_float(lr.get("odds_h")),
                            avg_d=_to_float(lr.get("odds_d")),
                            avg_a=_to_float(lr.get("odds_a")),
                        )
                    )
        except Exception:
            pass

    for code in by_league:
        by_league[code].sort(key=lambda m: (m.date, m.time))
    return dict(by_league)


def load_fixtures(matches_by_league: Optional[Dict[str, List[MatchRecord]]] = None) -> List[Fixture]:
    today = dt.date.today()
    played_keys: set[Tuple[str, str, str, str]] = set()
    if matches_by_league:
        for code, mlist in matches_by_league.items():
            for m in mlist[-200:]:
                played_keys.add((code, m.date.isoformat(), m.home, m.away))

    by_key: Dict[Tuple[str, str, str, str], Fixture] = {}

    # 1. Load live/upcoming ESPN active schedule first
    espn_active_path = os.path.join(DATA_DIR, "espn_active.json")
    if os.path.exists(espn_active_path):
        try:
            with open(espn_active_path, "r", encoding="utf-8") as f:
                espn_rows = json.load(f)
            if isinstance(espn_rows, list):
                for row in espn_rows:
                    div = (row.get("league") or "").strip()
                    home = (row.get("home") or "").strip()
                    away = (row.get("away") or "").strip()
                    d = _parse_date(row.get("date") or "")
                    st = (row.get("status") or "pre").lower()
                    if div not in LEAGUE_META or not home or not away or d is None:
                        continue
                    if st == "post" or (div, d.isoformat(), home, away) in played_keys:
                        continue
                    if st == "pre" and d < today:
                        continue
                    key = (div, d.isoformat(), home, away)
                    by_key[key] = Fixture(
                        id=f"{div}-{d.isoformat()}-{row.get('espn_id') or home}",
                        league=div,
                        date=d,
                        time=(row.get("time") or "").strip(),
                        home=home,
                        away=away,
                        referee="",
                        odds_h=_to_float(row.get("odds_h")),
                        odds_d=_to_float(row.get("odds_d")),
                        odds_a=_to_float(row.get("odds_a")),
                        status=st,
                        status_detail=(row.get("status_detail") or "").strip(),
                        clock=(row.get("clock") or "").strip(),
                        home_score=_to_int(row.get("home_score")),
                        away_score=_to_int(row.get("away_score")),
                        kickoff_iso=(row.get("kickoff_iso") or "").strip(),
                        source="espn",
                    )
        except Exception:
            pass

    # 2. Merge football-data.co.uk fixtures.csv (filtering out stale/finished dates & enriching odds)
    path = os.path.join(DATA_DIR, "fixtures.csv")
    if os.path.exists(path):
        with open(path, encoding="utf-8-sig", errors="replace", newline="") as f:
            reader = csv.DictReader(f)
            for i, row in enumerate(reader):
                div = (row.get("Div") or "").strip()
                home = (row.get("HomeTeam") or "").strip()
                away = (row.get("AwayTeam") or "").strip()
                d = _parse_date(row.get("Date") or "")
                if not div or not home or not away or d is None:
                    continue
                if div not in LEAGUE_META:
                    continue
                key = (div, d.isoformat(), home, away)
                if key in played_keys:
                    continue
                if d < today and key not in by_key:
                    continue
                fx = Fixture(
                    id=f"{div}-{d.isoformat()}-{i}",
                    league=div,
                    date=d,
                    time=(row.get("Time") or "").strip(),
                    home=home,
                    away=away,
                    referee=(row.get("Referee") or "").strip(),
                    odds_h=_to_float(row.get("AvgH")) or _to_float(row.get("B365H")),
                    odds_d=_to_float(row.get("AvgD")) or _to_float(row.get("B365D")),
                    odds_a=_to_float(row.get("AvgA")) or _to_float(row.get("B365A")),
                    odds_o25=_to_float(row.get("Avg>2.5")) or _to_float(row.get("B365>2.5")),
                    odds_u25=_to_float(row.get("Avg<2.5")) or _to_float(row.get("B365<2.5")),
                    b365_h=_to_float(row.get("B365H")),
                    b365_d=_to_float(row.get("B365D")),
                    b365_a=_to_float(row.get("B365A")),
                    bfe_h=_to_float(row.get("BFEH")),
                    bfe_d=_to_float(row.get("BFED")),
                    bfe_a=_to_float(row.get("BFEA")),
                    bfe_o25=_to_float(row.get("BFE>2.5")),
                    bfe_u25=_to_float(row.get("BFE<2.5")),
                    status="pre",
                    status_detail="Scheduled",
                    source="csv",
                )
                if key in by_key:
                    existing = by_key[key]
                    existing.referee = existing.referee or fx.referee
                    existing.odds_h = fx.odds_h or existing.odds_h
                    existing.odds_d = fx.odds_d or existing.odds_d
                    existing.odds_a = fx.odds_a or existing.odds_a
                    existing.odds_o25 = fx.odds_o25 or existing.odds_o25
                    existing.odds_u25 = fx.odds_u25 or existing.odds_u25
                    existing.b365_h = fx.b365_h
                    existing.b365_d = fx.b365_d
                    existing.b365_a = fx.b365_a
                    existing.bfe_h = fx.bfe_h
                    existing.bfe_d = fx.bfe_d
                    existing.bfe_a = fx.bfe_a
                    existing.bfe_o25 = fx.bfe_o25
                    existing.bfe_u25 = fx.bfe_u25
                else:
                    by_key[key] = fx

    fixtures = list(by_key.values())
    fixtures.sort(key=lambda x: (x.status != "in", x.date, x.time, x.league, x.home))
    return fixtures


def _backtest_signature(matches_by_league: Dict[str, List[MatchRecord]]) -> str:
    total = sum(len(v) for v in matches_by_league.values())
    latest = max((v[-1].date.isoformat() for v in matches_by_league.values() if v), default="")
    return f"{MODEL_VERSION}|{len(matches_by_league)}|{total}|{latest}"


def run_backtest(
    matches_by_league: Dict[str, List[MatchRecord]],
    use_cache: bool = True,
) -> Dict[str, Any]:
    """
    Honest chronological walk-forward backtest across all available historical seasons
    after a 2-season warmup (up to 18+ years when 21 seasons are present).
    Refits league models every 21 days with warm-start and zero look-ahead bias.
    """
    sig = _backtest_signature(matches_by_league)
    cur_total = sum(len(v) for v in matches_by_league.values())
    if use_cache and os.path.exists(BACKTEST_CACHE_PATH):
        try:
            with open(BACKTEST_CACHE_PATH, "r", encoding="utf-8") as f:
                cached = json.load(f)
            cached_sig = str(cached.get("signature") or "")
            cached_parts = cached_sig.split("|")
            if cached_sig == sig and isinstance(cached.get("result"), dict):
                return cached["result"]
            if (
                len(cached_parts) >= 3
                and cached_parts[0] == MODEL_VERSION
                and int(cached_parts[1]) == len(matches_by_league)
                and abs(cur_total - int(cached_parts[2])) < 250
                and isinstance(cached.get("result"), dict)
            ):
                return cached["result"]
        except Exception:
            pass

    total = 0
    hit_1x2 = 0
    hit_o25 = 0
    hit_o15 = 0
    hit_btts = 0
    hit_dc = 0
    brier_sum = 0.0
    log_loss_sum = 0.0
    always_home_hits = 0

    value_bets = 0
    value_wins = 0
    value_pnl = 0.0
    equity_curve: List[Dict[str, Any]] = []

    by_league_stats: Dict[str, Dict[str, Any]] = {}
    by_year_stats: Dict[int, Dict[str, Any]] = defaultdict(
        lambda: {"matches": 0, "hit_1x2": 0, "hit_dc": 0, "hit_o25": 0, "vb": 0, "vpnl": 0.0}
    )
    cal_bins = [{"range": f"{i*10}-{(i+1)*10}%", "pred_sum": 0.0, "actual_sum": 0.0, "n": 0} for i in range(10)]

    all_events: List[Tuple[dt.date, float]] = []
    min_test_date: Optional[dt.date] = None
    max_test_date: Optional[dt.date] = None

    for code, matches in sorted(matches_by_league.items()):
        if len(matches) < 200:
            continue

        # Warm up on first ~2 seasons (at least 650 days or 500 matches, or 180 matches if shorter dataset)
        first_date = matches[0].date
        span_days = (matches[-1].date - first_date).days
        if span_days > 1100:
            test_start = first_date + dt.timedelta(days=650)
            min_prior = 350
        else:
            test_start = matches[min(len(matches) - 1, 120)].date
            min_prior = 100

        l_total = l_1x2 = l_o25 = l_btts = l_dc = 0
        l_vb = l_vw = 0
        l_vpnl = 0.0

        last_fit_date: Optional[dt.date] = None
        model: Optional[LeagueModel] = None
        ptr = 0  # index of first match NOT yet in training set
        win_ptr = 0  # sliding 5-year Poisson window start
        elo_state: Dict[str, float] = {}
        first_season = matches[0].season
        prev_season: Optional[str] = None
        prev_att: Optional[Dict[str, float]] = None
        prev_def: Optional[Dict[str, float]] = None
        league_rho = DIXON_COLES_RHO_DEFAULT

        for idx, m in enumerate(matches):
            if m.date < test_start or idx < min_prior:
                continue
            # Refit strictly on matches with date < m.date every 28 days
            if model is None or last_fit_date is None or (m.date - last_fit_date).days >= 28:
                while ptr < len(matches) and matches[ptr].date < m.date:
                    prev_season = _advance_elo(elo_state, matches[ptr], first_season, prev_season)
                    ptr += 1
                if ptr < min_prior:
                    continue
                cutoff = m.date - dt.timedelta(days=POISSON_WINDOW_DAYS)
                while win_ptr < ptr and matches[win_ptr].date < cutoff:
                    win_ptr += 1
                win_slice = matches[win_ptr:ptr]
                if len(win_slice) < 120:
                    win_slice = matches[max(0, ptr - 1200):ptr]

                model = LeagueModel(league=code, matches=win_slice, ref_date=m.date, rho=league_rho)
                is_first = prev_att is None
                model.fit(
                    n_iter=15 if is_first else 5,
                    init_attack=prev_att,
                    init_defense=prev_def,
                    fit_rho=is_first,
                    precomputed_elo=elo_state,
                    is_sorted_window=True,
                )
                if is_first:
                    league_rho = model.rho
                prev_att = model.attack_all
                prev_def = model.defense_all
                last_fit_date = m.date

            lam_h, lam_a = model.expected_goals(m.home, m.away)
            p_h, p_d, p_a, p_o25, p_o15, p_btts, p_1x, p_x2 = compute_fast_probs(lam_h, lam_a, rho=model.rho)

            if min_test_date is None or m.date < min_test_date:
                min_test_date = m.date
            if max_test_date is None or m.date > max_test_date:
                max_test_date = m.date

            yr_bucket = by_year_stats[m.date.year]
            yr_bucket["matches"] += 1

            pred_1x2 = "H" if (p_h >= p_d and p_h >= p_a) else ("D" if p_d >= p_a else "A")
            if pred_1x2 == m.ftr:
                hit_1x2 += 1
                l_1x2 += 1
                yr_bucket["hit_1x2"] += 1
            if m.ftr == "H":
                always_home_hits += 1

            y_h = 1.0 if m.ftr == "H" else 0.0
            y_d = 1.0 if m.ftr == "D" else 0.0
            y_a = 1.0 if m.ftr == "A" else 0.0
            brier_sum += (p_h - y_h) ** 2 + (p_d - y_d) ** 2 + (p_a - y_a) ** 2
            p_true = max(0.01, p_h if m.ftr == "H" else (p_d if m.ftr == "D" else p_a))
            log_loss_sum += -math.log(p_true)

            for prob, actual in ((p_h, y_h), (p_d, y_d), (p_a, y_a)):
                bi = min(9, max(0, int(prob * 10)))
                cal_bins[bi]["pred_sum"] += prob
                cal_bins[bi]["actual_sum"] += actual
                cal_bins[bi]["n"] += 1

            tot_g = m.fthg + m.ftag
            if (p_o25 >= 0.5) == (tot_g >= 3):
                hit_o25 += 1
                l_o25 += 1
                yr_bucket["hit_o25"] += 1

            if (p_o15 >= 0.5) == (tot_g >= 2):
                hit_o15 += 1

            if (p_btts >= 0.5) == (m.fthg > 0 and m.ftag > 0):
                hit_btts += 1
                l_btts += 1

            dc_pick = "1X" if p_1x >= p_x2 else "X2"
            dc_hit = (dc_pick == "1X" and m.ftr in ("H", "D")) or (dc_pick == "X2" and m.ftr in ("A", "D"))
            if dc_hit:
                hit_dc += 1
                l_dc += 1
                yr_bucket["hit_dc"] += 1

            od_h = m.avg_h or m.b365_h
            od_d = m.avg_d or m.b365_d
            od_a = m.avg_a or m.b365_a
            for prob, od, won in (
                (p_h, od_h, m.ftr == "H"),
                (p_d, od_d, m.ftr == "D"),
                (p_a, od_a, m.ftr == "A"),
                (p_o25, m.avg_o25, tot_g >= 3),
                (1.0 - p_o25, m.avg_u25, tot_g <= 2),
            ):
                if od is None or od < 1.35 or od > 4.50:
                    continue
                ev = prob * od - 1.0
                edge = prob - (1.0 / od)
                if ev >= 0.05 and edge >= 0.03:
                    delta = (od - 1.0) if won else -1.0
                    value_bets += 1
                    value_pnl += delta
                    l_vb += 1
                    l_vpnl += delta
                    yr_bucket["vb"] += 1
                    yr_bucket["vpnl"] += delta
                    if won:
                        value_wins += 1
                        l_vw += 1
                    all_events.append((m.date, delta))

            total += 1
            l_total += 1

        if l_total > 0:
            by_league_stats[code] = {
                "league": code,
                "name": LEAGUE_META[code]["name"],
                "matches": l_total,
                "acc_1x2": round(100.0 * l_1x2 / l_total, 1),
                "acc_o25": round(100.0 * l_o25 / l_total, 1),
                "acc_btts": round(100.0 * l_btts / l_total, 1),
                "acc_dc": round(100.0 * l_dc / l_total, 1),
                "value_bets": l_vb,
                "value_win_pct": round(100.0 * l_vw / l_vb, 1) if l_vb else 0.0,
                "value_roi_pct": round(100.0 * l_vpnl / l_vb, 1) if l_vb else 0.0,
            }

    all_events.sort(key=lambda x: x[0])
    cum = 0.0
    step = max(1, len(all_events) // 80)
    for idx, (d, delta) in enumerate(all_events):
        cum += delta
        if idx % step == 0 or idx == len(all_events) - 1:
            equity_curve.append({"idx": idx + 1, "date": d.isoformat(), "pnl": round(cum, 2)})

    calibration = []
    for b in cal_bins:
        if b["n"] >= 20:
            calibration.append({
                "range": b["range"],
                "predicted": round(100.0 * b["pred_sum"] / b["n"], 1),
                "actual": round(100.0 * b["actual_sum"] / b["n"], 1),
                "n": b["n"],
            })

    by_year = []
    for yr in sorted(by_year_stats.keys()):
        st = by_year_stats[yr]
        n = st["matches"]
        if n <= 0:
            continue
        by_year.append({
            "year": yr,
            "matches": n,
            "acc_1x2": round(100.0 * st["hit_1x2"] / n, 1),
            "acc_dc": round(100.0 * st["hit_dc"] / n, 1),
            "acc_o25": round(100.0 * st["hit_o25"] / n, 1),
            "value_bets": st["vb"],
            "value_roi_pct": round(100.0 * st["vpnl"] / st["vb"], 1) if st["vb"] else 0.0,
        })

    period_str = (
        f"{min_test_date.strftime('%b %Y')} – {max_test_date.strftime('%b %Y')} (strict walk-forward)"
        if min_test_date and max_test_date
        else "No walk-forward window"
    )

    result = {
        "matches_tested": total,
        "period": period_str,
        "acc_1x2": round(100.0 * hit_1x2 / total, 1) if total else 0.0,
        "baseline_home_acc": round(100.0 * always_home_hits / total, 1) if total else 0.0,
        "acc_o25": round(100.0 * hit_o25 / total, 1) if total else 0.0,
        "acc_o15": round(100.0 * hit_o15 / total, 1) if total else 0.0,
        "acc_btts": round(100.0 * hit_btts / total, 1) if total else 0.0,
        "acc_dc": round(100.0 * hit_dc / total, 1) if total else 0.0,
        "brier_score": round(brier_sum / total, 4) if total else 0.0,
        "log_loss": round(log_loss_sum / total, 4) if total else 0.0,
        "value_summary": {
            "bets": value_bets,
            "wins": value_wins,
            "win_pct": round(100.0 * value_wins / value_bets, 1) if value_bets else 0.0,
            "pnl_units": round(value_pnl, 2),
            "roi_pct": round(100.0 * value_pnl / value_bets, 1) if value_bets else 0.0,
        },
        "equity_curve": equity_curve,
        "calibration": calibration,
        "by_league": list(by_league_stats.values()),
        "by_year": by_year,
    }

    if use_cache and total > 0:
        try:
            os.makedirs(DATA_DIR, exist_ok=True)
            with open(BACKTEST_CACHE_PATH, "w", encoding="utf-8") as f:
                json.dump({"signature": sig, "result": result}, f)
        except Exception:
            pass

    return result


class PitchIQEngine:
    def __init__(self) -> None:
        self.matches_by_league: Dict[str, List[MatchRecord]] = {}
        self.models: Dict[str, LeagueModel] = {}
        self.fixtures: List[Fixture] = []
        self.team_logos: Dict[str, Dict[str, str]] = {}
        self.backtest: Dict[str, Any] = {}
        self.last_updated: str = ""
        self.total_matches: int = 0
        self.seasons_loaded: int = 0
        self.history_span: str = ""

    def load_and_train(self, use_backtest_cache: bool = True, skip_backtest: bool = False) -> None:
        self.matches_by_league = load_all_matches()
        self.fixtures = load_fixtures(self.matches_by_league)
        logos_path = os.path.join(DATA_DIR, "team_logos.json")
        if os.path.exists(logos_path):
            try:
                with open(logos_path, "r", encoding="utf-8") as f:
                    loaded_logos = json.load(f)
                if isinstance(loaded_logos, dict):
                    self.team_logos = loaded_logos
            except Exception:
                pass
        today = dt.date.today()
        self.models = {}
        self.total_matches = 0
        all_seasons = set()
        earliest: Optional[dt.date] = None
        latest: Optional[dt.date] = None

        for code, matches in self.matches_by_league.items():
            if not matches:
                continue
            ref = max(today, matches[-1].date)
            model = LeagueModel(league=code, matches=matches, ref_date=ref)
            model.fit()
            self.models[code] = model
            self.total_matches += len(matches)
            all_seasons.update(model.seasons_present)
            if earliest is None or matches[0].date < earliest:
                earliest = matches[0].date
            if latest is None or matches[-1].date > latest:
                latest = matches[-1].date

        self.seasons_loaded = len(all_seasons)
        if earliest and latest:
            years = round((latest - earliest).days / 365.25, 1)
            self.history_span = f"{earliest.year}–{latest.year} ({years} yrs · {self.seasons_loaded} seasons)"
        else:
            self.history_span = "No historical data"

        if not skip_backtest or not self.backtest:
            self.backtest = run_backtest(self.matches_by_league, use_cache=use_backtest_cache)
        self.last_updated = dt.datetime.now().strftime("%Y-%m-%d %H:%M")

    def get_leagues_summary(self) -> List[Dict[str, Any]]:
        out = []
        fx_counts = defaultdict(int)
        for fx in self.fixtures:
            fx_counts[fx.league] += 1
        for code, meta in LEAGUE_META.items():
            m = self.models.get(code)
            if not m:
                continue
            out.append({
                "code": code,
                "name": meta["name"],
                "country": meta["country"],
                "flag": meta["flag"],
                "matches": len(m.matches),
                "seasons": len(m.seasons_present),
                "teams": len(m.teams),
                "upcoming": fx_counts.get(code, 0),
                "avg_goals": round(m.avg_home_goals + m.avg_away_goals, 2),
                "rho": round(m.rho, 3),
            })
        return out

    def get_upcoming_predictions(self) -> List[Dict[str, Any]]:
        preds = []
        for fx in self.fixtures:
            model = self.models.get(fx.league)
            if not model:
                continue
            odds = {
                "H": fx.odds_h,
                "D": fx.odds_d,
                "A": fx.odds_a,
                "O25": fx.odds_o25,
                "U25": fx.odds_u25,
            }
            sharp_odds = {
                "H": fx.bfe_h,
                "D": fx.bfe_d,
                "A": fx.bfe_a,
                "O25": fx.bfe_o25,
                "U25": fx.bfe_u25,
            }
            p = model.predict(fx.home, fx.away, odds=odds, sharp_odds=sharp_odds)
            p["id"] = fx.id
            p["date"] = fx.date.isoformat()
            p["time"] = fx.time
            p["referee"] = fx.referee
            p["status"] = fx.status
            p["status_detail"] = fx.status_detail
            p["clock"] = fx.clock
            p["home_score"] = fx.home_score
            p["away_score"] = fx.away_score
            p["kickoff_iso"] = fx.kickoff_iso
            p["source"] = fx.source
            p["market_odds"] = {
                "H": fx.odds_h, "D": fx.odds_d, "A": fx.odds_a,
                "O25": fx.odds_o25, "U25": fx.odds_u25,
                "B365H": fx.b365_h, "B365D": fx.b365_d, "B365A": fx.b365_a,
                "BFEH": fx.bfe_h, "BFED": fx.bfe_d, "BFEA": fx.bfe_a,
                "BFEO25": fx.bfe_o25, "BFEU25": fx.bfe_u25,
            }
            preds.append(p)
        return preds

    def get_top_value_picks(self) -> Dict[str, List[Dict[str, Any]]]:
        preds = self.get_upcoming_predictions()
        value_list = []
        high_prob_list = []
        for p in preds:
            for vb in p["value_bets"]:
                value_list.append({
                    "fixture_id": p["id"],
                    "date": p["date"],
                    "time": p["time"],
                    "league": p["league"],
                    "league_name": p["league_name"],
                    "home": p["home"],
                    "away": p["away"],
                    "confidence": p["confidence"],
                    "xg": f"{p['markets']['xg_home']:.2f} - {p['markets']['xg_away']:.2f}",
                    **vb,
                })
            mk = p["markets"]
            sp = p.get("sharp_probs", {})
            options = [
                ("1X2", "H", f"{p['home']} Win", mk["1x2"]["H"]["prob"], p["market_odds"]["H"], sp.get("H")),
                ("1X2", "A", f"{p['away']} Win", mk["1x2"]["A"]["prob"], p["market_odds"]["A"], sp.get("A")),
                ("Double Chance", "1X", f"{p['home']} or Draw (1X)", mk["double_chance"]["1X"]["prob"], None, sp.get("1X")),
                ("Double Chance", "X2", f"Draw or {p['away']} (X2)", mk["double_chance"]["X2"]["prob"], None, sp.get("X2")),
                ("Over/Under", "O1.5", "Over 1.5 Goals", mk["over_under"]["1.5"]["over"]["prob"], None, None),
                ("Over/Under", "O2.5", "Over 2.5 Goals", mk["over_under"]["2.5"]["over"]["prob"], p["market_odds"]["O25"], sp.get("O25")),
                ("Over/Under", "U2.5", "Under 2.5 Goals", mk["over_under"]["2.5"]["under"]["prob"], p["market_odds"]["U25"], sp.get("U25")),
                ("BTTS", "Yes", "BTTS: Yes", mk["btts"]["yes"]["prob"], None, None),
                ("BTTS", "No", "BTTS: No", mk["btts"]["no"]["prob"], None, None),
            ]
            best_opt = max(options, key=lambda o: o[3])
            sharp_pct = best_opt[5]
            high_prob_list.append({
                "fixture_id": p["id"],
                "date": p["date"],
                "time": p["time"],
                "league": p["league"],
                "league_name": p["league_name"],
                "home": p["home"],
                "away": p["away"],
                "market": best_opt[0],
                "code": best_opt[1],
                "label": best_opt[2],
                "prob_pct": round(best_opt[3] * 100.0, 1),
                "fair_odds": round(1.0 / max(0.01, best_opt[3]), 2),
                "odds": best_opt[4],
                "sharp_pct": sharp_pct,
                "sharp_fair_odds": round(100.0 / max(1.0, sharp_pct), 2) if sharp_pct else None,
                "confidence": p["confidence"],
                "xg": f"{mk['xg_home']:.2f} - {mk['xg_away']:.2f}",
            })
        value_list.sort(key=lambda x: (x.get("sharp_aligned", True), x["ev_pct"]), reverse=True)
        high_prob_list.sort(key=lambda x: x["prob_pct"], reverse=True)
        return {"value_picks": value_list[:35], "high_probability": high_prob_list[:30]}

    def get_recent_results(self, days: int = 30, limit: int = 90) -> List[Dict[str, Any]]:
        """Return recently completed matches (with final score and whether PitchIQ's lean won)."""
        cutoff = dt.date.today() - dt.timedelta(days=days)
        recent: List[MatchRecord] = []
        for matches in self.matches_by_league.values():
            for m in reversed(matches):
                if m.date < cutoff:
                    break
                recent.append(m)
        recent.sort(key=lambda m: (m.date, m.time), reverse=True)
        out: List[Dict[str, Any]] = []
        for m in recent[:limit]:
            model = self.models.get(m.league)
            if not model:
                continue
            pred = model.predict(m.home, m.away)
            best = pred["best_pick"]
            won = grade_pick(best["code"], m.fthg, m.ftag)
            out.append({
                "league": m.league,
                "league_name": LEAGUE_META.get(m.league, {}).get("name", m.league),
                "date": m.date.isoformat(),
                "time": m.time,
                "home": m.home,
                "away": m.away,
                "home_score": m.fthg,
                "away_score": m.ftag,
                "pick_label": best["label"],
                "pick_code": best["code"],
                "pick_prob_pct": best["prob_pct"],
                "won": won,
            })
        return out

    def get_rolling_accuracy(self, days: int = 30) -> Dict[str, Any]:
        """Compute rolling Yesterday / 7-day / 30-day market hit rates from completed fixtures."""
        today = dt.date.today()
        yesterday = today - dt.timedelta(days=1)
        cut_7 = today - dt.timedelta(days=7)
        cut_30 = today - dt.timedelta(days=days)

        windows = {
            "yesterday": {"games": 0, "won": 0},
            "last_7d": {"games": 0, "won": 0},
            "last_30d": {"games": 0, "won": 0},
        }
        mkt_stats = {
            "Best Pick": {"games": 0, "won": 0},
            "1X2": {"games": 0, "won": 0},
            "Double Chance": {"games": 0, "won": 0},
            "Over 1.5 Goals": {"games": 0, "won": 0},
            "GG / NG": {"games": 0, "won": 0},
        }

        for matches in self.matches_by_league.values():
            model = None
            for m in reversed(matches):
                if m.date < cut_30:
                    break
                if m.date >= today:
                    continue
                if model is None:
                    model = self.models.get(m.league)
                if not model:
                    continue
                pred = model.predict(m.home, m.away)
                mk = pred["markets"]
                best_code = pred["best_pick"]["code"]
                best_won = grade_pick(best_code, m.fthg, m.ftag)

                if best_won is not None:
                    windows["last_30d"]["games"] += 1
                    windows["last_30d"]["won"] += 1 if best_won else 0
                    if m.date >= cut_7:
                        windows["last_7d"]["games"] += 1
                        windows["last_7d"]["won"] += 1 if best_won else 0
                    if m.date == yesterday:
                        windows["yesterday"]["games"] += 1
                        windows["yesterday"]["won"] += 1 if best_won else 0
                    mkt_stats["Best Pick"]["games"] += 1
                    mkt_stats["Best Pick"]["won"] += 1 if best_won else 0

                # 1X2 top pick
                c1x2 = "H" if mk["1x2"]["H"]["prob"] >= mk["1x2"]["A"]["prob"] else "A"
                w1x2 = grade_pick(c1x2, m.fthg, m.ftag)
                if w1x2 is not None:
                    mkt_stats["1X2"]["games"] += 1
                    mkt_stats["1X2"]["won"] += 1 if w1x2 else 0

                # Double Chance top pick
                cdc = "1X" if mk["double_chance"]["1X"]["prob"] >= mk["double_chance"]["X2"]["prob"] else "X2"
                wdc = grade_pick(cdc, m.fthg, m.ftag)
                if wdc is not None:
                    mkt_stats["Double Chance"]["games"] += 1
                    mkt_stats["Double Chance"]["won"] += 1 if wdc else 0

                # Over 1.5 Goals
                wo15 = grade_pick("O1.5", m.fthg, m.ftag)
                if wo15 is not None:
                    mkt_stats["Over 1.5 Goals"]["games"] += 1
                    mkt_stats["Over 1.5 Goals"]["won"] += 1 if wo15 else 0

                # GG / NG
                cgg = "GG" if mk["btts"]["yes"]["prob"] >= mk["btts"]["no"]["prob"] else "NG"
                wgg = grade_pick(cgg, m.fthg, m.ftag)
                if wgg is not None:
                    mkt_stats["GG / NG"]["games"] += 1
                    mkt_stats["GG / NG"]["won"] += 1 if wgg else 0

        def _fmt(st: Dict[str, int]) -> Dict[str, Any]:
            g = st["games"]
            w = st["won"]
            return {"games": g, "won": w, "pct": round(100.0 * w / g, 1) if g else 0.0}

        return {
            "yesterday": _fmt(windows["yesterday"]),
            "last_7d": _fmt(windows["last_7d"]),
            "last_30d": _fmt(windows["last_30d"]),
            "by_market": [{"market": name, **_fmt(st)} for name, st in mkt_stats.items()],
        }

    def get_sportybet_recommendations(self) -> Dict[str, Any]:
        """
        Curate SportyBet-ready plays across ALL major markets:
        1X2, Double Chance, Over/Under, GG / NG, and Handicap — plus Value Singles and multi-market tickets.
        """
        preds = self.get_upcoming_predictions()
        singles: List[Dict[str, Any]] = []
        by_market: Dict[str, List[Dict[str, Any]]] = {
            "1X2": [],
            "Double Chance": [],
            "Over/Under": [],
            "GG / NG": [],
            "Handicap": [],
        }

        today_str = dt.date.today().isoformat()
        tomorrow_str = (dt.date.today() + dt.timedelta(days=1)).isoformat()

        def _day_tier(status_val: str, date_str: str) -> int:
            if status_val == "in":
                return 3
            if date_str == today_str:
                return 2
            if date_str == tomorrow_str:
                return 1
            return 0

        for p in preds:
            st = (p.get("status") or "pre").lower()
            d_str = p.get("date") or ""
            if st == "post" or (st == "pre" and d_str and d_str < today_str):
                continue
            day_tier = _day_tier(st, d_str)
            min_w = p.get("min_team_weight", 0.0)
            if min_w < 4.0:
                continue

            mk = p["markets"]
            sp = p.get("sharp_probs", {})
            mo = p["market_odds"]
            hc = mk.get("handicap") or {}

            # 1. Value singles
            for vb in p["value_bets"]:
                score = vb["ev_pct"] + (5.0 if vb.get("sharp_aligned", True) else -8.0) + (2.0 if min_w >= 8.0 else 0.0)
                singles.append({
                    "fixture_id": p["id"],
                    "date": d_str,
                    "time": p["time"],
                    "status": st,
                    "day_tier": day_tier,
                    "league": p["league"],
                    "league_name": p["league_name"],
                    "home": p["home"],
                    "away": p["away"],
                    "match": f"{p['home']} vs {p['away']}",
                    "xg": f"{mk['xg_home']:.2f} - {mk['xg_away']:.2f}",
                    "confidence": p["confidence"],
                    "score": round(score, 2),
                    **vb,
                })

            # 2. Best pick within EACH SportyBet market for this fixture
            market_options: Dict[str, List[Tuple[str, str, float, Optional[float], Optional[float], float]]] = {
                "1X2": [
                    ("H", f"{p['home']} Win (1)", mk["1x2"]["H"]["prob"], sp.get("H"), mo.get("H"), 0.52),
                    ("A", f"{p['away']} Win (2)", mk["1x2"]["A"]["prob"], sp.get("A"), mo.get("A"), 0.52),
                ],
                "Double Chance": [
                    ("1X", f"{p['home']} or Draw (1X)", mk["double_chance"]["1X"]["prob"], sp.get("1X"), None, 0.72),
                    ("X2", f"Draw or {p['away']} (X2)", mk["double_chance"]["X2"]["prob"], sp.get("X2"), None, 0.72),
                ],
                "Over/Under": [
                    ("O1.5", "Over 1.5 Goals", mk["over_under"]["1.5"]["over"]["prob"], None, None, 0.72),
                    ("O2.5", "Over 2.5 Goals", mk["over_under"]["2.5"]["over"]["prob"], sp.get("O25"), mo.get("O25"), 0.56),
                    ("U2.5", "Under 2.5 Goals", mk["over_under"]["2.5"]["under"]["prob"], sp.get("U25"), mo.get("U25"), 0.56),
                    ("U3.5", "Under 3.5 Goals", mk["over_under"]["3.5"]["under"]["prob"], None, None, 0.72),
                ],
                "GG / NG": [
                    ("GG", "GG (Both Teams Score)", mk["btts"]["yes"]["prob"], None, None, 0.56),
                    ("NG", "NG (Clean Sheet / No GG)", mk["btts"]["no"]["prob"], None, None, 0.56),
                ],
                "Handicap": [
                    ("H-1.5", f"{p['home']} -1.5 Handicap", (hc.get("H-1.5") or {}).get("prob", 0.0), None, None, 0.46),
                    ("A+1.5", f"{p['away']} +1.5 Handicap", (hc.get("A+1.5") or {}).get("prob", 0.0), None, None, 0.72),
                    ("A-1.5", f"{p['away']} -1.5 Handicap", (hc.get("A-1.5") or {}).get("prob", 0.0), None, None, 0.46),
                    ("H+1.5", f"{p['home']} +1.5 Handicap", (hc.get("H+1.5") or {}).get("prob", 0.0), None, None, 0.72),
                    ("H0", f"{p['home']} (0 Handicap / DNB)", mk["dnb"]["H"]["prob"], sp.get("DNB_H"), None, 0.65),
                    ("A0", f"{p['away']} (0 Handicap / DNB)", mk["dnb"]["A"]["prob"], sp.get("DNB_A"), None, 0.65),
                ],
            }

            for mkt_name, opts in market_options.items():
                best_opt = None
                best_score = -1.0
                for code, label, prob, sharp_pct, mkt_od, min_prob in opts:
                    if prob < min_prob:
                        continue
                    sharp_p = (sharp_pct / 100.0) if sharp_pct is not None else None
                    cal_prob = (0.65 * prob + 0.35 * sharp_p) if sharp_p is not None else prob
                    if cal_prob < min_prob:
                        continue
                    sharp_bonus = 0.02 if (sharp_p is not None and abs(prob - sharp_p) <= 0.05) else 0.0
                    sc = cal_prob + sharp_bonus + (0.01 if min_w >= 8.0 else 0.0)
                    if sc > best_score:
                        best_score = sc
                        best_opt = {
                            "fixture_id": p["id"],
                            "date": d_str,
                            "time": p["time"],
                            "status": st,
                            "day_tier": day_tier,
                            "league": p["league"],
                            "league_name": p["league_name"],
                            "home": p["home"],
                            "away": p["away"],
                            "match": f"{p['home']} vs {p['away']}",
                            "market": mkt_name,
                            "code": code,
                            "selection": label,
                            "prob_pct": round(cal_prob * 100.0, 1),
                            "model_pct": round(prob * 100.0, 1),
                            "sharp_pct": sharp_pct,
                            "fair_odds": round(1.0 / max(0.01, cal_prob), 2),
                            "odds": mkt_od or round(1.0 / max(0.01, cal_prob), 2),
                            "has_market_odds": mkt_od is not None,
                            "xg": f"{mk['xg_home']:.2f} - {mk['xg_away']:.2f}",
                            "confidence": p["confidence"],
                            "_score": sc,
                        }
                if best_opt is not None:
                    by_market[mkt_name].append(best_opt)

        for mkt_name in by_market:
            by_market[mkt_name].sort(key=lambda x: (x.get("day_tier", 0), x["_score"]), reverse=True)
            for item in by_market[mkt_name]:
                item.pop("_score", None)
            by_market[mkt_name] = by_market[mkt_name][:40]

        # Build balanced multi-market "safe_legs" list (1 pick per fixture, prioritizing Live & Today first)
        safe_legs: List[Dict[str, Any]] = []
        used_fixtures: set[str] = set()
        market_order = ["1X2", "Over/Under", "GG / NG", "Handicap", "Double Chance"]
        idxs = {m: 0 for m in market_order}
        while len(safe_legs) < 50:
            added_any = False
            for mkt_name in market_order:
                lst = by_market[mkt_name]
                while idxs[mkt_name] < len(lst) and lst[idxs[mkt_name]]["fixture_id"] in used_fixtures:
                    idxs[mkt_name] += 1
                if idxs[mkt_name] < len(lst):
                    pick = lst[idxs[mkt_name]]
                    idxs[mkt_name] += 1
                    used_fixtures.add(pick["fixture_id"])
                    safe_legs.append(pick)
                    added_any = True
                    if len(safe_legs) >= 50:
                        break
            if not added_any:
                break

        # Keep overall list ordered so Live & Today always lead every market & All Markets
        safe_legs.sort(key=lambda x: (x.get("day_tier", 0), x["prob_pct"]), reverse=True)
        singles.sort(key=lambda x: (x.get("day_tier", 0), x["score"]), reverse=True)

        def _build_ticket(title: str, subtitle: str, legs: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
            if not legs:
                return None
            comb_prob = 1.0
            comb_fair = 1.0
            has_present = any(lg.get("day_tier", 0) >= 2 for lg in legs)
            all_present = all(lg.get("day_tier", 0) >= 2 for lg in legs)
            for lg in legs:
                p_i = max(0.01, min(0.99, lg["prob_pct"] / 100.0))
                comb_prob *= p_i
                comb_fair *= (1.0 / p_i)
            return {
                "title": title,
                "subtitle": subtitle,
                "generated_for_date": today_str,
                "scope": "today" if all_present else ("mixed" if has_present else "upcoming"),
                "legs_count": len(legs),
                "combined_prob_pct": round(comb_prob * 100.0, 1),
                "breakeven_odds": round(comb_fair, 2),
                "items": [
                    {
                        "fixture_id": lg["fixture_id"],
                        "date": lg.get("date", ""),
                        "time": lg.get("time", ""),
                        "status": lg.get("status", "pre"),
                        "league_code": lg.get("league", ""),
                        "home": lg.get("home", ""),
                        "away": lg.get("away", ""),
                        "match": lg["match"],
                        "league": lg["league_name"],
                        "market": lg["market"],
                        "code": lg["code"],
                        "selection": lg["selection"],
                        "prob_pct": lg["prob_pct"],
                        "fair_odds": lg["fair_odds"],
                        "odds": lg["odds"],
                    }
                    for lg in legs
                ],
            }

        # Prioritize today's/live games when building daily slips; fill remaining legs cleanly from next day(s)
        banker_pool = sorted(
            by_market["Double Chance"] + [x for x in by_market["Over/Under"] if x["code"] in ("O1.5", "U3.5")],
            key=lambda x: (x.get("day_tier", 0), x["prob_pct"]),
            reverse=True,
        )
        banker_legs: List[Dict[str, Any]] = []
        b_seen = set()
        for lg in banker_pool:
            if lg["fixture_id"] not in b_seen:
                b_seen.add(lg["fixture_id"])
                banker_legs.append(lg)
            if len(banker_legs) == 2:
                break

        tickets = []
        if len(banker_legs) >= 2:
            t2 = _build_ticket(
                "2-Game Safe Slip",
                "High-probability Double Chance & Over/Under banker legs",
                banker_legs,
            )
            if t2:
                tickets.append(t2)
        if len(safe_legs) >= 3:
            t3 = _build_ticket(
                "3-Game Mixed Slip",
                "Combines 1X2, Over/Under, and GG / NG across different matches",
                safe_legs[:3],
            )
            if t3:
                tickets.append(t3)
        if len(safe_legs) >= 4:
            t4 = _build_ticket(
                "4-Game Multi-Market Slip",
                "Diverse picks across 1X2, Over/Under, GG/NG, and Handicap",
                safe_legs[:4],
            )
            if t4:
                tickets.append(t4)

        return {
            "singles": singles[:25],
            "safe_legs": safe_legs,
            "by_market": by_market,
            "suggested_tickets": tickets,
        }
