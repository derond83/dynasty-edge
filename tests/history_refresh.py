"""Regression test for complete-game ingestion, previous season and incremental refresh."""
import contextlib
import io
import pathlib
import sys
import tempfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import refresh_data as refresh

def wrap(game_id, day, week, state="complete"):
    return {"game_id": str(game_id), "date": day, "week": week, "status": state,
            "home": {"team": "A"}, "away": {"team": "B"}}

# 31 prior-season completed games (fictional, compact fixture); 2 completed
# this week, plus an in-progress game that must never be used as history.
from datetime import date, timedelta
prev = [wrap(i, str(date(2025,10,20)+timedelta(days=i)), 1) for i in range(1,32)]
current = [wrap(101,"2026-10-20",1),wrap(102,"2026-10-23",1),wrap(103,"2026-10-24",1,"in_progress")]
calls = []
corrected = False
broken = False

def fake_get(url, as_json=True):
    calls.append(url)
    if url.endswith("/state/nba"):
        return {"season":"2026","week":1,"season_type":"regular"}
    if "/schedule/nba/regular/" in url:
        return prev if url.endswith("/2025") else current
    if "/stats/nba/" in url:
        year = int(url.split("/stats/nba/")[1].split("/")[0])
        games = prev if year == 2025 else current
        out = []
        for g in games:
            for i in range(200):
                team = "A" if i%2==0 else "B"
                # Test an incomplete current response on the second later call.
                if broken and g["game_id"]=="102" and team=="B":
                    continue
                out.append({"player_id":str(i),"game_id":g["game_id"],"date":g["date"],
                            "team":team,"opponent":"B" if team=="A" else "A",
                            "stats":{"gp":1,"pts":99 if corrected and g["game_id"]=="102" else 20}})
            out.append({"player_id":"dnp","game_id":g["game_id"],"date":g["date"],"team":"A","stats":{"gp":0}})
        return out+out[:1] # duplicate provider row
    raise AssertionError(url)

with tempfile.TemporaryDirectory() as tmp:
    refresh.DATA = pathlib.Path(tmp)
    refresh.HERE = pathlib.Path(tmp)
    refresh.get = fake_get
    refresh.warnings.clear()
    with contextlib.redirect_stdout(io.StringIO()):
        refresh.refresh_nba_games()
    path=refresh.DATA/"nba/games.js"
    g=refresh.read_js("nba/games.js")
    assert g["historyVersion"]==2 and g["maxGames"]==100
    assert len(g["players"]["0"])==33 and "dnp" not in g["players"]
    assert g["players"]["0"][0][0]=="2026-10-23"
    assert len({row[0] for row in g["players"]["0"]})==33
    assert not refresh.warnings
    corrected = True
    calls.clear()
    with contextlib.redirect_stdout(io.StringIO()):
        refresh.refresh_nba_games()
    updated=refresh.read_js("nba/games.js")
    assert len(updated["players"]["0"])==33 and updated["players"]["0"][0][3]==99
    assert not any("/2025" in u for u in calls), calls
    previous=path.read_bytes()
    broken=True
    with contextlib.redirect_stderr(io.StringIO()):
        refresh.refresh_nba_games()
    assert refresh.warnings and path.read_bytes()==previous
print("NBA history refresh: prior season, completed-only games, correction, and fallback passed")
