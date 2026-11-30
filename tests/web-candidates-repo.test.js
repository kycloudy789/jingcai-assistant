/**
 * Web 仓库层：闸门与"导入只生成草稿"的行为测试。
 * 用内存版 store 替换 web/js/store.js（浏览器专有），仓库层原样执行。
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('module');

function createMemStore() {
  const data = new Map();
  const meta = new Map();
  const coll = (name) => {
    if (!data.has(name)) data.set(name, []);
    return data.get(name);
  };
  return {
    _data: data,
    _meta: meta,
    async getAll(name) {
      return coll(name).slice();
    },
    async get(name, id) {
      const key = name === 'meta' ? 'k' : 'id';
      return coll(name).find((r) => r[key] === id) || null;
    },
    async put(name, row) {
      const key = name === 'meta' ? 'k' : 'id';
      const rows = coll(name);
      const i = rows.findIndex((r) => r[key] === row[key]);
      if (i >= 0) rows[i] = row;
      else rows.push(row);
      return row;
    },
    async putAll(name, rows) {
      for (const r of rows) await this.put(name, r);
      return rows.length;
    },
    async remove(name, id) {
      const key = name === 'meta' ? 'k' : 'id';
      const rows = coll(name);
      const i = rows.findIndex((r) => r[key] === id);
      if (i >= 0) rows.splice(i, 1);
      return true;
    },
    async clear(name) {
      data.set(name, []);
      return true;
    },
    async clearAll() {
      data.clear();
      return true;
    },
    async getMeta(key) {
      return meta.has(key) ? meta.get(key) : null;
    },
    async setMeta(key, value) {
      meta.set(key, value);
      return value;
    },
  };
}

function loadRepoWithStore(memStore) {
  const original = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === './store' && parent && /web[\\/]js[\\/]repo\.js$/.test(parent.filename)) {
      return memStore;
    }
    return original.apply(this, arguments);
  };
  delete require.cache[require.resolve('../web/js/repo')];
  try {
    return require('../web/js/repo');
  } finally {
    Module._load = original;
  }
}

test('默认闸门关闭：生成被拒绝，且不写任何批次', async () => {
  const mem = createMemStore();
  const repo = loadRepoWithStore(mem);

  const gate = await repo.gateState();
  assert.equal(gate.candidateGeneration, false);
  assert.equal(gate.complianceState, 'not_checked');

  const res = await repo.generateCandidateBatch({ game: 'ssq', seed: 'r1' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'FEATURE_DISABLED');
  assert.equal((await repo.listCandidates()).length, 0);
});

test('开启后可生成，批次字段完整且组间不重复', async () => {
  const mem = createMemStore();
  const repo = loadRepoWithStore(mem);
  await repo.setCandidateGate(true, { allowAi: true });

  const res = await repo.generateCandidateBatch({
    game: 'ssq',
    strategy: 'balanced',
    count: 3,
    targetIssue: '2026127',
    seed: 'repo-seed',
  });
  assert.equal(res.ok, true);
  const b = res.batch;
  assert.equal(b.algorithmVersion, 'candidate@1.0.0');
  assert.equal(b.randomSeed, require('../shared/domain/candidates').hashSeed('repo-seed'));
  assert.ok(b.parameterSnapshot);
  assert.equal(b.complianceState, 'self_attested_personal_use');
  assert.equal(b.targetIssue, '2026127');
  assert.equal(new Set(b.groups.map((g) => g.key)).size, 3);

  const list = await repo.listCandidates();
  assert.equal(list.length, 1);
});

test('关闭闸门后：历史批次仍可读，但不能再生成/导入', async () => {
  const mem = createMemStore();
  const repo = loadRepoWithStore(mem);
  await repo.setCandidateGate(true);
  const gen = await repo.generateCandidateBatch({ game: 'ssq', targetIssue: '2026127', seed: 'r2' });

  await repo.setCandidateGate(false);
  assert.equal((await repo.listCandidates()).length, 1, '历史批次不该被删');
  assert.equal((await repo.generateCandidateBatch({ game: 'ssq' })).code, 'FEATURE_DISABLED');
  assert.equal((await repo.importCandidateBatch(gen.batch.id)).code, 'FEATURE_DISABLED');
});

test('导入批次：只生成草稿，金额为空、号码冻结前可改', async () => {
  const mem = createMemStore();
  const repo = loadRepoWithStore(mem);
  await repo.setCandidateGate(true);
  const gen = await repo.generateCandidateBatch({
    game: 'ssq',
    count: 3,
    targetIssue: '2026127',
    seed: 'import-1',
  });

  const res = await repo.importCandidateBatch(gen.batch.id);
  assert.equal(res.ok, true);
  assert.equal(res.count, 3);

  const tickets = await repo.listTickets();
  assert.equal(tickets.length, 3);
  for (const t of tickets) {
    assert.equal(t.purchaseStatus, 'draft', '导入只能是 draft');
    assert.equal(t.actualCost, null, '金额必须为空，不能自动填单价');
    assert.equal(t.purchaseAt, null);
    assert.equal(t.recordSource, 'candidate_import');
    assert.match(t.candidateId, /^b_.*#\d$/);
  }

  // 再导入一次会产生新草稿（幂等由 idempotencyKey 决定，这里未传，允许重复）
  const again = await repo.importCandidateBatch(gen.batch.id);
  assert.equal(again.ok, true);
  assert.equal((await repo.listTickets()).length, 6);
});

test('导入批次：缺期号时明确报错，不静默写库', async () => {
  const mem = createMemStore();
  const repo = loadRepoWithStore(mem);
  await repo.setCandidateGate(true);
  const gen = await repo.generateCandidateBatch({ game: 'kl8', count: 2, seed: 'import-2' });

  const res = await repo.importCandidateBatch(gen.batch.id);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ISSUE_REQUIRED');
  assert.equal((await repo.listTickets()).length, 0);
});

test('导入批次：期号非法时整体不写（不会部分成功）', async () => {
  const mem = createMemStore();
  const repo = loadRepoWithStore(mem);
  await repo.setCandidateGate(true);
  const gen = await repo.generateCandidateBatch({ game: 'ssq', count: 3, seed: 'import-3' });

  const res = await repo.importCandidateBatch(gen.batch.id, '202612');
  assert.equal(res.ok, false);
  assert.equal((await repo.listTickets()).length, 0);
});

test('批次回看：目标期已开奖时给出命中数，未开奖时为 null', async () => {
  const mem = createMemStore();
  const repo = loadRepoWithStore(mem);
  await repo.setCandidateGate(true);
  const gen = await repo.generateCandidateBatch({
    game: 'ssq',
    count: 2,
    targetIssue: '2026127',
    seed: 'review-repo',
  });

  let list = await repo.listCandidateReviews('ssq');
  assert.equal(list[0].review, null, '没开奖就没有回看数据');

  await mem.put('draws', {
    id: 'ssq:2026127',
    game: 'ssq',
    issue: '2026127',
    drawStatus: 'verified',
    numbers: { ...gen.batch.groups[0].numbers },
  });
  list = await repo.listCandidateReviews('ssq');
  assert.equal(list[0].review.ok, true);
  assert.equal(list[0].review.best.totalHits, 7);
});

test('备份导出包含候选批次，且能原样恢复', async () => {
  const mem = createMemStore();
  const repo = loadRepoWithStore(mem);
  await repo.setCandidateGate(true);
  await repo.generateCandidateBatch({ game: 'ssq', count: 2, seed: 'export-1' });

  const dump = await repo.exportAll();
  assert.equal(dump.schema, 'jingcai-web@2');
  assert.equal(dump.candidates.length, 1);

  const mem2 = createMemStore();
  const repo2 = loadRepoWithStore(mem2);
  const counts = await repo2.importAll(JSON.parse(JSON.stringify(dump)));
  assert.equal(counts.candidates, 1);
  assert.equal((await repo2.listCandidates()).length, 1);

  // 旧版备份（@1，无 candidates）仍可导入
  const legacy = { ...dump, schema: 'jingcai-web@1' };
  delete legacy.candidates;
  const counts2 = await repo2.importAll(JSON.parse(JSON.stringify(legacy)));
  assert.equal(counts2.tickets, 0);
});

test('恢复预览：算清新增/覆盖/保留，不写库', async () => {
  const mem = createMemStore();
  const repo = loadRepoWithStore(mem);
  await mem.putAll('tickets', [
    { id: 't1', game: 'ssq', purchaseStatus: 'draft', numbers: { red: [1, 2, 3, 4, 5, 6], blue: 1 } },
    { id: 't2', game: 'ssq', purchaseStatus: 'draft', numbers: { red: [7, 8, 9, 10, 11, 12], blue: 2 } },
  ]);

  const payload = {
    schema: 'jingcai-web@2',
    exportedAt: '2026-11-05T10:00:00.000Z',
    tickets: [
      { id: 't1', game: 'ssq', purchaseStatus: 'confirmed', numbers: { red: [1, 2, 3, 4, 5, 6], blue: 1 } },
      { id: 't9', game: 'ssq', purchaseStatus: 'draft', numbers: { red: [2, 3, 4, 5, 6, 7], blue: 3 } },
    ],
    checks: [],
    draws: [],
    candidates: [{ id: 'b1' }],
    meta: [{ k: 'gate', v: { candidateGenerationEnabled: true } }],
  };

  const p = await repo.previewImport(payload);
  assert.equal(p.ok, true);
  assert.equal(p.plan.tickets.total, 2);
  assert.equal(p.plan.tickets.replaced, 1, 't1 会被覆盖');
  assert.equal(p.plan.tickets.inserted, 1, 't9 是新增');
  assert.equal(p.plan.tickets.kept, 1, 't2 不在备份里，应保留');
  assert.equal(p.plan.candidates.inserted, 1);
  assert.equal(p.gate.candidateGenerationEnabled, true);

  // 预览不能写库
  const after = await repo.listTickets();
  assert.equal(after.length, 2);
  assert.equal(after.find((t) => t.id === 't1').purchaseStatus, 'draft');
});

test('恢复预览：格式不符给出明确错误', async () => {
  const repo = loadRepoWithStore(createMemStore());
  const p = await repo.previewImport({ schema: 'other@1', tickets: [] });
  assert.equal(p.ok, false);
  assert.equal(p.code, 'BAD_SCHEMA');
  assert.match(p.message, /格式不匹配/);
});

test('清空单类数据：只删指定集合，其余不受影响', async () => {
  const mem = createMemStore();
  const repo = loadRepoWithStore(mem);
  await mem.putAll('tickets', [{ id: 't1' }, { id: 't2' }]);
  await mem.putAll('checks', [{ id: 'c1' }]);

  const ok = await repo.clearCollection('tickets');
  assert.equal(ok.ok, true);
  assert.equal((await mem.getAll('tickets')).length, 0);
  assert.equal((await mem.getAll('checks')).length, 1, '核对结果不该被删');
});

test('清空单类数据：不允许清空开奖与配置', async () => {
  const repo = loadRepoWithStore(createMemStore());
  for (const name of ['draws', 'meta', 'app_config']) {
    const r = await repo.clearCollection(name);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'NOT_ALLOWED');
  }
});

/* ---------------- 核对：只在被调用时才算，且汇总带奖金 ---------------- */

