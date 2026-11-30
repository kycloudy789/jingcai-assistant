/**
 * 把本地全量开奖压缩成"分析摘要"，供 AI 决策使用。
 *
 * 为什么不是把几千期号码直接丢给模型：
 *   1. 3000 期双色球 ≈ 30 万 tokens，一次要几美元，纯属浪费；
 *   2. 模型看原始号码只会编故事（"冷热交替""即将回补"），这是本项目明确拒绝的。
 * 所以这里只给**结构化统计事实**（频次、遗漏、和值分位、奇偶、分区、连号率、上期重号），
 * 外加最近 8 期的号码原文——足够让模型"判断形态"，又不会诱导它做伪预测。
 */

const { GAME, GAME_META } = require('../constants/games');

const pad2 = (n) => String(n).padStart(2, '0');

function mainOf(game, numbers) {
  if (!numbers) return [];
  return game === GAME.SSQ ? numbers.red || [] : numbers.kl8 || [];
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sorted[base + 1];
  if (next === undefined) return sorted[base];
  return sorted[base] + rest * (next - sorted[base]);
}

function displayNumbers(game, numbers) {
  const main = mainOf(game, numbers);
  const body = main.map(pad2).join(' ');
  if (game === GAME.SSQ && numbers.blue !== null && numbers.blue !== undefined) {
    return `${body} + ${pad2(numbers.blue)}`;
  }
  return body;
}

/**
 * @param {'ssq'|'kl8'} game
 * @param {Array} draws 已按新→旧排序的开奖记录（localStorage 里的原样）
 * @param {{window?:number}} [options] window=0/省略 表示用全部历史做统计
 */
function buildBrief(game, draws, options = {}) {
  const meta = GAME_META[game];
  const all = (Array.isArray(draws) ? draws : []).filter((d) => d && d.numbers);
  const window = Number(options.window) > 0 ? Number(options.window) : all.length;
  const list = all.slice(0, window);

  if (!list.length) {
    return { ok: false, code: 'NO_DRAWS', message: '本机还没有开奖数据，先加载开奖' };
  }

  const max = game === GAME.SSQ ? meta.redMax : meta.max;
  const min = game === GAME.SSQ ? meta.redMin : meta.min;
  const count = game === GAME.SSQ ? meta.redCount : meta.count;

  // 频次与遗漏（遗漏 = 距今多少期没出现）
  const freq = new Map();
  for (let n = min; n <= max; n += 1) freq.set(n, { number: n, count: 0, omission: list.length });
  list.forEach((d, idx) => {
    for (const n of mainOf(game, d.numbers)) {
      const row = freq.get(n);
      if (!row) continue;
      row.count += 1;
      if (row.omission === list.length) row.omission = idx;
    }
  });
  const rows = Array.from(freq.values());
  const hot = rows.slice().sort((a, b) => b.count - a.count || a.number - b.number).slice(0, 6);
  const cold = rows.slice().sort((a, b) => a.count - b.count || a.number - b.number).slice(0, 6);
  const omissionTop = rows
    .slice()
    .sort((a, b) => b.omission - a.omission || a.number - b.number)
    .slice(0, 8);

  // 和值：双色球用真实 6 红和值分位；快乐8 一注 10 个号，开奖是 20 个号，
  // 直接取开奖和值会偏大一倍，所以给"10 个号的理论分布"。
  let sum;
  if (game === GAME.SSQ) {
    const sums = list.map((d) => mainOf(game, d.numbers).reduce((a, n) => a + n, 0)).sort((a, b) => a - b);
    sum = {
      source: 'history',
      p10: Math.round(quantile(sums, 0.1)),
      p50: Math.round(quantile(sums, 0.5)),
      p90: Math.round(quantile(sums, 0.9)),
      min: sums[0],
      max: sums[sums.length - 1],
    };
  } else {
    const mean = (count * (max + 1)) / 2;
    const variance = (count * (max - count) * (max + 1)) / 12;
    const sd = Math.sqrt(variance);
    sum = {
      source: 'theory',
      p10: Math.round(mean - 1.28 * sd),
      p50: Math.round(mean),
      p90: Math.round(mean + 1.28 * sd),
      min: Math.round(mean - 1.96 * sd),
      max: Math.round(mean + 1.96 * sd),
    };
  }

  // 奇偶：双色球按 6 红真实分布；快乐8 按 10 个号的理论均值
  let oddCommon = Math.round(count / 2);
  if (game === GAME.SSQ) {
    const tally = new Map();
    for (const d of list) {
      const odd = mainOf(game, d.numbers).filter((n) => n % 2 === 1).length;
      tally.set(odd, (tally.get(odd) || 0) + 1);
    }
    oddCommon = Array.from(tally.entries()).sort((a, b) => b[1] - a[1])[0][0];
  }

  // 分区：双色球三区（1–11/12–22/23–33）；快乐8 四区（每 20 个号一区）
  const zoneCount = game === GAME.SSQ ? 3 : 4;
  const zoneSize = Math.ceil(max / zoneCount);
  const zoneAvg = new Array(zoneCount).fill(0);
  let brokenZoneDraws = 0;
  for (const d of list) {
    const z = new Array(zoneCount).fill(0);
    for (const n of mainOf(game, d.numbers)) {
      const idx = Math.min(zoneCount - 1, Math.floor((n - 1) / zoneSize));
      z[idx] += 1;
      zoneAvg[idx] += 1;
    }
    if (z.some((c) => c === 0)) brokenZoneDraws += 1;
  }
  const zones = zoneAvg.map((v) => Math.round((v / list.length) * 10) / 10);

  // 连号率与"与上期重号"均值
  let withConsecutive = 0;
  for (const d of list) {
    const arr = mainOf(game, d.numbers).slice().sort((a, b) => a - b);
    if (arr.some((n, i) => i > 0 && n - arr[i - 1] === 1)) withConsecutive += 1;
  }
  let repeatSum = 0;
  let repeatPairs = 0;
  for (let i = 0; i + 1 < list.length; i += 1) {
    const cur = new Set(mainOf(game, list[i].numbers));
    const overlap = mainOf(game, list[i + 1].numbers).filter((n) => cur.has(n)).length;
    repeatSum += overlap;
    repeatPairs += 1;
  }

  const recent = list.slice(0, 8).map((d) => ({
    issue: String(d.issue),
    date: d.drawDate || '',
    text: displayNumbers(game, d.numbers),
  }));

  // 近 30 期完全没出现的号码（"大众可能少选"的代理指标，不是"该出的号"）
  const last30 = new Set();
  for (const d of list.slice(0, 30)) for (const n of mainOf(game, d.numbers)) last30.add(n);
  const coldNumbers = rows.filter((r) => !last30.has(r.number)).map((r) => r.number).slice(0, 12);

  return {
    ok: true,
    game,
    gameLabel: meta.name,
    totalDraws: all.length,
    windowUsed: list.length,
    latestIssue: String(list[0].issue),
    latestDate: list[0].drawDate || '',
    latestText: displayNumbers(game, list[0].numbers),
    perTicketCount: count,
    numberRange: [min, max],
    hot: hot.map((r) => ({ n: r.number, count: r.count, omission: r.omission })),
    cold: cold.map((r) => ({ n: r.number, count: r.count, omission: r.omission })),
    omissionTop: omissionTop.map((r) => ({ n: r.number, omission: r.omission })),
    sum,
    odd: { common: oddCommon, count },
    zones: { size: zoneSize, avg: zones, brokenRate: Math.round((brokenZoneDraws / list.length) * 100) },
    consecutiveRate: Math.round((withConsecutive / list.length) * 100),
    repeatAvg: repeatPairs ? Math.round((repeatSum / repeatPairs) * 10) / 10 : null,
    coldNumbers,
    recent,
  };
}

