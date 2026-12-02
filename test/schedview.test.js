// 班表頁（本週班表、當月班表）與人事調整（2026-12-02）。setup 和 shiftchange.test.js 相同的資料：
// 甲乙丙丁是護理師（丙「班表管理」= 是），靜是行政，庚是主管。現在 11/10 15:00。
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('./load');
const { createEnv } = require('./gas-mock');

const G = loadGas();
const plain = (x) => JSON.parse(JSON.stringify(x));

function setup() {
  const env = createEnv();
  const { ctx } = env;
  ctx.setupSheets();
  ctx.appendMany_(ctx.TABLES.EMP, [
    { empId: 'E1', name: '甲', userId: 'uE1', bindStatus: '已確認', role: '護理師' },
    { empId: 'E2', name: '乙', userId: 'uE2', bindStatus: '已確認', role: '護理師' },
    { empId: 'E3', name: '丙', userId: 'uE3', bindStatus: '已確認', role: '護理師', schedManager: true },
    { empId: 'E4', name: '丁', userId: 'uE4', bindStatus: '已確認', role: '護理師', otApprover: true },
    { empId: 'A1', name: '靜', userId: 'uA1', bindStatus: '已確認', role: '行政人員' },
    { empId: 'S1', name: '庚', userId: 'uS1', bindStatus: '已確認', role: '主管' }
  ]);
  const d = (day) => new Date(2015, 10, day);
  const grid = [
    [115, '年', 11, '月'], [], [],
    ['日 期', d(10), d(11), d(12)], ['星期姓名', 2, 3, 4],
    ['甲', '7-5', '7-5', 'off'],
    ['乙', '11-5', 'off', '7-5'],
    ['丙', '7-5', '7-3', '7-5'],
    ['丁', '▲\n7-5', '7-5', '7-5'],
    ['靜', 'V', 'V', 'V'],
    ['▲需來開門', null]
  ];
  ctx.readXlsxSheet_ = () => grid;
  ctx.importSchedule('fileid', '11511');
  const call = (uid, action, extra = {}) =>
    JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ action, idToken: 'tok:' + uid, ...extra }) } }).s);
  env.clock.now = Date.UTC(2026, 10, 10, 7, 0);      // 11/10 15:00
  const shift = (empId, date) => ctx.shiftsOn_(date).find((s) => s.empId === empId) || null;
  const hm = (s) => s && ctx.minToHm(s.start) + '-' + ctx.minToHm(s.end);
  const cellOf = (view, name, date) => {
    const p = view.people.find((x) => x.name === name);
    return p && p.cells[view.days.findIndex((x) => x.date === date)];
  };
  return { ...env, call, shift, hm, cellOf };
}

const texts = (pushes) => pushes.map((p) => JSON.stringify(p.body));

// ── 純邏輯 ─────────────────────────────────────────────

test('人事調整：檢查自己、主管、月份、補登天數、相同班別、請假', () => {
  const base = {
    manager: { empId: 'E3', role: '護理師' }, target: { empId: 'E2', role: '護理師' },
    date: '2026-11-11', toCode: '7-5', from: 'off', codes: ['7-5', '11-5', 'off'],
    months: ['2026-11'], minDate: '2026-11-03', leaveOnDate: false
  };
  const chk = (o) => G.checkCanAdjust({ ...base, ...o });
  assert.equal(chk({}).ok, true);
  assert.match(chk({ target: { empId: 'E3', role: '護理師' } }).reason, /不能調整自己的班/);
  assert.match(chk({ target: { empId: 'S1', role: '主管' } }).reason, /主管不在班表上/);
  assert.match(chk({ date: '2026-12-01' }).reason, /還沒有匯入班表/);
  assert.match(chk({ date: '2026-11-02' }).reason, /只能調整 11\/3 以後/);
  assert.match(chk({ toCode: '9-9' }).reason, /從選單選擇/);
  assert.match(chk({ toCode: 'off' }).reason, /相同/);
  assert.match(chk({ leaveOnDate: true }).reason, /有請假申請/);
});

