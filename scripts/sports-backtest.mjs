#!/usr/bin/env node
/**
 * 模型回测：用历史赛果验证"我的估计"到底准不准。
 *
 * 这是最关键的一步。在拿真钱下注前，必须回答：
 *   1. 模型预测的概率，与实际胜率是否吻合？
 *   2. 模型标记为"分歧大"的比赛，实际是否真的和市场不一样？
 *   3. 如果按模型下注，历史收益率是多少？
 *
 * 如果回测显示模型没有优势，那所有"分歧"都是噪音，不该下注。
 *
 * 用法: node scripts/sports-backtest.mjs [天数]
 */
import { fetchScoreboard, fetchOdds, impliedProbabilities, LEAGUES } from '../src/sports.mjs';
import { fetchPlayerStats, teamInjuryImpact, extractAthleteId } from '../src/player-impact.mjs';

const DAYS = Number(process.argv[2] || 14);
const leagueKey = (process.argv[3] || 'nba').toLowerCase();
const lg = LEAGUES[leagueKey];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
async function getJSON(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const pct = (x) => `${(x * 100).toFixed(1)}%`;

function parseRecord(r) {
  if (!r) return null;
  const m = /(\d+)-(\d+)/.exec(r);
  if (!m) return null;
  const w = Number(m[1]); const l = Number(m[2]);
  return w + l > 0 ? { w, l, rate: w / (w + l) } : null;
}

function estimateHomeWin({ homeRecord, awayRecord, homePenalty, awayPenalty }) {
  if (!homeRecord || !awayRecord) return null;
  const shrink = (r) => 0.5 + (r - 0.5) * 0.75;
  const hA = shrink(homeRecord.rate);
  const aA = shrink(awayRecord.rate);
  let p = (hA - hA * aA) / (hA + aA - 2 * hA * aA);
  if (!Number.isFinite(p)) p = 0.5;
  p += 0.03;
  p -= homePenalty;
  p += awayPenalty;
  return Math.max(0.05, Math.min(0.95, p));
}

/** 日期工具 */
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

async function main() {
  console.log('='.repeat(88));
  console.log(`模型回测：过去 ${DAYS} 天 | ${lg?.name ?? leagueKey}`);
  console.log('='.repeat(88));
  console.log('目的：验证"我的估计"是否优于市场。若无优势，所有分歧都是噪音。\n');

  // 注意：历史比赛的伤停数据拿不到（接口只给当前），
  // 这是回测的重大局限，必须诚实标注。
  console.log('⚠️ 回测局限：ESPN 伤停接口只返回"当前"伤停，无法还原历史时点。');
  console.log('   因此回测里伤停扣减统一按 0 处理，模型只用战绩+主场优势。');
  console.log('   这会让回测结果偏保守（低估模型在真实场景的表现），但也可能失真。\n');

  const today = new Date().toISOString().slice(0, 10);
  let total = 0;
  let correct = 0;
  let withOdds = 0;
  let corrWithOdds = 0;
  let sumAbsErr = 0;
  let sumAbsErrMarket = 0;

  const buckets = [
    { range: [0.05, 0.30], n: 0, win: 0, label: '5-30%' },
    { range: [0.30, 0.45], n: 0, win: 0, label: '30-45%' },
    { range: [0.45, 0.55], n: 0, win: 0, label: '45-55%' },
    { range: [0.55, 0.70], n: 0, win: 0, label: '55-70%' },
    { range: [0.70, 0.95], n: 0, win: 0, label: '70-95%' },
  ];

  const edgeTrades = [];

  for (let d = DAYS; d >= 1; d -= 1) {
    const date = addDays(today, -d);
    let games = [];
    try {
      games = await fetchScoreboard(leagueKey, date);
    } catch { continue; }

    const done = games.filter((g) => g.completed);
    if (!done.length) continue;

    for (const g of done) {
      const home = g.competitors.find((c) => c.homeAway === 'home');
      const away = g.competitors.find((c) => c.homeAway === 'away');
      if (!home || !away) continue;
      if (home.winner === undefined || away.winner === undefined) continue;

      const myProb = estimateHomeWin({
        homeRecord: parseRecord(home.record),
        awayRecord: parseRecord(away.record),
        homePenalty: 0,
        awayPenalty: 0,
      });
      if (myProb === null) continue;

      const homeWon = home.winner === true;
      total += 1;
      const predicted = myProb >= 0.5;
      if (predicted === homeWon) correct += 1;

      // 按概率分桶
      for (const b of buckets) {
        if (myProb >= b.range[0] && myProb < b.range[1]) {
          b.n += 1;
          if (homeWon) b.win += 1;
          break;
        }
      }

      // 有赔率的话，对比市场
      try {
        const all = await fetchOdds(leagueKey, g.id);
        const odds = all.find((o) => /draft/i.test(o.provider)) ?? all[0];
        if (odds) {
          const implied = impliedProbabilities(odds);
          if (implied) {
            withOdds += 1;
            const predM = implied.homeProb >= 0.5;
            if (predM === homeWon) corrWithOdds += 1;
            sumAbsErr += Math.abs(myProb - (homeWon ? 1 : 0));
            sumAbsErrMarket += Math.abs(implied.homeProb - (homeWon ? 1 : 0));

            // 分歧交易：如果模型和市场方向相反
            const edge = myProb - implied.homeProb;
            if (Math.abs(edge) > 0.08) {
              const betHome = edge > 0;
              const won = betHome === homeWon;
              // 收益：按市场赔率
              const dec = betHome ? implied.homeDec : implied.awayDec;
              const payout = won ? (dec - 1) : -1;
              edgeTrades.push({ date, game: g.shortName, edge, won, payout });
            }
          }
        }
      } catch { /* 无赔率 */ }
    }
  }

  console.log('-'.repeat(88));
  console.log('1) 方向准确率（简单看"预测的对不对"）');
  console.log('-'.repeat(88));
  console.log(`  样本 ${total} 场，方向正确 ${correct} 场，准确率 ${pct(correct / total)}`);

  console.log('');
  console.log('-'.repeat(88));
  console.log('2) 校准度（关键：预测 60% 的比赛，实际是否赢了 60%）');
  console.log('-'.repeat(88));
  console.log(`${'预测概率区间'.padEnd(14)}|${'场次'.padStart(7)}|${'实际主胜率'.padStart(12)}|${'偏差'.padStart(9)}`);
  console.log('-'.repeat(48));
  for (const b of buckets) {
    if (!b.n) continue;
    const mid = (b.range[0] + b.range[1]) / 2;
    const actual = b.win / b.n;
    console.log(
      `${b.label.padEnd(14)}|${String(b.n).padStart(7)}|${pct(actual).padStart(12)}|${`${((actual - mid) * 100).toFixed(1)}pp`.padStart(9)}`,
    );
  }

  console.log('');
  console.log('-'.repeat(88));
  console.log('3) 与市场对比');
  console.log('-'.repeat(88));
  if (withOdds > 0) {
    console.log(`  有赔率样本 ${withOdds} 场`);
    console.log(`  模型方向准确率   ${pct(correct / total)}`);
    console.log(`  市场方向准确率   ${pct(corrWithOdds / withOdds)}`);
    console.log(`  模型平均绝对误差 ${(sumAbsErr / withOdds).toFixed(4)}`);
    console.log(`  市场平均绝对误差 ${(sumAbsErrMarket / withOdds).toFixed(4)}`);
    const better = sumAbsErr < sumAbsErrMarket;
    console.log(`  → ${better ? '模型略优' : '市场更准'}（误差更小者更准）`);
  } else {
    console.log('  无赔率数据，无法对比。');
  }

  console.log('');
  console.log('-'.repeat(88));
  console.log('4) 按模型分歧下注的历史收益');
  console.log('-'.repeat(88));
  if (!edgeTrades.length) {
    console.log('  没有分歧 > 8pp 的历史比赛，无法评估。');
  } else {
    const wins = edgeTrades.filter((t) => t.won).length;
    const totalReturn = edgeTrades.reduce((a, t) => a + t.payout, 0);
    console.log(`  交易数 ${edgeTrades.length}，赢 ${wins}，胜率 ${pct(wins / edgeTrades.length)}`);
    console.log(`  总收益 ${totalReturn.toFixed(2)} 单位（每笔押 1 单位）`);
    console.log(`  平均每笔 ${(totalReturn / edgeTrades.length).toFixed(3)} 单位`);
    console.log(`  ROI ${pct(totalReturn / edgeTrades.length)}`);
    console.log('');
    console.log('  明细（前 10 笔）：');
    for (const t of edgeTrades.slice(0, 10)) {
      console.log(`    ${t.date} ${String(t.game).padEnd(12)} 分歧${(t.edge * 100).toFixed(1)}pp ${t.won ? '✓赢' : '✗输'} ${t.payout > 0 ? '+' : ''}${t.payout.toFixed(2)}`);
    }
    console.log('');
    if (totalReturn > 0) {
      console.log('  ⚠️ 历史正收益不等于未来会赚。样本小、且未考虑伤停，务必谨慎。');
    } else {
      console.log('  ❌ 历史上按这个模型下注是亏钱的。说明分歧不足以构成优势。');
    }
  }
}

main().catch((e) => { console.error('失败:', e.message); process.exit(1); });