test('核对汇总：中奖注数与合计奖金（供"核对完成"提示使用）', async () => {
  const mem = createMemStore();
  const repo = loadRepoWithStore(mem);

  // 一期真实结构：双色球红 6 蓝 1，六等奖固定 5 元
  const draw = {
    id: 'ssq:2026128',
    game: 'ssq',
    issue: '2026128',
    drawDate: '2026-11-08',
    drawStatus: 'verified',
    numbers: { red: [3, 9, 16, 20, 25, 30], blue: 5, kl8: [] },
    prizeInfo: { first: { count: 1, amount: 10000000 }, second: { count: 1, amount: 100000 } },
    specialRuleStatus: 'not_applicable',
    promo: null,
    ruleVersion: 'ssq_2026_02_01',
    rawHash: 'hash-a',
  };
  await mem.putAll('draws', [draw]);

  const made = await repo.createTickets([
    // 中蓝球 → 六等奖
    { game: 'ssq', issue: '2026128', numbers: { red: [1, 2, 4, 6, 8, 10], blue: 5 }, multiple: 2 },
    // 完全不中
    { game: 'ssq', issue: '2026128', numbers: { red: [1, 2, 4, 6, 8, 10], blue: 7 }, multiple: 1 },
  ]);
  assert.equal(made.ok, true);
  for (const t of made.tickets) {
    await repo.confirmTicket(t.id, { actualCost: 2, multiple: t.multiple });
  }

  const summary = await repo.runChecks();
  assert.equal(summary.total, 2);
  assert.equal(summary.winners, 1, '只有蓝球命中的那注算中奖');
  assert.equal(summary.prizeTotal, 10, '六等奖 5 元 × 2 倍');

  // 幂等：再算一次不该重复写入，也不该改变奖金合计
  const again = await repo.runChecks();
  assert.equal(again.inserted, 0);
  assert.equal(again.unchanged, 2);
});

