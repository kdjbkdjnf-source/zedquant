/**
 * 配置加载：.env + 环境变量，带类型转换与基本校验。
 * 不引入 dotenv 依赖，Node 20.6+ 自带 --env-file，但这里手写解析以便
 * 保证未安装依赖也能跑，并且允许环境变量覆盖文件值。
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const PATHS = {
  root: ROOT,
  data: resolve(ROOT, 'data'),
  logs: resolve(ROOT, 'logs'),
  reports: resolve(ROOT, 'reports'),
  state: resolve(ROOT, 'state'),
};

function parseEnvFile(file) {
  const out = {};
  if (!existsSync(file)) return out;
  for (const rawLine of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

const fileEnv = parseEnvFile(resolve(ROOT, '.env'));

function pick(key, fallback) {
  const v = process.env[key] ?? fileEnv[key];
  return v === undefined || v === '' ? fallback : v;
}

function num(key, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = pick(key, undefined);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`配置项 ${key} 不是合法数字: "${raw}"`);
  }
  if (n < min || n > max) {
    throw new Error(`配置项 ${key}=${n} 超出允许范围 [${min}, ${max}]`);
  }
  return n;
}

function bool(key, fallback) {
  const raw = pick(key, undefined);
  if (raw === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
}

function hhmm(key, fallback) {
  const raw = pick(key, fallback);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(raw)) {
    throw new Error(`配置项 ${key} 必须是 HH:MM 格式，当前为 "${raw}"`);
  }
  return raw;
}

export const config = {
  gate: {
    key: pick('GATE_KEY', ''),
    secret: pick('GATE_SECRET', ''),
    settle: pick('GATE_SETTLE', 'usdt').toLowerCase(),
    // 只用 BTC_USDT：30 USDT 下这是唯一能真正挂上止损的标的
    contract: pick('GATE_CONTRACT', 'BTC_USDT').toUpperCase(),
    host: pick('GATE_HOST', 'https://api.gateio.ws'),
    prefix: '/api/v4',
  },
  risk: {
    startEquityUsdt: num('START_EQUITY_USDT', 30, { min: 1 }),
    riskPerTradePct: num('RISK_PER_TRADE_PCT', 0.01, { min: 0.0005, max: 0.05 }),
    maxDailyLossPct: num('MAX_DAILY_LOSS_PCT', 0.03, { min: 0.005, max: 0.2 }),
    maxTotalDrawdownPct: num('MAX_TOTAL_DRAWDOWN_PCT', 0.2, { min: 0.05, max: 0.9 }),
    maxLeverage: num('MAX_LEVERAGE', 5, { min: 1, max: 20 }),
    // 往返手续费 0.15%，交易越频繁手续费吃掉越多。日内 3 笔已足够。
    maxTradesPerDay: num('MAX_TRADES_PER_DAY', 3, { min: 1, max: 50 }),
    maxConsecutiveLosses: num('MAX_CONSECUTIVE_LOSSES', 3, { min: 1, max: 20 }),
  },
  // 实盘执行参数：与"赌博参数"分开，避免为了求快把风控一起放大
  exec: {
    // 实际报给交易所的杠杆（逐仓）。必须 >= maxLeverage 才能开满预算。
    exchangeLeverage: num('EXCHANGE_LEVERAGE', 5, { min: 1, max: 75 }),
    maxOpenRiskPct: num('MAX_OPEN_RISK_PCT', 0.02, { min: 0.001, max: 0.05 }),
    // 止损单在交易所的最长挂单时间（秒）；0 = 一直有效
    stopExpirationSec: num('STOP_EXPIRATION_SEC', 0, { min: 0 }),
    // 成交后滑点保护：偏离信号价超过该比例则拒绝开仓
    maxSlippagePct: num('MAX_SLIPPAGE_PCT', 0.005, { min: 0.0005, max: 0.05 }),
    // 每日真实已实现亏损上限（占权益），独立于按权益算的日亏
    maxDailyRealizedLossPct: num('MAX_DAILY_REALIZED_LOSS_PCT', 0.05, { min: 0.005, max: 0.5 }),
    // 收盘前多少分钟强制清仓。用户 21:30 断电，必须在断电前平掉，
    // 否则夜间无人看管（交易所侧止损虽在，但第二天才知道结果）。
    // 设为 0 表示不强制清仓。
    closeBeforeEndMin: num('CLOSE_BEFORE_END_MIN', 10, { min: 0, max: 120 }),
  },
  schedule: {
    workStart: hhmm('WORK_START', '08:30'),
    workEnd: hhmm('WORK_END', '21:30'),
    timezone: pick('TIMEZONE', 'Asia/Shanghai'),
  },
  live: {
    enabled: bool('LIVE_TRADING_ENABLED', false),
  },
};

export function hasCredentials() {
  return Boolean(config.gate.key && config.gate.secret);
}