test('格子標記：調整、換班、請假（假別另外放）', () => {
  const marks = plain(G.scheduleCellMarks([
    { id: 'A', type: '人事調整', empId: 'E2', name: '乙', decidedMs: 2,
      edits: [{ empId: 'E2', name: '乙', date: '2026-11-11', from: 'off', to: '7-5' }] },
    { id: 'L', type: '請假', empId: 'E1', name: '甲', leaveType: '病假', leaveMode: '時段', date: '2026-11-10',
      start: 780, end: 1010, minutes: 230, decidedMs: 1 }
  ], (ch) => '丙 調整'));
  assert.equal(marks['E2|2026-11-11'].edited, '人事調整');
  assert.equal(marks['E2|2026-11-11'].items[0].text, 'off → 7-5');
  assert.equal(marks['E1|2026-11-10'].leave, true);
  assert.equal(marks['E1|2026-11-10'].leaveText, '請假 13:00–16:50');
  assert.equal(marks['E1|2026-11-10'].items[0].leaveType, '病假');
  // 最新班表：人事調整和改班一樣改代號、黃底
  const edits = plain(G.latestCellEdits([
    { id: 'A', type: '人事調整', empId: 'E2', name: '乙', decidedMs: 2,
      edits: [{ empId: 'E2', name: '乙', date: '2026-11-11', from: 'off', to: '7-5' }] }
  ], () => '丙 11/10 調整'));
  assert.equal(edits['2026-11-11|E2'].code, '7-5');
  assert.equal(edits['2026-11-11|E2'].bg, '#FFF2CC');
  assert.deepEqual(edits['2026-11-11|E2'].notes, ['人事調整：off → 7-5，丙 11/10 調整']);
});

// ── 完整流程 ───────────────────────────────────────────

test('「原始代號」被試算表轉成日期：讀出來換回班別代號，換班不受影響', () => {
  const { ctx, call, cellOf, shift, hm } = setup();
  // 模擬沒設純文字格式的試算表：「7-5」「11-5」存成日期（▲ 7-5 不像日期，維持文字）
  const sh = ctx.sheet_(ctx.TABLES.SCHED);
  const vals = sh.getDataRange().getValues();
  const col = vals[0].indexOf('原始代號');
  vals.forEach((r, i) => {
    const m = i > 0 && /^(\d{1,2})-(\d{1,2})$/.exec(r[col]);
    if (m) sh.getRange(i + 1, col + 1).setValue(new Date(2026, +m[1] - 1, +m[2]));
  });
  ctx.clearReadCache_();
  assert.equal(ctx.fixCodeText_('Sun Jul 05 2026 00:00:00 GMT+0800 (台北標準時間)'), '7-5');
  assert.equal(ctx.fixCodeText_('Thu Nov 05 2026 00:00:00 GMT+0800 (台北標準時間)'), '11-5');
  assert.equal(ctx.fixCodeText_('消RO 11-6'), '消RO 11-6');
  const v = call('uE1', 'schedView').data;
  assert.equal(cellOf(v, '甲', '2026-11-10').code, '7-5');
  assert.equal(cellOf(v, '乙', '2026-11-10').code, '11-5');
  assert.equal(cellOf(v, '丁', '2026-11-10').code, '▲ 7-5');
  const r = call('uE1', 'scApply', { type: '換班', date: '2026-11-10', otherEmpId: 'E2', otherDate: '2026-11-10' });
  assert.equal(r.data.change.edits[0].to, '11-5');
  call('uS1', 'scDecide', { id: r.data.change.id, approve: true });
  assert.equal(hm(shift('E1', '2026-11-10')), '11:00-17:00');
});

test('當月班表：只看同職稱、照排班表順序、自己那一列、主管與人事組可切換職稱', () => {
  const { call, cellOf } = setup();
  const v = call('uE1', 'schedView');
  assert.equal(v.ok, true, v.error);
  assert.equal(v.data.month, '2026-11');
  assert.deepEqual(v.data.months, ['2026-11']);
  assert.equal(v.data.days.length, 30);
  assert.deepEqual(v.data.people.map((p) => p.name), ['甲', '乙', '丙', '丁']);   // 不含行政
  assert.equal(v.data.people[0].me, true);
  assert.equal(v.data.canAdjust, false);
  assert.deepEqual(v.data.roles, []);
  assert.equal(cellOf(v.data, '甲', '2026-11-10').code, '7-5');
  assert.equal(cellOf(v.data, '甲', '2026-11-10').time, '06:50–16:50');
  assert.equal(cellOf(v.data, '甲', '2026-11-12').code, 'off');
  assert.equal(cellOf(v.data, '丁', '2026-11-10').code, '▲ 7-5');
  // 一般同仁傳 role 也沒用
  assert.deepEqual(call('uE1', 'schedView', { role: '行政人員' }).data.people.map((p) => p.name), ['甲', '乙', '丙', '丁']);
  assert.deepEqual(call('uA1', 'schedView').data.people.map((p) => p.name), ['靜']);
  // 人事組（丙）、主管可以切換職稱
  const m = call('uE3', 'schedView', { role: '行政人員' }).data;
  assert.equal(m.canAdjust, true);
  assert.deepEqual(plain(m.roles), ['護理師', '行政人員', '清潔人員']);
  assert.deepEqual(m.people.map((p) => p.name), ['靜']);
  assert.deepEqual(plain(m.codes), ['V', 'off']);
  const s = call('uS1', 'schedView').data;
  assert.equal(s.role, '護理師');
  assert.equal(s.people.length, 4);
  // 沒匯入的月份 → 回到這個月
  assert.equal(call('uE1', 'schedView', { month: '2027-01' }).data.month, '2026-11');
});

