"""Export PitchIQ static dashboard and precomputed JSON bundle for GitHub Pages / Cloudflare Static Assets."""
from __future__ import annotations

import json
import os
import shutil
from collections import defaultdict
from typing import Any, Dict, List

import ai_analyst
import espn_sync
from engine import CURRENT_SEASON, LEAGUE_META, PitchIQEngine

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_SRC = os.path.join(BASE_DIR, "static")
DIST_DIR = os.path.join(BASE_DIR, "dist")


def _build_h2h_map(model: Any, limit: int = 5, min_season: str = "1617") -> Dict[str, List[Dict[str, Any]]]:
    """Group recent H2H results (last ~10 seasons) by sorted team pair key 'TeamA||TeamB'."""
    pair_games: Dict[str, List[Any]] = defaultdict(list)
    for m in model.matches:
        if m.season < min_season:
            continue
        a, b = sorted((m.home, m.away))
        pair_games[f"{a}||{b}"].append(m)

    out: Dict[str, List[Dict[str, Any]]] = {}
    for key, games in pair_games.items():
        recent = sorted(games, key=lambda g: g.date, reverse=True)[:limit]
        out[key] = [
            {
                "date": g.date.isoformat(),
                "season": g.season,
                "home": g.home,
                "away": g.away,
                "score": f"{g.fthg}-{g.ftag}",
                "ftr": g.ftr,
            }
            for g in recent
        ]
    return out


def export_bundle(out_dir: str = DIST_DIR) -> Dict[str, Any]:
    engine = PitchIQEngine()
    engine.load_and_train(use_backtest_cache=True)

    if os.path.exists(out_dir):
        shutil.rmtree(out_dir)
    os.makedirs(out_dir, exist_ok=True)

    # Copy static frontend assets
    static_dest = os.path.join(out_dir, "static")
    shutil.copytree(STATIC_SRC, static_dest)
    for page_name in ("index.html", "terms.html", "privacy.html"):
        src_page = os.path.join(STATIC_SRC, page_name)
        if os.path.exists(src_page):
            shutil.copy2(src_page, os.path.join(out_dir, page_name))
    # Disable Jekyll on GitHub Pages
    with open(os.path.join(out_dir, ".nojekyll"), "w", encoding="utf-8") as f:
        f.write("")

    api_dir = os.path.join(out_dir, "api_data")
    os.makedirs(api_dir, exist_ok=True)

    upcoming = engine.get_upcoming_predictions()
    ai_analyst.enrich_predictions(upcoming, fetch_news=True, use_openrouter=True)
    value_count = sum(len(p["value_bets"]) for p in upcoming)
    tables: Dict[str, Any] = {}
    teams: Dict[str, List[str]] = {}
    ratings_leagues: Dict[str, Any] = {}

    for code, m in engine.models.items():
        teams[code] = m.teams
        tables[code] = {
            "league": code,
            "name": LEAGUE_META[code]["name"],
            "country": LEAGUE_META[code]["country"],
            "flag": LEAGUE_META[code]["flag"],
            "avg_home_goals": round(m.avg_home_goals, 2),
            "avg_away_goals": round(m.avg_away_goals, 2),
            "rows": m.current_season_table(CURRENT_SEASON),
        }

        team_params: Dict[str, Any] = {}
        for t in m.teams:
            team_params[t] = {
                "elo": m.elo.get(t, 1500.0),
                "att_all": round(m.attack_all.get(t, 1.0), 4),
                "def_all": round(m.defense_all.get(t, 1.0), 4),
                "att_h": round(m.attack_home.get(t, 1.0), 4),
                "def_h": round(m.defense_home.get(t, 1.0), 4),
                "att_a": round(m.attack_away.get(t, 1.0), 4),
                "def_a": round(m.defense_away.get(t, 1.0), 4),
                "w": round(m.team_weight.get(t, 0.0), 2),
                "form": m.team_form(t, 5),
            }

        ratings_leagues[code] = {
            "league": code,
            "name": LEAGUE_META[code]["name"],
            "avg_home_goals": round(m.avg_home_goals, 4),
            "avg_away_goals": round(m.avg_away_goals, 4),
            "rho": round(m.rho, 4),
            "teams": team_params,
            "h2h": _build_h2h_map(m, limit=5),
        }

    bootstrap_payload = {
        "overview": {
            "total_matches": engine.total_matches,
            "seasons_loaded": engine.seasons_loaded,
            "history_span": engine.history_span,
            "leagues_count": len(engine.models),
            "upcoming_count": len(upcoming),
            "value_signals_count": value_count,
            "last_updated": engine.last_updated,
            "leagues": engine.get_leagues_summary(),
            "backtest_headline": {
                "matches_tested": engine.backtest.get("matches_tested", 0),
                "period": engine.backtest.get("period", ""),
                "acc_1x2": engine.backtest.get("acc_1x2", 0),
                "acc_o25": engine.backtest.get("acc_o25", 0),
                "acc_btts": engine.backtest.get("acc_btts", 0),
                "acc_dc": engine.backtest.get("acc_dc", 0),
                "acc_o15": engine.backtest.get("acc_o15", 0),
            },
        },
        "upcoming": upcoming,
        "recent_results": engine.get_recent_results(),
        "rolling_accuracy": engine.get_rolling_accuracy(days=30),
        "picks": engine.get_top_value_picks(),
        "sportybet": engine.get_sportybet_recommendations(),
        "teams": teams,
        "logos": engine.team_logos,
        "tables": tables,
        "backtest": engine.backtest,
    }

    boot_path = os.path.join(api_dir, "bootstrap.json")
    with open(boot_path, "w", encoding="utf-8") as f:
        json.dump(bootstrap_payload, f, separators=(",", ":"))

    ratings_path = os.path.join(api_dir, "ratings.json")
    with open(ratings_path, "w", encoding="utf-8") as f:
        json.dump(
            {
                "leagues": ratings_leagues,
                "espn_slugs": espn_sync.ESPN_LEAGUE_SLUGS,
                "team_aliases": espn_sync.TEAM_ALIASES,
            },
            f,
            separators=(",", ":"),
        )

    return {
        "out_dir": out_dir,
        "bootstrap_bytes": os.path.getsize(boot_path),
        "ratings_bytes": os.path.getsize(ratings_path),
        "total_matches": engine.total_matches,
        "upcoming_count": len(upcoming),
    }


if __name__ == "__main__":
    summary = export_bundle()
    print(
        f"Exported static site to {summary['out_dir']} "
        f"(bootstrap.json: {summary['bootstrap_bytes'] / 1024:.1f} KB, "
        f"ratings.json: {summary['ratings_bytes'] / 1024:.1f} KB, "
        f"matches: {summary['total_matches']}, upcoming: {summary['upcoming_count']})"
    )
