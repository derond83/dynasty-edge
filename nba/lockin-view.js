// NBA Lock-In: a score grid on Lineup and immediate decisions on Today.
(function () {
  "use strict";
  const DH = window.DH;
  const { esc } = DH.fmt;
  const API = "https://api.sleeper.com";
  const cache = new Map(); // "<season>:<week>" -> { at, schedule, stats } (or a pending promise)
  const plans = new Map(); // cache only identical, fully specified model inputs
  const redrawPending = new WeakSet();
  let current = null;      // the ctx on screen, for the lock buttons

  const etDate = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const dayName = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString([], { weekday: "short", timeZone: "UTC" });
  const f1 = (v) => (v == null ? "–" : v.toFixed(1));
  const gameDay = (g, today) => g.date === today ? "today" : dayName(g.date);
  const tip = (g, today) => `${gameDay(g, today)} ${g.home ? "vs" : "at"} ${esc(g.opp)}`;
  // Own-score odds, not the chance of winning the matchup or beating the
  // lineup target. Do not imply certainty from a historical sample.
  const beatOdds = d => {
    if (!d.left) return "No games left";
    const games = `${d.left} game${d.left === 1 ? "" : "s"} left`;
    if (!Number.isFinite(d.pBeat) || d.nHist < window.LockIn.DEFAULTS.minHist)
      return `Limited history · ${games}`;
    const rounded = Math.round(d.pBeat * 100);
    const pct = rounded <= 0 ? "&lt;1%" : rounded >= 100 ? "&gt;99%" : `${rounded}%`;
    return `Est. ${pct} to beat ${f1(d.x)} · ${games}`;
  };

  const timeET = at => Number.isFinite(at) ? new Date(at).toLocaleTimeString("en-US", { timeZone:"America/New_York", hour:"numeric", minute:"2-digit" }) + " ET" : "";
  const STALE = 5 * 60 * 1000; // reload live data older than this when the page is shown again

  /**
   * This week's schedule, box scores and per-game projections, live from Sleeper. Kept for the page view;
   * older than STALE, the page keeps showing what it has and reloads in the background.
   */
  function weekData(season, week, rerender, force) {
    const key = `${season}:${week}`;
    const have = cache.get(key), pending = cache.get(`${key}:pending`);
    const fresh = have && Date.now() - have.at < STALE;
    if (!pending && (!have || force || !fresh)) {
      const get = (u) => fetch(u).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
      const p = Promise.all([
        get(`${API}/schedule/nba/regular/${season}`).then((s) => s.filter((g) => g.week === week)).catch(() => null),
        get(`${API}/stats/nba/${season}/${week}?season_type=regular`).catch(() => null),
        get(`${API}/projections/nba/${season}/${week}?season_type=regular`).catch(() => null),
        DH.loadScript("data/nba/games.js").catch(() => null),
      ]).then(async ([schedule, stats, projRows]) => {
        const dates = [...new Set((schedule || []).filter(g => g.date >= etDate() && g.status !== "canceled" && g.status !== "postponed").map(g=>g.date))];
        const tipRows = await Promise.all(dates.map(date => {
          const u = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=" + date.replaceAll("-","");
          // Schedule lookup is optional; never invent missing tipoff times.
          return fetch(u, typeof AbortSignal !== "undefined" && AbortSignal.timeout ? { signal:AbortSignal.timeout(5000) } : {})
            .then(r => r.ok ? r.json() : null).then(j=>j?.events || []).catch(()=>[]);
        }));
        const tips = window.LockIn.matchTipoffs(schedule, tipRows.flat());
        // The most recent positively matched time is a start cutoff, even
        // through multiple ESPN-only failures. Keep it separate from fresh
        // timings: stale times must never schedule a precise future swap or
        // certify game completion. A positively matched later reschedule
        // can reopen an expired window if the scoreboard says pre-game.
        const now = Date.now();
        const knownTips = { ...have?.tips, ...have?.knownTips };
        for (const [gid, tip] of Object.entries(tips)) {
          const old = knownTips[gid];
          const closed = old && (old.at <= now || old.state !== "pre");
          const corrected = tip.state === "pre" && tip.at > now && tip.at > old?.at;
          if (!closed || corrected || tip.state !== "pre" || tip.at <= now) knownTips[gid] = tip;
        }
        // Per-game projections by player, in the same shape as data/nba/proj.js.
        let projections = null;
        if (projRows && projRows.length) {
          projections = {};
          for (const r of projRows) {
            const st = r.stats || {};
            if (!st.gp) continue;
            (projections[r.player_id] = projections[r.player_id] || []).push({ d: r.date, opp: r.opponent, gid: r.game_id, s: st });
          }
        }
        cache.set(key, { at: now, verified: Array.isArray(schedule) && schedule.length > 0 && Array.isArray(stats), schedule: schedule || have?.schedule, stats: stats || have?.stats,
          scheduleAt: Array.isArray(schedule) ? now : have?.scheduleAt,
          statsAt: Array.isArray(stats) ? now : have?.statsAt,
          projections: projections || have?.projections, tips, knownTips });
        cache.delete(`${key}:pending`);
        redrawVisible(rerender);
      }).catch(() => cache.delete(`${key}:pending`));
      cache.set(`${key}:pending`, p);
    }
    return have || null;
  }

  // Coming back to the tab: reload anything stale (the rerender asks for it).
  let onScreen = null;
  const shown = () => onScreen && ["today", "matchup"].includes(onScreen.tab) && onScreen.el && document.body?.contains(onScreen.el);
  // A pending request can outlive a navigation from Today to Lineup (or back).
  // Let the visible page consume the result, not the detached page that fetched it.
  function redrawVisible(fallback) {
    if (shown()) onScreen.rerender();
    else if (!onScreen?.el) fallback(); // headless fixture or initial render
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && shown()) onScreen.rerender();
  });
  // Recheck live data while Today/Lineup remains foregrounded. A missed
  // checkpoint is recalculated from the current state, not replayed.
  if (typeof window.setInterval === "function") window.setInterval(() => {
    if (!shown() || document.visibilityState !== "visible") return;
    const p = window.PROJ_NBA, state = onScreen.data?.state;
    const season = Number(state?.season || p?.season), week = Number(state?.week || p?.week);
    const have = cache.get(`${season}:${week}`);
    const now = Date.now(), crossed = Object.values(have?.knownTips || have?.tips || {}).some(t=>t.at > (onScreen.tipRenderAt||now) && t.at <= now);
    if (have && (now-have.at >= STALE || crossed)) onScreen.rerender();
  }, 30000);
  // Keep a second open Today tab current without waiting for a fetch or leaving the page.
  if (typeof window.addEventListener === "function") window.addEventListener("storage", e => {
    if (shown() && e.key === `dh.L.${onScreen.id}.lockins`) onScreen.rerender();
  });

  /** Locks you’ve marked for this league and week. The public feed does not include an explicit lock flag. */
  const lockStore = (ctx, season, week) => {
    const saved = ctx.store.get("lockins", null);
    const mine = saved && saved.season === season && saved.week === week ? saved : { season, week, slots: {} };
    return {
      slots: mine.slots,
      set(i, v) { const s = { ...mine.slots }; if (v) s[i] = v; else delete s[i]; ctx.store.set("lockins", { season, week, slots: s }); },
    };
  };

  /**
   * sp: { chips(groups), groupsOf(id), fits(id, slot) }
   */
  DH.lockinHtml = function (ctx, sp) {
    if (!ctx.el || ctx.el.isConnected) { current = ctx; onScreen = ctx; ctx.tipRenderAt=Date.now(); }
    const proj = window.PROJ_NBA;
    if (!proj) {
      DH.loadScript("data/nba/proj.js").then(() => redrawVisible(ctx.rerender), () => {});
      return '<div class="loading" role="status">Loading matchup projections…</div>';
    }
    const data = ctx.data, league = data.league, players = data.players || {};
    const season = Number(data.state?.season || proj.season), week = Number(data.state?.week || proj.week);
    const wk = weekData(season, week, ctx.rerender);
    if (!wk) return '<div class="loading" role="status">Loading this week\'s games from Sleeper…</div>';

    // Matchup (starters by slot, and Sleeper's running score)
    const mkey = `lockin-m:${ctx.id}:${season}:${week}`;
    const mHave = cache.get(mkey);
    if (!mHave || (Date.now() - mHave.at > STALE && !cache.get(`${mkey}:pending`))) {
      if (!mHave) cache.set(mkey, { at: 0, list: (data.matchups && data.matchups.week === week ? data.matchups.teams : null) || [] });
      cache.set(`${mkey}:pending`, true);
      DH.sleeper.get(`/league/${ctx.id}/matchups/${week}`)
        .then((m) => { cache.set(mkey, { at: Date.now(), list: m || [] }); redrawVisible(ctx.rerender); })
        .catch(() => {}).finally(() => cache.delete(`${mkey}:pending`));
    }
    const matchups = (cache.get(mkey) || {}).list || [];
    const slots = (league.roster_positions || []).filter((s) => !["BN", "IR", "TAXI"].includes(s));
    const scoring = league.scoring_settings || {};
    const score = (stats) => window.LineupEngine.score(stats, scoring);
    const today = etDate();
    const pname = (id) => (players[id] && players[id].full_name) || `Player ${id}`;
    const injury = (id) => (players[id] && players[id].injury_status) || null;

    // ---- Per-player week: schedule + box scores + per-game projections; recent games for the odds.
    const G = window.NBA_GAMES;
    const histOf = (id) => (G && G.players[id] ? G.players[id].map((g) => ({ d: g[0], pts: score(Object.fromEntries(G.keys.map((k, i) => [k, g[3 + i]]))) })) : []);
    const statRows = {};
    for (const r of wk.stats || []) (statRows[r.player_id] = statRows[r.player_id] || []).push(r);
    const teamGames = {};
    for (const g of wk.schedule || []) {
      if (g.status === "postponed" || g.status === "canceled") continue;
      for (const [side, other, home] of [[g.home, g.away, true], [g.away, g.home, false]]) {
        const matched = wk.tips?.[String(g.game_id)], known = wk.knownTips?.[String(g.game_id)];
        (teamGames[side.team] = teamGames[side.team] || []).push({ date: g.date, gid: g.game_id, opp: other.team, home, status: g.status,
          tipAt:matched?.at ?? null, timingState:matched?.state ?? null,
          cutoffAt:known?.at ?? null, cutoffState:known?.state ?? null });
      }
    }
    for (const list of Object.values(teamGames)) list.sort((a, b) => a.date.localeCompare(b.date) || (a.tipAt ?? 0) - (b.tipAt ?? 0));
    // Live projections when Sleeper answered (they follow the week rollover); else the twice-daily copy.
    const projGames = (id) => (wk.projections ? wk.projections[id] || [] : (Number(proj.season) === season && Number(proj.week) === week ? proj.players[id]?.gm : null) || []);

    function weekOf(id) {
      const team = players[id] && players[id].team;
      const rows = statRows[id] || [];
      return (teamGames[team] || []).map((g) => {
        const row = rows.find((r) => r.game_id && g.gid ? String(r.game_id) === String(g.gid) : r.date === g.date);
        const st = row && row.stats;
        const played = st && (st.gp || st.sp);
        const pg = projGames(id).find((x) => x.gid && g.gid ? String(x.gid) === String(g.gid) : x.d === g.date);
        // Finished, under way (started, or box score already coming in), or still to come.
        // ESPN timing can only close a start window, never certify
        // a final score. Wait for Sleeper's complete game status.
        const now = Date.now();
        const tipPassed = (Number.isFinite(g.tipAt) && g.tipAt <= now) ||
          (Number.isFinite(g.cutoffAt) && g.cutoffAt <= now) ||
          (g.cutoffState && g.cutoffState !== "pre") || g.date < today;
        const state = g.status === "complete" ? "done" : g.status === "pre_game" && !played &&
          !tipPassed && (!g.timingState || g.timingState === "pre") ? "upcoming" : "live";
        return { ...g, state, awaitingUpdate: state === "live" && g.status === "pre_game" && !played && g.timingState !== "in", pts: state === "done" || (state === "live" && played) ? (played ? score(st) : 0) : null, dnp: state === "done" && !played, proj: pg ? score(pg.s) : null };
      });
    }
    const active = (r) => { const out = new Set([...(r.reserve || []), ...(r.taxi || [])].map(String)); return (r.players || []).map(String).filter((id) => !out.has(id)); };

    function side(roster, m, marked, extra = {}) {
      const starters = ((m && m.starters) || roster.starters || []).map((x) => (x && x !== "0" ? String(x) : null));
      const ps = {};
      for (const id of active(roster)) {
        const games = weekOf(id);
        const thisWeek = games.filter(g => g.state === "done" && !g.dnp && Number.isFinite(g.pts))
          .map(g => ({ d: g.date, pts: g.pts }));
        const older = histOf(id).filter(h => h.d <= today && !games.some(g => g.date === h.d));
        // The bundled history can include games for a player's earlier team.
        // Merge chronologically; live completed box scores take precedence.
        const hist = thisWeek.concat(older).sort((a,b) => b.d.localeCompare(a.d)).map(h => h.pts);
        const idx = starters.indexOf(id);
        if (idx >= 0) {
          const credited = window.LockIn.creditedGame(games, m?.starters_points?.[idx]);
          if (credited) credited.lineupEligible = true;
        }
        ps[id] = { hist, games, injury: injury(id), slot: idx >= 0 && idx < slots.length ? idx : null };
      }
      const { locks, inferred, uncertain } = window.LockIn.lockEvidence(starters.slice(0, slots.length),
        m?.starters_points || [], id => ps[id]?.games, marked);
      const planInputs = { slots, fits: sp.fits, players: ps, now:Object.values(ps).some(p=>p.games.some(g=>g.state==="live")) ? Math.floor(Date.now()/60000)*60000 : null, locks: extra.opponent ? inferred : locks, today, cushion: sp.cushion || 0, ...extra };
      // Repeated rendering and the user's own lock changes don't change the
      // opponent's plan. Reuse only identical inputs including eligibility,
      // fresh game data, settings and the recorded/inferred locks.
      const signature = JSON.stringify([planInputs, Object.keys(ps).map(id => slots.map(s => sp.fits(id, s))),
        starters, locks, inferred, uncertain]);
      const key = `${ctx.id}:${season}:${week}:${roster.roster_id}:${extra.opponent ? "opp" : "mine"}:${!!extra.rosterTargets}`;
      const previous = plans.get(key);
      if (previous?.signature === signature) return previous.result;
      const plan = window.LockIn.plan(planInputs);
      const result = { plan, ps, starters, locks, inferred, uncertain };
      if (plans.size >= 16 && !plans.has(key)) plans.delete(plans.keys().next().value);
      plans.set(key, { signature, result });
      return result;
    }

    const mineRoster = data.rosters.find((r) => String(r.roster_id) === String(ctx.rosterId));
    const myM = matchups.find((m) => String(m.roster_id) === String(ctx.rosterId));
    const oppM = myM && myM.matchup_id != null ? matchups.find((m) => m.matchup_id === myM.matchup_id && String(m.roster_id) !== String(ctx.rosterId)) : null;
    const oppRoster = oppM ? data.rosters.find((r) => r.roster_id === oppM.roster_id) : null;
    const oppName = oppRoster ? DH.teamName(data, oppRoster.roster_id) : null;
    const fresh = (at) => Number.isFinite(at) && at > 0 && Date.now() - at <= STALE;
    if (!mineRoster || !myM || myM.starters?.length !== slots.length || myM.starters_points?.length !== slots.length ||
      !fresh(cache.get(mkey)?.at) || !fresh(wk.scheduleAt) || !fresh(wk.statsAt) || !wk.schedule?.length) {
      return '<div class="nba-next" role="status"><h3>Lineup advice unavailable</h3><p>Dynasty Edge is waiting for current lineup and game data. Check your lineup in Sleeper before making any changes.</p>' +
        '<button type="button" class="more" data-lockin-refresh>Refresh Sleeper data</button></div>';
    }
    const store = lockStore(ctx, season, week);
    // A marked lock whose player has left the roster no longer applies.
    const marked = Object.fromEntries(Object.entries(store.slots).filter(([, l]) => mineRoster.players.map(String).includes(String(l.pid))));
    // Their week first: your targets aim to beat it (Settings > Lock strategy).
    const them = oppRoster ? side(oppRoster, oppM, {}, { cushion: 0, goal: "points", opponent: true }) : null;
    const me = side(mineRoster, myM, marked, { goal: sp.goal || "win", oppTotals: them ? them.plan.projected.totals : null,
      rosterTargets: !sp.compact });
    const P = me.plan, locks = me.locks;
    const unknownSlots = new Set(me.uncertain.map(u => u.slot));

    // ---- Pieces
    const who = (id) => `<span class="pname"><strong>${esc(pname(id))}</strong> ${sp.chips(sp.groupsOf(id))}${injury(id) ? ` <span class="tag inj">${esc(injury(id))}</span>` : ""}</span>`;
    const slotName = i => {
      const code = slots[i], n = slots.slice(0, i + 1).filter(x => x === code).length;
      return esc(DH.fmt.slot(code)) + (slots.filter(x => x === code).length > 1 ? ` ${n}` : "");
    };
    const T = P.today;
    const nLocked = Object.keys(locks).length;
    const posted = (m) => Number.isFinite(m?.points) ? f1(m.points) : "—";
    const scoreStrip = `<div class="nba-posted"><span>Week ${week} · Sleeper score</span>
      <strong>You ${posted(myM)}${oppName ? ` <span aria-hidden="true">:</span> ${posted(oppM)} ${esc(oppName)}` : ""}</strong>
      <span>${nLocked} of ${slots.length} locks recorded</span><button type="button" class="linklike small" data-lockin-refresh>Refresh scores</button></div>`;
    const curOpen = P.openIdx.map(i => me.starters[i]).filter(Boolean);
    const placedToday = new Set(Object.values(T.lineup));
    const lockNow = P.decisions.filter(d => d.rec === "lock");
    const holdNow = P.decisions.filter(d => d.rec === "hold");
    const ins = T.startNow.filter(x => !x.already);
    // Moving a starter is only relevant as part of a replacement. Never suggest a standalone bench move.
    const outs = curOpen.filter(id => T.lineup[me.starters.indexOf(id)] && !placedToday.has(id) &&
      !lockNow.some(d => d.pid === id));
    const live = id => me.ps[id]?.games.some(g => g.state === "live");
    const waitForLive = ins.some(x => live(me.starters[x.slot]) || live(x.pid)) ||
      outs.some(live) || lockNow.some(d => live(d.swapWith));
    const available = lockNow.filter(d => !waitForLive || d.moveFrom == null);
    const starts = waitForLive ? [] : ins;
    const lineupConditional = me.uncertain.length > 0 && (starts.length > 0 || available.some(d => d.moveFrom != null));
    const nextFor = d => P.info[d.pid]?.upcoming[0];
    const lockDeadline = d => nextFor(d) ? `Before his next tipoff (${tip(nextFor(d), today)}${nextFor(d).tipAt ? ", " + timeET(nextFor(d).tipAt) : ""})` : "No more games for him this week";
    // The model builds the lineup assuming the locks above are made. Don’t present starts as independent commands.
    const lockItems = available.map(d => {
      const move = d.moveFrom == null ? "" : `Move from ${slotName(d.moveFrom)} to the empty ${slotName(d.lockSlot)} slot, then lock. `;
      const why = d.why === "last" ? "Keeps this score from being replaced by a lineup change."
        : d.why === "slots" ? "Banking this score makes better use of your remaining slots."
        : d.why === "cushion" ? "Close enough to your target under your lock settings."
        : "The model prefers taking these points over waiting.";
      return `<li><strong>${unknownSlots.has(d.slot) || d.moveFrom != null && lineupConditional ? "If still open: " : ""}Lock ${esc(pname(d.pid))} for ${f1(d.x)}</strong>
        <span>Target ${f1(d.lockAt)} · ${beatOdds(d)}</span>
        <span>${move}${lockDeadline(d)}.${T.timed ? "" : " " + why}</span></li>`;
    });
    const moveItems = starts.map(x => {
      const from = me.ps[x.pid].slot, cur = me.starters[x.slot];
      const here = P.info[x.pid].todayGame;
      const change = outs.includes(cur) ? ` <strong>Bench ${esc(pname(cur))}.</strong>`
        : cur && placedToday.has(cur) ? ` ${esc(pname(cur))} moves to another slot in this plan.` : "";
      return `<li><strong>${from == null ? "Start" : "Move"} ${esc(pname(x.pid))} in ${slotName(x.slot)}</strong>
        <span>Before tipoff (${tip(here, today)}).${change}${injury(x.pid) ? ` Check injury status: ${esc(injury(x.pid))}.` : ""}</span></li>`;
    });
    const benchReason = d => d.benchAlternative ?
      `Keeping this slot open leaves room for ${esc(pname(d.benchAlternative.pid))}’s upcoming game (${tip(d.benchAlternative.game, today)}).` :
      d.benchPressure ? "Your remaining bench games make this slot worth keeping open." :
      d.why === "replace" || d.instead ? "Keep the slot available for another player." : "Wait for another chance at a better score.";
    const holdItems = holdNow.map(d => `<li><strong>Hold ${esc(pname(d.pid))}’s ${f1(d.x)} · target ${f1(d.lockAt)}</strong>
      <span>${beatOdds(d)}</span>
      <span>${benchReason(d)} ${!d.benchAlternative && nextFor(d) ? `Check again after his game ${tip(nextFor(d), today)}.` : ""}</span></li>`);
    const anyLive = Object.keys(me.ps).some(live);
    const alreadySet = T.startNow.filter(x => x.already).length;
    const nextDate = Object.values(P.info).flatMap(p => p.upcoming.map(g => g.date)).sort()[0];
    const state = nLocked === slots.length && slots.length ? "All slots are locked for the week."
      : waitForLive ? "Hold off on lineup moves while a player involved is in a live game."
      : anyLive ? "No lineup changes recommended now. Check back after your players’ games finish."
      : alreadySet ? "Keep your current starters. Check back after their games finish."
      : nextDate ? `No lineup changes recommended now. Check again before your next players tip off ${nextDate === today ? "today" : dayName(nextDate)}.`
      : "No upcoming games shown for your players this week.";
    const phase = (title, items, hint = "") => items.length ? `<section class="nba-phase"><h3>${title}</h3>${hint ? `<p>${hint}</p>` : ""}<ul>${items.join("")}</ul></section>` : "";

    // A timetable is a sequence of checkpoints, not a set of simultaneous
    // commands. Later instructions are conditional on the game being final
    // and the previous occupant staying unlocked, not an assumed future score.
    const timetable = T.timed ? T.itinerary.map(wave => {
      const items = wave.starts.map(x => {
        const player = esc(pname(x.pid)), prev = x.previous && x.previous !== x.pid ? esc(pname(x.previous)) : null;
        const action = x.already ? `Keep ${player} in ${slotName(x.slot)}`
          : `${x.from == null ? "Start" : "Move"} ${player} in ${slotName(x.slot)}`;
        const prior = x.conditional && x.after ? `Only if ${esc(pname(x.after))}’s game is final and you passed on the score. Skip if locked.`
          : prev ? `Replace ${prev} if still unlocked.` : "";
        return `<li><strong>${action}</strong>
          <span>${tip(x.game,today)} · Lock target ${f1(x.target)}+${injury(x.pid) ? " · " + esc(injury(x.pid)) : ""}</span>
          ${prior ? `<span>${prior}</span>` : ""}</li>`;
      });
      return `<section class="nba-checkpoint"><h3><time datetime="${new Date(wave.at).toISOString()}">Before ${timeET(wave.at)}</time></h3>
        <ul>${items.join("")}</ul></section>`;
    }).join("") : "";
    const unknownTimes = !T.timed && Object.values(P.info).some(p => p.todayGame);
    const plan = `<div class="nba-next">
      ${scoreStrip}
      ${ctx.teamGuessed ? '<p role="status">Choose your team before using the lineup plan.</p>' : `
      ${phase("Lock finished scores first", lockItems)}
      ${T.timed && timetable ? `<section class="nba-itinerary"><h3>Today's game plan</h3>
        <p>Times are ET. Refresh after each final for Lock/Hold. Later swaps require a finished game and an unlocked slot (about 3 hours estimated per game).</p>
        ${timetable}</section>` : phase(lockItems.length ? "Then set your starters" : "Set your starters before tipoff", moveItems,
        lineupConditional ? "These moves assume unrecorded slots are open." : "")}
      ${unknownTimes ? '<p class="nba-no-move">Exact tipoffs are unavailable for part of today’s slate. Confirm each game is still pregame in Sleeper; no same-day swaps are assumed.</p>' : ""}
      ${(!timetable && waitForLive || !lockItems.length && !moveItems.length && !timetable) ? `<p class="nba-no-move">${state}</p>` : ""}
      ${holdItems.length ? phase("Leave these scores unlocked", holdItems.slice(0, sp.compact ? 2 : holdItems.length),
        sp.compact && holdItems.length > 2 ? "More decisions in Lineup." : "") : ""}
      `}
    </div>`;
    const log = () => {
      if (!DH.privateDecisionPanel || ctx.teamGuessed) return "";
      const retrieved = cache.get(mkey)?.at || 0;
      const checkedAt = Math.min(wk.at, retrieved);
      const verified = wk.verified && myM && checkedAt > 0 && Date.now() - checkedAt < 60000;
      const decisions = verified ? P.decisions.flatMap(d => {
        const info = P.info[d.pid];
        const next = info.upcoming[0];
        if (!d.game.gid || !next?.gid || !Number.isFinite(info.means[0])) return [];
        return [{ pid: d.pid, game: d.game.gid, nextGame: next.gid, slot: d.slot, points: d.x, target: d.target, nextExpected: info.means[0],
          app: d.rec, baseline: d.x >= info.means[0] ? "lock" : "hold",
          isolated: P.openIdx.length === 1 && info.upcoming.length === 1 && d.lockSlot === d.slot }];
      }) : [];
      return DH.privateDecisionPanel(ctx, decisions.length ? { sport: "nba", season, week, checkedAt, decisions } : null);
    };
    if (sp.compact) return plan;

    if (ctx.teamGuessed) return '<p>Choose your team before using the score grid.</p>';
    const playersInGrid = [
      ...slots.map((_, i) => ({ slot: i, pid: me.starters[i] })),
      ...Object.keys(me.ps).filter(id => me.ps[id].slot == null).map(pid => ({ slot: null, pid })),
    ];
    const dates = [...new Set((wk.schedule || []).map(g => g.date).filter(Boolean))].sort();
    const byPid = Object.fromEntries(P.decisions.map(d => [d.pid, d]));
    const isSameGame = (lock, g) => lock && (lock.gid != null
      ? String(lock.gid) === String(g.gid) : lock.date === g.date && Math.abs(lock.pts - g.pts) < 0.15);
    const tile = (pid, slot, g) => {
      const l = slot == null ? null : locks[slot], d = byPid[pid];
      const title = `${dayName(g.date)} ${g.home ? "vs" : "at"} ${esc(g.opp)}`;
      if (g.state === "upcoming" || g.state === "live" || g.dnp) {
        const note = g.state === "live" ? (g.awaitingUpdate ? "Awaiting update" : "Live") : g.dnp ? "DNP" : g.tipAt ? timeET(g.tipAt) : "Upcoming";
        return `<span class="nba-score nba-score-neutral"><small>${title}</small><span>${note}</span></span>`;
      }
      if (!Number.isFinite(g.pts)) return "";
      const own = !!isSameGame(l, g);
      const hint = slot != null && !l && isSameGame(me.inferred[slot], g);
      const canRecord = slot != null && g.gid != null;
      const allowCall = !l && d?.game === g && !(waitForLive && d.moveFrom != null);
      const label = own ? "Locked ✓" : hint ? "Record lock"
        : allowCall ? (d.rec === "lock" ? "Lock if open" : "Hold") : slot == null ? "Bench" : "Record lock";
      const kind = own ? "recorded" : hint ? "hold" : allowCall ? d.rec : "neutral";
      const content = `<small>${title}</small><strong>${f1(g.pts)}</strong><span>${label}</span>`;
      if (!canRecord) return `<span class="nba-score nba-score-${kind}">${content}</span>`;
      const action = `${own ? "data-unlockin" : "data-lockin"}="${slot}" data-pts="${g.pts}" data-date="${esc(g.date)}"`;
      const aria = own ? "Remove lock record for" : "Record Sleeper lock for";
      return `<button type="button" class="nba-score nba-score-${kind}" ${action} data-pid="${esc(pid)}"
        data-gid="${esc(g.gid)}" aria-pressed="${own}" aria-label="${aria} ${esc(pname(pid))}, ${title}, ${f1(g.pts)} points">${content}</button>`;
    };
    const rows = playersInGrid.map(({ slot, pid }) => {
      const info = P.info[pid], d = byPid[pid], next = P.nextTargets[pid], l = slot != null && locks[slot];
      const target = l ? `<strong>${f1(l.pts)} locked</strong>`
        : d ? `<strong>${f1(d.lockAt)}+</strong><small class="nba-beat-odds">${beatOdds(d)}</small>`
        : next ? `<strong>${f1(next.lockAt)}+</strong><small> if started ${gameDay(next.game, today)}</small>`
        : info?.upcoming.length ? '<small>No open-slot target</small>' : "—";
      const games = pid ? me.ps[pid]?.games || [] : [];
      return `<tr role="row"><th scope="row" role="rowheader" class="nba-grid-player">${pid ? who(pid) : "Empty"} <small>${slot == null ? "Bench" : slotName(slot)}</small></th>
        ${dates.map(date => {
          const gameTiles = games.filter(g => g.date === date).map(g => tile(pid, slot, g)).join("");
          return `<td role="cell"${gameTiles ? "" : ' class="nba-grid-gap"'}>${gameTiles || '<span aria-hidden="true">·</span>'}</td>`;
        }).join("")}<td role="cell" class="nba-grid-target"><span class="nba-grid-mobile-label">Target</span>${target}</td></tr>`;
    }).join("");
    const countMoves = T.timed ? T.itinerary.flatMap(w=>w.starts).filter(x=>!x.already).length : moveItems.length;
    const following = [`${lockItems.length} to lock`, `${countMoves}${T.timed ? " planned" : ""} lineup change${countMoves === 1 ? "" : "s"}`];
    return `<section class="card section nba-game-grid" aria-labelledby="nba-grid-title">
      <div class="nba-grid-head"><div><h2 id="nba-grid-title">Lock-In grid</h2><p>Tap the score you already locked in Sleeper. Tap it again to undo the record here.</p></div>
        <a class="more" href="#/${esc(ctx.id)}/today">See Today</a></div>
      ${scoreStrip}
      <p class="small" role="status" data-nba-today-status>Today: ${following.join(" · ")}</p>
      <table class="nba-grid" role="table" aria-label="Weekly basketball scores and lock targets">
        <thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Player / slot</th>${dates.map(date => `<th scope="col" role="columnheader">${dayName(date)}</th>`).join("")}<th scope="col" role="columnheader">Target</th></tr></thead>
        <tbody role="rowgroup">${rows}</tbody>
      </table>
      ${log()}
    </section>`;
  };

  document.addEventListener("click", (e) => {
    const b = e.target.closest && e.target.closest("[data-lockin], [data-unlockin], [data-lockin-refresh]");
    if (!b || !current || !current.el?.isConnected || !current.el.contains(b)) return;
    const proj = window.PROJ_NBA, ctx = current;
    const season = Number(ctx.data.state?.season || proj.season), week = Number(ctx.data.state?.week || proj.week);
    const store = lockStore(ctx, season, week);
    if (b.hasAttribute("data-lockin-refresh")) {
      const m = cache.get(`lockin-m:${ctx.id}:${season}:${week}`); if (m) m.at = 0;
      weekData(season, week, ctx.rerender, true); ctx.rerender(); return;
    }
    if (ctx.teamGuessed) return;
    if (b.dataset.lockin != null) store.set(b.dataset.lockin, { pid: b.dataset.pid, pts: Number(b.dataset.pts),
      date: b.dataset.date, gid: b.dataset.gid, recordedAt: new Date().toISOString() });
    else store.set(b.dataset.unlockin, null);
    // Confirm storage immediately before recalculating the more expensive plan.
    // A clicked score records a real Sleeper lock; it must be reversible.
    const saved = lockStore(ctx, season, week).slots;
    const slot = b.dataset.lockin ?? b.dataset.unlockin;
    const marked = saved[slot];
    const recorded = b.dataset.lockin != null && String(marked?.gid) === String(b.dataset.gid) && String(marked?.pid) === String(b.dataset.pid);
    const ok = b.dataset.lockin != null ? recorded : !marked;
    const status = ctx.el.querySelector("[data-nba-today-status]");
    if (!ok) {
      if (status) status.textContent = "Could not save your lock record in this browser. Try again.";
      return;
    }
    if (status) status.textContent = recorded ? "Lock recorded. Updating Today…" : "Lock removed. Updating Today…";
    const markTile = (tile, isRecorded) => {
      tile.setAttribute("aria-pressed", String(isRecorded));
      if (isRecorded) { delete tile.dataset.lockin; tile.dataset.unlockin = slot; }
      else { delete tile.dataset.unlockin; tile.dataset.lockin = slot; }
      tile.classList.toggle("nba-score-recorded", isRecorded);
      const label = tile.querySelector("span");
      if (label) label.textContent = isRecorded ? "Locked ✓" : "Record lock";
      const aria = tile.getAttribute?.("aria-label");
      if (aria) tile.setAttribute("aria-label", aria.replace(/^(Record Sleeper lock for|Remove lock record for)/,
        isRecorded ? "Remove lock record for" : "Record Sleeper lock for"));
    };
    if (recorded) for (const previous of ctx.el.querySelectorAll("button[data-unlockin]")) {
      if (previous !== b && previous.dataset.unlockin === slot) markTile(previous, false);
    }
    markTile(b, recorded);
    // Allow the feedback to paint before recomputing. Never redraw a screen that
    // the user has already left, and always read the most recent saved marks.
    if (redrawPending.has(ctx)) return;
    redrawPending.add(ctx);
    const redraw = () => {
      redrawPending.delete(ctx);
      if (!ctx.el.isConnected || current !== ctx) return;
      ctx.rerender();
      const score = Array.from(ctx.el.querySelectorAll("button.nba-score"))
        .find(el => el.dataset.pid === b.dataset.pid && el.dataset.gid === b.dataset.gid);
      score?.focus({ preventScroll: true });
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => setTimeout(redraw, 0));
    else redraw();
  });
})();
