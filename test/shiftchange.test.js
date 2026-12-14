// 班表異動（換班、改班、請假）：純邏輯單元測試 + 記憶體版 Apps Script 完整流程。
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('./load');
const { createEnv } = require('./gas-mock');

const G = loadGas();
const plain = (x) => JSON.parse(JSON.stringify(x));   // vm 另一個環境的陣列，轉成這邊的再比對

// ── 純邏輯 ─────────────────────────────────────────────

test('換班格子：同一天互換、不同天各換一次、相同就不換', () => {
  const rows = [
    { empId: 'A', date: '2026-11-10', raw: '7-5', start: '06:50', end: '16:50' },
    { empId: 'B', date: '2026-11-10', raw: '11-5', start: '11:00', end: '17:00' },
    { empId: 'B', date: '2026-11-11', raw: '7-5', start: '06:50', end: '16:50' }
  ];
  const idx = G.scheduleIndex(rows);
  const a = { empId: 'A', name: '甲' }, b = { empId: 'B', name: '乙' };
  assert.deepEqual(plain(G.swapEdits(a, b, '2026-11-10', '2026-11-10', idx).map((e) => [e.empId, e.from, e.to])),
    [['A', '7-5', '11-5'], ['B', '11-5', '7-5']]);
  // A 11/10 上班、B 11/11 上班：A 去上 B 的 11/11，B 來上 A 的 11/10
  const cross = plain(G.swapEdits(a, b, '2026-11-10', '2026-11-11', idx).map((e) => [e.empId, e.date.slice(8), e.to]));
  assert.deepEqual(cross, [['A', '10', '11-5'], ['B', '10', '7-5'], ['A', '11', '7-5'], ['B', '11', 'off']]);
  assert.equal(G.swapEdits(a, b, '2026-11-12', '2026-11-12', idx).length, 0);   // 兩人都休
});

test('套用異動：改班重算時段、▲ 開門、整天假、頭尾與中間的時段假', () => {
  const rows = [
    { empId: 'A', name: '甲', date: '2026-11-10', raw: '7-5', start: '06:50', end: '16:50', baseStart: '06:50', baseEnd: '16:50', note: '' },
    { empId: 'B', name: '乙', date: '2026-11-10', raw: '7-5', start: '06:50', end: '16:50', baseStart: '06:50', baseEnd: '16:50', note: '' },
    { empId: 'C', name: '丙', date: '2026-11-10', raw: '7-5', start: '06:50', end: '16:50', baseStart: '06:50', baseEnd: '16:50', note: '' },
    { empId: 'D', name: '丁', date: '2026-11-10', raw: '7-5', start: '06:50', end: '16:50', baseStart: '06:50', baseEnd: '16:50', note: '' }
  ];
  const changes = [
    { type: '改班', decidedMs: 2, edits: [{ empId: 'A', name: '甲', date: '2026-11-10', from: '7-5', to: '▲ 11-5' }] },
    { type: '請假', empId: 'B', leaveMode: '整天', date: '2026-11-09', dateTo: '2026-11-11', decidedMs: 1 },
    { type: '請假', empId: 'C', leaveMode: '時段', date: '2026-11-10', start: 13 * 60, end: 16 * 60 + 50, decidedMs: 3 },
    { type: '請假', empId: 'D', leaveMode: '時段', date: '2026-11-10', start: 9 * 60, end: 11 * 60, decidedMs: 4 }
  ];
  const out = G.applyScheduleChanges(rows, changes, () => null);
  const by = Object.fromEntries(out.map((r) => [r.empId, r]));
  assert.deepEqual([by.A.raw, by.A.start, by.A.end, by.A.baseStart], ['▲ 11-5', '10:55', '16:55', '11:00']);
  assert.match(by.A.note, /開門；改班/);
  assert.equal(by.B, undefined);                       // 整天假：不上班
  assert.deepEqual([by.C.start, by.C.end, by.C.baseEnd], ['06:50', '13:00', '13:00']);
  assert.deepEqual([by.D.start, by.D.end, by.D.leaveStart, by.D.leaveEnd], ['06:50', '16:50', '09:00', '11:00']);
  assert.equal(rows[2].end, '16:50');                  // 原本的列不被改動
  // 中間請假的時段不算在班
  const d = { start: 6 * 60 + 50, end: 16 * 60 + 50, leaveStart: 9 * 60, leaveEnd: 11 * 60 };
  assert.equal(G.onDutyAt(d, 10 * 60), false);
  assert.equal(G.onDutyAt(d, 11 * 60), true);
});

