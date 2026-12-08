/**
 * 候选号码组合生成（阶段 6）。
 *
 * 三条硬约束：
 *   1. 纯函数 + 确定性：同一个 (game, strategy, count, seed, params) 永远得到同一批号码。
 *      这样"这批号码哪来的"可以复现，开奖后能复盘，而不是每次点都不一样。
 *   2. 只产出候选，不产出"买了"。落到号码表里一律是 draft（见 shared/domain/tickets.js）。
 *   3. 不做任何"提升中奖机会"的暗示：策略只是结构约束（分区/奇偶/偏好），
 *      不读历史频次做加权——把冷热包装成算法能力属于伪预测，这里明确不做。
 *
 * 术语：一"注"（group）在双色球是 6 红 + 1 蓝，在快乐8选十是 10 个号码。
 */

const { GAME, GAME_META, isGame } = require('../constants/games');
const { isValidIssue } = require('../rules/registry');
const {
  crowdIndex,
  coldNumbers,
  consecutivePairs,
  hasArithmeticRun,
  sameTailPairs,
  CROWD_MODEL_VERSION,
} = require('./analysis');
const { normalizeAiTickets, CODE: AI_TICKET_CODE } = require('./ai-tickets');

const ALGORITHM_VERSION = 'candidate@1.0.0';

const STRATEGY = {
  RANDOM: 'random',
  BALANCED: 'balanced',
  PREFERENCE: 'preference',
  ANALYZED: 'analyzed',
  AI: 'ai',
};

const STRATEGY_META = {
  [STRATEGY.RANDOM]: {
    label: '随机',
    desc: '从号码池等概率抽取，每注互不相同。',
  },
  [STRATEGY.BALANCED]: {
    label: '分区均衡',
    desc: '按号码区间与奇偶做结构均衡，避免出现全小或全奇这类结构。',
  },
  [STRATEGY.PREFERENCE]: {
    label: '偏好约束',
    desc: '先满足你指定的必含/排除号码，余下随机补足。',
  },
  [STRATEGY.ANALYZED]: {
    label: '分析选号',
    desc: '在结构合格的前提下，挑「拥挤度最低」的组合：避开生日区扎堆，并可要求带冷门号。默认不限制连号、等差与上期重号。',
  },
  [STRATEGY.AI]: {
    label: 'AI 推荐',
    desc: '由 DeepSeek 按它自己的策略直接给出号码，不受和值、奇偶、连号、等差、上期重号等任何结构约束；代码只校验范围、个数与重复。',
  },
};

const CODE = {
  OK: 'OK',
  BAD_GAME: 'BAD_GAME',
  BAD_STRATEGY: 'BAD_STRATEGY',
  BAD_COUNT: 'BAD_COUNT',
  BAD_ISSUE: 'BAD_ISSUE',
  BAD_SEED: 'BAD_SEED',
  BAD_INCLUDE: 'BAD_INCLUDE',
  BAD_EXCLUDE: 'BAD_EXCLUDE',
  NO_ROOM: 'NO_ROOM',
  DUPLICATE_EXHAUSTED: 'DUPLICATE_EXHAUSTED',
  BAD_ANALYSIS: 'BAD_ANALYSIS',
  BAD_AI_TICKETS: 'BAD_AI_TICKETS',
};

const MIN_COUNT = 1;
const MAX_COUNT = 5;
const DEFAULT_COUNT = 3;
const MAX_EXCLUDE_NUMBERS = 30;
const MAX_ATTEMPTS_PER_GROUP = 80;

/* ---------------- 确定性随机源 ---------------- */

/** FNV-1a 32 位哈希：把任意种子文本折成 uint32 */
function hashSeed(input) {
  const text = String(input);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * mulberry32：小、快、可复现。
 * 不是密码学随机，这里也不需要——目的是"同种子同结果"，不是防预测。
 */
function createRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 规范化种子。
 * - 整数 / 数字字符串 → 折成 uint32
 * - 其他字符串（如 "batch-2026-11-05"）→ 哈希
 * - 缺省 → 随机生成，并把实际用到的种子回传，保证"用户能复现这一次"
 */
function normalizeSeed(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, seed: Math.floor(Math.random() * 4294967296) >>> 0, generated: true };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return { ok: false, message: '随机种子必须是有限数字或字符串' };
    return { ok: true, seed: Math.abs(Math.trunc(raw)) >>> 0, generated: false };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, seed: Math.floor(Math.random() * 4294967296) >>> 0, generated: true };
    if (/^\d+$/.test(trimmed)) return { ok: true, seed: Number(trimmed) >>> 0, generated: false };
    if (trimmed.length > 64) return { ok: false, message: '随机种子最长 64 字符' };
    return { ok: true, seed: hashSeed(trimmed), generated: false };
  }
  return { ok: false, message: '随机种子只支持数字或字符串' };
}

/* ---------------- 号码池与抽取 ---------------- */

function range(from, to) {
  const out = [];
  for (let n = from; n <= to; n += 1) out.push(n);
  return out;
}

