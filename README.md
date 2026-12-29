# PitchIQ — Football Match Predictor & Value Analytics

A self-contained football analytics web dashboard powered by a **20-year Elo + time-weighted, opponent-adjusted Dixon-Coles Poisson** model across 12 European leagues (21 seasons: `2006/07`–`2026/27`).

## Quick Start

1. Install Python dependencies (Python 3.10+):
   ```bash
   python -m pip install -r requirements.txt
   ```
2. *(Optional)* Refresh the latest match CSVs and upcoming fixtures:
   ```bash
   python download_data.py
   ```
   *(The `data/` folder already includes the cached 20+ year historical CSVs and `fixtures.csv`. Pass `--all` to re-download completed past seasons.)*
3. Start the web server:
   ```bash
   python -m uvicorn server:app --host 127.0.0.1 --port 8000
   ```
4. Open `http://127.0.0.1:8000` in your browser.

## What's Inside

- `server.py` — FastAPI backend serving predictions, SportyBet ticket/value recommendations, standings, walk-forward backtest, saved slips, and live data refresh.
- `engine.py` — Pure-Python iterative opponent-adjusted Dixon-Coles Poisson & 20-year inter-season regressed Elo engine, Betfair Exchange (`BFE`) devigged sharp market benchmark, SportyBet recommender, and multi-decade chronological walk-forward backtester (cached to `data/backtest_cache.json`).
- `download_data.py` — Downloads 21 seasons (`0607`–`2627`) of historical match CSVs and upcoming fixtures from `football-data.co.uk`.
- `static/` — Frontend dashboard (`index.html`, `styles.css`, `app.js`).
- `data/` — Cached historical league CSVs (`0607`–`2627`), `fixtures.csv`, and `backtest_cache.json`.

## Note

Football predictions are probabilistic estimates for research and odds comparison — no model guarantees winning bets. Live SportyBet odds are not auto-scraped; compare model and Betfair Exchange sharp fair odds against SportyBet in the **Top Picks** or match detail views before placing any bet.