/** 紧凑的提示词正文；控制在 700 tokens 以内 */
function briefToText(brief) {
  const b = brief;
  const lines = [];
  lines.push(`彩种：${b.gameLabel}（一注 ${b.perTicketCount} 个号，范围 ${b.numberRange[0]}–${b.numberRange[1]}）`);
  lines.push(`统计样本：${b.windowUsed} 期（本机共 ${b.totalDraws} 期）`);
  lines.push(`最新一期：${b.latestIssue}（${b.latestDate}）${b.latestText}`);
  lines.push(
    `和值：中位 ${b.sum.p50}，10%–90% 分位 ${b.sum.p10}–${b.sum.p90}（来源：${
      b.sum.source === 'history' ? '历史实测' : '理论分布'
    }）`
  );
  lines.push(`奇数个数最常见：${b.odd.common} 个`);
  lines.push(
    `分区平均：${b.zones.avg.join(' / ')}（每 ${b.zones.size} 个号一区）；断区期占比 ${b.zones.brokenRate}%`
  );
  lines.push(`含连号的期占比：${b.consecutiveRate}%；与上期平均重号：${b.repeatAvg === null ? '—' : b.repeatAvg} 个`);
  lines.push(`出现最多：${b.hot.map((x) => `${pad2(x.n)}(${x.count}次)`).join(' ')}`);
  lines.push(`出现最少：${b.cold.map((x) => `${pad2(x.n)}(${x.count}次)`).join(' ')}`);
  lines.push(`遗漏最长：${b.omissionTop.map((x) => `${pad2(x.n)}(${x.omission}期)`).join(' ')}`);
  lines.push(`近 30 期未出现：${b.coldNumbers.length ? b.coldNumbers.map(pad2).join(' ') : '无'}`);
  lines.push('最近 8 期：');
  for (const r of b.recent) lines.push(`  ${r.issue} ${r.text}`);
  return lines.join('\n');
}

module.exports = { buildBrief, briefToText, displayNumbers, quantile };