test('人事調整：立即生效、通知當事人、本週班表與我的申請看得到、可以撤銷', () => {
  const { call, pushes, props, shift, hm, cellOf } = setup();
  assert.equal(call('uE1', 'schedAdjust', { empId: 'E2', date: '2026-11-11', toCode: '7-5', agreed: true }).code, 'DENIED');
  assert.equal(call('uE4', 'schedAdjust', { empId: 'E2', date: '2026-11-11', toCode: '7-5', agreed: true }).code, 'DENIED');  // 加班審核人不行
  const noAgree = call('uE3', 'schedAdjust', { empId: 'E2', date: '2026-11-11', toCode: '7-5' });
  assert.equal(noAgree.code, 'DENIED');
  assert.match(noAgree.error, /徵得當事人同意/);
  assert.match(call('uE3', 'schedAdjust', { empId: 'E3', date: '2026-11-11', toCode: '7-5', agreed: true }).error, /不能調整自己的班/);

  const r = call('uE3', 'schedAdjust', { empId: 'E2', date: '2026-11-11', toCode: '7-5', agreed: true, reason: '病人數增加' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.change.status, '已核准');
  assert.equal(hm(shift('E2', '2026-11-11')), '06:50-16:50');
  assert.ok(props.LATEST_SCHEDULE_DIRTY);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].body.to, 'uE2');
  assert.match(texts(pushes)[0], /丙 調整了您的班.*11\/11 off → 7-5.*原因：病人數增加/);
  // 重送：已經是 7-5 了
  assert.match(call('uE3', 'schedAdjust', { empId: 'E2', date: '2026-11-11', toCode: '7-5', agreed: true }).error, /相同/);

  // 乙：本週班表、我的申請
  const me = call('uE2', 'me').data;
  assert.equal(me.week.length, 7);
  assert.equal(me.week[1].date, '2026-11-11');
  assert.equal(me.week[1].code, '7-5');
  assert.equal(me.week[1].kind, '人事調整');
  assert.equal(me.week[0].known, true);
  assert.equal(me.week[6].date, '2026-11-16');
  assert.equal(me.canAdjust, false);
  assert.equal(me.changes[0].type, '人事調整');
  assert.equal(me.changes[0].decidedBy, '丙');
  assert.equal(call('uE3', 'me').data.canAdjust, true);

  // 班表頁：黃底標記；人事組可以撤銷，一般同仁看得到但不能撤銷
  const c = cellOf(call('uE3', 'schedView').data, '乙', '2026-11-11');
  assert.equal(c.kind, '人事調整');
  assert.equal(c.items[0].canUndo, true);
  assert.match(c.items[0].by, /丙 .* 調整/);
  assert.equal(cellOf(call('uE1', 'schedView').data, '乙', '2026-11-11').items[0].canUndo, false);
  assert.equal(call('uE1', 'schedUndo', { id: r.data.change.id }).code, 'DENIED');

  // 主管再調整一次 → 第一次的不能撤銷
  {
    const r2 = call('uS1', 'schedAdjust', { empId: 'E2', date: '2026-11-11', toCode: '11-5', agreed: true });
    assert.equal(r2.ok, true, r2.error);
    assert.match(call('uE3', 'schedUndo', { id: r.data.change.id }).error, /之後又有其他異動/);
    const u2 = call('uE3', 'schedUndo', { id: r2.data.change.id });
    assert.equal(u2.ok, true, u2.error);
    assert.equal(hm(shift('E2', '2026-11-11')), '06:50-16:50');
  }
  const u = call('uE3', 'schedUndo', { id: r.data.change.id });
  assert.equal(u.ok, true, u.error);
  assert.equal(u.data.change.status, '已取消');
  assert.equal(shift('E2', '2026-11-11'), null);
  assert.match(texts(pushes).at(-1), /"to":"uE2".*撤銷了您 11\/11 的班表調整（off → 7-5），恢復為 off/);
  assert.equal(call('uE3', 'schedUndo', { id: r.data.change.id }).code, 'DENIED');   // 已撤銷
});

