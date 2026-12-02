/**
 * 球员影响力评估：判断伤停球员到底有多重要。
 *
 * 方法：拉取球员的赛季统计（上场时间、得分等），
 * 用"上场时间占比"作为重要性权重 —— 这是最直接可靠的方式：
 * 场均打 35 分钟的球员缺阵，影响远大于场均 8 分钟的替补。
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';

async function getJSON(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** 赛季年份：ESPN 的 NBA season 用年份表示，如 2027 表示 2026-27 赛季 */
function currentSeason() {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  // 10 月之后算下一年赛季
  return m >= 10 ? y + 1 : y + (m >= 7 ? 1 : 0);
}

/**
 * 获取球员场均数据。返回 { minutes, points } 或 null。
 *
 * 注意 ESPN 一个坑：伤停接口返回的 athlete 对象没有 id 字段，
 * 但 links 里有球员卡 URL（含 /id/3912848/），可以从中提取。
 */
export async function fetchPlayerStats(sport, league, athleteId) {
  const season = currentSeason();
  // 先试 types/2（常规赛）
  const tries = [
    `https://sports.core.api.espn.com/v2/sports/${sport}/leagues/${league}/seasons/${season}/types/2/athletes/${athleteId}/statistics/0`,
    `https://sports.core.api.espn.com/v2/sports/${sport}/leagues/${league}/seasons/${season}/types/1/athletes/${athleteId}/statistics/0`,
    `https://sports.core.api.espn.com/v2/sports/${sport}/leagues/${league}/seasons/${season - 1}/types/2/athletes/${athleteId}/statistics/0`,
  ];
  for (const url of tries) {
    try {
      const data = await getJSON(url);
      const cats = data.splits?.categories ?? [];
      let minutes = null;
      let points = null;
      for (const cat of cats) {
        for (const s of cat.stats ?? []) {
          if (s.name === 'avgMinutes') minutes = Number(s.value ?? s.displayValue);
          if (s.name === 'avgPoints') points = Number(s.value ?? s.displayValue);
        }
      }
      if (minutes !== null && Number.isFinite(minutes)) return { minutes, points };
    } catch { /* 试下一个 */ }
  }
  return null;
}

/** 从 ESPN 球员卡链接中提取 athlete id。 */
export function extractAthleteId(athlete) {
  if (!athlete) return null;
  if (athlete.id) return String(athlete.id);
  const links = athlete.links ?? [];
  for (const l of links) {
    const m = /\/id\/(\d+)/.exec(l.href ?? '');
    if (m) return m[1];
  }
  return null;
}

/**
 * 估算伤停对球队的影响（0~1 的胜率扣减）。
 *
 * 逻辑：
 *   场均 35 分钟以上的球员缺阵 ≈ 扣 12%
 *   场均 25~35 分钟 ≈ 扣 7%
 *   场均 15~25 分钟 ≈ 扣 3%
 *   场均 15 分钟以下 ≈ 扣 1%
 *
 * 多个球员叠加，但有上限（单队最多 25%）。
 */
export function impactWeight(stats, status) {
  if (!stats || stats.minutes === null) {
    // 没有统计数据时，按状态给一个保守估计
    const s = String(status ?? '').toLowerCase();
    if (/out|injured reserve/i.test(s)) return 0.03;
    if (/doubtful/i.test(s)) return 0.02;
    if (/questionable|day-to-day/i.test(s)) return 0.008;
    return 0;
  }

  const m = stats.minutes;
  let base;
  if (m >= 34) base = 0.12;
  else if (m >= 28) base = 0.08;
  else if (m >= 22) base = 0.045;
  else if (m >= 15) base = 0.025;
  else base = 0.01;

  // 按状态打折：Out 全额，Doubtful 70%，Questionable 35%
  const s = String(status ?? '').toLowerCase();
  let factor;
  if (/out|injured reserve|ir/i.test(s)) factor = 1.0;
  else if (/doubtful/i.test(s)) factor = 0.7;
  else if (/questionable|day-to-day/i.test(s)) factor = 0.35;
  else if (/probable/i.test(s)) factor = 0.1;
  else factor = 0;

  return base * factor;
}

/** 把一队的伤停列表聚合成总扣减（上限 25%）。 */
export function teamInjuryImpact(playersWithStats) {
  let total = 0;
  const detail = [];
  for (const p of playersWithStats) {
    const w = impactWeight(p.stats, p.status);
    if (w > 0) {
      total += w;
      detail.push({ name: p.name, status: p.status, minutes: p.stats?.minutes ?? null, weight: w });
    }
  }
  detail.sort((a, b) => b.weight - a.weight);
  return { penalty: Math.min(total, 0.25), detail };
}
