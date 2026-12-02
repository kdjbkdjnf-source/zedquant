#!/usr/bin/env node
/**
 * 体育决策系统 v2：加入球员重要性评估
 *
 * 与 v1 的关键改进：
 *   v1 只按"状态"扣分（Out 扣 3%），结果 DEN@PHI 报了 34.7pp 的假分歧。
 *   v2 拉取球员场均上场时间，按真实重要性扣分（主力缺阵可扣 12%）。
 *
 * 判断依据（全部真实数据）：
 *   1. DraftKings 赔率 → 市场真实概率
 *   2. 双方战绩 → log5 强度
 *   3. 伤停球员场均时间 → 实力折损
 *   4. 主场优势
 *
 * 用法: node scripts/sports-pick-v2.mjs [日期] [联赛]
 */
import { fetchScoreboard, fetchOdds, impliedProbabilities, LEAGUES } from '../src/sports.mjs';
import { fetchPlayerStats, teamInjuryImpact, extractAthleteId } from '../src/player-impact.mjs';

const dateStr = process.argv[2] || new Date().toISOString().slice(0, 10);
const leagueKey = (process.argv[3] || 'nba').toLowerCase();
const lg = LEAGUES[leagueKey];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
async function getJSON(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const pct = (x) => (x === null || x === undefined ? ' - ' : `${(x * 100).toFixed(1)}%`);

function parseRecord(r) {
  if (!r) return null;
  const m = /(\d+)-(\d+)/.exec(r);
  if (!m) return null;
  const w = Number(m[1]);
  const l = Number(m[2]);
  return w + l > 0 ? { w, l, rate: w / (w + l) } : null;
}

async function fetchAllInjuries() {
  const url = `https://site.api.espn.com/apis/site/v2/sports/${lg.sport}/${lg.league}/injuries`;
  try {
    const data = await getJSON(url);
    const byTeam = new Map();
    for (const t of data.injuries ?? []) {
      byTeam.set(String(t.id ?? ''), (t.injuries ?? []).map((p) => ({
        // 注意：ESPN 伤停数据里 athlete 没有 id，需从 links 提取
        id: extractAthleteId(p.athlete),
        name: p.athlete?.displayName ?? p.athlete?.shortName,
        status: p.status,
        date: p.date,
        comment: p.shortComment ?? '',
      })));
    }
    return byTeam;
  } catch {
    return new Map();
  }
}

/** 给伤停球员补上场均数据 */
async function enrichInjuries(players) {
  const out = [];
  for (const p of players) {
    let stats = null;
    if (p.id) stats = await fetchPlayerStats(lg.sport, lg.league, p.id);
    out.push({ ...p, stats });
  }
  return out;
}

function estimateHomeWin({ homeRecord, awayRecord, homePenalty, awayPenalty }) {
  if (!homeRecord || !awayRecord) return null;
  const shrink = (r) => 0.5 + (r - 0.5) * 0.75;
  const hA = shrink(homeRecord.rate);
  const aA = shrink(awayRecord.rate);
  let p = (hA - hA * aA) / (hA + aA - 2 * hA * aA);
  if (!Number.isFinite(p)) p = 0.5;
  p += 0.03;            // 主场优势
  p -= homePenalty;     // 主队伤停折损
  p += awayPenalty;     // 客队伤停 → 主队受益
  return Math.max(0.05, Math.min(0.95, p));
}

async function main() {
  console.log('='.repeat(96));
  console.log(`体育决策 v2（含球员重要性）| ${lg?.name ?? leagueKey} | ${dateStr}`);
  console.log('='.repeat(96));

  const games = (await fetchScoreboard(leagueKey, dateStr)).filter((g) => !g.completed);
  if (!games.length) { console.log('无未开赛比赛。'); return; }
  console.log(`未开赛 ${games.length} 场\n`);

  const injuries = await fetchAllInjuries();
  console.log(`加载伤停数据：${injuries.size} 支球队`);

  const results = [];

  for (const g of games) {
    const home = g.competitors.find((c) => c.homeAway === 'home');
    const away = g.competitors.find((c) => c.homeAway === 'away');
    if (!home || !away) continue;

    let implied = null;
    try {
      const all = await fetchOdds(leagueKey, g.id);
      const odds = all.find((o) => /draft/i.test(o.provider)) ?? all[0];
      if (odds) implied = impliedProbabilities(odds);
    } catch { /* 无赔率 */ }

    // 伤停 + 球员数据
    const homePlayers = await enrichInjuries(injuries.get(String(home.id)) ?? []);
    const awayPlayers = await enrichInjuries(injuries.get(String(away.id)) ?? []);
    const homeImpact = teamInjuryImpact(homePlayers);
    const awayImpact = teamInjuryImpact(awayPlayers);

    const myProb = estimateHomeWin({
      homeRecord: parseRecord(home.record),
      awayRecord: parseRecord(away.record),
      homePenalty: homeImpact.penalty,
      awayPenalty: awayImpact.penalty,
    });

    results.push({ g, home, away, implied, myProb, homeImpact, awayImpact });

    console.log('\n' + '─'.repeat(96));
    console.log(`${g.shortName ?? g.name}   ${new Date(g.date).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`);
    console.log(`  ${away.name}(${away.record ?? '?'}) @ ${home.name}(${home.record ?? '?'})`);

    if (implied) {
      console.log(`  市场: 主 ${pct(implied.homeProb)} / 客 ${pct(implied.awayProb)}  (让分 ${implied.spread ?? '-'}, 抽水 ${implied.vigPct.toFixed(1)}%)`);
    } else {
      console.log('  市场: 无赔率');
    }
    if (myProb !== null) console.log(`  我的: 主 ${pct(myProb)} / 客 ${pct(1 - myProb)}`);

    if (homeImpact.detail.length) {
      console.log(`  ${home.abbr ?? home.name} 缺阵 -${(homeImpact.penalty * 100).toFixed(1)}%:`);
      for (const d of homeImpact.detail.slice(0, 4)) {
        console.log(`     ${d.name} (${d.status}${d.minutes ? `, ${d.minutes.toFixed(1)}分钟` : ''}) → -${(d.weight * 100).toFixed(1)}%`);
      }
    }
    if (awayImpact.detail.length) {
      console.log(`  ${away.abbr ?? away.name} 缺阵 -${(awayImpact.penalty * 100).toFixed(1)}%:`);
      for (const d of awayImpact.detail.slice(0, 4)) {
        console.log(`     ${d.name} (${d.status}${d.minutes ? `, ${d.minutes.toFixed(1)}分钟` : ''}) → -${(d.weight * 100).toFixed(1)}%`);
      }
    }

    if (implied && myProb !== null) {
      const edge = myProb - implied.homeProb;
      console.log(`  分歧: ${(edge * 100).toFixed(1)}pp ${Math.abs(edge) > 0.08 ? '★显著' : Math.abs(edge) > 0.05 ? '○中等' : ''}`);
    }
  }

  // 汇总
  console.log('\n' + '='.repeat(96));
  console.log('结论');
  console.log('='.repeat(96));

  const rows = results
    .filter((r) => r.implied && r.myProb !== null)
    .map((r) => ({ ...r, edge: r.myProb - r.implied.homeProb }))
    .sort((a, b) => Math.abs(b.edge) - Math.abs(a.edge));

  if (!rows.length) { console.log('  无足够数据。'); return; }

  const strong = rows.filter((r) => Math.abs(r.edge) > 0.08);
  if (!strong.length) {
    console.log('  没有分歧 > 8pp 的比赛。');
    console.log('  说明：加入球员重要性后，模型与市场基本一致。');
    console.log('  这其实是好消息 —— 说明之前的"大分歧"确实是数据缺失造成的假信号。');
    console.log('');
    console.log('  结论：这批比赛没有明显价值。市场定价是有效的。');
  } else {
    console.log(`${'比赛'.padEnd(30)}|${'市场主胜'.padStart(10)}|${'我的估计'.padStart(10)}|${'分歧'.padStart(9)}|${'建议'.padStart(10)}`);
    console.log('-'.repeat(76));
    for (const r of strong) {
      const pick = r.edge > 0 ? (r.home.abbr ?? r.home.name) : (r.away.abbr ?? r.away.name);
      console.log(
        `${(r.g.shortName ?? r.g.name).slice(0, 28).padEnd(30)}|${pct(r.implied.homeProb).padStart(10)}|`
        + `${pct(r.myProb).padStart(10)}|${`${(r.edge * 100).toFixed(1)}pp`.padStart(9)}|${String(pick).padStart(10)}`,
      );
    }
    console.log('');
    console.log('  ⚠️ 即使分歧 > 8pp，也不代表一定对。市场比我的模型有更多信息');
    console.log('     （战术、轮换、教练、球员状态、天气、旅行疲劳等）。');
    console.log('     把这类信号当作"值得研究的线索"，而不是"稳赢的机会"。');
  }
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