test('請假：別人只看到「請假」，本人看得到假別；有請假的那天不能調整', () => {
  const { call, cellOf } = setup();
  const r = call('uE1', 'scApply', { type: '請假', leaveType: '病假', leaveMode: '時段', date: '2026-11-10', start: '13:00', end: '16:50' });
  call('uS1', 'scDecide', { id: r.data.change.id, approve: true });
  const other = cellOf(call('uE2', 'schedView').data, '甲', '2026-11-10');
  assert.equal(other.leave, true);
  assert.equal(other.code, '7-5');
  assert.equal(other.time, '06:50–13:00');
  assert.ok(!JSON.stringify(other).includes('病假'));
  assert.equal(cellOf(call('uE1', 'schedView').data, '甲', '2026-11-10').items[0].text, '病假 13:00–16:50');
  assert.equal(call('uE1', 'me').data.week[0].leaveText, '請假 13:00–16:50');
  assert.match(call('uE3', 'schedAdjust', { empId: 'E1', date: '2026-11-10', toCode: '11-5', agreed: true }).error, /有請假申請/);
  // 整天請假：那格顯示 off ＋請假
  const r2 = call('uE2', 'scApply', { type: '請假', leaveType: '特休', leaveMode: '整天', date: '2026-11-12', dateTo: '2026-11-12' });
  call('uS1', 'scDecide', { id: r2.data.change.id, approve: true });
  const full = cellOf(call('uE1', 'schedView').data, '乙', '2026-11-12');
  assert.equal(full.code, 'off');
  assert.equal(full.leave, true);
  assert.equal(full.leaveText, '請假（整天）');
});

test('四週週期：11/1 起每 28 天一期；排定時數扣午休與中間請假', () => {
  assert.equal(G.cycleStartOf('2026-11-01'), '2026-11-01');
  assert.equal(G.cycleStartOf('2026-11-28'), '2026-11-01');
  assert.equal(G.cycleStartOf('2026-11-29'), '2026-11-29');
  assert.equal(G.cycleStartOf('2026-12-27'), '2026-12-27');
  assert.equal(G.cycleStartOf('2026-10-31'), '2026-10-04');
  assert.equal(G.rowWorkMinutes({ start: '06:50', end: '16:50' }), 600);
  assert.equal(G.rowWorkMinutes({ start: '08:30', end: '17:30', breakStart: '12:30', breakEnd: '13:30' }), 480);
  assert.equal(G.rowWorkMinutes({ start: '08:30', end: '17:30', breakStart: '12:30', breakEnd: '13:30',
                                   leaveStart: '12:00', leaveEnd: '14:00' }), 420);   // 午休和請假重疊只扣一次
  assert.equal(G.rowWorkMinutes({ start: '', end: '' }), 0);
  assert.deepEqual(plain(G.cycleMinutes([
    { empId: 'E1', date: '2026-10-31', start: '06:50', end: '16:50' },
    { empId: 'E1', date: '2026-11-01', start: '06:50', end: '16:50' },
    { empId: 'E1', date: '2026-11-28', start: '11:00', end: '17:00' },
    { empId: 'E1', date: '2026-11-29', start: '06:50', end: '16:50' }
  ], '2026-11-01')), { E1: 960 });
});

test('班表頁回傳週期時數：含核准的異動、只列看得到的人', () => {
  const { call } = setup();
  let v = call('uE1', 'schedView').data;
  assert.equal(v.cycles.length, 2);                 // 11/1–11/28、11/29–12/26
  assert.equal(v.cycles[0].start, '2026-11-01');
  assert.equal(v.cycles[0].end, '2026-11-28');
  assert.equal(v.cycles[0].missingFrom, '');
  assert.equal(v.cycles[0].minutes.E1, 1200);       // 7-5 兩天
  assert.equal(v.cycles[1].missingFrom, '2026-12-01');
  assert.equal(v.cycles[1].missingTo, '2026-12-26');
  assert.ok(!('A1' in v.cycles[0].minutes));        // 行政不在護理師的頁面
  assert.deepEqual(Object.keys(v.cycles[0].minutes), ['E1']);   // 一般同仁只拿得到自己的時數
  const m = call('uE3', 'schedView').data;                      // 人事組看得到全部
  assert.deepEqual(Object.keys(m.cycles[0].minutes).sort(), ['E1', 'E2', 'E3', 'E4']);
  assert.equal(m.cycles[0].minutes.E2, 960);    // 乙：11/10 11-5（6h）＋ 11/12 7-5（10h）
  assert.equal(call('uA1', 'schedView').data.cycles[0].minutes.A1, 1440);   // V 扣午休：8h × 3
  // 人事調整後時數跟著變
  call('uE3', 'schedAdjust', { empId: 'E1', date: '2026-11-12', toCode: '7-3', agreed: true });
  v = call('uE1', 'schedView').data;
  assert.equal(v.cycles[0].minutes.E1, 1200 + 480);
});

