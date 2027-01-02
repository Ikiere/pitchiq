"""PitchIQ FastAPI server."""
from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import ai_analyst
import download_data
import espn_sync
from engine import CURRENT_SEASON, DATA_DIR, LEAGUE_META, PitchIQEngine, evaluate_odds, load_fixtures

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")
SLIPS_PATH = os.path.join(DATA_DIR, "slips.json")

app = FastAPI(title="PitchIQ Football Analytics", version="1.0.0")
engine = PitchIQEngine()
engine_lock = threading.Lock()
presence_lock = threading.Lock()
PRESENCE_SESSIONS: Dict[str, Dict[str, Any]] = {}
PRESENCE_TTL_SECONDS = 75.0
CLIENT_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{8,64}$")


def _prune_presence_locked(now: float) -> None:
    expired = [cid for cid, meta in PRESENCE_SESSIONS.items() if now - meta["last_seen"] > PRESENCE_TTL_SECONDS]
    for cid in expired:
        PRESENCE_SESSIONS.pop(cid, None)


def _load_slips() -> List[Dict[str, Any]]:
    if not os.path.exists(SLIPS_PATH):
        return []
    try:
        with open(SLIPS_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return []


def _save_slips(slips: List[Dict[str, Any]]) -> None:
    os.makedirs(DATA_DIR, exist_ok=True)
    with open(SLIPS_PATH, "w", encoding="utf-8") as f:
        json.dump(slips, f, indent=2)


@app.on_event("startup")
def startup_event() -> None:
    with engine_lock:
        engine.load_and_train()


@app.get("/api/overview")
def api_overview() -> Dict[str, Any]:
    with engine_lock:
        upcoming = engine.get_upcoming_predictions()
        ai_analyst.enrich_predictions(upcoming, fetch_news=False, use_openrouter=False)
        value_count = sum(len(p["value_bets"]) for p in upcoming)
        return {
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
                "acc_1x2": engine.backtest.get("acc_1x2", 0),
                "acc_o25": engine.backtest.get("acc_o25", 0),
                "acc_btts": engine.backtest.get("acc_btts", 0),
                "acc_dc": engine.backtest.get("acc_dc", 0),
                "acc_o15": engine.backtest.get("acc_o15", 0),
            },
        }


@app.get("/api/upcoming")
def api_upcoming(league: Optional[str] = Query(None)) -> Dict[str, Any]:
    with engine_lock:
        preds = engine.get_upcoming_predictions()
        if league and league != "ALL":
            preds = [p for p in preds if p["league"] == league]
        return {"fixtures": preds, "count": len(preds)}


@app.get("/api/picks")
def api_picks() -> Dict[str, Any]:
    with engine_lock:
        return engine.get_top_value_picks()


