// 特休與庫存時數結餘（2026-12-10）：從加班費程式匯出的 xlsx 匯入，同仁在 LINE 只看得到自己的。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createEnv } = require('./gas-mock');

// vm context 裡的陣列、物件原型和這邊不同，比對前先過一次 JSON
const plain = (x) => JSON.parse(JSON.stringify(x));

// 加班費 leave_bank.write_export() 產生的工作表內容（第一列是表頭）
const SHEET = [
  ['姓名', '特休剩餘', '特休到期日', '庫存時數剩餘', '更新時間'],
  ['甲', 8.5, '2027-01-01', 120.5, '2026/12/10 16:32'],
  ['乙', 0, '2027-03-16', -14.5, '2026/12/10 16:32'],
  ['丙', 15, '', '', '2026/12/10 16:32'],
  ['', '', '', '', ''],                 // 空白列要略過
  ['靜', 5, '2027-05-01', 20, '2026/12/10 16:32']
];

function setup(sheet = SHEET) {
  const env = createEnv();
  const { ctx } = env;
  ctx.setupSheets();
  ctx.appendMany_(ctx.TABLES.EMP, [
    { empId: 'E1', name: '甲', userId: 'uE1', bindStatus: '已確認', role: '護理師' },
    { empId: 'E2', name: '乙', aliases: '乙別名', userId: 'uE2', bindStatus: '已確認', role: '護理師' },
    { empId: 'E9', name: '沒在表上的人', userId: 'uE9', bindStatus: '已確認', role: '護理師' },
    { empId: 'A1', name: '靜', userId: 'uA1', bindStatus: '已確認', role: '行政人員' }
  ]);
  ctx.readXlsxSheets_ = () => ({ 假別結餘: sheet });
  const call = (uid, action, extra = {}) =>
    JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ action, idToken: 'tok:' + uid, ...extra }) } }).s);
  env.clock.now = Date.UTC(2026, 11, 10, 7, 0);      // 12/10 15:00
  return { ...env, call };
}

test('匯入：讀表頭對欄位、略過空白列、數字與日期轉成一致的格式', () => {
  const { ctx } = setup();
  assert.equal(ctx.importLeaveBalance('fileid'), 4);
  const rows = ctx.readAll_(ctx.TABLES.BANK);
  assert.deepEqual(plain(rows.map((r) => r.name)), ['甲', '乙', '丙', '靜']);
  // 工作表讀回來可能是文字（測試用的記憶體試算表），數字比對前先轉型；myBalance_ 會回數字
  assert.equal(Number(rows[0].annualLeft), 8.5);
  assert.equal(rows[0].annualExpiry, '2027-01-01');
  assert.equal(Number(rows[0].hoursLeft), 120.5);
  assert.equal(Number(rows[1].hoursLeft), -14.5);    // 負數（預支）也要留著
  assert.equal(rows[2].annualExpiry, '');            // 沒有到期日
  assert.equal(rows[2].hoursLeft, '');               // 沒有庫存時數
});

test('匯入是全量重寫：第二次匯入不會變成兩倍', () => {
  const { ctx } = setup();
  ctx.importLeaveBalance('fileid');
  ctx.importLeaveBalance('fileid');
  assert.equal(ctx.readAll_(ctx.TABLES.BANK).length, 4);
});

test('沒有「姓名」欄或工作表不存在時，給看得懂的錯誤', () => {
  const { ctx } = setup([['代號', '特休剩餘'], ['甲', 1]]);
  assert.throws(() => ctx.importLeaveBalance('fileid'), /找不到「姓名」欄/);
  ctx.readXlsxSheets_ = () => ({ 假別結餘: null });
  assert.throws(() => ctx.importLeaveBalance('fileid'), /找不到工作表/);
});

test('員工只看得到自己的：API 回應裡沒有別人的數字', () => {
  const { ctx, call } = setup();
  ctx.importLeaveBalance('fileid');
  const mine = call('uE1', 'me');
  assert.deepEqual(plain(mine.data.bank),
    { annualLeft: 8.5, annualExpiry: '2027-01-01', hoursLeft: 120.5, updatedAt: '2026/12/10 16:32' });
  // 整個回應序列化後不能出現別人的姓名或數字
  const body = JSON.stringify(mine);
  ['"乙"', '"丙"', '"靜"', '-14.5', '"2027-05-01"'].forEach((other) => {
    assert.equal(body.includes(other), false, '回應裡出現了別人的資料：' + other);
  });
  // 行政的人拿到的是自己那一列
  assert.equal(call('uA1', 'me').data.bank.annualLeft, 5);
  assert.equal(call('uA1', 'me').data.bank.hoursLeft, 20);
});

test('別名也對得上；累計表沒有這個人就不顯示卡片（bank = null）', () => {
  const { ctx, call } = setup([
    ['姓名', '特休剩餘', '特休到期日', '庫存時數剩餘', '更新時間'],
    ['乙別名', 3, '2027-03-16', 10, '2026/12/10 16:32']
  ]);
  ctx.importLeaveBalance('fileid');
  assert.equal(call('uE2', 'me').data.bank.annualLeft, 3);
  assert.equal(call('uE9', 'me').data.bank, null);
});

test('還沒匯入過（工作表是空的）→ bank = null，畫面不顯示', () => {
  const { call } = setup();
  assert.equal(call('uE1', 'me').data.bank, null);
});

test('沒設「假別結餘檔案ID」時自動匯入什麼都不做', () => {
  const { ctx } = setup();
  assert.equal(ctx.cronImportLeaveBalance(), '');
  assert.equal(ctx.readAll_(ctx.TABLES.BANK).length, 0);
});
