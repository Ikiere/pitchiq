"""Live fixture, in-play status, and finished result fetcher via ESPN public soccer API."""
from __future__ import annotations

import datetime as dt
import json
import os
import re
import unicodedata
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, List, Optional, Tuple

DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
LIVE_RESULTS_PATH = os.path.join(DATA_DIR, "live_results.json")
TEAM_LOGOS_PATH = os.path.join(DATA_DIR, "team_logos.json")

ESPN_LEAGUE_SLUGS: Dict[str, str] = {
    "E0": "eng.1",
    "E1": "eng.2",
    "E2": "eng.3",
    "E3": "eng.4",
    "EC": "eng.5",
    "SC0": "sco.1",
    "P1": "por.1",
    "SP1": "esp.1",
    "I1": "ita.1",
    "D1": "ger.1",
    "F1": "fra.1",
    "N1": "ned.1",
}

# Verified aliases from ESPN displayName -> football-data.co.uk CSV team name
TEAM_ALIASES: Dict[str, str] = {
    # England
    "afc bournemouth": "Bournemouth",
    "brighton & hove albion": "Brighton",
    "coventry city": "Coventry",
    "hull city": "Hull",
    "ipswich town": "Ipswich",
    "leeds united": "Leeds",
    "manchester city": "Man City",
    "manchester united": "Man United",
    "newcastle united": "Newcastle",
    "nottingham forest": "Nott'm Forest",
    "tottenham hotspur": "Tottenham",
    "birmingham city": "Birmingham",
    "blackburn rovers": "Blackburn",
    "bolton wanderers": "Bolton",
    "cardiff city": "Cardiff",
    "charlton athletic": "Charlton",
    "derby county": "Derby",
    "lincoln city": "Lincoln",
    "norwich city": "Norwich",
    "preston north end": "Preston",
    "queens park rangers": "QPR",
    "stoke city": "Stoke",
    "swansea city": "Swansea",
    "west bromwich albion": "West Brom",
    "west ham united": "West Ham",
    "wolverhampton wanderers": "Wolves",
    "bradford city": "Bradford",
    "burton albion": "Burton",
    "cambridge united": "Cambridge",
    "doncaster rovers": "Doncaster",
    "huddersfield town": "Huddersfield",
    "leicester city": "Leicester",
    "luton town": "Luton",
    "mansfield town": "Mansfield",
    "oxford united": "Oxford",
    "peterborough united": "Peterboro",
    "plymouth argyle": "Plymouth",
    "sheffield wednesday": "Sheffield Weds",
    "stockport county": "Stockport",
    "wigan athletic": "Wigan",
    "wycombe wanderers": "Wycombe",
    "accrington stanley": "Accrington",
    "bristol rovers": "Bristol Rvs",
    "cheltenham town": "Cheltenham",
    "colchester united": "Colchester",
    "crewe alexandra": "Crewe",
    "exeter city": "Exeter",
    "grimsby town": "Grimsby",
    "northampton town": "Northampton",
    "oldham athletic": "Oldham",
    "rotherham united": "Rotherham",
    "salford city": "Salford",
    "shrewsbury town": "Shrewsbury",
    "swindon town": "Swindon",
    "tranmere rovers": "Tranmere",
    "york city": "York",
    "afc fylde": "Fylde",
    "afc hornchurch": "Hornchurch",
    "aldershot town": "Aldershot",
    "boston united": "Boston Utd",
    "carlisle united": "Carlisle",
    "fc halifax town": "Halifax",
    "forest green rovers": "Forest Green",
    "harrogate town": "Harrogate",
    "hartlepool united": "Hartlepool",
    "kidderminster harriers": "Kidderminster",
    "scunthorpe united": "Scunthorpe",
    "solihull moors": "Solihull",
    "southend united": "Southend",
    "sutton united": "Sutton",
    "yeovil town": "Yeovil",
    # Scotland
    "heart of midlothian": "Hearts",
    # Portugal
    "academico de viseu": "Academico Viseu",
    "fc famalicao": "Famalicao",
    "sporting cp": "Sp Lisbon",
    "sporting braga": "Sp Braga",
    "vitoria de guimaraes": "Guimaraes",
    "vitoria guimaraes": "Guimaraes",
    # Spain
    "athletic club": "Ath Bilbao",
    "atletico madrid": "Ath Madrid",
    "celta vigo": "Celta",
    "deportivo": "La Coruna",
    "deportivo la coruna": "La Coruna",
    "espanyol": "Espanol",
    "malaga": "Malaga",
    "racing santander": "Santander",
    "rayo vallecano": "Vallecano",
    "real sociedad": "Sociedad",
    "real betis": "Betis",
    # Italy
    "ac milan": "Milan",
    "as roma": "Roma",
    "internazionale": "Inter",
    "inter milan": "Inter",
    # Germany
    "borussia dortmund": "Dortmund",
    "borussia monchengladbach": "M'gladbach",
    "eintracht frankfurt": "Ein Frankfurt",
    "fc augsburg": "Augsburg",
    "fc cologne": "FC Koln",
    "1 fc koln": "FC Koln",
    "1 fc union berlin": "Union Berlin",
    "sc freiburg": "Freiburg",
    "sc paderborn 07": "Paderborn",
    "sv elversberg": "Elversberg",
    "tsg hoffenheim": "Hoffenheim",
    "vfb stuttgart": "Stuttgart",
    "bayer leverkusen": "Leverkusen",
    "1 fsv mainz 05": "Mainz",
    "fsv mainz 05": "Mainz",
    # France
    "aj auxerre": "Auxerre",
    "as monaco": "Monaco",
    "le havre ac": "Le Havre",
    "paris saint-germain": "Paris SG",
    "paris saint germain": "Paris SG",
    "stade rennais": "Rennes",
    "olympique lyonnais": "Lyon",
    "olympique marseille": "Marseille",
    "rc lens": "Lens",
    "rc strasbourg": "Strasbourg",
    "fc nantes": "Nantes",
    "ogc nice": "Nice",
    "stade brestois": "Brest",
    # Netherlands
    "ajax amsterdam": "Ajax",
    "fc twente": "Twente",
    "fc utrecht": "Utrecht",
    "fortuna sittard": "For Sittard",
    "pec zwolle": "Zwolle",
    "nec nijmegen": "Nijmegen",
    "ado den haag": "Den Haag",
    "sc cambuur": "Cambuur",
    "sc heerenveen": "Heerenveen",
}


