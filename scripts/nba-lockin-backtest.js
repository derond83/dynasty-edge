#!/usr/bin/env node
// Read-only offline walk-forward comparison. Supply a directory of public
// Sleeper box scores, schedules, and the league scoring-settings JSON; archived
// predecision projections/injuries come from this repository's Git history.
// See docs/nba-history-model.md for source layout and methodology.
"use strict";
const fs=require('fs'), cp=require('child_process'), path=require('path');
if (!process.argv[2]) { console.error("Usage: node scripts/nba-lockin-backtest.js <public-data-dir>"); process.exit(2); }
const data=path.resolve(process.argv[2]), repo=path.resolve(__dirname,"..");
const LockIn=require("../js/lockin.js"), Lineup=require("../js/lineup.js");
const read=n=>JSON.parse(fs.readFileSync(path.join(data,n)));
const league=read('league.json'),score=st=>Lineup.score(st,league.scoring_settings);
const PLAYS=LockIn.PLAYS;
const modelSpecs=[{name:'old',n:10,weights:[1,0,0],projection:.5}];
for(const n of [30,60,100]) for(const recent of [.25,.5]) for(const projection of [.5,1]){
  modelSpecs.push({name:`${n}-r${recent}-p${projection}`,n,weights:n===30?[recent,1-recent,0]:[recent,(1-recent)*.67,(1-recent)*.33],projection});
}
function dist(hist, projection, play, spec) {
  return LockIn.gameDist(hist, projection, play, {...LockIn.DEFAULTS, nHist:spec.n,
    recentWeight:spec.weights[0], mediumWeight:spec.weights[1], matchupWeight:spec.projection});
}
function predicted(ex,spec) {
  return LockIn.beatChance(ex.future.map(g=>dist(ex.hist,g.proj,ex.play,spec)),ex.x);
}
const schedules=new Map(),byTeamWeek=new Map(),covered=new Map(),pts=new Map(),byPlayer=new Map();
for(const season of [2025,2026]){
 const games=read(`schedule-${season}.json`).filter(g=>g.status==='complete'&&(season===2025||g.week<=10));
 for(const g of games){schedules.set(String(g.game_id),g);for(const side of ['home','away']){const key=`${season}:${g.week}:${g[side].team}`;if(!byTeamWeek.has(key))byTeamWeek.set(key,[]);byTeamWeek.get(key).push(g);}}
 for(let w=1;w<=(season===2025?25:10);w++)for(const r of read(`stats-${season}-${w}.json`)){
  const gid=String(r.game_id),p=String(r.player_id),st=r.stats||{};
  if(!schedules.has(gid)||!(st.gp||st.sp)||!r.team||pts.has(p+':'+gid))continue;
  if(!covered.has(gid))covered.set(gid,new Set());covered.get(gid).add(r.team);
  const x=score(st);pts.set(p+':'+gid,x);
  if(!byPlayer.has(p))byPlayer.set(p,[]);byPlayer.get(p).push({date:r.date,gid,season,week:w,team:r.team,x});
 }
}
const git=(...args)=>cp.execFileSync('git',args,{maxBuffer:20e6,encoding:'utf8',cwd:repo});
const literal=s=>JSON.parse(s.slice(s.indexOf('=')+1).trim().replace(/;$/,''));
const archive=[];
for(const line of git('log','--format=%H %cI','origin/main','--','data/nba/proj.js').trim().split('\n')){
 const [sha,date]=line.split(' ');if(Date.parse(date)<Date.parse('2026-10-20')||Date.parse(date)>Date.parse('2026-12-28'))continue;
 try {
  const p=literal(git('show',sha+':data/nba/proj.js'));if(p.season!==2026||!p.players||!p.updated)continue;
  const t=Math.max(Date.parse(p.updated),Date.parse(date));
  if(!Number.isFinite(t))continue;
  const player=literal(git('show',sha+':data/nba/players.js'));
  archive.push({t,week:p.week,p:p.players,player,sha});
 }catch(e){console.error('archive issue',sha,e.message.slice(0,100))}
}
archive.sort((a,b)=>b.t-a.t);console.log('archives',archive.length,'weeks',[...new Set(archive.map(x=>x.week))].sort((a,b)=>a-b),'public box-score records',pts.size);
const examples=[],counts={noSnapshot:0,eligible:0,projCovered:0};
for(const [pid,games] of byPlayer){
 games.sort((a,b)=>a.date.localeCompare(b.date));const seen=new Set();
 for(let i=0;i<games.length;i++){
  const g=games[i];const key=`${g.season}:${g.week}`;if(seen.has(key)||i<9||g.x<=0)continue;
  if(g.season===2025&&g.week<7)continue;
  const future=(byTeamWeek.get(`${g.season}:${g.week}:${g.team}`)||[]).filter(f=>f.date>g.date).sort((a,b)=>a.date.localeCompare(b.date));
  if(!future.length||future.some(f=>covered.get(String(f.game_id))?.size!==2))continue;
  if(games.some(f=>f.season===g.season&&f.week===g.week&&f.date>g.date&&f.team!==g.team))continue;
  seen.add(key);
  const hist=games.slice(Math.max(0,i-99),i+1).reverse().map(x=>x.x);
  // Before any following night's games, using previous completed game history.
  const cutoff=Date.parse(g.date+'T15:00:00Z')+864e5;
  const snap=g.season===2026?archive.find(a=>+a.week===g.week&&a.t<=cutoff&&a.t>=cutoff-72*3600e3):null;
  const play=PLAYS[snap?.player[pid]?.injury_status]??.95;
  const fg=future.map(f=>{const p=snap?.p[pid]?.gm?.find(p=>String(p.gid)===String(f.game_id)||(!p.gid&&p.d===f.date));return {date:f.date,actual:pts.get(pid+':'+f.game_id)??0,proj:p?score(p.s):null};});
  if(g.season===2026){counts.eligible++;if(!snap)counts.noSnapshot++;if(fg.every(f=>f.proj!=null))counts.projCovered++;}
  const y=Number(fg.some(f=>f.actual>g.x+1e-8));
  examples.push({pid,week:g.week,season:g.season,x:g.x,play,future:fg,hist,y,archive:!!snap,allProj:fg.every(f=>f.proj!=null)});
 }
}
console.log('coverage',counts);
function results(label,ex){
 console.log(label,'n',ex.length,'unique',new Set(ex.map(e=>e.pid)).size,'actual',ex.reduce((n,e)=>n+e.y,0)/ex.length);
 const rows=modelSpecs.map(s=>{
  let b=0,avg=0,log=0,err=0,n=0;
  for(const e of ex){const p=Math.max(0,Math.min(1,predicted(e,s)));b+=(p-e.y)**2;avg+=p;const pp=Math.min(.999,Math.max(.001,p));log-=e.y*Math.log(pp)+(1-e.y)*Math.log(1-pp);
   for(const f of e.future){const d=dist(e.hist,f.proj,e.play,s),m=LockIn.expected(d);err+=(m-f.actual)**2;n++}
  }
  return {name:s.name,brier:+(b/ex.length).toFixed(5),mean:+(avg/ex.length).toFixed(4),log:+(log/ex.length).toFixed(5),rmse:+Math.sqrt(err/n).toFixed(3)}
 });console.table(rows.sort((a,b)=>a.brier-b.brier));
}
results('2025 historical-only weeks 7-17',examples.filter(e=>e.season===2025&&e.week<=17));
results('2025 historical-only weeks 18-25',examples.filter(e=>e.season===2025&&e.week>=18));
results('2026 training weeks 1-7 archived projection complete',examples.filter(e=>e.season===2026&&e.week<8&&e.allProj));
results('2026 test weeks 8-10 archived projection complete',examples.filter(e=>e.season===2026&&e.week>=8&&e.allProj));
results('2026 test weeks 8-10 all scheduled',examples.filter(e=>e.season===2026&&e.week>=8));