function shuffle(list, rng) {
  const arr = list.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function pick(pool, k, rng) {
  return shuffle(pool, rng).slice(0, k);
}

function oddCount(list) {
  return list.filter((n) => n % 2 === 1).length;
}

function zoneSpread(list, zones) {
  const counts = zones.map(() => 0);
  for (const n of list) {
    for (let i = 0; i < zones.length; i += 1) {
      if (n >= zones[i][0] && n <= zones[i][1]) {
        counts[i] += 1;
        break;
      }
    }
  }
  return counts;
}

/**
 * 结构均衡评分：分区间越均匀、奇偶越接近目标，分越高。
 * 用"采样多个候选取最优"而不是构造式算法——构造式在奇偶与分区冲突时会失败，
 * 采样法永远不会产生非法组合，且仍然完全确定性（同 rng 同结果）。
 */
function bestBalanced(sampleFn, scoreFn, samples, rng) {
  let best = null;
  let bestScore = -Infinity;
  for (let i = 0; i < samples; i += 1) {
    const candidate = sampleFn(rng);
    const s = scoreFn(candidate);
    if (s > bestScore) {
      bestScore = s;
      best = candidate;
    }
  }
  return best;
}

function ssqZones() {
  return [
    [1, 11],
    [12, 22],
    [23, 33],
  ];
}

function kl8Zones() {
  return [
    [1, 20],
    [21, 40],
    [41, 60],
    [61, 80],
  ];
}

/* ---------------- 参数规范化 ---------------- */

function normalizeList(raw, { min, max, label, maxLen }) {
  if (raw === undefined || raw === null) return { ok: true, list: [] };
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[\s,，、]+/);
  const list = [];
  for (const item of arr) {
    if (item === '' || item === null || item === undefined) continue;
    const n = Number(item);
    if (!Number.isInteger(n) || n < min || n > max) {
      return { ok: false, code: label === 'include' ? CODE.BAD_INCLUDE : CODE.BAD_EXCLUDE, message: `${label === 'include' ? '必含' : '排除'}号码必须是 ${min}–${max} 的整数` };
    }
    if (!list.includes(n)) list.push(n);
  }
  if (list.length > maxLen) {
    return { ok: false, code: label === 'include' ? CODE.BAD_INCLUDE : CODE.BAD_EXCLUDE, message: `${label === 'include' ? '必含' : '排除'}号码最多 ${maxLen} 个` };
  }
  return { ok: true, list: list.sort((a, b) => a - b) };
}

/**
 * 参数快照：随批次一起存，保证"参数→结果"可复现。
 * 所有字段都是可 JSON 化的标量或数组，禁止函数/引用。
 */
function snapshotParams(game, params) {
  const p = params || {};
  const base = {
    include: Array.isArray(p.include) ? p.include.slice() : [],
    exclude: Array.isArray(p.exclude) ? p.exclude.slice() : [],
  };
  if (game === GAME.SSQ) base.blueFixed = Number.isInteger(p.blueFixed) ? p.blueFixed : null;
  return base;
}

/* ---------------- 单注生成 ---------------- */

function buildSsqGroup({ strategy, include, exclude, blueFixed, rng }) {
  const zones = ssqZones();
  const all = range(1, 33).filter((n) => !exclude.includes(n));
  const forced = include.filter((n) => !exclude.includes(n));
  const free = all.filter((n) => !forced.includes(n));
  const need = 6 - forced.length;
  if (need < 0) return null;
  if (free.length < need) return null;

  let red;
  if (strategy === STRATEGY.BALANCED) {
    red = bestBalanced(
      (r) => forced.concat(pick(free, need, r)).sort((a, b) => a - b),
      (candidate) => {
        const spread = zoneSpread(candidate, zones);
        const zoneCost = spread.reduce((acc, c) => acc + Math.abs(c - 2), 0);
        const oddCost = Math.abs(oddCount(candidate) - 3);
        return -(zoneCost * 2 + oddCost);
      },
      48,
      rng
    );
  } else {
    red = forced.concat(pick(free, need, rng)).sort((a, b) => a - b);
  }
  if (!red || red.length !== 6) return null;

  const bluePool = range(1, 16);
  const blue = Number.isInteger(blueFixed) && bluePool.includes(blueFixed) ? blueFixed : pick(bluePool, 1, rng)[0];
  return { numbers: { red, blue, kl8: [] } };
}

function buildKl8Group({ strategy, include, exclude, rng }) {
  const zones = kl8Zones();
  const all = range(1, 80).filter((n) => !exclude.includes(n));
  const forced = include.filter((n) => !exclude.includes(n));
  const free = all.filter((n) => !forced.includes(n));
  const need = 10 - forced.length;
  if (need < 0) return null;
  if (free.length < need) return null;

  let kl8;
  if (strategy === STRATEGY.BALANCED) {
    kl8 = bestBalanced(
      (r) => forced.concat(pick(free, need, r)).sort((a, b) => a - b),
      (candidate) => {
        const spread = zoneSpread(candidate, zones);
        const zoneCost = spread.reduce((acc, c, i) => acc + Math.abs(c - [3, 3, 2, 2][i]), 0);
        const oddCost = Math.abs(oddCount(candidate) - 5);
        return -(zoneCost * 2 + oddCost);
      },
      64,
      rng
    );
  } else {
    kl8 = forced.concat(pick(free, need, rng)).sort((a, b) => a - b);
  }
  if (!kl8 || kl8.length !== 10) return null;
  return { numbers: { red: [], blue: null, kl8 } };
}

