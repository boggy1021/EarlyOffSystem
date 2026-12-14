// 特休與庫存時數結餘（2026-12-10）：加班費程式用 HTTPS 送進來（不經過雲端硬碟），
// 同仁在 LINE 只看得到自己的。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createEnv } = require('./gas-mock');

// vm context 裡的陣列、物件原型和這邊不同，比對前先過一次 JSON
const plain = (x) => JSON.parse(JSON.stringify(x));

const TOKEN = 'x'.repeat(64);
const ROWS = [
  { name: '甲', annualLeft: 8.5, annualExpiry: '2027-01-01', hoursLeft: 120.5, updatedAt: '2026/12/10 16:32' },
  { name: '乙', annualLeft: 0, annualExpiry: '2027-03-16', hoursLeft: -14.5, updatedAt: '2026/12/10 16:32' },
  { name: '丙', annualLeft: 15, annualExpiry: '', hoursLeft: null, updatedAt: '2026/12/10 16:32' },
  { name: '', annualLeft: 1, annualExpiry: '', hoursLeft: 1, updatedAt: '' },
  { name: '靜', annualLeft: 5, annualExpiry: '2027-05-01', hoursLeft: 20, updatedAt: '2026/12/10 16:32' }
];

function setup(withToken = true) {
  const env = createEnv();
  const { ctx } = env;
  ctx.setupSheets();
  ctx.appendMany_(ctx.TABLES.EMP, [
    { empId: 'E1', name: '甲', userId: 'uE1', bindStatus: '已確認', role: '護理師' },
    { empId: 'E2', name: '乙', aliases: '乙別名', userId: 'uE2', bindStatus: '已確認', role: '護理師' },
    { empId: 'E9', name: '沒在表上的人', userId: 'uE9', bindStatus: '已確認', role: '護理師' },
    { empId: 'A1', name: '靜', userId: 'uA1', bindStatus: '已確認', role: '行政人員' }
  ]);
  if (withToken) ctx.PropertiesService.getScriptProperties().setProperty('BANK_PUSH_TOKEN', TOKEN);
  const post = (payload) =>
    JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(payload) } }).s);
  const push = (rows = ROWS, token = TOKEN) => post({ action: 'bankPush', token, rows });
  const call = (uid, action, extra = {}) =>
    post({ action, idToken: 'tok:' + uid, ...extra });
  env.clock.now = Date.UTC(2026, 11, 10, 7, 0);      // 12/10 15:00
  return { ...env, push, call, post };
}

test('送進來：寫進「假別結餘」、略過沒有姓名的、回傳只有筆數', () => {
  const { ctx, push } = setup();
  const r = push();
  assert.equal(r.ok, true);
  assert.deepEqual(plain(r.data), { count: 4 });        // 沒有姓名那筆被略過
  const rows = ctx.readAll_(ctx.TABLES.BANK);
  assert.deepEqual(plain(rows.map((x) => x.name)), ['甲', '乙', '丙', '靜']);
  assert.equal(Number(rows[0].annualLeft), 8.5);
  assert.equal(rows[0].annualExpiry, '2027-01-01');
  assert.equal(Number(rows[1].hoursLeft), -14.5);      // 負數（預支）要留著
  assert.equal(rows[2].annualExpiry, '');
  assert.equal(rows[2].hoursLeft, '');
  assert.match(ctx.settings_().lastBankPush, /4 人/);
});

test('是整張覆寫：第二次送不會變成兩倍；人少了也會跟著少', () => {
  const { ctx, push } = setup();
  push();
  push();
  assert.equal(ctx.readAll_(ctx.TABLES.BANK).length, 4);
  push([ROWS[0]]);
  assert.equal(ctx.readAll_(ctx.TABLES.BANK).length, 1);
});

test('金鑰不對、沒帶金鑰、還沒設金鑰都會被擋，而且不會寫進去', () => {
  const { ctx, push } = setup();
  const bad = push(ROWS, 'y'.repeat(64));
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'TOKEN');
  assert.equal(push(ROWS, '').ok, false);
  assert.equal(ctx.readAll_(ctx.TABLES.BANK).length, 0);

  const none = setup(false);
  const r = none.push();
  assert.equal(r.ok, false);
  assert.match(r.error, /還沒設定連線金鑰/);
  assert.equal(none.ctx.readAll_(none.ctx.TABLES.BANK).length, 0);
});

test('沒有資料、全部沒姓名、超過上限都擋掉', () => {
  const { push } = setup();
  assert.match(push([]).error, /沒有資料/);
  assert.match(push([{ name: ' ', annualLeft: 1 }]).error, /都沒有姓名/);
  const many = [];
  for (let i = 0; i < 201; i++) many.push({ name: 'N' + i });
  assert.match(push(many).error, /一次最多/);
});