/* ---------------- 随机选号：不填种子时每批都不同 ---------------- */

test('随机：不传种子时，连续两次必须得到不同的号码（"不随机"的回归用例）', async () => {
  const repo = loadRepoWithStore(createMemStore());
  await repo.setCandidateGate(true);

  const a = await repo.generateCandidateBatch({ game: 'ssq', strategy: 'random', count: 3 });
  const b = await repo.generateCandidateBatch({ game: 'ssq', strategy: 'random', count: 3 });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);

  assert.notEqual(a.batch.randomSeed, b.batch.randomSeed, '两次的种子不该相同');
  const ka = a.batch.groups.map((g) => g.key).join('|');
  const kb = b.batch.groups.map((g) => g.key).join('|');
  assert.notEqual(ka, kb, '两次号码不该完全相同');
  assert.equal(a.batch.seedGenerated, true, '留空时应标记为自动生成');
});

test('随机：显式传同一个种子仍然可复现（复盘时要靠它）', async () => {
  const repo = loadRepoWithStore(createMemStore());
  await repo.setCandidateGate(true);
  const a = await repo.generateCandidateBatch({ game: 'ssq', strategy: 'random', count: 3, seed: 'replay-1' });
  const b = await repo.generateCandidateBatch({ game: 'ssq', strategy: 'random', count: 3, seed: 'replay-1' });
  assert.equal(a.batch.groups.map((g) => g.key).join('|'), b.batch.groups.map((g) => g.key).join('|'));
  assert.equal(a.batch.seedGenerated, false);
});

/* ---------------- AI 推荐：权重进参数、费用进批次 ---------------- */

test('AI 推荐：批次里留存模型给的权重、理由与费用', async () => {
  const mem = createMemStore();
  const repo = loadRepoWithStore(mem);
  await repo.setCandidateGate(true, { allowAi: true });

  const res = await repo.generateCandidateBatch({
    game: 'ssq',
    strategy: 'analyzed',
    count: 2,
    analysis: { window: 30, includeCold: 0, sumRange: [80, 120] },
    advisor: {
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      promptVersion: 'ai_advisor@1.0.0',
      rationale: '偏好推测，不是预测',
      advice: { window: 30, sumRange: [80, 120] },
      usage: { prompt_tokens: 2200, completion_tokens: 300 },
      costCny: 0.0037,
      sampleSize: 30,
    },
  });
  assert.equal(res.ok, true, res.message);
  assert.equal(res.batch.advisor.model, 'deepseek-v4-flash');
  assert.equal(res.batch.advisor.costCny, 0.0037);
  assert.match(res.batch.advisor.rationale, /偏好推测/);
  // 权重必须真的进了生成参数，而不是只写在备注里
  assert.deepEqual(res.batch.analysis.sumRange, [80, 120]);
});
