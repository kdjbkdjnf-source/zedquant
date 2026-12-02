#!/usr/bin/env node
/**
 * 体育赛事分析：把真实赔率换算成市场概率，找出"定价可疑"的比赛。
 *
 * 核心逻辑（这是真正的判断依据）：
 *   1. 从 ESPN 拿 DraftKings 的真实赔率
 *   2. 去掉抽水，得到市场对每队的真实概率判断
 *   3. 用战绩、主场优势做一个独立的粗略估计
 *   4. 当两者分歧足够大时，才是有价值的机会
 *
 * 重要限制：
 *   ESPN 赔率是博彩公司的（含 4~8% 抽水），
 *   而 Gate 预测市场是 P2P 定价（费率 0.75%）。
 *   两者价格通常接近，但预测市场的极端价位可能更偏离。
 *
 * 用法: node scripts/sports-scan.mjs [联赛] [日期YYYY-MM-DD]
 */
import { LEAGUES, fetchScoreboard, fetchOdds, impliedProbabilities } from '../src/sports.mjs';

const leagueKey = (process.argv[2] || 'nba').toLowerCase();
const dateStr = process.argv[3] || null;

function pct(x) { return x === null || x === undefined ? '  -  ' : `${(x * 100).toFixed(1)}%`; }

/**
 * 用战绩做粗略估计（主场优势约 +3%）。
 * 这只是一个朴素基准，不是真正的预测模型。
 */
function naiveEstimate(competitors) {
  const home = competitors.find((c) => c.homeAway === 'home');
  const away = competitors.find((c) => c.homeAway === 'away');
  if (!home || !away) return null;

  const parseRecord = (r) => {
    if (!r) return null;
    const m = /(\d+)-(\d+)/.exec(r);
    if (!m) return null;
    const w = Number(m[1]);
    const l = Number(m[2]);
    return w + l > 0 ? w / (w + l) : null;
  };

  const hw = parseRecord(home.record);
  const aw = parseRecord(away.record);
  if (hw === null || aw === null) return null;

  // 把胜率映射成"对战胜率"，再叠加主场优势
  const hStrength = hw;
  const aStrength = aw;
  const HOME_ADV = 0.03;
  let homeProb = (hStrength + (1 - aStrength)) / 2 + HOME_ADV;
  homeProb = Math.max(0.05, Math.min(0.95, homeProb));
  return { homeProb, awayProb: 1 - homeProb, hRecord: home.record, aRecord: away.record };
}

async function main() {
  console.log('='.repeat(92));
  console.log(`体育赛事扫描：${LEAGUES[leagueKey]?.name ?? leagueKey}${dateStr ? ` @ ${dateStr}` : '（今日）'}`);
  console.log('='.repeat(92));

  let games;
  try {
    games = await fetchScoreboard(leagueKey, dateStr);
  } catch (e) {
    console.error('获取赛程失败:', e.message);
    process.exit(1);
  }

  if (!games.length) {
    console.log('没有找到赛事。');
    return;
  }
  console.log(`共 ${games.length} 场\n`);

  const rows = [];
  for (const g of games) {
    const home = g.competitors.find((c) => c.homeAway === 'home');
    const away = g.competitors.find((c) => c.homeAway === 'away');
    if (!home || !away) continue;

    let odds = null;
    let implied = null;
    try {
      const all = await fetchOdds(leagueKey, g.id);
      // 优先 DraftKings
      odds = all.find((o) => /draft/i.test(o.provider)) ?? all[0] ?? null;
      if (odds) implied = impliedProbabilities(odds);
    } catch { /* 没赔率就跳过 */ }

    const naive = naiveEstimate(g.competitors);

    rows.push({ g, home, away, odds, implied, naive });

    console.log('-'.repeat(92));
    console.log(`${g.name}`);
    console.log(`  状态: ${g.status} | 时间: ${new Date(g.date).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`);
    console.log(`  ${away.name}(${away.record ?? '?'}) @ ${home.name}(${home.record ?? '?'})`);

    if (implied) {
      console.log(`  市场赔率(${implied.provider}): 主胜 ${implied.homeDec.toFixed(2)} / 客胜 ${implied.awayDec.toFixed(2)}`);
      console.log(`  去抽水概率: 主 ${pct(implied.homeProb)} | 客 ${pct(implied.awayProb)}  (抽水 ${implied.vigPct.toFixed(1)}%)`);
    } else {
      console.log('  ⚠️ 无赔率数据');
    }

    if (naive) {
      console.log(`  战绩粗估:   主 ${pct(naive.homeProb)} | 客 ${pct(naive.awayProb)}`);
    }

    if (implied && naive) {
      const edge = naive.homeProb - implied.homeProb;
      console.log(`  分歧:       主队 ${(edge * 100).toFixed(1)} 个百分点 ${Math.abs(edge) > 0.08 ? '← 显著' : ''}`);
    }
  }

  // 结论
  console.log('');
  console.log('='.repeat(92));
  console.log('结论');
  console.log('='.repeat(92));

  const withOdds = rows.filter((r) => r.implied && r.naive);
  if (!withOdds.length) {
    console.log('  没有足够的赔率数据做判断。');
    return;
  }

  const significant = withOdds
    .map((r) => ({ ...r, edge: r.naive.homeProb - r.implied.homeProb }))
    .filter((r) => Math.abs(r.edge) > 0.08);

  if (!significant.length) {
    console.log('  没有发现显著分歧的比赛。');
    console.log('  说明市场定价与"战绩粗估"基本一致 —— 这通常意味着没有明显机会。');
  } else {
    console.log(`  发现 ${significant.length} 场分歧较大的比赛：`);
    for (const r of significant) {
      const side = r.edge > 0 ? r.home.name : r.away.name;
      console.log(`    ${r.g.name}: 粗估看好 ${side}（分歧 ${(Math.abs(r.edge) * 100).toFixed(1)}pp）`);
    }
  }

  console.log('');
  console.log('  ⚠️ 重要：「战绩粗估」只是用胜率+主场优势做的朴素计算，');
  console.log('  没有考虑伤停、背靠背、体能、轮换、战术匹配等真实因素。');
  console.log('  它只能用来发现"明显被低估"的情况，不能作为下注依据。');
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
