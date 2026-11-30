/**
 * DeepSeek 价格表与费用估算（纯函数）。
 *
 * 价格来源：https://api-docs.deepseek.com/quick_start/pricing（2026-11-30 抄录）
 *   deepseek-v4-flash：输入 $0.14 / 缓存命中 $0.0028 / 输出 $0.28（每百万 tokens）
 *   deepseek-v4-pro  ：输入 $0.435 / 缓存命中 $0.003625 / 输出 $0.87（促销价）
 * deepseek-v4.1-flash 官方价格页尚未列出，这里按第三方目录的较高报价（$0.30 / $1.20）估算，
 * 宁可高估，不要让用户以为很便宜。
 *
 * 重要：这里只做"估算"。每次真实调用后都会用接口返回的 usage 重新计算并显示给用户，
 * 账户实际扣费以 DeepSeek 控制台为准。
 */

const USD_CNY = 7.1;

const PRICES = [
  {
    match: /^deepseek-v4\.1/i,
    input: 0.3,
    cachedInput: 0.05,
    output: 1.2,
    label: 'v4.1（第三方目录价，官方页暂未列出）',
  },
  {
    match: /^deepseek-v4-flash/i,
    input: 0.14,
    cachedInput: 0.0028,
    output: 0.28,
    label: 'v4-flash（DeepSeek 官方价）',
  },
  {
    match: /^deepseek-v4-pro/i,
    input: 0.435,
    cachedInput: 0.003625,
    output: 0.87,
    label: 'v4-pro（DeepSeek 促销价）',
  },
  {
    match: /^deepseek-(chat|reasoner|v3)/i,
    input: 0.14,
    cachedInput: 0.0028,
    output: 0.28,
    label: '兼容别名（按 v4-flash 计）',
  },
];

const FALLBACK = {
  match: null,
  input: 0.14,
  cachedInput: 0.0028,
  output: 0.28,
  label: '未知型号，按 v4-flash 保守估算',
};

function priceOf(model) {
  const name = String(model || '');
  return PRICES.find((p) => p.match.test(name)) || FALLBACK;
}

/**
 * 用真实 usage 计算费用。
 * @param {string} model
 * @param {{prompt_tokens?:number, completion_tokens?:number, prompt_cache_hit_tokens?:number, prompt_cache_miss_tokens?:number}} usage
 */
function costOf(model, usage) {
  const price = priceOf(model);
  const u = usage || {};
  const prompt = Number(u.prompt_tokens) || 0;
  const completion = Number(u.completion_tokens) || 0;
  const hit = Number(u.prompt_cache_hit_tokens) || 0;
  const miss = Number.isFinite(Number(u.prompt_cache_miss_tokens))
    ? Number(u.prompt_cache_miss_tokens)
    : Math.max(0, prompt - hit);

  const usd = (hit / 1e6) * price.cachedInput + (miss / 1e6) * price.input + (completion / 1e6) * price.output;
  const cny = usd * USD_CNY;
  return {
    model,
    priceLabel: price.label,
    promptTokens: prompt,
    completionTokens: completion,
    cacheHitTokens: hit,
    cacheMissTokens: miss,
    usd: Math.round(usd * 1e9) / 1e9,
    cny: Math.round(cny * 1e9) / 1e9,
  };
}

/**
 * 调用前的粗略预估（中文约 1.6 字符/token）。只用于"这一次大概多少钱"的提示。
 * @param {string} model
 * @param {number} inputChars 提示词总字符数
 * @param {number} [outputTokens] 预留输出 tokens
 */
function estimateBeforeCall(model, inputChars, outputTokens = 700) {
  const promptTokens = Math.ceil((Number(inputChars) || 0) / 1.6);
  const price = priceOf(model);
  const usd = (promptTokens / 1e6) * price.input + (outputTokens / 1e6) * price.output;
  return {
    promptTokens,
    outputTokens,
    usd: Math.round(usd * 1e9) / 1e9,
    cny: Math.round(usd * USD_CNY * 1e9) / 1e9,
    priceLabel: price.label,
  };
}

/** 金额展示：小于 1 分也保留 4 位，避免显示成 ¥0.00 让人以为免费 */
function formatCny(value) {
  const v = Number(value);
  if (!Number.isFinite(v)) return '—';
  if (v >= 1) return `¥${v.toFixed(2)}`;
  if (v >= 0.01) return `¥${v.toFixed(3)}`;
  return `¥${v.toFixed(4)}`;
}

module.exports = { USD_CNY, PRICES, priceOf, costOf, estimateBeforeCall, formatCny };