/**
 * 兼顾的"代价"：为降拥挤度，必然有些注看起来不那么"均衡"。
 * 这里把代价量化出来给用户看，而不是只报喜。
 */
function summarizeTradeoff(game, groups) {
  const list = groups.map((g) => g.crowd.index);
  const sums = groups.map((g) => {
    const main = game === GAME.SSQ ? g.numbers.red : g.numbers.kl8;
    return main.reduce((acc, n) => acc + n, 0);
  });
  const withHigh = groups.filter((g) => {
    const main = game === GAME.SSQ ? g.numbers.red : g.numbers.kl8;
    return main.some((n) => n > 31);
  }).length;
  const withConsecutive = groups.filter((g) => {
    const main = game === GAME.SSQ ? g.numbers.red : g.numbers.kl8;
    return consecutivePairs(main).length > 0;
  }).length;

  const avg = Math.round((list.reduce((acc, n) => acc + n, 0) / list.length) * 10) / 10;
  return {
    avgCrowdIndex: avg,
    minCrowdIndex: Math.min(...list),
    maxCrowdIndex: Math.max(...list),
    withHighNumber: withHigh,
    withConsecutive,
    sumRange: [Math.min(...sums), Math.max(...sums)],
    note: '拥挤度越低，越不像大众会选的号码；代价是可能出现 32/33、连号这类"不好看"的组合。结构约束仍然满足。',
  };
}

/** 一组号码的规范化键，用于组间去重 */
function groupKey(game, numbers) {
  const list = game === GAME.SSQ ? numbers.red : numbers.kl8;
  const tail = game === GAME.SSQ ? `|${numbers.blue}` : '';
  return `${list.join(',')}${tail}`;
}

/** 界面展示用的号码文本：双色球 "01 02 … + 07"，快乐8 十个号 */
function displayTextOf(game, numbers) {
  if (game === GAME.SSQ) {
    return `${numbers.red.map((n) => String(n).padStart(2, '0')).join(' ')} + ${String(numbers.blue).padStart(2, '0')}`;
  }
  return numbers.kl8.map((n) => String(n).padStart(2, '0')).join(' ');
}

/* ---------------- 分析选号：拥挤度优化 ---------------- */

const ANALYSIS_DEFAULTS = {
  // 默认吃满本地全部历史（上限 3000 期）：样本越大，分位与冷号越稳。
  avoidPatterns: false,
  avoidRepeat: false,
  includeCold: 0,
  maxCrowdIndex: 92,
  window: 3000,
};

/** 冷号统计窗口：只能从这几个值里选（与统计页保持一致） */
const ANALYSIS_WINDOWS = [30, 50, 100, 200, 300, 1000, 3000];

/** 每注采多少个候选再挑最优；越大越"冷门"，也越慢（本地毫秒级） */
const ANALYSIS_SAMPLES = 600;

/** 线性插值分位（sorted 必须已升序） */
function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sorted[base + 1];
  if (next === undefined) return sorted[base];
  return sorted[base] + rest * (next - sorted[base]);
}

/**
 * 从历史推导"结构区间"，让分析选号真的依赖数据，而不是写死 75–130。
 * - 双色球：取近 window 期红球和值的 15%–85% 分位（实测样本）
 * - 快乐8：一注是 10 个号，但开奖是 20 个号，直接取开奖和值会偏大，
 *   所以用"10 选 10 个号的均值 ±1 个标准差"的理论区间（来源标注 theory）
 */
function deriveRanges(game, draws, window) {
  const list = (draws || []).filter((d) => d && d.numbers).slice(0, window);
  if (game === GAME.KL8) {
    const meta = GAME_META[GAME.KL8];
    const k = meta.count;
    const mean = (k * (meta.max + 1)) / 2;
    const variance = (k * (meta.max - k) * (meta.max + 1) * (meta.max - k + 1)) / ((meta.max - 1) * 12);
    const sd = Math.sqrt(variance);
    return {
      sumRange: [Math.round(mean - 1.04 * sd), Math.round(mean + 1.04 * sd)],
      sampleSize: list.length,
      source: 'theory',
    };
  }

  if (list.length < 20) return null; // 样本太少，分位数没有意义
  const sums = [];
  for (const d of list) {
    const main = mainOf(game, d.numbers);
    if (Array.isArray(main) && main.length) sums.push(main.reduce((a, n) => a + n, 0));
  }
  if (sums.length < 20) return null;
  const sorted = sums.slice().sort((a, b) => a - b);
  return {
    sumRange: [Math.floor(quantile(sorted, 0.15)), Math.ceil(quantile(sorted, 0.85))],
    sampleSize: sorted.length,
    source: 'history',
    median: Math.round(quantile(sorted, 0.5)),
  };
}

