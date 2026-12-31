"""Download historical CSV data and upcoming fixtures from football-data.co.uk."""
import json
import os
import sys
import urllib.request

import espn_sync

DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
os.makedirs(DATA_DIR, exist_ok=True)
ESPN_ACTIVE_PATH = os.path.join(DATA_DIR, "espn_active.json")

LEAGUES = {
    "E0": "Premier League",
    "E1": "Championship",
    "E2": "League One",
    "E3": "League Two",
    "EC": "National League",
    "SC0": "Scottish Premiership",
    "P1": "Primeira Liga",
    "SP1": "La Liga",
    "I1": "Serie A",
    "D1": "Bundesliga",
    "F1": "Ligue 1",
    "N1": "Eredivisie",
}


def build_seasons(start_year: int = 2006, end_year: int = 2026) -> list[str]:
    """Build football-data.co.uk 4-digit season codes (e.g. '0607' .. '2627')."""
    return [f"{yr % 100:02d}{(yr + 1) % 100:02d}" for yr in range(start_year, end_year + 1)]


# 21 seasons (2006/07 through 2026/27 — 20+ years of historical match data)
SEASONS = build_seasons(2006, 2026)
CURRENT_SEASON = SEASONS[-1]

HEADERS = {"User-Agent": "Mozilla/5.0"}


def fetch(url: str, dest: str) -> bool:
    req = urllib.request.Request(url, headers=HEADERS)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            content = resp.read()
        if len(content) < 200:
            return False
        with open(dest, "wb") as f:
            f.write(content)
        return True
    except Exception as e:
        print(f"  FAILED {url}: {e}")
        return False


def main():
    force_all = "--all" in sys.argv
    print("Downloading upcoming fixtures...")
    fx_path = os.path.join(DATA_DIR, "fixtures.csv")
    if fetch("https://www.football-data.co.uk/fixtures.csv", fx_path):
        print(f"  OK fixtures.csv ({os.path.getsize(fx_path)} bytes)")

    ok_count = 0
    skipped_cached = 0
    for code, name in LEAGUES.items():
        for season in SEASONS:
            dest = os.path.join(DATA_DIR, f"{code}_{season}.csv")
            # Past completed seasons don't change once cached unless --all is passed
            if not force_all and season != CURRENT_SEASON and os.path.exists(dest) and os.path.getsize(dest) > 200:
                skipped_cached += 1
                continue
            url = f"https://www.football-data.co.uk/mmz4281/{season}/{code}.csv"
            if fetch(url, dest):
                ok_count += 1
                print(f"  OK {code}_{season}.csv ({name}) - {os.path.getsize(dest)} bytes")
            else:
                print(f"  SKIP {code}_{season}.csv ({name})")

    print(
        f"Done. Downloaded {ok_count} CSVs "
        f"(kept {skipped_cached} cached historical CSVs across {len(SEASONS)} seasons)."
    )

    print("Syncing live & upcoming schedule from ESPN...")
    known_teams = {}
    import csv
    for code in LEAGUES:
        p = os.path.join(DATA_DIR, f"{code}_{CURRENT_SEASON}.csv")
        if os.path.exists(p):
            try:
                with open(p, encoding="utf-8-sig", errors="replace", newline="") as f:
                    known_teams[code] = sorted({r.get("HomeTeam", "").strip() for r in csv.DictReader(f) if r.get("HomeTeam")})
            except Exception:
                pass
    espn_data = espn_sync.fetch_espn_window(known_teams_by_league=known_teams)
    with open(ESPN_ACTIVE_PATH, "w", encoding="utf-8") as f:
        json.dump(espn_data["active"], f, indent=2)
    added = espn_sync.ingest_finished_matches(espn_data["finished"])
    logos = espn_sync.fetch_team_logos(known_teams_by_league=known_teams)
    total_logos = sum(len(v) for v in logos.values())
    print(
        f"  OK ESPN active: {len(espn_data['active'])} matches, "
        f"finished synced: {len(espn_data['finished'])} ({added} new added to history), "
        f"team logos: {total_logos}."
    )


if __name__ == "__main__":
    main()