test('員工只看得到自己的：API 回應裡沒有別人的數字', () => {
  const { push, call } = setup();
  push();
  const mine = call('uE1', 'me');
  assert.deepEqual(plain(mine.data.bank),
    { annualLeft: 8.5, annualExpiry: '2027-01-01', hoursLeft: 120.5, updatedAt: '2026/12/10 16:32' });
  const body = JSON.stringify(mine);
  ['"乙"', '"丙"', '"靜"', '-14.5', '"2027-05-01"'].forEach((other) => {
    assert.equal(body.includes(other), false, '回應裡出現了別人的資料：' + other);
  });
  assert.equal(call('uA1', 'me').data.bank.annualLeft, 5);
  assert.equal(call('uA1', 'me').data.bank.hoursLeft, 20);
});

test('別名也對得上；結餘表沒有這個人就不顯示卡片（bank = null）', () => {
  const { push, call } = setup();
  push([{ name: '乙別名', annualLeft: 3, annualExpiry: '2027-03-16', hoursLeft: 10, updatedAt: '' }]);
  assert.equal(call('uE2', 'me').data.bank.annualLeft, 3);
  assert.equal(call('uE9', 'me').data.bank, null);
});

test('還沒送過（工作表是空的）→ bank = null，畫面不顯示', () => {
  const { call } = setup();
  assert.equal(call('uE1', 'me').data.bank, null);
});

// ── 加班費程式取回請假清單（leaveList，2026-12-14）────────────────
function addLeaves(ctx) {
  ctx.appendMany_(ctx.TABLES.CHG, [
    { id: 'L1', type: '請假', empId: 'E1', name: '甲', date: '2026-12-03', dateTo: '2026-12-04',
      leaveType: '特休', leaveMode: '整天', status: '已核准', supervisorName: '主管', decidedAt: Date.UTC(2026, 11, 2) },
    { id: 'L2', type: '請假', empId: 'E2', name: '乙', date: '2026-12-05', leaveType: '事假', leaveMode: '時段',
      start: '13:00', end: '15:00', minutes: 120, status: '已核准', decidedAt: Date.UTC(2026, 11, 4) },
    { id: 'L3', type: '請假', empId: 'E2', name: '乙', date: '2026-12-06', leaveType: '病假', leaveMode: '整天',
      dateTo: '2026-12-06', status: '待主管決定' },
    { id: 'L4', type: '請假', empId: 'E1', name: '甲', date: '2026-12-07', dateTo: '2026-12-07', leaveType: '事假',
      leaveMode: '整天', status: '已取消', decidedAt: Date.UTC(2026, 11, 5) },        // 核准後被取消
    { id: 'L5', type: '請假', empId: 'E1', name: '甲', date: '2026-12-08', dateTo: '2026-12-08', leaveType: '事假',
      leaveMode: '整天', status: '已取消' },                                              // 自己在核准前取消
    { id: 'L6', type: '請假', empId: 'E1', name: '甲', date: '2026-12-09', dateTo: '2026-12-09', leaveType: '事假',
      leaveMode: '整天', status: '已駁回', decidedAt: Date.UTC(2026, 11, 5) },
    { id: 'L7', type: '請假', empId: 'E1', name: '甲', date: '2027-01-09', dateTo: '2027-01-09', leaveType: '事假',
      leaveMode: '整天', status: '已核准', decidedAt: Date.UTC(2026, 11, 5) },            // 區間外
    { id: 'S1', type: '改班', empId: 'E1', name: '甲', date: '2026-12-03', edits: '[]', status: '已核准' }
  ]);
}

test('leaveList：只送請假；已核准、待決、核准後取消，含假別與時段', () => {
  const { ctx, post } = setup();
  addLeaves(ctx);
  const r = post({ action: 'leaveList', token: TOKEN, from: '2026-12-01', to: '2026-12-28' });
  assert.equal(r.ok, true);
  const got = plain(r.data.leaves);
  assert.deepEqual(got.map((x) => x.id), ['L1', 'L2', 'L3', 'L4']);
  assert.equal(got[0].dateTo, '2026-12-04');
  assert.equal(got[0].leaveType, '特休');
  assert.equal(got[1].start, '13:00');
  assert.equal(got[1].end, '15:00');
  assert.equal(got[1].minutes, 120);
  assert.equal(got[2].status, '待主管決定');
  assert.equal(got[3].status, '已取消');
});

test('leaveList：金鑰不對、日期不對都拒絕', () => {
  const { ctx, post } = setup();
  addLeaves(ctx);
  const bad = post({ action: 'leaveList', token: 'y'.repeat(64), from: '2026-12-01', to: '2026-12-28' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'TOKEN');
  assert.equal(JSON.stringify(bad).includes('特休'), false);
  assert.equal(post({ action: 'leaveList', token: TOKEN, from: '2026-12-28', to: '2026-12-01' }).ok, false);
  assert.equal(post({ action: 'leaveList', token: TOKEN, from: '2026-01-01', to: '2026-12-31' }).ok, false);
  // 同仁的 ID token 不能叫這個動作
  assert.equal(post({ action: 'leaveList', idToken: 'tok:uE1', from: '2026-12-01', to: '2026-12-28' }).ok, false);
});