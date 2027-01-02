"""Unit and API tests for PitchIQ prediction engine and FastAPI server."""
import datetime as dt
import unittest

from fastapi.testclient import TestClient

from ai_analyst import build_rule_based_insight, match_fixture_news
from engine import (
    LeagueModel,
    MatchRecord,
    compute_markets,
    devig_odds,
    evaluate_odds,
    grade_pick,
    run_backtest,
)
from espn_sync import american_to_decimal, map_espn_team, parse_espn_summary
from server import app


def _make_match(
    season: str,
    date: dt.date,
    home: str,
    away: str,
    fthg: int,
    ftag: int,
    avg_h: float = 2.0,
    avg_d: float = 3.4,
    avg_a: float = 3.8,
) -> MatchRecord:
    ftr = "H" if fthg > ftag else ("D" if fthg == ftag else "A")
    return MatchRecord(
        league="E0",
        season=season,
        date=date,
        time="15:00",
        home=home,
        away=away,
        fthg=fthg,
        ftag=ftag,
        ftr=ftr,
        avg_h=avg_h,
        avg_d=avg_d,
        avg_a=avg_a,
    )


class EngineMathTests(unittest.TestCase):
    def test_devig_odds_normalizes_to_one(self):
        probs = devig_odds([2.0, 3.5, 4.0])
        self.assertIsNotNone(probs)
        self.assertAlmostEqual(sum(probs), 1.0, places=6)
        self.assertGreater(probs[0], probs[1])
        self.assertGreater(probs[1], probs[2])

    def test_devig_odds_rejects_invalid(self):
        self.assertIsNone(devig_odds([2.0, None, 3.5]))
        self.assertIsNone(devig_odds([1.0, 2.5]))

    def test_evaluate_odds_with_sharp_alignment(self):
        res_strong = evaluate_odds(prob=0.58, odds=2.05, sharp_prob=0.55)
        self.assertIsNotNone(res_strong)
        self.assertTrue(res_strong["is_value"])
        self.assertTrue(res_strong["sharp_aligned"])
        self.assertEqual(res_strong["verdict"], "STRONG VALUE")

        res_skip = evaluate_odds(prob=0.40, odds=2.00, sharp_prob=0.42)
        self.assertIsNotNone(res_skip)
        self.assertFalse(res_skip["is_value"])
        self.assertEqual(res_skip["verdict"], "SKIP (-EV)")

    def test_opponent_adjusted_poisson_and_elo_regression(self):
        # Build synthetic 2-season league: Elite beats Mid & Weak; Weak loses to all
        matches = []
        base = dt.date(2024, 8, 10)
        teams = ["Elite", "MidA", "MidB", "Weak"]
        idx = 0
        for s_idx, season in enumerate(("2425", "2526")):
            for round_num in range(6):
                for i, h in enumerate(teams):
                    for j, a in enumerate(teams):
                        if i == j:
                            continue
                        d = base + dt.timedelta(days=s_idx * 365 + round_num * 7 + (idx % 3))
                        idx += 1
                        if h == "Elite" and a == "Weak":
                            hg, ag = 4, 0
                        elif h == "Weak" and a == "Elite":
                            hg, ag = 0, 3
                        elif h == "Elite":
                            hg, ag = 2, 0
                        elif a == "Elite":
                            hg, ag = 0, 2
                        elif h == "Weak":
                            hg, ag = 0, 2
                        elif a == "Weak":
                            hg, ag = 2, 0
                        else:
                            hg, ag = 1, 1
                        matches.append(_make_match(season, d, h, a, hg, ag))

        model = LeagueModel(league="E0", matches=matches, ref_date=dt.date(2026, 6, 1))
        model.fit()
        self.assertGreater(model.elo["Elite"], model.elo["MidA"])
        self.assertGreater(model.elo["MidA"], model.elo["Weak"])
        self.assertGreater(model.attack_all["Elite"], model.attack_all["Weak"])
        self.assertLess(model.defense_all["Elite"], model.defense_all["Weak"])

        lam_h, lam_a = model.expected_goals("Elite", "Weak")
        self.assertGreater(lam_h, lam_a * 2.0)
        mk = compute_markets(lam_h, lam_a, rho=model.rho)
        self.assertAlmostEqual(
            mk["1x2"]["H"]["prob"] + mk["1x2"]["D"]["prob"] + mk["1x2"]["A"]["prob"],
            1.0,
            places=2,
        )

    def test_walk_forward_backtest_synthetic(self):
        matches = []
        base = dt.date(2023, 8, 1)
        teams = ["A", "B", "C", "D", "E", "F"]
        day = 0
        for season in ("2324", "2425", "2526"):
            for _ in range(4):
                for h in teams:
                    for a in teams:
                        if h == a:
                            continue
                        d = base + dt.timedelta(days=day)
                        day += 2
                        hg = 2 if h in ("A", "B") else 1
                        ag = 0 if a in ("E", "F") else 1
                        matches.append(_make_match(season, d, h, a, hg, ag))

        bt = run_backtest({"E0": matches}, use_cache=False)
        self.assertGreater(bt["matches_tested"], 50)
        self.assertGreater(bt["acc_dc"], bt["acc_1x2"])
        self.assertGreater(len(bt["by_year"]), 0)

    def test_espn_mapping_odds_and_pick_grading(self):
        self.assertEqual(map_espn_team("Brighton & Hove Albion", ["Brighton", "Arsenal"]), "Brighton")
        self.assertEqual(map_espn_team("Manchester United", ["Man United", "Man City"]), "Man United")
        self.assertEqual(map_espn_team("Internazionale", ["Inter", "Milan"]), "Inter")
        self.assertEqual(american_to_decimal("-125"), 1.8)
        self.assertEqual(american_to_decimal("+290"), 3.9)
        self.assertTrue(grade_pick("1X", 1, 1))
        self.assertFalse(grade_pick("1X", 0, 2))
        self.assertTrue(grade_pick("O1.5", 2, 0))
        self.assertIsNone(grade_pick("DNB_H", 1, 1))
        self.assertTrue(grade_pick("GG", 1, 2))
        self.assertTrue(grade_pick("NG", 2, 0))
        self.assertTrue(grade_pick("H-1.5", 3, 1))
        self.assertFalse(grade_pick("H-1.5", 2, 1))
        self.assertTrue(grade_pick("A+1.5", 2, 1))

        mk = compute_markets(2.1, 0.7)
        self.assertIn("handicap", mk)
        self.assertAlmostEqual(mk["handicap"]["H-1.5"]["prob"] + mk["handicap"]["A+1.5"]["prob"], 1.0, places=2)

    def test_news_matching_and_rule_based_insight(self):
        pool = {
            "E0": [
                {"headline": "Manchester United striker ruled out with hamstring injury", "description": "Doubtful for Brighton clash", "url": "https://example.com/1", "source": "ESPN"},
                {"headline": "Tennis tournament preview", "description": "Grand slam news", "url": "https://example.com/2", "source": "ESPN"},
            ],
            "_GLOBAL": [],
        }
        matched = match_fixture_news("E0", "Brighton", "Man United", pool)
        self.assertEqual(len(matched), 1)
        pred = {
            "home": "Brighton",
            "away": "Man United",
            "markets": {"xg_home": 1.6, "xg_away": 1.2, "xg_total": 2.8},
            "best_pick": {"code": "1X", "label": "Brighton or Draw (1X)", "prob_pct": 74.0},
            "form": {"home_all": {"ppg": 2.2, "gf_avg": 1.8}, "away_all": {"ppg": 1.4, "gf_avg": 1.1}},
        }
        ins = build_rule_based_insight(pred, matched)
        self.assertEqual(ins["risk_level"], "Medium")
        self.assertIn("News check:", ins["news_alert"])
        self.assertEqual(len(ins["news_headlines"]), 1)

    def test_parse_espn_summary_lineups_and_injuries(self):
        fake_summary = {
            "rosters": [
                {
                    "homeAway": "home",
                    "formation": "4-2-3-1",
                    "roster": [
                        {"starter": True, "jersey": str(i), "athlete": {"shortName": f"H Player {i}"}, "position": {"abbreviation": "M"}}
                        for i in range(1, 12)
                    ],
                },
                {
                    "homeAway": "away",
                    "formation": "4-3-3",
                    "roster": [
                        {"starter": True, "jersey": str(i), "athlete": {"shortName": f"A Player {i}"}, "position": {"abbreviation": "F"}}
                        for i in range(1, 12)
                    ],
                },
            ],
            "injuries": [
                {"team": {"displayName": "Home FC"}, "injuries": [{"athlete": {"shortName": "J. Doe"}, "status": "Out"}]}
            ],
        }
        parsed = parse_espn_summary(fake_summary)
        self.assertTrue(parsed["lineups_confirmed"])
        self.assertEqual(parsed["rosters"]["home"]["formation"], "4-2-3-1")
        self.assertEqual(len(parsed["rosters"]["away"]["starters"]), 11)
        self.assertEqual(len(parsed["injuries"]), 1)


class ServerIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client_cm = TestClient(app)
        cls.client = cls.client_cm.__enter__()

    @classmethod
    def tearDownClass(cls):
        cls.client_cm.__exit__(None, None, None)

    def test_bootstrap_and_sportybet_endpoints(self):
        r = self.client.get("/api/bootstrap")
        self.assertEqual(r.status_code, 200)
        data = r.json()
        self.assertIn("overview", data)
        self.assertGreater(data["overview"]["total_matches"], 0)
        self.assertGreaterEqual(data["overview"]["seasons_loaded"], 3)
        self.assertIn("sportybet", data)
        self.assertIn("suggested_tickets", data["sportybet"])
        self.assertIn("rolling_accuracy", data)
        self.assertIn("last_30d", data["rolling_accuracy"])
        self.assertIn("by_market", data["rolling_accuracy"])

        r_sb = self.client.get("/api/sportybet")
        self.assertEqual(r_sb.status_code, 200)
        sb = r_sb.json()
        self.assertIn("by_market", sb)
        for mkt in ("1X2", "Double Chance", "Over/Under", "GG / NG", "Handicap"):
            self.assertIn(mkt, sb["by_market"])
        # Verify day_tier priority sorting (Live >= Today >= Tomorrow >= Future)
        legs = sb.get("safe_legs", [])
        tiers = [item.get("day_tier", 0) for item in legs]
        self.assertEqual(tiers, sorted(tiers, reverse=True))
        for t in sb.get("suggested_tickets", []):
            self.assertIn("generated_for_date", t)
            self.assertIn("scope", t)
        self.assertEqual(self.client.get("/terms.html").status_code, 200)
        self.assertEqual(self.client.get("/privacy.html").status_code, 200)

    def test_evaluate_and_slip_lifecycle(self):
        r = self.client.post("/api/evaluate", json={"prob": 0.60, "odds": 1.95, "sharp_prob": 0.58})
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertTrue(body["is_value"])
        self.assertEqual(body["verdict"], "STRONG VALUE")

    def test_presence_heartbeat_and_leave(self):
        c1 = "test_client_11111111"
        c2 = "test_client_22222222"
        r1 = self.client.post("/api/presence/heartbeat", json={"client_id": c1, "tab": "upcoming"})
        self.assertEqual(r1.status_code, 200)
        self.assertGreaterEqual(r1.json()["online"], 1)

        r2 = self.client.post("/api/presence/heartbeat", json={"client_id": c2, "tab": "picks"})
        self.assertEqual(r2.status_code, 200)
        self.assertGreaterEqual(r2.json()["online"], 2)

        r_bad = self.client.post("/api/presence/heartbeat", json={"client_id": "bad"})
        self.assertEqual(r_bad.status_code, 400)

        r_leave = self.client.post("/api/presence/leave", json={"client_id": c2})
        self.assertEqual(r_leave.status_code, 200)
        self.assertLess(r_leave.json()["online"], r2.json()["online"])
        self.client.post("/api/presence/leave", json={"client_id": c1})

    def test_export_static_bundle(self):
        import json
        import os
        import tempfile
        from export_static import export_bundle

        with tempfile.TemporaryDirectory() as tmpdir:
            summary = export_bundle(out_dir=tmpdir)
            self.assertGreater(summary["bootstrap_bytes"], 1000)
            self.assertGreater(summary["ratings_bytes"], 1000)
            self.assertTrue(os.path.exists(os.path.join(tmpdir, "index.html")))
            self.assertTrue(os.path.exists(os.path.join(tmpdir, "terms.html")))
            self.assertTrue(os.path.exists(os.path.join(tmpdir, "privacy.html")))
            self.assertTrue(os.path.exists(os.path.join(tmpdir, ".nojekyll")))
            self.assertTrue(os.path.exists(os.path.join(tmpdir, "static", "app.js")))
            with open(os.path.join(tmpdir, "api_data", "bootstrap.json"), "r", encoding="utf-8") as f:
                boot = json.load(f)
            self.assertIn("sportybet", boot)
            self.assertIn("backtest", boot)
            with open(os.path.join(tmpdir, "api_data", "ratings.json"), "r", encoding="utf-8") as f:
                ratings = json.load(f)
            self.assertIn("E0", ratings["leagues"])


if __name__ == "__main__":
    unittest.main()