function normalizeAnalysisParams(game, raw, context) {
  const derived = context && context.derived ? context.derived : null;
  const src = raw || {};
  const meta = GAME_META[game];
  const count = game === GAME.SSQ ? meta.redCount : meta.count;
  const min = game === GAME.SSQ ? meta.redMin : meta.min;
  const max = game === GAME.SSQ ? meta.redMax : meta.max;

  // AI 顾问的"建议包含/避开"也走这里：之前只认 params.include，导致模型写的
  // include/exclude 被静默忽略（号码里照样出现"建议避开"的号）。
  const numberList = (value, maxLen) => {
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const raw2 of value) {
      const n = Number(raw2);
      if (!Number.isInteger(n) || n < min || n > max) continue;
      if (!out.includes(n)) out.push(n);
    }
    return out.slice(0, maxLen).sort((a, b) => a - b);
  };
  const adviceInclude = numberList(src.include, 3);
  const adviceExclude = numberList(src.exclude, 6).filter((n) => !adviceInclude.includes(n));

  const boolOr = (value, fallback) => (typeof value === 'boolean' ? value : fallback);

  const includeCold = src.includeCold === undefined || src.includeCold === null ? 0 : Number(src.includeCold);
  if (!Number.isInteger(includeCold) || includeCold < 0 || includeCold > 2) {
    return { ok: false, code: CODE.BAD_ANALYSIS, message: 'includeCold 只能是 0 / 1 / 2' };
  }

  const maxCrowdIndex =
    src.maxCrowdIndex === undefined || src.maxCrowdIndex === null
      ? ANALYSIS_DEFAULTS.maxCrowdIndex
      : Number(src.maxCrowdIndex);
  if (!Number.isFinite(maxCrowdIndex) || maxCrowdIndex < 0 || maxCrowdIndex > 100) {
    return { ok: false, code: CODE.BAD_ANALYSIS, message: 'maxCrowdIndex 需在 0–100 之间' };
  }

  const rangeOr = (value, fallback) => {
    if (value === undefined || value === null) return fallback;
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [a, b] = value.map(Number);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a > b) return null;
    return [Math.max(0, Math.trunc(a)), Math.min(max * count, Math.trunc(b))];
  };

  let window = src.window === undefined || src.window === null ? ANALYSIS_DEFAULTS.window : Number(src.window);
  if (!ANALYSIS_WINDOWS.includes(window)) {
    return { ok: false, code: CODE.BAD_ANALYSIS, message: 'window 只能是 30 / 50 / 100 / 200 / 300 / 1000 / 3000' };
  }

  const fallbackSum = game === GAME.SSQ ? [75, 130] : [300, 500];
  const derivedSum = derived && derived.sumRange ? derived.sumRange : null;
  const sumRange = rangeOr(src.sumRange, derivedSum || fallbackSum);
  if (!sumRange) {
    return { ok: false, code: CODE.BAD_ANALYSIS, message: 'sumRange 需要 [最小, 最大] 且最小 ≤ 最大' };
  }
  const sumSource = src.sumRange ? 'user' : derivedSum ? derived.source : 'default';

  const oddRange = rangeOr(src.oddRange, game === GAME.SSQ ? [2, 4] : [4, 6]);
  if (!oddRange || oddRange[1] > count) {
    return { ok: false, code: CODE.BAD_ANALYSIS, message: `oddRange 需要 [最小, 最大]，上限不超过 ${count}` };
  }

  return {
    ok: true,
    params: {
      avoidPatterns: boolOr(src.avoidPatterns, ANALYSIS_DEFAULTS.avoidPatterns),
      avoidRepeat: boolOr(src.avoidRepeat, ANALYSIS_DEFAULTS.avoidRepeat),
      includeCold,
      maxCrowdIndex: Math.round(maxCrowdIndex),
      window,
      sumRange,
      oddRange,
      include: adviceInclude,
      exclude: adviceExclude,
      rangeSource: {
        sum: sumSource,
        sumSample: derived ? derived.sampleSize : 0,
        sumMedian: derived && derived.median ? derived.median : null,
        odd: src.oddRange ? 'user' : 'default',
      },
    },
  };
}

function mainOf(game, numbers) {
  return game === GAME.SSQ ? numbers.red : numbers.kl8;
}

function overlapCount(a, b) {
  const set = new Set(a);
  return b.filter((n) => set.has(n)).length;
}

/** 结构硬约束：不满足就整注丢弃，而不是"稍微调整"（避免调到不合法） */
function passesAnalysis(game, numbers, analysis, coldSet, prevSet, includeSet) {
  const main = mainOf(game, numbers);
  const sum = main.reduce((acc, n) => acc + n, 0);
  if (sum < analysis.sumRange[0] || sum > analysis.sumRange[1]) return false;

  const odd = main.filter((n) => n % 2 === 1).length;
  if (odd < analysis.oddRange[0] || odd > analysis.oddRange[1]) return false;

  // 显式"必含"优先于"避开上期"这条软偏好：
  // 若 AI 要求包含 9、而上期正好开了 9，不能因此把整批判死（否则永远无解）。
  if (analysis.avoidRepeat && prevSet.size) {
    const repeats = main.filter((n) => prevSet.has(n) && !(includeSet && includeSet.has(n)));
    if (repeats.length) return false;
  }

  if (analysis.avoidPatterns) {
    // 阈值必须随号码个数放大：快乐8 选 10 个号，同尾/连号本来就是常态，
    // 用双色球的 6 号阈值会把绝大多数合法组合误杀（踩过这个坑）。
    const isSsq = game === GAME.SSQ;
    if (consecutivePairs(main).length > (isSsq ? 1 : 2)) return false;
    if (hasArithmeticRun(main, isSsq ? 4 : 5)) return false;
    if (sameTailPairs(main) > (isSsq ? 1 : 2)) return false;
  }

  if (analysis.includeCold > 0) {
    const hits = main.filter((n) => coldSet.has(n)).length;
    if (hits < analysis.includeCold) return false;
  }
  return true;
}

