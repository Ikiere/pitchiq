"""
Free Football News Fetcher & OpenRouter AI Match Analyst.

- Fetches free public football news from ESPN per-league news APIs and BBC Sport Football RSS.
- Matches relevant headlines to upcoming fixtures by team name & aliases.
- Uses an OpenRouter `:free` model (when OPENROUTER_API_KEY is set) in small batches (<= 3 requests/run)
  to summarize match outlook in plain English and flag injury/suspension/rotation risks.
- Never overrides calibrated Dixon-Coles probabilities upward; only adds plain-English context
  and optional caution flags. Falls back cleanly to deterministic stats + news summaries when no key is set.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, List, Optional, Tuple

import espn_sync

DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
AI_CACHE_PATH = os.path.join(DATA_DIR, "ai_insights.json")

OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions"
DEFAULT_OPENROUTER_MODEL = "openrouter/free"
BATCH_SIZE = 15
MAX_BATCHES = 3
CACHE_TTL_HOURS = 12

RISK_KEYWORDS = (
    "injur", "ruled out", "sidelined", "suspend", "red card", "ban",
    "doubtful", "fitness", "hamstring", "knee", "ankle", "surgery",
    "sacked", "new manager", "interim", "rotated", "rested", "illness",
)


def _reverse_aliases() -> Dict[str, List[str]]:
    """Map canonical football-data team name -> list of searchable lowercase name variants."""
    rev: Dict[str, List[str]] = {}
    for alias, canon in espn_sync.TEAM_ALIASES.items():
        rev.setdefault(canon, []).append(alias)
    return rev


_REV_ALIASES = _reverse_aliases()


def _team_search_terms(team: str) -> List[str]:
    terms = {team.lower().strip()}
    for alt in _REV_ALIASES.get(team, []):
        terms.add(alt)
    # Also handle common abbreviations
    if team.startswith("Man "):
        terms.add(team.replace("Man ", "manchester ").lower())
    if team == "Nott'm Forest":
        terms.add("nottingham forest")
    if team == "Sp Lisbon":
        terms.add("sporting")
    if team == "Ath Madrid":
        terms.add("atletico madrid")
    if team == "Ath Bilbao":
        terms.add("athletic club")
    return [t for t in terms if len(t) >= 4]


def _fetch_espn_league_news(code: str, slug: str) -> Tuple[str, List[Dict[str, str]]]:
    url = f"https://site.api.espn.com/apis/site/v2/sports/soccer/{slug}/news?limit=20"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    items: List[Dict[str, str]] = []
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
        for art in data.get("articles") or []:
            headline = (art.get("headline") or "").strip()
            desc = (art.get("description") or "").strip()
            link = (((art.get("links") or {}).get("web") or {}).get("href") or "").strip()
            if headline:
                items.append({"headline": headline, "description": desc, "url": link, "source": "ESPN"})
    except Exception:
        pass
    return code, items


def _fetch_bbc_rss() -> List[Dict[str, str]]:
    url = "https://feeds.bbci.co.uk/sport/football/rss.xml"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    items: List[Dict[str, str]] = []
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            root = ET.fromstring(resp.read())
        for node in root.findall(".//item")[:50]:
            title = (node.findtext("title") or "").strip()
            desc = (node.findtext("description") or "").strip()
            link = (node.findtext("link") or "").strip()
            if title:
                items.append({"headline": title, "description": desc, "url": link, "source": "BBC Sport"})
    except Exception:
        pass
    return items


def fetch_all_football_news(league_codes: List[str]) -> Dict[str, List[Dict[str, str]]]:
    """Fetch ESPN news for active leagues plus BBC Sport football RSS."""
    news_by_league: Dict[str, List[Dict[str, str]]] = {}
    targets = [(c, espn_sync.ESPN_LEAGUE_SLUGS[c]) for c in league_codes if c in espn_sync.ESPN_LEAGUE_SLUGS]

    with ThreadPoolExecutor(max_workers=8) as pool:
        bbc_future = pool.submit(_fetch_bbc_rss)
        for code, items in pool.map(lambda args: _fetch_espn_league_news(*args), targets):
            news_by_league[code] = items
        bbc_items = bbc_future.result()

    news_by_league["_GLOBAL"] = bbc_items
    return news_by_league


def match_fixture_news(
    league: str,
    home: str,
    away: str,
    news_pool: Dict[str, List[Dict[str, str]]],
    limit: int = 4,
) -> List[Dict[str, str]]:
    """Return news articles mentioning either team."""
    terms = _team_search_terms(home) + _team_search_terms(away)
    candidates = (news_pool.get(league) or []) + (news_pool.get("_GLOBAL") or [])
    matched: List[Dict[str, str]] = []
    seen_titles = set()

    for art in candidates:
        title = art.get("headline", "")
        if title in seen_titles:
            continue
        hay = f"{title} {art.get('description', '')}".lower()
        if any(re.search(rf"\b{re.escape(term)}\b", hay) for term in terms):
            seen_titles.add(title)
            matched.append(art)
            if len(matched) >= limit:
                break
    return matched


def build_rule_based_insight(pred: Dict[str, Any], news_items: List[Dict[str, str]]) -> Dict[str, Any]:
    """Generate a clear, honest plain-English explanation from stats + matched news headlines."""
    home = pred["home"]
    away = pred["away"]
    mk = pred["markets"]
    bp = pred["best_pick"]
    h_form = (pred.get("form") or {}).get("home_all") or {}
    a_form = (pred.get("form") or {}).get("away_all") or {}
    h_ppg = h_form.get("ppg", 0.0)
    a_ppg = a_form.get("ppg", 0.0)
    h_gf = h_form.get("gf_avg", 0.0)
    a_gf = a_form.get("gf_avg", 0.0)

    # Check matched news for injury/suspension/manager keywords
    risk_hits: List[str] = []
    for art in news_items:
        hay = f"{art['headline']} {art.get('description', '')}".lower()
        if any(kw in hay for kw in RISK_KEYWORDS):
            risk_hits.append(art["headline"])

    if bp["code"] in ("O1.5", "O2.5"):
        summary = (
            f"Both sides average solid goal output recently ({home} {h_gf:.1f} goals/game, "
            f"{away} {a_gf:.1f} goals/game), pointing to {mk['xg_total']:.1f} expected goals."
        )
    elif bp["code"] in ("H", "1X", "DNB_H"):
        summary = (
            f"{home} hold the edge at home ({h_ppg:.1f} pts/game recently vs {away}'s {a_ppg:.1f}) "
            f"with a {bp['prob_pct']}% model chance."
        )
    elif bp["code"] in ("A", "X2", "DNB_A"):
        summary = (
            f"{away} come in stronger ({a_ppg:.1f} pts/game vs {home}'s {h_ppg:.1f}) "
            f"with a {bp['prob_pct']}% chance on {bp['label']}."
        )
    else:
        summary = (
            f"Tight matchup projected around {mk['xg_home']:.1f}–{mk['xg_away']:.1f} expected goals; "
            f"{bp['label']} leads at {bp['prob_pct']}%."
        )

    risk_level = "Medium" if risk_hits else "Low"
    news_alert = f"News check: {risk_hits[0]}" if risk_hits else ""

    return {
        "summary": summary,
        "risk_level": risk_level,
        "news_alert": news_alert,
        "news_headlines": [
            {"headline": a["headline"], "url": a.get("url", ""), "source": a.get("source", "")}
            for a in news_items
        ],
        "source": "stats",
    }


def _call_openrouter_batch(
    batch: List[Tuple[Dict[str, Any], List[Dict[str, str]]]],
    api_key: str,
    model: str,
) -> Dict[str, Dict[str, Any]]:
    compact_items = []
    for pred, news in batch:
        mk = pred["markets"]
        compact_items.append({
            "id": pred["id"],
            "match": f"{pred['home']} vs {pred['away']}",
            "league": pred["league_name"],
            "date": f"{pred['date']} {pred.get('time', '')}".strip(),
            "pick": pred["best_pick"]["label"],
            "pick_prob_pct": pred["best_pick"]["prob_pct"],
            "expected_goals": f"{mk['xg_home']} - {mk['xg_away']}",
            "home_last5_ppg": ((pred.get("form") or {}).get("home_all") or {}).get("ppg"),
            "away_last5_ppg": ((pred.get("form") or {}).get("away_all") or {}).get("ppg"),
            "news": [f"{a['headline']} — {a.get('description', '')[:120]}" for a in news] or ["No recent news found."],
        })

    system_prompt = (
        "You are a concise football analyst helping everyday users understand match predictions. "
        "For each match, read the statistical prediction and the fetched news headlines. "
        "NEVER invent injuries or facts not present in the provided news. NEVER change the probabilities. "
        "Return strict JSON only in the format: "
        '{"matches":[{"id":"...","summary":"1-2 short plain-English sentences","risk_level":"Low|Medium|High","news_alert":"short injury/suspension warning or empty string"}]}'
    )
    user_prompt = json.dumps({"matches": compact_items}, ensure_ascii=False)

    payload = json.dumps({
        "model": model,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "temperature": 0.2,
    }).encode("utf-8")

    req = urllib.request.Request(
        OPENROUTER_URL,
        data=payload,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "HTTP-Referer": "https://github.com/Ikiere/pitchiq",
            "X-Title": "PitchIQ Football Analytics",
        },
        method="POST",
    )

    with urllib.request.urlopen(req, timeout=45) as resp:
        raw = json.loads(resp.read().decode("utf-8", errors="replace"))

    content = (((raw.get("choices") or [{}])[0]).get("message") or {}).get("content") or ""
    content = content.strip()
    if content.startswith("```"):
        content = re.sub(r"^```(?:json)?\s*", "", content)
        content = re.sub(r"\s*```$", "", content)

    parsed = json.loads(content)
    out: Dict[str, Dict[str, Any]] = {}
    for row in parsed.get("matches") or []:
        fid = str(row.get("id") or "")
        if not fid:
            continue
        rl = str(row.get("risk_level") or "Low").strip().title()
        if rl not in ("Low", "Medium", "High"):
            rl = "Low"
        out[fid] = {
            "summary": str(row.get("summary") or "").strip(),
            "risk_level": rl,
            "news_alert": str(row.get("news_alert") or "").strip(),
            "source": "openrouter",
        }
    return out


def _load_ai_cache() -> Dict[str, Any]:
    if not os.path.exists(AI_CACHE_PATH):
        return {}
    try:
        with open(AI_CACHE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_ai_cache(cache: Dict[str, Any]) -> None:
    os.makedirs(DATA_DIR, exist_ok=True)
    with open(AI_CACHE_PATH, "w", encoding="utf-8") as f:
        json.dump(cache, f, indent=2)


def enrich_predictions(
    predictions: List[Dict[str, Any]],
    fetch_news: bool = True,
    use_openrouter: bool = True,
) -> List[Dict[str, Any]]:
    """
    Attach plain-English 'ai' briefing + matched news headlines to each upcoming prediction.
    Uses OpenRouter in <= 3 small batches when OPENROUTER_API_KEY is available.
    """
    if not predictions:
        return predictions

    league_codes = sorted({p["league"] for p in predictions})
    news_pool = fetch_all_football_news(league_codes) if fetch_news else {}

    api_key = (os.environ.get("OPENROUTER_API_KEY") or "").strip() if use_openrouter else ""
    model = (os.environ.get("OPENROUTER_MODEL") or DEFAULT_OPENROUTER_MODEL).strip()

    cache = _load_ai_cache()
    now_ts = dt.datetime.now(dt.timezone.utc).timestamp()
    ttl_sec = CACHE_TTL_HOURS * 3600

    # Prioritize live + earliest upcoming games for OpenRouter budget
    needs_ai: List[Tuple[Dict[str, Any], List[Dict[str, str]]]] = []
    matched_news_map: Dict[str, List[Dict[str, str]]] = {}

    for p in predictions:
        news_items = match_fixture_news(p["league"], p["home"], p["away"], news_pool) if fetch_news else []
        matched_news_map[p["id"]] = news_items
        ckey = f"{p['league']}|{p['date']}|{p['home']}|{p['away']}"
        cached = cache.get(ckey)
        is_fresh = cached and (now_ts - float(cached.get("ts", 0))) < ttl_sec
        if api_key and (not is_fresh or cached.get("source") != "openrouter"):
            needs_ai.append((p, news_items))

    # Query OpenRouter in up to MAX_BATCHES batches
    if api_key and needs_ai:
        max_items = BATCH_SIZE * MAX_BATCHES
        for i in range(0, min(len(needs_ai), max_items), BATCH_SIZE):
            batch = needs_ai[i : i + BATCH_SIZE]
            try:
                ai_map = _call_openrouter_batch(batch, api_key=api_key, model=model)
                for pred, news_items in batch:
                    res = ai_map.get(pred["id"])
                    if res and res.get("summary"):
                        ckey = f"{pred['league']}|{pred['date']}|{pred['home']}|{pred['away']}"
                        cache[ckey] = {
                            **res,
                            "news_headlines": [
                                {"headline": a["headline"], "url": a.get("url", ""), "source": a.get("source", "")}
                                for a in news_items
                            ],
                            "ts": now_ts,
                        }
            except Exception:
                # Fail gracefully and leave deterministic fallback for this batch
                break
        _save_ai_cache(cache)

    # Attach final AI insight or rule-based fallback to every prediction
    for p in predictions:
        ckey = f"{p['league']}|{p['date']}|{p['home']}|{p['away']}"
        news_items = matched_news_map.get(p["id"], [])
        cached = cache.get(ckey)
        if cached and cached.get("summary"):
            insight = {
                "summary": cached["summary"],
                "risk_level": cached.get("risk_level", "Low"),
                "news_alert": cached.get("news_alert", ""),
                "news_headlines": cached.get("news_headlines") or [
                    {"headline": a["headline"], "url": a.get("url", ""), "source": a.get("source", "")}
                    for a in news_items
                ],
                "source": cached.get("source", "openrouter"),
            }
        else:
            insight = build_rule_based_insight(p, news_items)

        p["ai"] = insight
        # Guardrail: if news flags High risk, downgrade "High" confidence to "Medium"
        if insight["risk_level"] == "High" and (p.get("confidence") or {}).get("label") == "High":
            p["confidence"] = {
                "label": "Medium",
                "score": min(75, int(p["confidence"].get("score", 70))),
            }

    return predictions