@app.get("/api/bootstrap")
def api_bootstrap() -> Dict[str, Any]:
    with engine_lock:
        upcoming = engine.get_upcoming_predictions()
        ai_analyst.enrich_predictions(upcoming, fetch_news=False, use_openrouter=False)
        value_count = sum(len(p["value_bets"]) for p in upcoming)
        tables = {}
        teams = {}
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
        return {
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


@app.get("/api/live")
def api_live() -> Dict[str, Any]:
    with engine_lock:
        known = {code: m.teams for code, m in engine.models.items()}
    espn_data = espn_sync.fetch_espn_window(known_teams_by_league=known, days_back=2, days_ahead=14)
    with open(download_data.ESPN_ACTIVE_PATH, "w", encoding="utf-8") as f:
        json.dump(espn_data["active"], f, indent=2)
    added = espn_sync.ingest_finished_matches(espn_data["finished"])
    with engine_lock:
        if added > 0:
            engine.load_and_train(use_backtest_cache=True, skip_backtest=True)
        else:
            engine.fixtures = load_fixtures(engine.matches_by_league)
            engine.last_updated = time.strftime("%Y-%m-%d %H:%M")
        upcoming = engine.get_upcoming_predictions()
        ai_analyst.enrich_predictions(upcoming, fetch_news=False, use_openrouter=False)
        return {
            "ok": True,
            "new_results_ingested": added,
            "total_matches": engine.total_matches,
            "last_updated": engine.last_updated,
            "upcoming": upcoming,
            "recent_results": engine.get_recent_results(),
            "rolling_accuracy": engine.get_rolling_accuracy(days=30),
            "picks": engine.get_top_value_picks(),
            "sportybet": engine.get_sportybet_recommendations(),
            "logos": engine.team_logos,
        }


@app.get("/api/teams")
def api_teams(league: str = Query("E0")) -> Dict[str, Any]:
    with engine_lock:
        m = engine.models.get(league)
        if not m:
            raise HTTPException(status_code=404, detail=f"League '{league}' not found")
        return {"league": league, "name": LEAGUE_META[league]["name"], "teams": m.teams}


@app.get("/api/predict")
def api_predict(
    league: str = Query(...),
    home: str = Query(...),
    away: str = Query(...),
) -> Dict[str, Any]:
    if home == away:
        raise HTTPException(status_code=400, detail="Home and away teams must be different")
    with engine_lock:
        m = engine.models.get(league)
        if not m:
            raise HTTPException(status_code=404, detail=f"League '{league}' not found")
        if home not in m.teams or away not in m.teams:
            raise HTTPException(status_code=404, detail="One or both teams not found in selected league")
        return m.predict(home, away)


@app.get("/api/table")
def api_table(league: str = Query("E0")) -> Dict[str, Any]:
    with engine_lock:
        m = engine.models.get(league)
        if not m:
            raise HTTPException(status_code=404, detail=f"League '{league}' not found")
        return {
            "league": league,
            "name": LEAGUE_META[league]["name"],
            "country": LEAGUE_META[league]["country"],
            "flag": LEAGUE_META[league]["flag"],
            "avg_home_goals": round(m.avg_home_goals, 2),
            "avg_away_goals": round(m.avg_away_goals, 2),
            "rows": m.current_season_table(CURRENT_SEASON),
        }


@app.get("/api/sportybet")
def api_sportybet() -> Dict[str, Any]:
    with engine_lock:
        return engine.get_sportybet_recommendations()


@app.get("/api/backtest")
def api_backtest() -> Dict[str, Any]:
    with engine_lock:
        return engine.backtest


@app.get("/api/event_summary")
def api_event_summary(league: str = Query(...), event_id: str = Query(...)) -> Dict[str, Any]:
    return espn_sync.fetch_event_summary(league, event_id)


class OddsCheckRequest(BaseModel):
    prob: float
    odds: float
    sharp_prob: Optional[float] = None


@app.post("/api/evaluate")
def api_evaluate(req: OddsCheckRequest) -> Dict[str, Any]:
    res = evaluate_odds(req.prob, req.odds, sharp_prob=req.sharp_prob)
    if not res:
        raise HTTPException(status_code=400, detail="Invalid probability or decimal odds (> 1.0 required)")
    return res


class SlipItem(BaseModel):
    fixture_id: Optional[str] = None
    code: Optional[str] = None
    date: Optional[str] = None
    time: Optional[str] = None
    status: Optional[str] = None
    league_code: Optional[str] = None
    home: Optional[str] = None
    away: Optional[str] = None
    home_logo: Optional[str] = None
    away_logo: Optional[str] = None
    match: str
    league: str
    market: str
    selection: str
    prob_pct: float
    fair_odds: float
    odds: float


class CreateSlipRequest(BaseModel):
    stake: float
    currency: str = "₦"
    items: List[SlipItem]


class UpdateSlipStatusRequest(BaseModel):
    status: str  # pending, won, lost, void


@app.get("/api/slips")
def api_get_slips() -> Dict[str, Any]:
    return {"slips": _load_slips()}


@app.post("/api/slips")
def api_create_slip(req: CreateSlipRequest) -> Dict[str, Any]:
    if not req.items:
        raise HTTPException(status_code=400, detail="Slip must contain at least one selection")
    if req.stake <= 0:
        raise HTTPException(status_code=400, detail="Stake must be greater than zero")
    combined_odds = 1.0
    combined_prob = 1.0
    for it in req.items:
        combined_odds *= max(1.01, it.odds)
        combined_prob *= max(0.01, min(0.99, it.prob_pct / 100.0))
    ev_pct = (combined_prob * combined_odds - 1.0) * 100.0
    slip = {
        "id": str(uuid.uuid4())[:8],
        "created_at": time.strftime("%Y-%m-%d %H:%M"),
        "stake": round(req.stake, 2),
        "currency": req.currency,
        "combined_odds": round(combined_odds, 2),
        "combined_prob_pct": round(combined_prob * 100.0, 2),
        "potential_return": round(req.stake * combined_odds, 2),
        "ev_pct": round(ev_pct, 1),
        "status": "pending",
        "items": [it.model_dump() for it in req.items],
    }
    slips = _load_slips()
    slips.insert(0, slip)
    _save_slips(slips)
    return slip


@app.patch("/api/slips/{slip_id}")
def api_update_slip(slip_id: str, req: UpdateSlipStatusRequest) -> Dict[str, Any]:
    if req.status not in ("pending", "won", "lost", "void"):
        raise HTTPException(status_code=400, detail="Invalid status")
    slips = _load_slips()
    for s in slips:
        if s["id"] == slip_id:
            s["status"] = req.status
            _save_slips(slips)
            return s
    raise HTTPException(status_code=404, detail="Slip not found")


@app.delete("/api/slips/{slip_id}")
def api_delete_slip(slip_id: str) -> Dict[str, Any]:
    slips = _load_slips()
    new_slips = [s for s in slips if s["id"] != slip_id]
    if len(new_slips) == len(slips):
        raise HTTPException(status_code=404, detail="Slip not found")
    _save_slips(new_slips)
    return {"ok": True}


@app.post("/api/refresh")
def api_refresh() -> Dict[str, Any]:
    fx_path = os.path.join(DATA_DIR, "fixtures.csv")
    download_data.fetch("https://www.football-data.co.uk/fixtures.csv", fx_path)
    updated = 0
    for code in LEAGUE_META:
        url = f"https://www.football-data.co.uk/mmz4281/{CURRENT_SEASON}/{code}.csv"
        dest = os.path.join(DATA_DIR, f"{code}_{CURRENT_SEASON}.csv")
        if download_data.fetch(url, dest):
            updated += 1
    with engine_lock:
        known = {code: m.teams for code, m in engine.models.items()}
    espn_data = espn_sync.fetch_espn_window(known_teams_by_league=known, days_back=2, days_ahead=14)
    with open(download_data.ESPN_ACTIVE_PATH, "w", encoding="utf-8") as f:
        json.dump(espn_data["active"], f, indent=2)
    added = espn_sync.ingest_finished_matches(espn_data["finished"])
    with engine_lock:
        engine.load_and_train(use_backtest_cache=True)
        upcoming = engine.get_upcoming_predictions()
    ai_analyst.enrich_predictions(upcoming, fetch_news=True, use_openrouter=True)
    with engine_lock:
        return {
            "ok": True,
            "leagues_refreshed": updated,
            "new_results_ingested": added,
            "upcoming_count": len(engine.fixtures),
            "total_matches": engine.total_matches,
            "seasons_loaded": engine.seasons_loaded,
            "history_span": engine.history_span,
            "last_updated": engine.last_updated,
        }


class PresenceHeartbeatRequest(BaseModel):
    client_id: str
    tab: Optional[str] = "upcoming"


@app.get("/api/presence")
def api_get_presence() -> Dict[str, Any]:
    now = time.time()
    with presence_lock:
        _prune_presence_locked(now)
        return {"online": len(PRESENCE_SESSIONS), "source": "fastapi", "ts": int(now)}


@app.post("/api/presence/heartbeat")
def api_presence_heartbeat(req: PresenceHeartbeatRequest) -> Dict[str, Any]:
    cid = str(req.client_id or "").strip()
    if not CLIENT_ID_RE.match(cid):
        raise HTTPException(status_code=400, detail="Invalid client_id")
    now = time.time()
    with presence_lock:
        _prune_presence_locked(now)
        PRESENCE_SESSIONS[cid] = {
            "last_seen": now,
            "tab": str(req.tab or "upcoming")[:24],
        }
        return {"online": len(PRESENCE_SESSIONS), "source": "fastapi", "ts": int(now)}


@app.post("/api/presence/leave")
async def api_presence_leave(request: Request) -> Dict[str, Any]:
    cid = ""
    try:
        raw = await request.body()
        if raw:
            payload = json.loads(raw.decode("utf-8"))
            if isinstance(payload, dict):
                cid = str(payload.get("client_id") or "").strip()
    except Exception:
        cid = ""
    now = time.time()
    with presence_lock:
        _prune_presence_locked(now)
        if cid:
            PRESENCE_SESSIONS.pop(cid, None)
        return {"online": len(PRESENCE_SESSIONS), "source": "fastapi", "ts": int(now)}


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.get("/")
@app.get("/index.html")
def index() -> FileResponse:
    return FileResponse(os.path.join(STATIC_DIR, "index.html"))


@app.get("/terms")
@app.get("/terms.html")
def terms_page() -> FileResponse:
    return FileResponse(os.path.join(STATIC_DIR, "terms.html"))


@app.get("/privacy")
@app.get("/privacy.html")
def privacy_page() -> FileResponse:
    return FileResponse(os.path.join(STATIC_DIR, "privacy.html"))


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
