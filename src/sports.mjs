/**
 * 体育数据源：用 ESPN 公开 API 获取赛程、战绩、伤停和真实赔率。
 *
 * 关键突破：ESPN 的 core API 含 DraftKings 赔率（moneyline/spread/overUnder），
 * 这让我能算出"市场隐含概率"，从而判断预测市场的盘口是否划算。
 *
 * 数据链条：
 *   ESPN scoreboard  → 今日赛事 + 队伍战绩
 *   ESPN core events → 单场详情（含 odds 引用）
 *   ESPN core odds   → DraftKings 真实赔率
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
const TIMEOUT = 15000;

async function getJSON(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

export const LEAGUES = {
  nba: { sport: 'basketball', league: 'nba', name: 'NBA', type: 'moneyline' },
  nfl: { sport: 'football', league: 'nfl', name: 'NFL', type: 'moneyline' },
  mlb: { sport: 'baseball', league: 'mlb', name: 'MLB', type: 'moneyline' },
  nhl: { sport: 'hockey', league: 'nhl', name: 'NHL', type: 'moneyline' },
  epl: { sport: 'soccer', league: 'eng.1', name: '英超', type: 'three-way' },
  laliga: { sport: 'soccer', league: 'esp.1', name: '西甲', type: 'three-way' },
  seriea: { sport: 'soccer', league: 'ita.1', name: '意甲', type: 'three-way' },
  bundesliga: { sport: 'soccer', league: 'ger.1', name: '德甲', type: 'three-way' },
  ucl: { sport: 'soccer', league: 'uefa.champions', name: '欧冠', type: 'three-way' },
};

/** 美式赔率转小数赔率。例如 -150 → 1.667，+130 → 2.30 */
export function americanToDecimal(american) {
  const a = Number(american);
  if (!Number.isFinite(a)) return null;
  if (a === 0) return null;
  return a > 0 ? 1 + a / 100 : 1 + 100 / Math.abs(a);
}

/** 小数赔率转隐含概率（未去抽水）。 */
export function decimalToProb(dec) {
  return dec && dec > 1 ? 1 / dec : null;
}

/** 去掉抽水后的真实概率（比例法）。 */
export function removeVig(probs) {
  const valid = probs.filter((p) => p > 0 && Number.isFinite(p));
  const sum = valid.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) return probs;
  return probs.map((p) => (p > 0 && Number.isFinite(p) ? p / sum : null));
}

/**
 * 获取某联赛今日/指定日期的赛事。
 * @returns 赛事数组，每项含队伍、战绩、状态
 */
export async function fetchScoreboard(leagueKey, dateStr) {
  const lg = LEAGUES[leagueKey];
  if (!lg) throw new Error(`未知联赛: ${leagueKey}`);
  const dates = dateStr ? `?dates=${dateStr.replace(/-/g, '')}` : '';
  const url = `https://site.api.espn.com/apis/site/v2/sports/${lg.sport}/${lg.league}/scoreboard${dates}`;
  const data = await getJSON(url);

  return (data.events ?? []).map((e) => {
    const comp = e.competitions?.[0] ?? {};
    const competitors = (comp.competitors ?? []).map((c) => ({
      id: c.id,
      name: c.team?.displayName ?? c.team?.name,
      abbr: c.team?.abbreviation,
      homeAway: c.homeAway,
      score: c.score,
      winner: c.winner,
      record: c.records?.[0]?.summary ?? null,
      form: c.form ?? null,
    }));
    return {
      id: e.id,
      name: e.name,
      shortName: e.shortName,
      date: e.date,
      status: e.status?.type?.description,
      completed: e.status?.type?.completed === true,
      competitors,
    };
  });
}

/** 获取单场赔率（DraftKings 等 provider）。 */
export async function fetchOdds(leagueKey, eventId) {
  const lg = LEAGUES[leagueKey];
  const base = `https://sports.core.api.espn.com/v2/sports/${lg.sport}/leagues/${lg.league}/events/${eventId}/competitions/${eventId}/odds`;
  const data = await getJSON(base);
  const items = data.items ?? [];
  return items.map((o) => {
    const provider = o.provider?.name ?? 'unknown';
    const home = o.homeTeamOdds;
    const away = o.awayTeamOdds;
    return {
      provider,
      details: o.details,
      overUnder: o.overUnder,
      spread: o.spread,
      homeMoneyline: home?.moneyLine ?? null,
      awayMoneyline: away?.moneyLine ?? null,
      homeSpreadOdds: home?.spreadOdds ?? null,
      awaySpreadOdds: away?.spreadOdds ?? null,
      homeFavorite: home?.favorite === true,
      awayFavorite: away?.favorite === true,
      overOdds: o.overOdds,
      underOdds: o.underOdds,
    };
  });
}

/**
 * 把一场比赛的赔率整理成"市场隐含胜率"。
 * @returns { homeProb, awayProb, drawProb, vigPct, provider }
 */
export function impliedProbabilities(odds) {
  if (!odds) return null;
  const homeDec = americanToDecimal(odds.homeMoneyline);
  const awayDec = americanToDecimal(odds.awayMoneyline);
  if (!homeDec || !awayDec) return null;

  const rawHome = decimalToProb(homeDec);
  const rawAway = decimalToProb(awayDec);
  const vig = rawHome + rawAway - 1;
  const [homeProb, awayProb] = removeVig([rawHome, rawAway]);

  return {
    provider: odds.provider,
    homeDec, awayDec,
    homeProb, awayProb,
    vigPct: vig * 100,
    overUnder: odds.overUnder,
    spread: odds.spread,
  };
}

/** 获取队伍近期战绩与主场优势，用于独立估计。 */
export async function fetchTeamForm(leagueKey, teamId) {
  const lg = LEAGUES[leagueKey];
  const url = `https://sports.core.api.espn.com/v2/sports/${lg.sport}/leagues/${lg.league}/seasons/2027/types/2/teams/${teamId}/record`;
  try {
    const data = await getJSON(url);
    const items = data.items ?? [];
    return items.map((it) => ({ name: it.name, summary: it.summary }));
  } catch {
    return [];
  }
}