test('V 代號用角色時段；改成 off 等於刪掉那一格', () => {
  const staff = { start: '08:30', end: '17:30', breakStart: '12:30', breakEnd: '13:30' };
  const r = G.rowFromCode('S', '靜', '2026-11-10', 'V', staff);
  assert.deepEqual([r.start, r.end, r.breakStart], ['08:30', '17:30', '12:30']);
  assert.equal(G.rowFromCode('S', '靜', '2026-11-10', 'off', staff), null);
  assert.equal(G.rowFromCode('A', '甲', '2026-11-10', '奇怪', null).note, '無法辨識');
});

test('請假時數扣午休、說明文字', () => {
  assert.equal(G.leaveMinutes(12 * 60, 15 * 60, { breakStart: 12 * 60 + 30, breakEnd: 13 * 60 + 30 }), 120);
  assert.equal(G.durationText(230), '3 小時 50 分');
  assert.equal(G.changeSummary({ type: '請假', leaveType: '婚假', leaveMode: '整天', date: '2027-01-04', dateTo: '2027-01-09', workDays: 4 }),
    '婚假 1/4–1/9 整天（4 個上班日）');
});

// ── 完整流程 ───────────────────────────────────────────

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
    ['丁', '7-5', '7-5', '7-5'],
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
  return { ...env, call, shift, hm };
}

const texts = (pushes) => pushes.map((p) => JSON.stringify(p.body));

test('表單資料：可選日期、同職稱同仁、班別代號', () => {
  const { call } = setup();
  const f = call('uE1', 'scForm');
  assert.equal(f.ok, true, f.error);
  assert.equal(f.data.minDate, '2026-11-03');
  assert.equal(f.data.maxDate, '2026-11-30');
  assert.equal(f.data.myCells['2026-11-10'].label, '7-5（06:50–16:50）');
  assert.equal(f.data.myCells['2026-11-12'].label, '休假');
  assert.deepEqual(f.data.colleagues.map((c) => c.name), ['乙', '丙', '丁']);   // 不含行政、主管
  assert.ok(f.data.codes.some((c) => c.code === '11-5'));
  assert.deepEqual(call('uA1', 'scForm').data.codes.map((c) => c.code), ['V']);
  assert.ok(!f.data.leaveTypes.includes('天災停班') && !f.data.leaveTypes.includes('扣時數'));
});

test('換班（同一天）：主管收到卡片 → 核准 → 班表互換、雙方都收到通知', () => {
  const { call, pushes, shift, hm } = setup();
  const r = call('uE1', 'scApply', { type: '換班', date: '2026-11-10', otherEmpId: 'E2', otherDate: '2026-11-10', agreed: true, reason: '家裡有事' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.notified, 1);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].body.to, 'uS1');
  assert.match(texts(pushes)[0], /甲 ⇄ 乙/);
  assert.match(texts(pushes)[0], /page=scDecide/);
  assert.equal(hm(shift('E1', '2026-11-10')), '06:50-16:50');   // 核准前不變
  const id = r.data.change.id;
  // 重送：回傳原本那筆
  const again = call('uE1', 'scApply', { type: '換班', date: '2026-11-10', otherEmpId: 'E2', otherDate: '2026-11-10' });
  assert.equal(again.data.duplicate, true);
  // 乙在「我的申請」看得到（對方）
  const mine2 = call('uE2', 'me').data.changes;
  assert.equal(mine2.length, 1);
  assert.equal(mine2[0].asPartner, true);
  // 加班審核人、一般同仁不能審
  assert.equal(call('uE4', 'scDecideView', { id }).code, 'DENIED');
  const v = call('uS1', 'scDecideView', { id });
  assert.equal(v.data.canDecide.ok, true);
  const dec = call('uS1', 'scDecide', { id, approve: true, note: '好' });
  assert.equal(dec.data.change.status, '已核准');
  assert.equal(hm(shift('E1', '2026-11-10')), '11:00-17:00');
  assert.equal(hm(shift('E2', '2026-11-10')), '06:50-16:50');
  const t = texts(pushes.slice(1));
  assert.ok(t.some((x) => /"to":"uE1".*已核准您的換班申請.*審核意見：好/.test(x)));
  assert.ok(t.some((x) => /"to":"uE2".*和您的換班已由 庚 核准/.test(x)));
  assert.equal(call('uS1', 'scDecide', { id, approve: false }).code, 'DENIED');   // 已決定
  assert.equal(call('uE1', 'scCancel', { id }).code, 'DENIED');                   // 核准後不能取消
});

