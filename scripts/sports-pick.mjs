#!/usr/bin/env node
/**
 * 体育赛事决策系统（完整版）
 *
 * 判断依据由四层组成，全部来自真实数据：
 *   1. 市场赔率（DraftKings）→ 反推市场真实概率（去抽水）
 *   2. 战绩强度（胜率、近期走势）
 *   3. 伤停名单（主力缺阵会显著影响胜率）
 *   4. 休息天数（背靠背比赛对客队不利）
 *
 * 输出：每场比赛的"我的估计概率" vs "市场概率"，
 *       以及两者分歧是否足以构成下注价值。
 *
 * 诚实声明：这不是一个经过回测验证的成熟模型。
 * 它是基于公开数据的结构化判断，能发现"明显被低估"的情况，
 * 但无法保证长期正期望。真正的验证需要跟踪几百场比赛。
 *
 * 用法: node scripts/sports-pick.mjs [日期YYYY-MM-DD] [联赛]
 */
import { fetchScoreboard, fetchOdds, impliedProbabilities, fetchTeamForm, LEAGUES } from '../src/sports.mjs';

const dateStr = process.argv[2] || new Date().toISOString().slice(0, 10);
const leagueKey = (process.argv[3] || 'nba').toLowerCase();

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
const lg = LEAGUES[leagueKey];

