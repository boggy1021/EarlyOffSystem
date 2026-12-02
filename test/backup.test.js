// 備援計畫（2026-12-02）：LINE 訊息用量監看與 Email 提醒、待我審核清單。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createEnv } = require('./gas-mock');

function setup() {
  const env = createEnv();
  const { ctx } = env;
  ctx.setupSheets();
  ctx.appendMany_(ctx.TABLES.EMP, [
    { empId: 'E1', name: '甲', userId: 'uE1', bindStatus: '已確認', role: '護理師' },
    { empId: 'E2', name: '乙', userId: 'uE2', bindStatus: '已確認', role: '護理師' },
    { empId: 'E3', name: '丙', userId: 'uE3', bindStatus: '已確認', role: '護理師', otApprover: '是' },
    { empId: 'S1', name: '庚', userId: 'uS1', bindStatus: '已確認', role: '主管' }
  ]);
  const d = (day) => new Date(2015, 10, day);
  const grid = [
    [115, '年', 11, '月'], [], [],
    ['日 期', d(10), d(11)], ['星期姓名', 2, 3],
    ['甲', '7-5', '7-5'], ['乙', '7-5', '7-3'], ['丙', '7-5', 'off'], ['▲需來開門', null]
  ];
  ctx.readXlsxSheet_ = () => grid;
  ctx.importSchedule('fileid', '11511');
  const call = (uid, action, extra = {}) =>
    JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ action, idToken: 'tok:' + uid, ...extra }) } }).s);
  const at = (hhmm) => {
    const [h, m] = hhmm.split(':').map(Number);
    env.clock.now = Date.UTC(2026, 10, 10, h - 8, m);
  };
  return { ...env, call, at };
}

const setting = (ctx, key) => (ctx.readAll_(ctx.TABLES.SETTINGS).find((r) => r.key === key) || {}).value;

test('訊息用量：每小時最多查一次、寫進設定表；80% 和用完各寄一次 Email；下個月重新計算', () => {
  const { ctx, line, mails, clock } = setup();
  line.used = 87;
  ctx.clearReadCache_();
  ctx.cronExpire();
  ctx.clearReadCache_();
  assert.match(setting(ctx, '本月訊息用量'), /^87／200（剩 113 則）/);
  assert.equal(mails.length, 0);
  assert.equal(line.quotaCalls, 2);

  line.used = 165;
  clock.now += 30 * 60000;          // 半小時內不重查
  ctx.cronExpire();
  assert.equal(line.quotaCalls, 2);
  clock.now += 31 * 60000;
  ctx.clearReadCache_();
  ctx.cronExpire();
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, 'owner@example.com');
  assert.match(mails[0].subject, /已用 83%/);
  assert.match(mails[0].body, /待我審核/);

  clock.now += 61 * 60000;          // 同一等級不重寄
  ctx.clearReadCache_();
  ctx.cronExpire();
  assert.equal(mails.length, 1);

  // 推播被 LINE 拒絕（額度用完）→ 下一次排程馬上重查，寄「已用完」；提醒 Email 可在設定表指定
  const row = ctx.readAll_(ctx.TABLES.SETTINGS).find((r) => r.key === '額度提醒Email');
  ctx.update_(ctx.TABLES.SETTINGS, row._row, { value: 'hr@example.com' });
  line.used = 200;
  line.pushStatus = 429;
  clock.now += 5 * 60000;
  ctx.push_('uE1', [ctx.textMsg_('x')]);
  ctx.clearReadCache_();
  ctx.cronExpire();
  assert.equal(mails.length, 2);
  assert.equal(mails[1].to, 'hr@example.com');
  assert.match(mails[1].subject, /已用完/);

  // 下個月：用量歸零，再到 80% 會再寄
  clock.now = Date.UTC(2026, 11, 20, 2, 0);
  line.used = 170;
  ctx.clearReadCache_();
  ctx.cronExpire();
  assert.equal(mails.length, 3);
  assert.match(mails[2].subject, /85%/);
});

test('訊息用量：沒有上限的方案不寄信', () => {
  const { ctx, line, mails } = setup();
  line.limit = null;
  line.used = 999;
  ctx.cronExpire();
  ctx.clearReadCache_();
  assert.match(setting(ctx, '本月訊息用量'), /本月已用 999 則（沒有上限）/);
  assert.equal(mails.length, 0);
});

test('待我審核：主管看到提前下班、加班、換班改班請假；加班審核人只看到加班；一般同仁沒有', () => {
  const { ctx, call, at, line, clock } = setup();
  line.used = 120;
  ctx.checkQuota_(true);
  at('15:00');
  // 甲申請加班；乙請假；甲提前下班被通報到主管
  const ot = call('uE1', 'otApply', { date: '2026-11-10', start: '16:50', end: '17:30', reason: '下機' });
  assert.equal(ot.ok, true, ot.error);
  at('15:01');
  const lv = call('uE2', 'scApply', { type: '請假', leaveType: '特休', leaveMode: '整天', date: '2026-11-11', dateTo: '2026-11-11' });
  assert.equal(lv.ok, true, lv.error);
  at('15:02');
  const ap = call('uE1', 'apply');
  assert.equal(ap.ok, true, ap.error);
  const rep = call('uE2', 'report', { id: ap.data.request.id, reason: '人手不足' });
  assert.equal(rep.ok, true, rep.error);

  const sup = call('uS1', 'me').data;
  assert.deepEqual(sup.pending.map((x) => [x.page, x.kind, x.name]), [
    ['otDecide', '加班', '甲'], ['scDecide', '請假', '乙'], ['decide', '提前下班', '甲']
  ]);
  assert.equal(sup.pending[0].what, '11/10 16:50–17:30');
  assert.match(sup.pending[1].what, /特休 11\/11/);
  assert.match(sup.quotaText, /120／200/);

  const ota = call('uE3', 'me').data;                       // 加班審核人
  assert.deepEqual(ota.pending.map((x) => x.page), ['otDecide']);
  assert.equal(call('uE2', 'me').data.pending, null);      // 一般同仁
  assert.equal(call('uE2', 'me').data.quotaText, '');

  // 決定後就不在清單上；加班審核人自己的加班不列給自己
  call('uS1', 'otDecide', { id: ot.data.overtime.id, approve: true });
  at('15:10');
  const own = call('uE3', 'otApply', { date: '2026-11-10', start: '16:50', end: '17:30', reason: '下機' });
  assert.equal(own.ok, true, own.error);
  assert.deepEqual(call('uE3', 'me').data.pending, []);
  assert.deepEqual(call('uS1', 'me').data.pending.map((x) => x.name), ['乙', '甲', '丙']);

  // 隔天：昨天沒決定的提前下班不再列（已經沒有意義）
  clock.now = Date.UTC(2026, 10, 11, 1, 0);
  assert.deepEqual(call('uS1', 'me').data.pending.map((x) => x.name), ['乙', '丙']);
});