test('換班（不同天）：甲上乙的 11/12、乙上甲的 11/11', () => {
  const { call, shift, hm } = setup();
  const r = call('uE1', 'scApply', { type: '換班', date: '2026-11-11', otherEmpId: 'E2', otherDate: '2026-11-12' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.change.edits.length, 4);
  call('uS1', 'scDecide', { id: r.data.change.id, approve: true });
  assert.equal(shift('E1', '2026-11-11'), null);
  assert.equal(hm(shift('E2', '2026-11-11')), '06:50-16:50');
  assert.equal(hm(shift('E1', '2026-11-12')), '06:50-16:50');
  assert.equal(shift('E2', '2026-11-12'), null);
  // 兩人都休的日子換不了；不能和自己、不同職稱換
  assert.match(call('uE1', 'scApply', { type: '換班', date: '2026-11-11', otherEmpId: 'E1' }).error, /不能和自己換班/);
  assert.match(call('uE1', 'scApply', { type: '換班', date: '2026-11-10', otherEmpId: 'A1' }).error, /請選擇要和誰換班/);
});

test('改班：檢查代號、相同班別、還沒排班的月份、補申請天數', () => {
  const { call, shift, hm } = setup();
  assert.match(call('uE3', 'scApply', { type: '改班', date: '2026-11-11', toCode: '奇怪' }).error, /請選擇要改成/);
  assert.match(call('uE3', 'scApply', { type: '改班', date: '2026-11-11', toCode: '7-3' }).error, /和原本相同/);
  assert.match(call('uE3', 'scApply', { type: '改班', date: '2026-12-01', toCode: '11-5' }).error, /還沒排出來/);
  assert.match(call('uE3', 'scApply', { type: '改班', date: '2026-11-01', toCode: '11-5' }).error, /只能補 7 天內/);
  const r = call('uE3', 'scApply', { type: '改班', date: '2026-11-11', toCode: '11-5' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.change.summary, '11/11 丙 7-3 → 11-5');
  // 主管決定前可以取消；取消後不能再決定
  assert.equal(call('uE3', 'scCancel', { id: r.data.change.id }).data.change.status, '已取消');
  assert.equal(call('uS1', 'scDecide', { id: r.data.change.id, approve: true }).code, 'DENIED');
  assert.equal(hm(shift('E3', '2026-11-11')), '06:50-14:50');
});

test('改班、人事調整可以選 7 點班的開門班（▲），核准後時段提早', () => {
  const { call, shift, hm, ctx } = setup();
  const codes = call('uE1', 'scForm').data.codes;
  const op = codes.filter((c) => c.code.startsWith('▲'));
  assert.deepEqual(op.map((c) => c.code), ['▲ 7-5', '▲ 7-3', '▲ 7-1']);
  // 選單上的時段要和匯入解析（parseCode）算出來的一樣
  for (const c of op) {
    const p = ctx.parseCode(c.code.replace(' ', '\n'), '2026-11-11');
    assert.equal(c.label, c.code + ' 開門（' + ctx.minToHm(p.start) + '–' + ctx.minToHm(p.end) + '）');
  }
  const r = call('uE3', 'scApply', { type: '改班', date: '2026-11-11', toCode: '▲ 7-3' });
  assert.equal(r.ok, true, r.error);
  assert.equal(call('uS1', 'scDecide', { id: r.data.change.id, approve: true }).ok, true);
  const p = ctx.parseCode('▲\n7-3', '2026-11-11');
  assert.equal(hm(shift('E3', '2026-11-11')), ctx.minToHm(p.start) + '-' + ctx.minToHm(p.end));
  assert.notEqual(hm(shift('E3', '2026-11-11')), '06:50-14:50');
});

test('請假（時段）：核准後提早下班，提前下班的同意資格跟著變', () => {
  const { call, shift, hm } = setup();
  assert.match(call('uE1', 'scApply', { type: '請假', leaveType: '特休', leaveMode: '時段', date: '2026-11-10', start: '05:00', end: '07:00' }).error,
    /要在當天的上班時間/);
  assert.match(call('uE1', 'scApply', { type: '請假', leaveType: '天災停班', leaveMode: '時段', date: '2026-11-10', start: '13:00', end: '16:50' }).error,
    /請選擇假別/);
  assert.match(call('uE1', 'scApply', { type: '請假', leaveType: '特休', leaveMode: '時段', date: '2026-11-12', start: '13:00', end: '16:50' }).error,
    /沒有排班/);
  // 2026-12-14：請假以 1 小時為單位
  assert.match(call('uE1', 'scApply', { type: '請假', leaveType: '特休', leaveMode: '時段', date: '2026-11-10', start: '13:00', end: '16:50' }).error,
    /1 小時為單位（目前是 3 小時 50 分）/);
  const r = call('uE1', 'scApply', { type: '請假', leaveType: '特休', leaveMode: '時段', date: '2026-11-10', start: '12:50', end: '16:50', covered: true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.change.minutes, 240);
  assert.match(call('uE1', 'scApply', { type: '請假', leaveType: '病假', leaveMode: '時段', date: '2026-11-10', start: '15:00', end: '16:00' }).error, /重疊/);
  assert.equal(call('uE3', 'me').data.eligibleCount, 3);          // 甲、乙（11-5）、丁
  call('uS1', 'scDecide', { id: r.data.change.id, approve: true });
  assert.equal(hm(shift('E1', '2026-11-10')), '06:50-12:50');
  // 15:00 甲已經請假離開，不能同意丙的提前下班
  const ap = call('uE3', 'apply');
  assert.equal(ap.ok, true, ap.error);
  const v = call('uE1', 'agree', { id: ap.data.request.id });
  assert.equal(v.data.counted, false);
});

test('請假（整天＋區間）：附照片、主管看得到照片與逐日班別、核准後那幾天不上班', () => {
  const { call, shift, drive } = setup();
  const photo = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg').toString('base64');
  const r = call('uE3', 'scApply', { type: '請假', leaveType: '病假', leaveMode: '整天', date: '2026-11-10', dateTo: '2026-11-12', covered: true, photo });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.change.workDays, 3);
  assert.equal(r.data.change.hasPhoto, true);
  assert.equal(Object.keys(drive.files).length, 1);
  const v = call('uS1', 'scDecideView', { id: r.data.change.id });
  assert.equal(v.data.photo, photo);
  assert.deepEqual(v.data.plan.map((p) => p.code), ['7-5', '7-3', '7-5']);
  // 補傳照片：換掉舊的
  const p2 = 'data:image/jpeg;base64,' + Buffer.from('second').toString('base64');
  assert.equal(call('uE3', 'scPhoto', { id: r.data.change.id, photo: p2 }).ok, true);
  assert.equal(Object.values(drive.files).filter((f) => !f.trashed).length, 1);
  call('uS1', 'scDecide', { id: r.data.change.id, approve: true });
  ['2026-11-10', '2026-11-11', '2026-11-12'].forEach((d) => assert.equal(shift('E3', d), null));
  // 還沒排班的月份可以先請（排班表出來後再對上班別）；都休假的區間不用請
  const fut = call('uE1', 'scApply', { type: '請假', leaveType: '婚假', leaveMode: '整天', date: '2027-01-04', dateTo: '2027-01-09' });
  assert.equal(fut.ok, true, fut.error);
  assert.match(call('uE2', 'scApply', { type: '請假', leaveType: '事假', leaveMode: '整天', date: '2026-11-11', dateTo: '2026-11-11' }).error, /都沒有排班/);
});

test('加班表單與重疊檢查看的是異動後的班表', () => {
  const { call } = setup();
  const r = call('uE3', 'scApply', { type: '改班', date: '2026-11-10', toCode: '11-5' });
  call('uS1', 'scDecide', { id: r.data.change.id, approve: true });
  const f = call('uE3', 'otForm');
  const today = f.data.days.find((x) => x.date === '2026-11-10');
  assert.deepEqual([today.shift.start, today.shift.end], ['11:00', '17:00']);
  assert.match(call('uE3', 'otApply', { date: '2026-11-10', start: '16:50', end: '17:30', reason: '病人多' }).error, /重疊/);
});

// ── 最新班表 ───────────────────────────────────────────

test('最新班表：換班改代號＋黃底、請假只加藍底註解、同一格依核准先後', () => {
  const by = (ch) => ch.supervisorName + ' 核准';
  const edits = G.latestCellEdits([
    { type: '請假', empId: 'B', name: '乙', leaveType: '特休', leaveMode: '時段', date: '2026-11-10',
      start: 13 * 60, end: 16 * 60 + 50, minutes: 230, decidedMs: 3, supervisorName: '庚' },
    { type: '換班', name: '甲', otherName: '乙', decidedMs: 1, supervisorName: '庚',
      edits: [{ empId: 'A', name: '甲', date: '2026-11-10', from: '7-5', to: '11-5' },
              { empId: 'B', name: '乙', date: '2026-11-10', from: '11-5', to: '7-5' }] }
  ], by);
  const a = edits['2026-11-10|A'], b = edits['2026-11-10|B'];
  assert.equal(a.code, '11-5');
  assert.equal(a.bg, '#FFF2CC');
  assert.equal(a.notes[0], '換班：7-5 → 11-5（甲 ⇄ 乙），庚 核准');
  assert.equal(b.code, '7-5');                       // 換班的代號，請假不改代號
  assert.equal(b.bg, '#FFF2CC');                     // 先換班（黃底）保留
  assert.equal(b.notes[1], '請假 13:00–16:50（3 小時 50 分），庚 核准');   // 不寫假別
  assert.equal(b.tag, '請假 13:00–16:50');
  assert.equal(a.tag, '');
  assert.equal(G.codeToCellText('▲ 7-5'), '▲\n7-5');
  assert.equal(G.codeToCellText('消RO 11-6'), '消RO 11-6');
});

test('最新班表：請假寫在班別下一行，仍讀成原本的班；V、off 不加', () => {
  const t = G.leaveCellText('▲\n7-5', '請假', '2026-11-10');
  assert.equal(t, '▲\n7-5\n請假');
  const p = G.parseCode(t, '2026-11-10');
  assert.deepEqual([p.code, p.opener, p.unknown, p.note], ['7-5', true, false, '請假']);
  assert.equal(G.parseCode(G.leaveCellText('消RO 11-6', '請假 13:00–16:50', '2026-11-10'), '2026-11-10').code, '消RO 11-6');
  // 排班表實際的寫法：消RO 分兩行。直接加一行會被讀成 11-6／無法辨識，要先整理成一行
  for (const raw of ['消RO\n11-6', "消RO\n11-7'", '7-5\n婉筑', '▲\n7-3', "'10'-6'"]) {
    const before = G.parseCode(raw, '2026-12-10');
    const t2 = G.leaveCellText(raw, '請假', '2026-12-10');
    assert.ok(t2 && t2.endsWith('\n請假'), raw);
    const after = G.parseCode(t2, '2026-12-10');
    assert.deepEqual([after.code, after.start, after.end, after.opener, after.unknown],
                     [before.code, before.start, before.end, before.opener, false], raw);
  }
  assert.equal(G.leaveCellText('消RO\n11-6', '請假', '2026-12-10'), '消RO 11-6\n請假');
  assert.equal(G.leaveCellText('7-5\n婉筑', '請假', '2026-12-10'), '7-5\n婉筑\n請假');
  assert.equal(G.leaveCellText('V', '請假', '2026-11-10'), null);
  assert.equal(G.leaveCellText('off', '請假', '2026-11-10'), null);
  assert.equal(G.leaveCellText('7-5', '', '2026-11-10'), null);
});

test('最新班表：在月表裡找人與日期的格子（別名、註腳下方的列）', () => {
  const d = (day) => new Date(2015, 10, day);
  const values = [
    [115, '年', 11, '月'], [], [],
    ['日 期', d(1), d(2), d(3)], ['星期姓名', 0, 1, 2],
    ['王 小明', '7-5', 'off', '7-5'],
    ['阿華', 'off', '7-5', 'off'],
    ['▲需來開門', null],
    ['靜', 'V', 'V', 'V']
  ];
  assert.deepEqual(plain(G.locateCell(values, ['王小明'], 2)), { row: 5, col: 2 });
  assert.deepEqual(plain(G.locateCell(values, ['華', '阿華'], 3)), { row: 6, col: 3 });
  assert.deepEqual(plain(G.locateCell(values, ['靜'], 1)), { row: 8, col: 1 });
  assert.equal(G.locateCell(values, ['不存在'], 1), null);
  assert.equal(G.locateCell(values, ['王小明'], 15), null);
});

test('主管核准後標記要重產最新班表；不准不標記', () => {
  const { call, props } = setup();
  const r1 = call('uE3', 'scApply', { type: '改班', date: '2026-11-11', toCode: '11-5' });
  call('uS1', 'scDecide', { id: r1.data.change.id, approve: false });
  assert.equal(props.LATEST_SCHEDULE_DIRTY, undefined);
  const r2 = call('uE3', 'scApply', { type: '請假', leaveType: '特休', leaveMode: '時段', date: '2026-11-10', start: '13:00', end: '15:00' });
  call('uS1', 'scDecide', { id: r2.data.change.id, approve: true });
  assert.ok(props.LATEST_SCHEDULE_DIRTY);
});
