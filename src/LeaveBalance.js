/**
 * 特休與庫存時數結餘（2026-12-10）：讓同仁在「我的班表與申請」看到自己還剩多少特休、庫存時數。
 *
 * 資料來源：加班費專案（OvertimeSalary）讀辦公室電腦 H 槽打卡檔的「NNN累計時數」工作表
 * （會計維護的假別台帳），會計在加班核對畫面按「匯入累計表」時，**直接用 HTTPS 送到這個
 * 網頁應用程式**（動作 `bankPush`），寫進「假別結餘」工作表。
 *
 * ⚠ **不經過雲端硬碟**（2026-12-10 使用者指出：診所的雲端硬碟全體同仁都能存取，
 * 放一份有全體結餘的檔案在上面會外洩）。所以不用 Drive 檔案、不用每日匯入，
 * 資料只存在這份試算表裡（只有管理者打得開）。
 *
 * ⚠ **同仁只能看到自己的**：`myBalance_` 用已驗證 ID token、已綁定的「員工」表那一列的
 * 姓名／別名去比對，只回傳那一列；API 回應裡不會有別人的姓名或數字（和「四週時數」同一個做法）。
 */

var BANK_TOKEN_PROP = 'BANK_PUSH_TOKEN';   // 加班費程式的連線金鑰（Script Properties）
var BANK_PUSH_MAX = 200;                   // 一次最多幾個人（防呆）

function bankNum_(v) {
  if (v === '' || v === null || v === undefined) return '';
  var n = Number(v);
  return isNaN(n) ? '' : n;
}

/** 日期統一成「2027-01-01」。 */
function bankDate_(v) {
  if (v instanceof Date) return fmt_(v, 'yyyy-MM-dd');
  var m = /(\d{4})\D(\d{1,2})\D(\d{1,2})/.exec(String(v || ''));
  return m ? m[1] + '-' + pad2(+m[2]) + '-' + pad2(+m[3]) : '';
}

/** 整張重寫（這份資料每次都是全量，沒有「只更新某個人」的概念）。 */
function replaceBank_(rows) {
  delete READ_CACHE_[TABLES.BANK.name];
  var sh = sheet_(TABLES.BANK);
  var header = header_(sh);
  var last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 1, last - 1, header.length).clearContent();
  if (rows.length) {
    sh.getRange(2, 1, rows.length, header.length)
      .setValues(rows.map(function (o) { return toRowArray_(TABLES.BANK, header, o); }));
  }
  delete READ_CACHE_[TABLES.BANK.name];
}

// ── 接收加班費程式送來的結餘 ──────────────────────────────

/**
 * 驗證加班費程式的連線金鑰。這個網頁應用程式是公開的（LINE webhook 需要），
 * 所以金鑰是唯一的門；設在 Script Properties，加班費那台電腦存在 Windows 認證管理員。
 */
function verifyMachineToken_(token) {
  var want = PropertiesService.getScriptProperties().getProperty(BANK_TOKEN_PROP);
  if (!want) {
    throw apiError_('TOKEN', '還沒設定連線金鑰，請在試算表選單執行「設定加班費程式連線金鑰…」。');
  }
  var got = String(token || '');
  // 長度先比，再逐字元比完才回傳（不要一遇到不同就 return，避免從反應時間猜金鑰）
  var same = got.length === want.length;
  for (var i = 0; i < want.length; i++) {
    if (got.charCodeAt(i) !== want.charCodeAt(i)) same = false;
  }
  if (!same) throw apiError_('TOKEN', '連線金鑰不對。');
  return { machine: true };
}

/**
 * 加班費程式送來全體同仁的結餘，整張覆寫。
 * 回傳只有筆數，**不回傳任何人的資料**。
 */
function apiBankPush_(who, body) {
  var rows = body && body.rows;
  if (!rows || !rows.length) throw apiError_('BAD_REQUEST', '沒有資料。');
  if (rows.length > BANK_PUSH_MAX) throw apiError_('BAD_REQUEST', '一次最多 ' + BANK_PUSH_MAX + ' 個人。');
  var out = [], updatedAt = '';
  rows.forEach(function (r) {
    var name = String((r && r.name) || '').trim();
    if (!name) return;
    updatedAt = String(r.updatedAt || updatedAt);
    out.push({
      name: name,
      annualLeft: bankNum_(r.annualLeft),
      annualExpiry: bankDate_(r.annualExpiry),
      hoursLeft: bankNum_(r.hoursLeft),
      updatedAt: String(r.updatedAt || '')
    });
  });
  if (!out.length) throw apiError_('BAD_REQUEST', '每一筆都沒有姓名。');
  replaceBank_(out);
  setSetting_('上次收到假別結餘', fmt_(new Date(), 'yyyy-MM-dd HH:mm') + '　' + out.length + ' 人' +
              (updatedAt ? '（資料時間 ' + updatedAt + '）' : ''));
  return { count: out.length };
}

