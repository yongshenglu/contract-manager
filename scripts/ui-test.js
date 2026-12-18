/**
 * 前端冒烟测试 —— jsdom 真实跑 index.html + app.js
 *
 * 三个关键点：
 *   1. 页面不再内嵌数据，合同数据来自「私有数据仓库」的 API —— 测试里用 fixture 模拟
 *   2. fixture 的日期相对今天生成，跑在哪天断言都成立
 *   3. 覆盖两种环境：http://（有 localStorage，可配 Token）和 file://（无 localStorage）
 *
 * 需要 jsdom（已作为 devDependency）。运行：npm run test:ui
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let JSDOM;
let lib;
try {
  ({ JSDOM } = require('jsdom'));
  lib = require('../lib');
} catch (e) {
  console.log('⏭  未安装 jsdom，跳过前端测试（安装：npm i -D jsdom）');
  process.exit(0);
}

const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const libSrc = fs.readFileSync(path.join(ROOT, 'lib.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');

let passed = 0, failed = 0;
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { passed++; console.log('  ✅ ' + msg); }
  else { failed++; console.log('  ❌ ' + msg + '\n     期望 ' + e + '\n     实际 ' + a); }
}
function ok(cond, msg) { eq(!!cond, true, msg); }

const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const addDays = (dateStr, n) => lib.addDays(dateStr, n);

/* ────────────────────────────────────────── fixture */
// 日期全部相对今天生成，任何一天跑断言都成立
function buildFixture(today) {
  const mk = (id, title, dayOffset, extra) => Object.assign({
    id,
    title,
    counterparty: '对方公司·' + id,
    category: '服务',
    startDate: addDays(today, dayOffset - 365),
    endDate: addDays(today, dayOffset),
    amount: 100000,
    currency: 'CNY',
    autoRenew: false,
    owner: '张三',
    notify: [],
    notes: '',
    payments: []
  }, extra || {});

  return {
    version: 1,
    settings: {
      timezone: 'Asia/Shanghai',
      recipients: ['owner@example.test'],
      renewalTiers: [90, 60, 30, 7, 0],
      expiredRepeatDays: 7
    },
    contracts: [
      mk('c-001', '已过期合同', -10, {
        payments: [{ id: 'p1', label: '尾款', dueDate: addDays(today, -3), amount: 50000, paid: false }]
      }),
      mk('c-002', '七天内到期', 5, {
        payments: [{ id: 'p1', label: '一期', dueDate: addDays(today, 5), amount: 20000, paid: false }]
      }),
      mk('c-003', '三十天内到期', 21, { payments: [] }),
      mk('c-004', '六十天档', 45, { payments: [] }),
      mk('c-005', '九十天档', 85, { payments: [] }),
      mk('c-006', '很久以后', 300, {
        payments: [{ id: 'p1', label: '已付', dueDate: addDays(today, -100), amount: 10000, paid: true }]
      })
    ]
  };
}

function serializeFixture(data) {
  return 'window.CONTRACTS = ' + JSON.stringify(data, null, 2) + ';\n';
}

/** 写回的内容是带注释头的 .js，不能裸 JSON.parse，要用项目自己的解析器 */
function parseWritten(write) {
  const text = Buffer.from(write.body.content, 'base64').toString('utf8');
  return lib.parseDataFile(text);
}