/**
 * 采 260 个候选，逐个丢掉不合格的，再取拥挤度最低的那个。
 * 组间再做一次"重合度"限制，避免两注只差一个号（那等于把钱押在一个形状上）。
 */
const SUM_CENTER = { [GAME.SSQ]: 100, [GAME.KL8]: 400 };
/** 和值偏离的惩罚系数：每偏离 10 点，多算 2.5 分（等价于"拥挤 2.5 点"） */
const SUM_DEVIATION_WEIGHT = 0.25;

function buildAnalyzedGroup(options) {
  const { game, rng, include, exclude, blueFixed, analysis, coldSet, prevSet, previousDraw, chosen } = options;
  const maxOverlap = game === GAME.SSQ ? 3 : 6;
  const center = SUM_CENTER[game];
  const stats = { sampled: 0, structurePassed: 0, overlapRejected: 0, crowdRejected: 0 };
  const includeSet = new Set(include);
  let best = null;

  // 把"上期号码"直接从上号池里剔掉，而不是每抽一组再判一次：
  // 快乐8 上期有 20 个号，事后拒绝的通过率只有 0.7%，采样 600 次也出不了几组。
  // include 里明确要求的号不受影响（用户显式指定优先）。
  let poolExclude = exclude;
  if (analysis.avoidRepeat && prevSet.size) {
    const keep = new Set(include);
    poolExclude = Array.from(new Set(exclude.concat(Array.from(prevSet).filter((n) => !keep.has(n)))));
  }

  for (let i = 0; i < ANALYSIS_SAMPLES; i += 1) {
    const built =
      game === GAME.SSQ
        ? buildSsqGroup({ strategy: STRATEGY.RANDOM, include, exclude: poolExclude, blueFixed, rng })
        : buildKl8Group({ strategy: STRATEGY.RANDOM, include, exclude: poolExclude, rng });
    if (!built) break;
    stats.sampled += 1;

    const main = mainOf(game, built.numbers);
    if (!passesAnalysis(game, built.numbers, analysis, coldSet, prevSet, includeSet)) continue;
    stats.structurePassed += 1;
    if (chosen.some((prev) => overlapCount(prev, main) > maxOverlap)) {
      stats.overlapRejected += 1;
      continue;
    }

    const crowd = crowdIndex(game, built.numbers, { previousDraw });
    if (!crowd.ok) continue;
    if (crowd.index > analysis.maxCrowdIndex) {
      stats.crowdRejected += 1;
      continue;
    }

    // 纯取最冷会让每注都挤到"全大号"那一角，结构就崩了。
    // 所以目标函数是「拥挤度 + 和值偏离惩罚」——这就是"两者兼顾"的具体含义。
    const sum = main.reduce((acc, n) => acc + n, 0);
    const objective = crowd.index + Math.abs(sum - center) * SUM_DEVIATION_WEIGHT;

    if (!best || objective < best.objective) {
      best = { numbers: built.numbers, crowd, objective: Math.round(objective * 10) / 10 };
    }
  }
  return { picked: best, stats };
}

/* ---------------- 对外主函数 ---------------- */

/**
 * 生成候选组合。
 * @param {object} input
 * @param {'ssq'|'kl8'} input.game
 * @param {'random'|'balanced'|'preference'} [input.strategy]
 * @param {number} [input.count] 1–5，默认 3
 * @param {string} [input.targetIssue] 目标期号（可选，仅记录）
 * @param {number|string} [input.seed] 随机种子；不传则自动生成并回传
 * @param {{include?:number[], exclude?:number[], blueFixed?:number}} [input.params]
 * @param {string} [input.complianceState] 记录生成时的闸门状态
 * @returns {{ok:boolean, code:string, message?:string, batch?:object}}
 */