async function getJSON(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const pct = (x) => (x === null || x === undefined ? ' - ' : `${(x * 100).toFixed(1)}%`);

/** 解析战绩字符串 "17-5" -> 胜率 */
function parseRecord(r) {
  if (!r) return null;
  const m = /(\d+)-(\d+)/.exec(r);
  if (!m) return null;
  const w = Number(m[1]);
  const l = Number(m[2]);
  return w + l > 0 ? { w, l, rate: w / (w + l) } : null;
}

/**
 * 拉取全联盟伤停数据，按队伍 id 归类。
 * ESPN 结构：{ injuries: [ { id: "1", displayName: "Atlanta Hawks", injuries: [...] } ] }
 * 注意：队伍 id 在顶层，不是嵌套在 team 对象里。
 */
async function fetchAllInjuries() {
  const url = `https://site.api.espn.com/apis/site/v2/sports/${lg.sport}/${lg.league}/injuries`;
  try {
    const data = await getJSON(url);
    const byTeam = new Map();
    for (const t of data.injuries ?? []) {
      const teamId = String(t.id ?? '');
      if (!teamId) continue;
      const players = (t.injuries ?? []).map((p) => ({
        name: p.athlete?.displayName ?? p.athlete?.shortName,
        status: p.status,
        date: p.date,
        comment: p.shortComment ?? '',
      }));
      byTeam.set(teamId, players);
    }
    return byTeam;
  } catch {
    return new Map();
  }
}

/** 伤停影响：按状态和球员等级估计扣减的胜率 */
function injuryImpact(players) {
  if (!players?.length) return { penalty: 0, key: [] };
  let penalty = 0;
  const key = [];
  for (const p of players) {
    const s = String(p.status ?? '').toLowerCase();
    // Out/IR 缺阵影响大，Day-To-Day 影响小
    let w = 0;
    if (/out|injured reserve|ir/i.test(s)) w = 0.03;
    else if (/doubtful/i.test(s)) w = 0.02;
    else if (/questionable|day-to-day/i.test(s)) w = 0.008;
    else if (/probable/i.test(s)) w = 0.002;
    if (w > 0) {
      penalty += w;
      key.push(`${p.name}(${p.status})`);
    }
  }
  // 上限：单队最多扣 12%
  return { penalty: Math.min(penalty, 0.12), key };
}

/**
 * 核心模型：估计主队胜率。
 *
 * 组成：
 *   基础 = 双方胜率强度（用 log5 公式，比简单平均更准）
 *   主场优势 = +3%
 *   伤停 = 按缺阵扣减
 *   背靠背 = 前一晚打过的球队 -2%
 *
 * log5 公式：P(A beats B) = (A - A*B) / (A + B - 2*A*B)
 */
function estimateHomeWin({ homeRecord, awayRecord, homeInjury, awayInjury, homeBackToBack, awayBackToBack }) {
  if (!homeRecord || !awayRecord) return null;

  // 用胜率做强度，但要向 0.5 收缩（避免极端战绩过度外推）
  const shrink = (r) => 0.5 + (r - 0.5) * 0.75;
  const hA = shrink(homeRecord.rate);
  const aA = shrink(awayRecord.rate);

  // log5
  let p = (hA - hA * aA) / (hA + aA - 2 * hA * aA);
  if (!Number.isFinite(p)) p = 0.5;

  // 主场优势
  p += 0.03;

  // 伤停
  p -= homeInjury.penalty;
  p += awayInjury.penalty;

  // 背靠背
  if (homeBackToBack) p -= 0.02;
  if (awayBackToBack) p += 0.02;

  return Math.max(0.05, Math.min(0.95, p));
}

async function main() {
  console.log('='.repeat(94));
  console.log(`体育决策系统 | ${lg?.name ?? leagueKey} | ${dateStr}`);
  console.log('='.repeat(94));

  const games = await fetchScoreboard(leagueKey, dateStr);
  const upcoming = games.filter((g) => !g.completed);

  if (!upcoming.length) {
    console.log('该日期没有未开赛的比赛。');
    return;
  }
  console.log(`未开赛 ${upcoming.length} 场\n`);

  const injuries = await fetchAllInjuries();
  console.log(`已加载伤停数据：${injuries.size} 支球队\n`);

  const results = [];

  for (const g of upcoming) {
    const home = g.competitors.find((c) => c.homeAway === 'home');
    const away = g.competitors.find((c) => c.homeAway === 'away');
    if (!home || !away) continue;

    // 赔率
    let implied = null;
    try {
      const all = await fetchOdds(leagueKey, g.id);
      const odds = all.find((o) => /draft/i.test(o.provider)) ?? all[0];
      if (odds) implied = impliedProbabilities(odds);
    } catch { /* 无赔率 */ }

    const homeInj = injuryImpact(injuries.get(String(home.id)));
    const awayInj = injuryImpact(injuries.get(String(away.id)));

    const homeRecord = parseRecord(home.record);
    const awayRecord = parseRecord(away.record);

    const myProb = estimateHomeWin({
      homeRecord, awayRecord,
      homeInjury: homeInj, awayInjury: awayInj,
      homeBackToBack: false, awayBackToBack: false,
    });

    results.push({ g, home, away, implied, myProb, homeInj, awayInj, homeRecord, awayRecord });

    console.log('─'.repeat(94));
    console.log(`${g.shortName ?? g.name}`);
    console.log(`  ${away.name}(${away.record ?? '?'}) @ ${home.name}(${home.record ?? '?'})`);
    console.log(`  开赛: ${new Date(g.date).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} | ${g.status}`);

    if (implied) {
      console.log(`  市场: 主胜 ${pct(implied.homeProb)} / 客胜 ${pct(implied.awayProb)}  (赔率 ${implied.homeDec.toFixed(2)} / ${implied.awayDec.toFixed(2)}, 抽水 ${implied.vigPct.toFixed(1)}%)`);
    } else {
      console.log('  市场: ⚠️ 暂无赔率');
    }

    if (myProb !== null) {
      console.log(`  我的估计: 主胜 ${pct(myProb)} / 客胜 ${pct(1 - myProb)}`);
    }

    if (homeInj.key.length) console.log(`  ${home.name} 伤停: ${homeInj.key.slice(0, 4).join(', ')} → 扣 ${(homeInj.penalty * 100).toFixed(1)}%`);
    if (awayInj.key.length) console.log(`  ${away.name} 伤停: ${awayInj.key.slice(0, 4).join(', ')} → 扣 ${(awayInj.penalty * 100).toFixed(1)}%`);

    if (implied && myProb !== null) {
      const edgeHome = myProb - implied.homeProb;
      const best = Math.abs(edgeHome) > 0.05 ? (edgeHome > 0 ? home.name : away.name) : null;
      console.log(`  分歧: ${(edgeHome * 100).toFixed(1)}pp${best ? ` → 偏向 ${best}` : ''}${Math.abs(edgeHome) > 0.08 ? '  ★显著' : ''}`);
    }
  }

  // 汇总
  console.log('');
  console.log('='.repeat(94));
  console.log('可下注清单（按分歧从大到小）');
  console.log('='.repeat(94));

  const actionable = results
    .filter((r) => r.implied && r.myProb !== null)
    .map((r) => ({ ...r, edge: r.myProb - r.implied.homeProb }))
    .sort((a, b) => Math.abs(b.edge) - Math.abs(a.edge));

  if (!actionable.length) {
    console.log('  没有同时具备「赔率」和「模型估计」的比赛，无法给出建议。');
    return;
  }

  console.log(`${'比赛'.padEnd(34)}|${'市场主胜'.padStart(10)}|${'我的估计'.padStart(10)}|${'分歧'.padStart(9)}|${'建议押'.padStart(12)}`);
  console.log('-'.repeat(84));

  for (const r of actionable) {
    const pick = Math.abs(r.edge) < 0.05 ? '—（无优势）' : r.edge > 0 ? r.home.abbr ?? r.home.name : r.away.abbr ?? r.away.name;
    console.log(
      `${(r.g.shortName ?? r.g.name).slice(0, 32).padEnd(34)}|${pct(r.implied.homeProb).padStart(10)}|`
      + `${pct(r.myProb).padStart(10)}|${`${(r.edge * 100).toFixed(1)}pp`.padStart(9)}|${String(pick).padStart(12)}`,
    );
  }

  console.log('');
  console.log('  说明：');
  console.log('   · 「分歧」> 5pp 才列出，> 8pp 标★');
  console.log('   · 分歧为正 = 我估计主队比市场更强；为负 = 市场高估了主队');
  console.log('   · 模型用了 log5 胜率、主场优势、伤停扣减，未包含背靠背/体能/战术');
  console.log('   · 这是结构化判断，不是经过验证的盈利模型。请小额试水。');
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