/* ────────────────────────────────────────── 环境构造 */
async function boot(opts) {
  const mode = opts.mode || 'http';
  const withToken = opts.token !== false;
  const today = lib.localToday();
  const fixture = opts.contracts || buildFixture(today);
  const log = opts.sentLog || { version: 1, entries: {} };

  const dom = new JSDOM(html, {
    url: mode === 'file'
      ? 'file:///D:/AI/Claude/%E5%90%88%E5%90%8C%E7%AE%A1%E7%90%86/index.html'
      : 'https://example.github.io/contract-manager/',
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const w = dom.window;
  const writes = [];
  w.__writes = writes;

  // 模拟数据仓库 API
  w.fetch = async (url, opts2) => {
    const u = String(url);
    const method = (opts2 && opts2.method) || 'GET';
    const body = opts2 && opts2.body ? JSON.parse(opts2.body) : null;

    if (u.includes('/contents/contracts.js')) {
      if (method === 'PUT') {
        writes.push({ path: 'contracts.js', body });
        return { ok: true, status: 200, json: async () => ({ commit: { sha: 'a'.repeat(40) } }) };
      }
      return { ok: true, status: 200, json: async () => ({ content: b64(serializeFixture(fixture)), sha: 'b'.repeat(40) }) };
    }
    if (u.includes('/contents/sent-log.json')) {
      if (method === 'PUT') {
        writes.push({ path: 'sent-log.json', body });
        return { ok: true, status: 200, json: async () => ({ commit: { sha: 'c'.repeat(40) } }) };
      }
      return { ok: true, status: 200, json: async () => ({ content: b64(JSON.stringify(log)), sha: 'd'.repeat(40) }) };
    }
    // ghTest 取仓库元信息
    if (/api\.github\.com\/repos\/[^/]+\/[^/]+\/?$/.test(u.split('?')[0])) {
      return { ok: true, status: 200, json: async () => ({ full_name: 'yongshenglu/contract-manager-data', private: true }) };
    }
    const err = new Error('HTTP 404 for ' + u);
    err.status = 404;
    return { ok: false, status: 404, json: async () => ({ message: 'Not Found' }) };
  };

  // 凭据：file:// 下 localStorage 不可用（jsdom 视为不透明源），天然测「无凭据」路径
  try {
    if (withToken) {
      w.localStorage.setItem('cm_gh_token', 'test-token-abc');
      w.localStorage.setItem('cm_data_owner', 'yongshenglu');
      w.localStorage.setItem('cm_data_repo', 'contract-manager-data');
      w.localStorage.setItem('cm_data_branch', 'main');
      w.localStorage.setItem('cm_data_contracts_path', 'contracts.js');
      w.localStorage.setItem('cm_data_log_path', 'sent-log.json');
    }
  } catch (e) { /* file:// 下必然失败 */ }

  w.URL.createObjectURL = () => 'blob:stub';
  w.URL.revokeObjectURL = () => {};
  w.alert = () => {};
  w.__confirmResult = true;
  w.__confirmLog = [];
  w.confirm = (msg) => { w.__confirmLog.push(String(msg)); return w.__confirmResult !== false; };
  const downloads = [];
  w.HTMLAnchorElement.prototype.click = function () { downloads.push(this.download); };
  w.__downloads = downloads;

  w.eval(libSrc);
  w.eval(appSrc);
  await tick(80);

  return { dom, w, fixture, $: (s) => w.document.querySelector(s), $$: (s) => Array.from(w.document.querySelectorAll(s)) };
}

/* ────────────────────────────────────────── 用例 */
(async function main() {
  const today = lib.localToday();
  const fixture = buildFixture(today);
  const EXPECT_ROWS = fixture.contracts.length;
  // 过期合同会沉底并多出一行分组标题，所以表格行数 = 合同数 + (有过期 ? 1 : 0)
  const EXPIRED_ROWS = fixture.contracts.filter((c) => lib.remainingDays(c.endDate, today) < 0).length;
  const TABLE_ROWS = EXPECT_ROWS + (EXPIRED_ROWS > 0 ? 1 : 0);

  /* ─────────── A. 首次访问，未配 Token ─────────── */
  console.log('\n■ 公开页面首次访问（没有 Token）');
  {
    const { $, $$ } = await boot({ mode: 'http', token: false });
    eq($('#modeText').textContent, '未连接数据仓库', '模式徽章显示未连接');
    eq($('#modeBadge').className, 'mode-badge none', '徽章 class 正确');
    eq($$('#tableBody tr').length, 0, '表格为空');
    eq($('#emptyState').hidden, false, '显示空状态');
    eq($('#emptyTitle').textContent, '尚未连接数据仓库', '空状态标题正确');
    eq($('#btnGoSetup').hidden, false, '显示「去设置」引导按钮');
    eq($('#alertsCount').textContent, '0', '提醒 0 条');
    eq($('.stat-value').textContent, '0', '统计全 0');
  }

  /* ─────────── B. file:// 下 localStorage 不可用 ─────────── */
  console.log('\n■ file:// 双击打开（localStorage 不可用 → 无凭据）');
  {
    const { $, $$ } = await boot({ mode: 'file', token: true });
    eq($('#modeText').textContent, '未连接数据仓库', '仍然未连接');
    eq($('#emptyTitle').textContent, '尚未连接数据仓库', '给出连接引导而不是报错');
    eq($('#btnGoSetup').hidden, false, '可直接跳设置');
    eq($$('#tableBody tr').length, 0, '表格为空');
  }

  /* ─────────── C. 已连接数据仓库 ─────────── */
  console.log('\n■ 已连接私有数据仓库');
  const { w, $, $$ } = await boot({ mode: 'http' });
  {
    eq($('#modeText').textContent, '已连接数据仓库', '模式徽章显示已连接');
    eq($('#modeBadge').className, 'mode-badge ok', '徽章 class 正确');
    eq($$('#tableBody tr').length, TABLE_ROWS, `渲染 ${EXPECT_ROWS} 份合同 + ${TABLE_ROWS - EXPECT_ROWS} 行过期分组标题`);
    eq($('#emptyState').hidden, true, '非空状态');
    eq($('#todayLine').textContent.startsWith(today), true, '顶栏日期正确');

    const stats = {};
    w.document.querySelectorAll('.stat').forEach((s) => {
      stats[s.querySelector('.stat-label').textContent] = s.querySelector('.stat-value').textContent;
    });
    eq(stats['已过期'], '1', '已过期 = 1');
    eq(stats['30 天内'], '2', '30 天内 = 2');
    eq(stats['90 天内'], '2', '90 天内 = 2');
    eq(stats['正常'], '1', '正常 = 1');

    // 风险徽章与排序：临期的排前面，过期的统一沉到底部
    const rows = $$('#tableBody tr');
    ok(!rows[0].classList.contains('group-row'), '首行不是分组标题');
    eq(rows[0].querySelector('.ct-title').textContent, '七天内到期', '最紧急的临期合同排第一');
    ok(!rows[0].querySelector('.risk.expired'), '首行不是已过期');
    eq(rows[rows.length - 1].querySelector('.ct-title').textContent, '已过期合同', '过期合同沉到列表最下方');
    ok(rows[rows.length - 1].querySelector('.risk.expired'), '最后一行是已过期');

    // 过期分组标题
    const head = $('#tableBody tr.group-row');
    ok(head, '有过期分组标题行');
    eq(head.querySelector('td').colSpan, 8, '分组标题横跨全部 8 列');
    ok(head.textContent.includes('已过期'), '分组标题写着「已过期」');
    ok(head.dataset.id === undefined, '分组标题行不带 data-id，点击不会打开编辑');

    // 筛选
    $('#riskFilter').value = 'normal';
    $('#riskFilter').dispatchEvent(new w.Event('change'));
    eq($$('#tableBody tr').length, 1, '筛选「正常」剩 1 条');
    $('#riskFilter').value = '';
    $('#riskFilter').dispatchEvent(new w.Event('change'));

    // 搜索
    $('#searchInput').value = '六十天';
    $('#searchInput').dispatchEvent(new w.Event('input'));
    eq($$('#tableBody tr').length, 1, '搜索「六十天」命中 1 条');
    $('#searchInput').value = '';
    $('#searchInput').dispatchEvent(new w.Event('input'));
    eq($$('#tableBody tr').length, TABLE_ROWS, '清空搜索恢复全部');
  }

  /* ─────────── D. 提醒预览与去重 ─────────── */
  console.log('\n■ 提醒预览');
  {
    const expected = lib.evaluate(fixture, { entries: {} }, today, { ignoreLog: true }).due.length;
    eq($('#alertsCount').textContent, String(expected), `空 sent-log → ${expected} 条`);
    eq($('#alertsMode').textContent, '已按发送记录去重', '标注已去重');
    ok($('#alertsHint').textContent.includes('真正发出'), '提示会真正发出');
    $('#alertsToggle').click();
    eq($$('#alertsList .alert-row').length, expected, `列表 ${expected} 条`);
    eq($$('#alertsList .tier').length, expected, '每条都有档位徽章');
    ok($('#alertsList .tier.EXPIRED'), '包含已过期档位');
    ok($('#alertsList .tier.T-7'), '包含 T-7 档位');
  }

  console.log('\n■ 全部已发过 → 去重后 0 条');
  {
    const due = lib.evaluate(fixture, { entries: {} }, today, { ignoreLog: true }).due;
    const fullLog = { version: 1, entries: Object.fromEntries(due.map((a) => [a.key, today])) };
    const t = await boot({ mode: 'http', contracts: fixture, sentLog: fullLog });
    eq(t.$('#alertsCount').textContent, '0', '已全部发过 → 0 条');
    t.$('#alertsToggle').click();
    eq(t.$$('#alertsList .alert-row').length, 0, '列表为空');
    ok(t.$('#alertsList .empty-title'), '显示空状态');
  }

  /* ─────────── E. 新增合同写回数据仓库 ─────────── */
  console.log('\n■ 新增合同 → 提交回数据仓库');
  {
    const before = w.__writes.length;
    $('#btnNew').click();
    await tick(30);
    const f = $('#contractForm');
    f.querySelector('[name="title"]').value = '新录合同';
    f.querySelector('[name="endDate"]').value = addDays(today, 120);
    $('#btnSaveContract').click();
    await tick(120);

    eq(w.__writes.length, before + 1, '发生 1 次写入');
    eq(w.__writes[w.__writes.length - 1].path, 'contracts.js', '写的是合同文件');
    const last = w.__writes[w.__writes.length - 1];
    ok(last.body && last.body.content, '写入内容非空');
    ok(last.body.message.includes('新增合同'), '提交信息含「新增合同」');
    const payload = parseWritten(last);
    eq(payload.contracts.length, EXPECT_ROWS + 1, '新合同已进入提交内容');
    ok(payload.contracts.some((c) => c.title === '新录合同'), '新合同标题正确');
    eq($('#contractBackdrop').hidden, true, '保存后关闭弹窗');
    eq($$('#tableBody tr').length, TABLE_ROWS + 1, '列表已更新');
  }

  /* ─────────── F. 弹窗误点保护 ─────────── */
  console.log('\n■ 点外面不该把填了一半的内容丢掉');
  {
    // 空表单 → 点外面正常关
    $('#btnNew').click();
    await tick(30);
    $('#contractBackdrop').click();
    await tick(20);
    eq($('#contractBackdrop').hidden, true, '空表单点外面 → 正常关闭');

    // 有内容 → 点外面不关 + 提示
    $('#btnNew').click();
    await tick(30);
    $('#contractForm').querySelector('[name="title"]').value = '千万别丢的合同';
    $('#contractForm').querySelector('[name="endDate"]').value = addDays(today, 60);
    $('#contractBackdrop').click();
    await tick(20);
    eq($('#contractBackdrop').hidden, false, '有内容时点外面 → 弹窗不关');
    eq($('#toast').hidden, false, '给出提示');
    ok($('#toast').textContent.includes('未保存'), '提示文案正确');
    eq($('#contractForm').querySelector('[name="title"]').value, '千万别丢的合同', '内容还在');

    // Esc + 取消放弃 → 不关
    w.__confirmResult = false;
    w.__confirmLog.length = 0;
    w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await tick(20);
    eq($('#contractBackdrop').hidden, false, 'Esc + 取消放弃 → 不关');
    eq(w.__confirmLog.length, 1, '弹出了确认框');
    ok(w.__confirmLog[0].includes('放弃'), '确认框文案含「放弃」');

    // Esc + 确定放弃 → 关
    w.__confirmResult = true;
    w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await tick(20);
    eq($('#contractBackdrop').hidden, true, 'Esc + 确定放弃 → 关闭');

    // 新增合同时「删除合同」按钮必须不可见
    $('#btnNew').click();
    await tick(30);
    eq($('#btnDeleteContract').hidden, true, '新增合同时删除按钮 hidden=true');
    ok($('#btnGoSetup') !== null, '空状态引导按钮存在（此处应隐藏）');
    $('#contractBackdrop').click();
    await tick(20);
  }

  /* ─────────── F2. 完成续约 ─────────── */
  console.log('\n■ 完成续约：勾选后到期日 +1 年');
  {
    const f = $('#contractForm');
    const dateEl = f.querySelector('[name="endDate"]');
    const box = f.querySelector('[name="doRenew"]');

    // 新增合同没有「续约」可言
    $('#btnNew').click();
    await tick(30);
    eq($('#renewRow').hidden, true, '新增合同时「完成续约」隐藏');
    $('#contractBackdrop').click();
    await tick(20);

    // 编辑已过期合同 → 出现
    $('#tableBody tr[data-id="c-001"]').click();
    await tick(30);
    eq($('#renewRow').hidden, false, '编辑合同时「完成续约」可见');
    eq(box.checked, false, '打开时默认不勾选');
    const oldEnd = dateEl.value;
    ok(oldEnd, '到期日已回填');
    const nextEnd = lib.addYears(oldEnd, 1);

    // 勾选 → +1 年
    box.checked = true;
    box.dispatchEvent(new w.Event('change'));
    await tick(20);
    eq(dateEl.value, nextEnd, '勾选后到期日顺延一年');
    ok($('#endDateHint').textContent.includes('正常'), '到期日提示已刷新为新的风险等级');

    // 取消勾选 → 还原
    box.checked = false;
    box.dispatchEvent(new w.Event('change'));
    await tick(20);
    eq(dateEl.value, oldEnd, '取消勾选还原成原来的到期日');

    // 勾选后又手动改过日期 → 取消勾选不该吃掉用户的修改
    box.checked = true;
    box.dispatchEvent(new w.Event('change'));
    await tick(20);
    const manual = addDays(today, 999);
    dateEl.value = manual;
    box.checked = false;
    box.dispatchEvent(new w.Event('change'));
    await tick(20);
    eq(dateEl.value, manual, '手动改过日期时，取消勾选不覆盖');

    // 没有到期日时勾选 → 拒绝并提示
    dateEl.value = '';
    box.checked = true;
    box.dispatchEvent(new w.Event('change'));
    await tick(20);
    eq(box.checked, false, '没有到期日时勾选被拒绝');
    ok($('#toast').textContent.includes('到期日期'), '提示要求先填到期日');

    // 重新勾选并保存，验证写回数据仓库的确实是顺延后的日期
    dateEl.value = oldEnd;
    box.checked = true;
    box.dispatchEvent(new w.Event('change'));
    await tick(20);
    eq(dateEl.value, nextEnd, '重新勾选得到顺延后的日期');
    const before = w.__writes.length;
    $('#btnSaveContract').click();
    await tick(150);
    eq(w.__writes.length, before + 1, '发生写入');
    const payload = parseWritten(w.__writes[w.__writes.length - 1]);
    const saved = payload.contracts.find((c) => c.id === 'c-001');
    ok(saved, 'c-001 仍在提交内容里');
    eq(saved.endDate, nextEnd, '保存到数据仓库的到期日是顺延后的');
    eq(saved.startDate, fixture.contracts[0].startDate, '开始日期没有被动过');
    eq(saved.payments.length, 1, '分期计划没有被动过');
    eq($('#contractBackdrop').hidden, true, '保存后关闭弹窗');

    // ── 续约记录写进了数据仓库 ──
    ok(Array.isArray(saved.renewals), 'renewals 是数组');
    eq(saved.renewals.length, 1, '记录了 1 次续约');
    eq(saved.renewals[0].from, oldEnd, '记录的顺延前日期正确');
    eq(saved.renewals[0].to, nextEnd, '记录的顺延后日期正确');
    eq(saved.renewals[0].date, today, '记录日期是今天');

    // ── 列表里显示出来 ──
    const notes1 = $$('#tableBody .ct-renew');
    eq(notes1.length, 1, '列表里有 1 条续约记录');
    ok(notes1[0].textContent.includes('已续约 1 次'), '显示「已续约 1 次」');
    ok(notes1[0].textContent.includes(today), '显示上次续约日期');

    // ── 重新打开：弹窗顶部显示历史 ──
    $('#tableBody tr[data-id="c-001"]').click();
    await tick(30);
    eq($('#renewHistory').hidden, false, '编辑时显示续约历史行');
    ok($('#renewHistory').textContent.includes('已续约 1 次'), '历史行显示次数');
    ok($('#renewHistory').textContent.includes(today), '历史行显示上次日期');
    ok($('#renewHistory').textContent.includes(oldEnd), '历史行显示顺延前日期');

    // ── 勾上又取消 → 不该多记一条 ──
    const f2 = $('#contractForm');
    const box2 = f2.querySelector('[name="doRenew"]');
    const date2 = f2.querySelector('[name="endDate"]');
    const endBefore = date2.value;
    box2.checked = true;
    box2.dispatchEvent(new w.Event('change'));
    await tick(20);
    box2.checked = false;
    box2.dispatchEvent(new w.Event('change'));
    await tick(20);
    eq(date2.value, endBefore, '勾选又取消后日期复原');
    $('#btnSaveContract').click();
    await tick(150);
    const payload2 = parseWritten(w.__writes[w.__writes.length - 1]);
    const afterCancel = payload2.contracts.find((c) => c.id === 'c-001');
    eq(afterCancel.renewals.length, 1, '勾选又取消 → 记录仍是 1 条，没有多记');

    // ── 再续一次 → 记录追加成 2 条 ──
    $('#tableBody tr[data-id="c-001"]').click();
    await tick(30);
    const f3 = $('#contractForm');
    const box3 = f3.querySelector('[name="doRenew"]');
    const date3 = f3.querySelector('[name="endDate"]');
    const end2 = date3.value;
    box3.checked = true;
    box3.dispatchEvent(new w.Event('change'));
    await tick(20);
    eq(date3.value, lib.addYears(end2, 1), '第二次续约再顺延一年');
    $('#btnSaveContract').click();
    await tick(150);
    const payload3 = parseWritten(w.__writes[w.__writes.length - 1]);
    const saved3 = payload3.contracts.find((c) => c.id === 'c-001');
    eq(saved3.renewals.length, 2, '第二次续约后记录追加成 2 条（是追加不是覆盖）');
    eq(saved3.renewals[0].from, oldEnd, '第一条记录没有被改动');
    eq(saved3.renewals[1].from, end2, '第二条的顺延前日期正确');
    const notes2 = $$('#tableBody .ct-renew');
    eq(notes2.length, 1, '仍只有 1 份合同有续约记录');
    ok(notes2[0].textContent.includes('已续约 2 次'), '列表更新为「已续约 2 次」');

    // ── 其他合同不该有续约记录 ──
    const others = $$('#tableBody .ct-renew');
    eq(others.length, 1, '没有续约记录的合同不显示这一行');

    // 续约后不再过期 → 应从「已过期」分组里消失
    const rows = $$('#tableBody tr');
    eq(rows.length, EXPECT_ROWS + 1, `列表回到 ${EXPECT_ROWS + 1} 行（不再有分组标题）`);
    eq($('#tableBody tr.group-row'), null, '已无过期合同，分组标题消失');
    eq(rows[rows.length - 1].querySelector('.ct-title').textContent, '已过期合同', '它顺延后天数最多，排在最后');
  }

  /* ─────────── F3. 备注换行 ─────────── */
  console.log('\n■ 备注换行在列表里保留');
  {
    $('#tableBody tr[data-id="c-006"]').click();
    await tick(30);
    $('#contractForm [name="notes"]').value = '联系人：张三\n电话：13800000000\n下单方式：官方下单';
    $('#btnSaveContract').click();
    await tick(150);

    const cell = $('#tableBody tr[data-id="c-006"] td.c-title .ct-note');
    ok(cell, '列表里渲染出了备注');
    ok(cell.innerHTML.includes('<br>'), '换行被转成了 <br>');
    eq(cell.querySelectorAll('br').length, 2, '3 行 → 2 个 <br>');
    ok(cell.textContent.includes('联系人：张三'), '第一行在');
    ok(cell.textContent.includes('下单方式：官方下单'), '最后一行也在，没被截断');

    // 超长备注仍然要截断，否则表格会被撑爆
    $('#tableBody tr[data-id="c-006"]').click();
    await tick(30);
    $('#contractForm [name="notes"]').value = '长'.repeat(200);
    $('#btnSaveContract').click();
    await tick(150);
    const cell2 = $('#tableBody tr[data-id="c-006"] td.c-title .ct-note');
    ok(cell2.textContent.includes('…'), '超过 120 字截断并加省略号');
    ok(cell2.textContent.length < 130, '截断后长度受控');
  }

  /* ─────────── G. 设置面板 ─────────── */
  console.log('\n■ 设置面板');
  {
    $('#btnSettings').click();
    await tick(30);
    eq($('#settingsBackdrop').hidden, false, '设置弹窗打开');
    eq($('#setOwner').value, 'yongshenglu', '数据仓库所有者默认值');
    eq($('#setRepo').value, 'contract-manager-data', '数据仓库名默认值');
    eq($('#setBranch').value, 'main', '分支默认值');
    eq($('#setContractsPath').value, 'contracts.js', '合同文件默认值');
    eq($('#setLogPath').value, 'sent-log.json', '日志文件默认值');
    eq($('#setToken').value, 'test-token-abc', 'Token 已从 localStorage 读出');
    eq($('#setTiers').value, '90,60,30,7,0', '档位来自数据文件');
    eq($('#setRepeat').value, '7', '追发周期来自数据文件');

    // 有改动时点外面不关
    const original = $('#setRecipients').value;
    $('#setRecipients').value = original + ', extra@example.test';
    $('#settingsBackdrop').click();
    await tick(20);
    eq($('#settingsBackdrop').hidden, false, '有改动时点外面不关');
    $('#setRecipients').value = original;
    $('#settingsBackdrop').click();
    await tick(20);
    eq($('#settingsBackdrop').hidden, true, '还原后点外面可关');
  }

  /* ─────────── H. 删除合同 ─────────── */
  console.log('\n■ 删除合同');
  {
    const rowsBefore = $$('#tableBody tr').length;
    $('#tableBody tr').click();
    await tick(30);
    eq($('#contractModalTitle').textContent, '编辑合同', '打开编辑模式');
    eq($('#btnDeleteContract').hidden, false, '编辑模式显示删除按钮');
    // 注意：「hidden 属性是否真的把按钮藏住」取决于 CSS 级联，
    // jsdom 不加载外部样式表测不了，那条由浏览器实测覆盖（见 README 测试章节）。
    $('#btnDeleteContract').click();
    await tick(120);
    eq($$('#tableBody tr').length, rowsBefore - 1, '删除后少一行');
    const lastWrite = w.__writes[w.__writes.length - 1];
    ok(lastWrite && lastWrite.path === 'contracts.js', '删除也提交到了数据仓库');
    const payload = parseWritten(lastWrite);
    eq(payload.contracts.length, rowsBefore - 1, '提交内容里已移除');
  }

  console.log('\n' + '─'.repeat(50));
  console.log(`前端测试：${passed} 通过，${failed} 失败`);
  if (failed) process.exit(1);
  console.log('全部通过 ✅');
})();