function generateCandidates(input) {
  const src = input || {};
  const game = src.game;
  if (!isGame(game)) {
    return { ok: false, code: CODE.BAD_GAME, message: '只支持双色球（ssq）与快乐8选十（kl8）' };
  }

  const strategy = src.strategy || STRATEGY.RANDOM;
  if (!Object.values(STRATEGY).includes(strategy)) {
    return { ok: false, code: CODE.BAD_STRATEGY, message: '策略只能是 random / balanced / preference / analyzed / ai' };
  }

  const count = src.count === undefined || src.count === null ? DEFAULT_COUNT : Number(src.count);
  if (!Number.isInteger(count) || count < MIN_COUNT || count > MAX_COUNT) {
    return { ok: false, code: CODE.BAD_COUNT, message: `注数需为 ${MIN_COUNT}–${MAX_COUNT} 的整数` };
  }

  let targetIssue = null;
  if (src.targetIssue !== undefined && src.targetIssue !== null && src.targetIssue !== '') {
    const issue = String(src.targetIssue).trim();
    if (!isValidIssue(issue)) {
      return { ok: false, code: CODE.BAD_ISSUE, message: '目标期号需为 7 位数字，如 2026127' };
    }
    targetIssue = issue;
  }

  const meta = GAME_META[game];
  const numberMin = game === GAME.SSQ ? meta.redMin : meta.min;
  const numberMax = game === GAME.SSQ ? meta.redMax : meta.max;
  const need = game === GAME.SSQ ? meta.redCount : meta.count;

  const params = src.params || {};
  const inc = normalizeList(params.include, {
    min: numberMin,
    max: numberMax,
    label: 'include',
    maxLen: need,
  });
  if (!inc.ok) return inc;

  const exc = normalizeList(params.exclude, {
    min: numberMin,
    max: numberMax,
    label: 'exclude',
    maxLen: MAX_EXCLUDE_NUMBERS,
  });
  if (!exc.ok) return exc;

  const conflict = inc.list.filter((n) => exc.list.includes(n));
  if (conflict.length) {
    return { ok: false, code: CODE.BAD_INCLUDE, message: `号码 ${conflict.join('、')} 同时出现在必含与排除里` };
  }

  if (inc.list.length > need) {
    return { ok: false, code: CODE.NO_ROOM, message: `必含号码最多 ${need} 个` };
  }
  const available = numberMax - numberMin + 1 - exc.list.length;
  if (available < need) {
    return { ok: false, code: CODE.NO_ROOM, message: '排除的号码太多，剩余号码不足以组成一注' };
  }

  const seedRes = normalizeSeed(src.seed);
  if (!seedRes.ok) {
    return { ok: false, code: CODE.BAD_SEED, message: seedRes.message };
  }
  const rng = createRng(seedRes.seed);

  /**
   * AI 推荐：号码由模型给出，代码只做合法性与去重校验（docs/decisions.md D41）。
   * 刻意不套和值/奇偶/连号/等差/上期重号等任何条件——要的就是模型自己的策略。
   * 模型给的号码原文会随批次一起入库，开奖后可以直接复盘；种子只用于批次标识。
   */
  if (strategy === STRATEGY.AI) {
    const aiMeta = src.ai && typeof src.ai === 'object' ? src.ai : {};
    const normalized = normalizeAiTickets(game, src.aiTickets);
    if (!normalized.ok) {
      return {
        ok: false,
        code: CODE.BAD_AI_TICKETS,
        message: `AI 没有给出可用号码：${normalized.warnings[0] || '返回为空'}`,
        warnings: normalized.warnings,
      };
    }
    if (normalized.tickets.length < count) {
      return {
        ok: false,
        code: CODE.BAD_AI_TICKETS,
        message: `AI 只给出 ${normalized.tickets.length} 注有效号码（要求 ${count} 注）。${
          normalized.warnings[0] ? `${normalized.warnings[0]}；` : ''
        }再点一次通常就好了`,
        warnings: normalized.warnings,
      };
    }

    const groups = normalized.tickets.slice(0, count).map((t, i) => ({
      index: i,
      numbers: t.numbers,
      key: t.key,
      displayText: displayTextOf(game, t.numbers),
    }));

    return {
      ok: true,
      code: CODE.OK,
      batch: {
        algorithmVersion: ALGORITHM_VERSION,
        game,
        strategy,
        count: groups.length,
        randomSeed: seedRes.seed,
        seedGenerated: seedRes.generated,
        parameterSnapshot: snapshotParams(game, params),
        targetIssue,
        complianceState: src.complianceState || null,
        createdAt: (src.now instanceof Date ? src.now : new Date()).toISOString(),
        analysis: null,
        crowdSummary: null,
        tradeoff: null,
        ai: {
          source: 'model',
          model: aiMeta.model || null,
          promptVersion: aiMeta.promptVersion || null,
          strategy: aiMeta.strategy || null,
          rationale: aiMeta.rationale || '',
          sampleSize: Number(aiMeta.sampleSize) || 0,
          usage: aiMeta.usage || null,
          costCny: typeof aiMeta.costCny === 'number' ? aiMeta.costCny : null,
          dropped: normalized.dropped,
          warnings: normalized.warnings.concat(Array.isArray(aiMeta.warnings) ? aiMeta.warnings : []),
        },
        groups,
      },
    };
  }

  const groups = [];
  const seen = new Set();
  const chosen = [];
  const buildGroup = game === GAME.SSQ ? buildSsqGroup : buildKl8Group;

  const isAnalyzed = strategy === STRATEGY.ANALYZED;
  const previousDraw = src.previousDraw || null;
  let analysisParams = null;
  let coldList = [];
  let coldSet = new Set();
  let prevSet = new Set();

  if (isAnalyzed) {
    const recent = src.recentDraws || [];
    // 先用历史算"常见形态区间"，再让用户参数覆盖它
    const derived = deriveRanges(game, recent, Number((src.analysis && src.analysis.window) || ANALYSIS_DEFAULTS.window));
    const normalized = normalizeAnalysisParams(game, src.analysis, { derived });
    if (!normalized.ok) return normalized;
    analysisParams = normalized.params;

    const coldInfo = coldNumbers(game, recent, analysisParams.window);
    if (!coldInfo.ok) return coldInfo;
    coldList = coldInfo.cold;
    coldSet = new Set(coldList);

    // "0 次出现"的号常常不足（双色球近 100 期以上通常为 0 个）。
    // 要求带 1–2 个冷号时，用"遗漏最久"的号补足，而不是直接判失败——
    // 否则模型只要写 includeCold:1，整次推荐就会报"组合不足"。
    const requestedCold = analysisParams.includeCold;
    let coldFallback = [];
    if (requestedCold > coldList.length) {
      const pool = (coldInfo.omission || [])
        .map((x) => x.n)
        .filter((n) => !coldList.includes(n));
      coldFallback = pool.slice(0, requestedCold - coldList.length);
      coldList = coldList.concat(coldFallback);
      coldSet = new Set(coldList);
    }
    // 连历史都没有时只能降到 0，并在批次里如实记录
    analysisParams.coldPool = {
      requested: requestedCold,
      available: coldList.length,
      fallback: coldFallback,
      note:
        coldFallback.length > 0
          ? `窗口内"一次未出现"的号只有 ${requestedCold - coldFallback.length} 个，其余用遗漏最久的号补足`
          : null,
    };
    if (requestedCold > coldList.length) {
      analysisParams.includeCold = coldList.length;
    }

    // 样本量要如实记录：只有 10 期时说"近 30 期"就是不诚实
    analysisParams.sampleSize = Math.min(recent.length, analysisParams.window);
    analysisParams.availableDraws = recent.length;
    analysisParams.dataSufficient = recent.length >= analysisParams.window;

    if (previousDraw && previousDraw.numbers) {
      prevSet = new Set(mainOf(game, previousDraw.numbers));
    }
  }

  // 把 AI 顾问给的"建议包含/避开"并入实际生效的必含/排除（用户显式填的优先保留，
  // 两者取并集；冲突时以 include 为准）。合完必须重新做一次可行性校验。
  if (isAnalyzed && analysisParams) {
    const extraInc = (analysisParams.include || []).filter((n) => !inc.list.includes(n));
    if (extraInc.length) inc.list = inc.list.concat(extraInc).sort((a, b) => a - b);

    const extraExc = (analysisParams.exclude || []).filter(
      (n) => !inc.list.includes(n) && !exc.list.includes(n)
    );
    if (extraExc.length) exc.list = exc.list.concat(extraExc).sort((a, b) => a - b);

    if (inc.list.length > need) {
      return {
        ok: false,
        code: CODE.NO_ROOM,
        message: `必含号码过多（顾问建议 + 你填的共 ${inc.list.length} 个，最多 ${need} 个）`,
      };
    }
    if (numberMax - numberMin + 1 - exc.list.length < need) {
      return { ok: false, code: CODE.NO_ROOM, message: '排除的号码太多，剩余号码不足以组成一注' };
    }
  }

  const funnel = { sampled: 0, structurePassed: 0, overlapRejected: 0, crowdRejected: 0 };

  for (let i = 0; i < count; i += 1) {
    let built = null;

    if (isAnalyzed) {
      const { picked, stats } = buildAnalyzedGroup({
        game,
        rng,
        include: inc.list,
        exclude: exc.list,
        blueFixed: params.blueFixed,
        analysis: analysisParams,
        coldSet,
        prevSet,
        previousDraw,
        chosen,
      });
      for (const key of Object.keys(funnel)) funnel[key] += stats[key] || 0;
      if (picked) {
        built = {
          numbers: picked.numbers,
          key: groupKey(game, picked.numbers),
          crowd: picked.crowd,
          objective: picked.objective,
        };
      }
    } else {
      let attempts = 0;
      while (attempts < MAX_ATTEMPTS_PER_GROUP) {
      attempts += 1;
      const candidate = buildGroup({
        strategy,
        include: inc.list,
        exclude: exc.list,
        blueFixed: params.blueFixed,
        rng,
      });
      if (!candidate) break;
      const key = groupKey(game, candidate.numbers);
      if (seen.has(key)) continue;
        built = { ...candidate, key };
        break;
      }
    }

    if (!built) {
      return {
        ok: false,
        code: CODE.DUPLICATE_EXHAUSTED,
        message: isAnalyzed
          ? '当前分析条件太紧（和值区间/奇偶/冷号/避开模式），可生成的合法组合不足。请放宽条件或减少注数。'
          : groups.length === 0
          ? '当前约束下无法生成合法号码，请放宽必含/排除条件'
          : '当前约束下可生成的组合不足，请减少注数或放宽约束',
      };
    }
    seen.add(built.key);
    chosen.push(mainOf(game, built.numbers));
    groups.push({
      index: i,
      numbers: built.numbers,
      key: built.key,
      displayText: displayTextOf(game, built.numbers),
      ...(built.crowd
        ? {
            crowd: {
              index: built.crowd.index,
              level: built.crowd.level,
              levelText: built.crowd.levelText,
              factors: built.crowd.factors.map((f) => f.label),
            },
            ...(typeof built.objective === 'number' ? { objective: built.objective } : {}),
          }
        : {}),
    });
  }

  return {
    ok: true,
    code: CODE.OK,
    batch: {
      algorithmVersion: ALGORITHM_VERSION,
      game,
      strategy,
      count,
      randomSeed: seedRes.seed,
      seedGenerated: seedRes.generated,
      parameterSnapshot: snapshotParams(game, { ...params, include: inc.list, exclude: exc.list }),
      targetIssue,
      complianceState: src.complianceState || null,
      createdAt: (src.now instanceof Date ? src.now : new Date()).toISOString(),
      analysis: isAnalyzed
        ? {
            ...analysisParams,
            coldNumbers: coldList,
            coldPool: analysisParams.coldPool || null,
            crowdModelVersion: CROWD_MODEL_VERSION,
            sampleCount: ANALYSIS_SAMPLES,
            funnel,
            previousIssue: previousDraw ? previousDraw.issue || null : null,
          }
        : null,
      crowdSummary: isAnalyzed
        ? groups.map((g) => ({
            index: g.index,
            crowdIndex: g.crowd.index,
            level: g.crowd.level,
            levelText: g.crowd.levelText,
            reasons: g.crowd.factors,
          }))
        : null,
      tradeoff: isAnalyzed ? summarizeTradeoff(game, groups) : null,
      groups,
    },
  };
}