// ── 給加班費程式：區間內的請假（2026-12-14，陳決定 LINE 的請假先讓加班費程式算）──────

var LEAVE_LIST_MAX_DAYS = 120;   // 一次最多查幾天（防呆；加班費一次看一個四週區間）

/**
 * 加班費程式用連線金鑰取回 [from, to] 之間的請假（動作 leaveList，只讀）。
 * 回傳已核准、待主管決定、已取消三種：
 *   已核准 → 加班費程式先算進去；待主管決定 → 只提示；
 *   已取消 → 核准後又被取消的，加班費那邊若已經登記了就提醒靜拿掉（已駁回的從來沒生效，不送）。
 * 含假別（只給加班費程式，不會出現在最新班表或其他同仁的畫面）。
 */
function apiLeaveList_(who, body) {
  var isDate = function (d) { return /^\d{4}-\d{2}-\d{2}$/.test(d || ''); };
  var from = String((body && body.from) || ''), to = String((body && body.to) || '');
  if (!isDate(from) || !isDate(to) || to < from) throw apiError_('BAD_REQUEST', '日期區間不對。');
  if (datesBetween(from, to).length > LEAVE_LIST_MAX_DAYS) {
    throw apiError_('BAD_REQUEST', '一次最多查 ' + LEAVE_LIST_MAX_DAYS + ' 天。');
  }
  var wanted = [STATUS.APPROVED, STATUS.SUPERVISOR, STATUS.CANCELLED];
  var out = [];
  changes_().forEach(function (ch) {
    if (ch.type !== CHANGE_TYPE.LEAVE || wanted.indexOf(ch.status) < 0) return;
    // 已取消但從來沒被主管決定過（申請人自己在核准前取消）：從來沒生效，不送
    if (ch.status === STATUS.CANCELLED && !ch.decidedMs) return;
    var rg = leaveRange(ch);
    if (rg.to < from || rg.from > to) return;
    out.push({
      id: ch.id, name: ch.name, empId: ch.empId, status: ch.status,
      leaveType: ch.leaveType, leaveMode: ch.leaveMode, date: ch.date, dateTo: rg.to,
      start: ch.start === null ? '' : minToHm(ch.start), end: ch.end === null ? '' : minToHm(ch.end),
      minutes: ch.minutes || 0,
      decidedAt: ch.decidedMs ? fmt_(new Date(ch.decidedMs), 'yyyy-MM-dd HH:mm') : '',
      by: ch.supervisorName || ''
    });
  });
  return { leaves: out, at: fmt_(new Date(), 'yyyy-MM-dd HH:mm') };
}

/** 選單：產生或設定加班費程式的連線金鑰。 */
function menuSetBankToken() {
  var ui = SpreadsheetApp.getUi();
  var props = PropertiesService.getScriptProperties();
  var cur = props.getProperty(BANK_TOKEN_PROP);
  var fresh = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  var r = ui.prompt('設定加班費程式連線金鑰',
    '加班費程式要用這組金鑰才能把特休、庫存時數送進來。\n' +
    (cur ? '（目前已經設過一組）\n' : '') +
    '直接按確定 = 用下面這組新的；也可以自己貼一組：\n\n' + fresh,
    ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  var token = r.getResponseText().trim() || fresh;
  if (token.length < 32) return ui.alert('金鑰太短', '至少 32 個字元。', ui.ButtonSet.OK);
  props.setProperty(BANK_TOKEN_PROP, token);
  ui.alert('已設定',
    '請到辦公室電腦的加班費專案，告訴 Claude「請設定 EarlyOffSystem 的連線金鑰」，' +
    '把下面這組貼給它（會存在那台電腦的 Windows 認證管理員，不會進 Git）：\n\n' + token,
    ui.ButtonSet.OK);
}

// ── 給 API 用：只取本人那一列 ────────────────────────────────

/** 這個人的姓名與別名（normName 後）。 */
function bankNames_(e) {
  return [e.name].concat(String(e.aliases || '').split(/[,，、]/)).map(normName).filter(Boolean);
}

/**
 * 回傳這位同仁自己的特休與庫存時數；找不到就回 null（不顯示那張卡片）。
 *
 * ⚠ 只回傳**本人**那一列。呼叫的人一定要傳已經驗證過 ID token、已綁定的「員工」表那一列，
 * 不可以用前端送來的姓名查。
 */
function myBalance_(emp) {
  if (!emp) return null;
  var names = bankNames_(emp);
  var hit = null;
  readAll_(TABLES.BANK).forEach(function (r) {
    if (!hit && names.indexOf(normName(r.name)) >= 0) hit = r;
  });
  if (!hit) return null;
  return {
    annualLeft: hit.annualLeft === '' ? null : Number(hit.annualLeft),
    annualExpiry: hit.annualExpiry || '',
    hoursLeft: hit.hoursLeft === '' ? null : Number(hit.hoursLeft),
    updatedAt: hit.updatedAt || ''
  };
}