test('一次讀完所有表（batchGet）和一張一張讀的結果完全相同', () => {
  const { ctx, call, stats } = setup();
  // 各種資料都放一些：提前下班申請、同意、加班、請假（含時段）、換班、人事調整、設定
  call('uE1', 'apply');
  call('uE2', 'otApply', { date: '2026-11-10', start: '17:00', end: '18:00', reason: '病人多' });
  const lv = call('uE3', 'scApply', { type: '請假', leaveType: '特休', leaveMode: '時段', date: '2026-11-10', start: '13:00', end: '16:50' });
  call('uS1', 'scDecide', { id: lv.data.change.id, approve: true });
  call('uE3', 'schedAdjust', { empId: 'E2', date: '2026-11-11', toCode: '7-5', agreed: true });
  const before = stats.batchGets;
  call('uE1', 'me');
  assert.equal(stats.batchGets, before + 1);   // 每個請求只呼叫一次
  for (const k of Object.keys(ctx.TABLES)) {
    const t = ctx.TABLES[k];
    ctx.clearReadCache_();
    const one = plain(ctx.readAllFromSheet_(t));
    ctx.clearReadCache_();
    ctx.prefetchTables_();
    const all = plain(ctx.readAll_(t));
    assert.deepEqual(all, one, t.name);
  }
  // 表還沒建立：batchGet 失敗就改回一張一張讀，不會出錯
  ctx.ss_().deleteSheet(ctx.ss_().getSheetByName('通報紀錄'));
  ctx.clearReadCache_();
  ctx.prefetchTables_();
  assert.equal(plain(ctx.readAll_(ctx.TABLES.EMP)).length, 6);
  const setting = () => plain(ctx.readAll_(ctx.TABLES.SETTINGS)).find((r) => r.key === '快速讀取').value;
  assert.match(setting(), /失敗，已改回一張一張讀/);
  // 恢復：表建回來後下一次成功就記「已恢復正常」
  ctx.setupSheets();
  ctx.clearReadCache_();
  ctx.prefetchTables_();
  ctx.clearReadCache_();
  assert.match(setting(), /已恢復正常/);
});

test('初始化工作表：是／否欄與狀態欄是下拉選單；手動改班表異動狀態會標記重產最新班表', () => {
  const { ctx, props } = setup();
  const listOf = (table, header) => {
    const sh = ctx.sheet_(table);
    const col = ctx.header_(sh).indexOf(header) + 1;
    const v = sh.validations && sh.validations[col];
    return v && { list: plain(v.list), allowInvalid: v.allowInvalid };
  };
  assert.deepEqual(listOf(ctx.TABLES.EMP, '班表管理'), { list: ['是', '否'], allowInvalid: false });
  assert.deepEqual(listOf(ctx.TABLES.EMP, '加班審核').list, ['是', '否']);
  assert.deepEqual(listOf(ctx.TABLES.CHG, '狀態').list, ['待主管決定', '已核准', '已駁回', '已取消']);
  assert.deepEqual(listOf(ctx.TABLES.OT, '狀態').list, ['待主管決定', '已核准', '已駁回', '已取消']);
  assert.deepEqual(listOf(ctx.TABLES.REQ, '狀態').list, ['進行中', '待主管決定', '已核准', '已駁回', '已失效', '已取消']);
  assert.equal(listOf(ctx.TABLES.EMP, '姓名'), undefined);
  // 手動改狀態
  const chg = ctx.sheet_(ctx.TABLES.CHG);
  const col = ctx.header_(chg).indexOf('狀態') + 1;
  ctx.onEdit({ range: chg.getRange(2, col) });
  assert.ok(props.LATEST_SCHEDULE_DIRTY);
  delete props.LATEST_SCHEDULE_DIRTY;
  ctx.onEdit({ range: chg.getRange(2, col + 1) });                    // 改別的欄不算
  ctx.onEdit({ range: ctx.sheet_(ctx.TABLES.OT).getRange(2, col) });   // 別的表不算
  assert.equal(props.LATEST_SCHEDULE_DIRTY, undefined);
});