/**
 * 批次完整性自检：用于导入历史批次、以及"复现校验"。
 * 只做结构校验，不判奖。
 */
function verifyBatch(batch) {
  if (!batch || typeof batch !== 'object') {
    return { ok: false, code: 'BATCH_INVALID', message: '批次数据为空' };
  }
  if (!isGame(batch.game)) {
    return { ok: false, code: 'BATCH_INVALID', message: '批次彩种不合法' };
  }
  if (batch.algorithmVersion !== ALGORITHM_VERSION) {
    return {
      ok: false,
      code: 'ALGORITHM_VERSION_MISMATCH',
      message: `批次算法版本为 ${batch.algorithmVersion || '(空)'}，当前为 ${ALGORITHM_VERSION}`,
    };
  }
  if (!Array.isArray(batch.groups) || !batch.groups.length) {
    return { ok: false, code: 'BATCH_INVALID', message: '批次没有号码组' };
  }
  const seen = new Set();
  for (const g of batch.groups) {
    const n = g && g.numbers;
    const list = batch.game === GAME.SSQ ? n && n.red : n && n.kl8;
    if (!Array.isArray(list) || !list.length) {
      return { ok: false, code: 'BATCH_INVALID', message: '存在空号码组' };
    }
    const key = groupKey(batch.game, n);
    if (seen.has(key)) {
      return { ok: false, code: 'GROUP_DUPLICATED', message: '批次内存在重复号码组' };
    }
    seen.add(key);
  }
  return { ok: true, code: 'OK' };
}