def _strip_accents(text: str) -> str:
    nfkd = unicodedata.normalize("NFKD", text or "")
    return "".join(c for c in nfkd if not unicodedata.combining(c))


def _clean_key(name: str) -> str:
    s = _strip_accents(name).lower().strip()
    s = re.sub(r"[^a-z0-9\s&-]", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def map_espn_team(espn_name: str, known_teams: Optional[List[str]] = None) -> str:
    """Map an ESPN team displayName to the matching football-data.co.uk team name."""
    raw = (espn_name or "").strip()
    if not raw:
        return raw
    if known_teams and raw in known_teams:
        return raw

    key = _clean_key(raw)
    if key in TEAM_ALIASES:
        mapped = TEAM_ALIASES[key]
        if not known_teams or mapped in known_teams:
            return mapped

    if known_teams:
        known_by_clean = {_clean_key(t): t for t in known_teams}
        if key in known_by_clean:
            return known_by_clean[key]

        # Strip common club prefixes/suffixes and check exact/substring match
        stripped = re.sub(
            r"\b(fc|afc|sc|cf|as|aj|rc|sv|tsg|vfb|pec|city|united|town|rovers|wanderers|athletic|albion)\b",
            "",
            key,
        )
        stripped = re.sub(r"\s+", " ", stripped).strip()
        if stripped in known_by_clean:
            return known_by_clean[stripped]
        for kt_clean, kt in known_by_clean.items():
            if len(stripped) >= 4 and (stripped == kt_clean or kt_clean in key):
                return kt

    return raw


def american_to_decimal(odds_val: Any) -> Optional[float]:
    """Convert American moneyline string/number (e.g. '-125', '+290') to decimal odds."""
    if odds_val is None:
        return None
    s = str(odds_val).strip().upper()
    if not s:
        return None
    if s in ("EVEN", "EV"):
        return 2.0
    try:
        v = float(s)
    except ValueError:
        return None
    if v >= 100:
        return round(1.0 + v / 100.0, 2)
    if v <= -100:
        return round(1.0 + 100.0 / abs(v), 2)
    return None


def _fetch_scoreboard(league_code: str, slug: str, date_str: str) -> List[Dict[str, Any]]:
    url = f"https://site.api.espn.com/apis/site/v2/sports/soccer/{slug}/scoreboard?dates={date_str}"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            payload = json.loads(resp.read().decode("utf-8", errors="replace"))
    except Exception:
        return []
    events = payload.get("events") or []
    out = []
    for ev in events:
        ev["_league_code"] = league_code
        out.append(ev)
    return out


def fetch_espn_window(
    known_teams_by_league: Optional[Dict[str, List[str]]] = None,
    days_back: int = 2,
    days_ahead: int = 14,
) -> Dict[str, List[Dict[str, Any]]]:
    """
    Fetch live, upcoming, and recently completed matches across all 12 leagues from ESPN.
    Returns {'active': [pre/in matches], 'finished': [post matches]}.
    """
    today = dt.date.today()
    date_strs = [(today + dt.timedelta(days=offset)).strftime("%Y%m%d") for offset in range(-days_back, days_ahead + 1)]
    tasks: List[Tuple[str, str, str]] = [
        (code, slug, ds)
        for code, slug in ESPN_LEAGUE_SLUGS.items()
        for ds in date_strs
    ]

    raw_events: List[Dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=12) as pool:
        for res in pool.map(lambda args: _fetch_scoreboard(*args), tasks):
            raw_events.extend(res)

    seen_ids = set()
    active: List[Dict[str, Any]] = []
    finished: List[Dict[str, Any]] = []

    for ev in raw_events:
        ev_id = str(ev.get("id") or "")
        if not ev_id or ev_id in seen_ids:
            continue
        seen_ids.add(ev_id)

        code = ev["_league_code"]
        comps = ev.get("competitions") or []
        if not comps:
            continue
        comp = comps[0]
        competitors = comp.get("competitors") or []
        home_comp = next((c for c in competitors if c.get("homeAway") == "home"), None)
        away_comp = next((c for c in competitors if c.get("homeAway") == "away"), None)
        if not home_comp or not away_comp:
            continue

        known = (known_teams_by_league or {}).get(code)
        home = map_espn_team((home_comp.get("team") or {}).get("displayName", ""), known)
        away = map_espn_team((away_comp.get("team") or {}).get("displayName", ""), known)

        iso_date = (ev.get("date") or comp.get("date") or "").strip()
        try:
            dt_utc = dt.datetime.fromisoformat(iso_date.replace("Z", "+00:00"))
            dt_local = dt_utc.astimezone()
            m_date = dt_local.date()
            m_time = dt_local.strftime("%H:%M")
        except Exception:
            continue

        status_obj = ev.get("status") or comp.get("status") or {}
        st_type = status_obj.get("type") or {}
        state = (st_type.get("state") or "pre").lower()  # pre, in, post
        status_detail = st_type.get("shortDetail") or st_type.get("description") or ""
        display_clock = status_obj.get("displayClock") or ""

        try:
            h_score = int(home_comp.get("score")) if home_comp.get("score") not in (None, "") else None
            a_score = int(away_comp.get("score")) if away_comp.get("score") not in (None, "") else None
        except (TypeError, ValueError):
            h_score = a_score = None

        # Parse odds if ESPN provided DraftKings moneyline
        odds_h = odds_d = odds_a = None
        odds_list = comp.get("odds") or []
        first_odds = odds_list[0] if (odds_list and isinstance(odds_list[0], dict)) else None
        if first_odds:
            ml = first_odds.get("moneyline") or {}
            odds_h = american_to_decimal(((ml.get("home") or {}).get("close") or (ml.get("home") or {}).get("open") or {}).get("odds"))
            odds_d = american_to_decimal(((ml.get("draw") or {}).get("close") or (ml.get("draw") or {}).get("open") or {}).get("odds"))
            odds_a = american_to_decimal(((ml.get("away") or {}).get("close") or (ml.get("away") or {}).get("open") or {}).get("odds"))

        item = {
            "espn_id": ev_id,
            "league": code,
            "date": m_date.isoformat(),
            "time": m_time,
            "kickoff_iso": iso_date,
            "home": home,
            "away": away,
            "status": state,  # pre | in | post
            "status_detail": status_detail,
            "clock": display_clock,
            "home_score": h_score,
            "away_score": a_score,
            "home_logo": (home_comp.get("team") or {}).get("logo") or "",
            "away_logo": (away_comp.get("team") or {}).get("logo") or "",
            "odds_h": odds_h,
            "odds_d": odds_d,
            "odds_a": odds_a,
        }

        if state == "post" and h_score is not None and a_score is not None:
            finished.append(item)
        elif state in ("pre", "in"):
            active.append(item)

    active.sort(key=lambda x: (x["status"] != "in", x["date"], x["time"], x["league"], x["home"]))
    finished.sort(key=lambda x: (x["date"], x["time"]), reverse=True)
    return {"active": active, "finished": finished}


def _fetch_league_logos(code: str, slug: str, known: Optional[List[str]]) -> Tuple[str, Dict[str, str]]:
    url = f"https://site.api.espn.com/apis/site/v2/sports/soccer/{slug}/teams?limit=50"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    logos: Dict[str, str] = {}
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
        teams = (((data.get("sports") or [{}])[0]).get("leagues") or [{}])[0].get("teams") or []
        for entry in teams:
            t = entry.get("team") or {}
            raw_name = (t.get("displayName") or "").strip()
            href = ""
            logo_list = t.get("logos") or []
            if logo_list and isinstance(logo_list[0], dict):
                href = logo_list[0].get("href") or ""
            if raw_name and href:
                mapped = map_espn_team(raw_name, known)
                logos[mapped] = href
    except Exception:
        pass
    return code, logos


def load_team_logos() -> Dict[str, Dict[str, str]]:
    if not os.path.exists(TEAM_LOGOS_PATH):
        return {}
    try:
        with open(TEAM_LOGOS_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def fetch_team_logos(known_teams_by_league: Optional[Dict[str, List[str]]] = None) -> Dict[str, Dict[str, str]]:
    """Fetch official club logo URLs across all 12 leagues and persist to data/team_logos.json."""
    existing = load_team_logos()
    with ThreadPoolExecutor(max_workers=12) as pool:
        results = pool.map(
            lambda item: _fetch_league_logos(item[0], item[1], (known_teams_by_league or {}).get(item[0])),
            ESPN_LEAGUE_SLUGS.items(),
        )
        for code, logos in results:
            if logos:
                merged = dict(existing.get(code, {}))
                merged.update(logos)
                existing[code] = merged
    if existing:
        os.makedirs(DATA_DIR, exist_ok=True)
        with open(TEAM_LOGOS_PATH, "w", encoding="utf-8") as f:
            json.dump(existing, f, indent=2)
    return existing


def load_live_results() -> List[Dict[str, Any]]:
    if not os.path.exists(LIVE_RESULTS_PATH):
        return []
    try:
        with open(LIVE_RESULTS_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, list) else []
    except Exception:
        return []


def ingest_finished_matches(finished: List[Dict[str, Any]]) -> int:
    """Persist newly finished matches into data/live_results.json for model history reuse."""
    if not finished:
        return 0
    existing = load_live_results()
    by_key: Dict[Tuple[str, str, str, str], Dict[str, Any]] = {}
    for rec in existing:
        k = (rec.get("league", ""), rec.get("date", ""), rec.get("home", ""), rec.get("away", ""))
        by_key[k] = rec

    added = 0
    for item in finished:
        if item.get("status") != "post":
            continue
        if item.get("home_score") is None or item.get("away_score") is None:
            continue
        k = (item["league"], item["date"], item["home"], item["away"])
        if k not in by_key:
            added += 1
        by_key[k] = {
            "espn_id": item.get("espn_id"),
            "league": item["league"],
            "date": item["date"],
            "time": item.get("time", ""),
            "home": item["home"],
            "away": item["away"],
            "fthg": int(item["home_score"]),
            "ftag": int(item["away_score"]),
            "odds_h": item.get("odds_h"),
            "odds_d": item.get("odds_d"),
            "odds_a": item.get("odds_a"),
        }

        if added > 0 or not os.path.exists(LIVE_RESULTS_PATH):
            os.makedirs(DATA_DIR, exist_ok=True)
            merged = sorted(by_key.values(), key=lambda r: (r["date"], r["time"], r["league"]))
            with open(LIVE_RESULTS_PATH, "w", encoding="utf-8") as f:
                json.dump(merged, f, indent=2)
    return added


def parse_espn_summary(data: Dict[str, Any]) -> Dict[str, Any]:
    """Extract confirmed starting lineups, formations, and injury notes from ESPN summary JSON."""
    rosters_out: Dict[str, Any] = {"home": None, "away": None}
    for team_roster in data.get("rosters") or []:
        side = (team_roster.get("homeAway") or "").lower()
        if side not in ("home", "away"):
            continue
        starters = []
        subs = []
        for entry in team_roster.get("roster") or []:
            athlete = entry.get("athlete") or {}
            name = (athlete.get("shortName") or athlete.get("displayName") or "").strip()
            if not name:
                continue
            pos = ((entry.get("position") or {}).get("abbreviation") or "").strip()
            player_info = {
                "name": name,
                "jersey": str(entry.get("jersey") or ""),
                "pos": pos,
            }
            if entry.get("starter"):
                starters.append(player_info)
            else:
                subs.append(player_info)
        rosters_out[side] = {
            "formation": (team_roster.get("formation") or "").strip(),
            "starters": starters[:11],
            "subs_count": len(subs),
        }

    injuries_out: List[Dict[str, str]] = []
    for grp in data.get("injuries") or []:
        team_name = ((grp.get("team") or {}).get("displayName") or "").strip()
        for inj in grp.get("injuries") or []:
            athlete = inj.get("athlete") or {}
            pname = (athlete.get("shortName") or athlete.get("displayName") or "").strip()
            status = (inj.get("status") or "").strip()
            desc = (inj.get("shortComment") or inj.get("longComment") or "").strip()
            if pname:
                injuries_out.append({
                    "team": team_name,
                    "player": pname,
                    "status": status or "Out / Doubtful",
                    "detail": desc,
                })

    home_ok = bool(rosters_out["home"] and len(rosters_out["home"]["starters"]) >= 7)
    away_ok = bool(rosters_out["away"] and len(rosters_out["away"]["starters"]) >= 7)
    return {
        "lineups_confirmed": home_ok and away_ok,
        "rosters": rosters_out,
        "injuries": injuries_out[:12],
    }


def fetch_event_summary(league_code: str, espn_id: str) -> Dict[str, Any]:
    """Fetch lineups and injury report for a single ESPN fixture ID."""
    slug = ESPN_LEAGUE_SLUGS.get(league_code)
    if not slug or not espn_id:
        return {"lineups_confirmed": False, "rosters": {"home": None, "away": None}, "injuries": []}
    url = f"https://site.api.espn.com/apis/site/v2/sports/soccer/{slug}/summary?event={espn_id}"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = json.loads(resp.read().decode("utf-8", errors="replace"))
        return parse_espn_summary(raw)
    except Exception:
        return {"lineups_confirmed": False, "rosters": {"home": None, "away": None}, "injuries": []}