/**
 * 用一期开奖结果回看批次命中情况（描述性，不判奖、不算钱）。
 * 判奖仍只走 shared/rules/judge.js。
 */
function reviewBatch(batch, draw) {
  if (!batch || !draw) {
    return { ok: false, code: 'NO_DRAW', message: '缺少批次或开奖数据' };
  }
  if (batch.game !== draw.game) {
    return { ok: false, code: 'GAME_MISMATCH', message: '批次与开奖彩种不一致' };
  }
  const isSsq = batch.game === GAME.SSQ;
  const drawRed = isSsq ? draw.numbers.red || [] : draw.numbers.kl8 || [];
  const drawBlue = isSsq ? draw.numbers.blue : null;

  const groups = (batch.groups || []).map((g) => {
    const list = isSsq ? g.numbers.red : g.numbers.kl8;
    const matched = list.filter((n) => drawRed.includes(n));
    const blueHit = isSsq && drawBlue !== null && drawBlue !== undefined ? g.numbers.blue === drawBlue : null;
    return {
      index: g.index,
      mainHits: matched.length,
      matched,
      blueHit,
      totalHits: matched.length + (blueHit ? 1 : 0),
    };
  });

  const best = groups.reduce((acc, g) => (acc === null || g.totalHits > acc.totalHits ? g : acc), null);
  return {
    ok: true,
    game: batch.game,
    issue: draw.issue,
    groups,
    best,
    note: '这是候选组合与开奖号码的重合情况，不代表已购买，也不构成任何预测结论。',
  };
}

module.exports = {
  ALGORITHM_VERSION,
  STRATEGY,
  STRATEGY_META,
  CODE,
  DEFAULT_COUNT,
  MIN_COUNT,
  MAX_COUNT,
  generateCandidates,
  verifyBatch,
  reviewBatch,
  normalizeSeed,
  createRng,
  hashSeed,
  groupKey,
};
