/**
 * 特休與庫存時數結餘（2026-12-10）：讓同仁在「我的班表與申請」看到自己還剩多少特休、庫存時數。
 *
 * 資料來源：加班費專案（OvertimeSalary）讀辦公室電腦 H 槽打卡檔的「NNN累計時數」工作表，
 * 按「匯入累計表」時順便產生 `假別結餘.xlsx`（只有姓名、特休剩餘、特休到期日、庫存時數剩餘、
 * 更新時間）放到 Google 雲端硬碟。本系統每天和班表一起匯入成「假別結餘」工作表。
 *
 * ⚠ **同仁只能看到自己的**：`myBalance_` 用已綁定的「員工」表那一列的姓名／別名去比對，
 * 只回傳那一列；API 回應裡不會有別人的數字（和「四週時數」同一個做法）。
 * ⚠ 那個 xlsx 有全體同仁的結餘，**它所在的 Drive 資料夾不要分享給同仁**。
 */

var BANK_SHEET_NAME = '假別結餘';          // xlsx 裡的工作表名稱（和加班費 leave_bank.EXPORT_SHEET 一致）
var BANK_IMPORT_STATE_KEY = 'BANK_IMPORT_STATE';

/** 表頭名稱 → 欄位。加班費那邊改欄名時這裡要跟著改。 */
var BANK_HEADERS = {
  '姓名': 'name',
  '特休剩餘': 'annualLeft',
  '特休到期日': 'annualExpiry',
  '庫存時數剩餘': 'hoursLeft',
  '更新時間': 'updatedAt'
};

function bankNum_(v) {
  if (v === '' || v === null || v === undefined) return '';
  var n = Number(v);
  return isNaN(n) ? '' : n;
}

/** 日期可能被試算表讀成 Date，也可能是「2027-01-01」文字。 */
function bankDate_(v) {
  if (v instanceof Date) return fmt_(v, 'yyyy-MM-dd');
  var m = /(\d{4})\D(\d{1,2})\D(\d{1,2})/.exec(String(v || ''));
  return m ? m[1] + '-' + pad2(+m[2]) + '-' + pad2(+m[3]) : '';
}

function bankTime_(v) {
  return v instanceof Date ? fmt_(v, 'yyyy/MM/dd HH:mm') : String(v || '');
}

/** xlsx 的 values → 要寫進「假別結餘」工作表的列。 */
function parseBankValues_(values) {
  if (!values || !values.length) throw new Error('「' + BANK_SHEET_NAME + '」工作表是空的。');
  var head = (values[0] || []).map(function (h) { return String(h || '').trim(); });
  var idx = {};
  head.forEach(function (h, i) { if (BANK_HEADERS[h]) idx[BANK_HEADERS[h]] = i; });
  if (idx.name === undefined) {
    throw new Error('「' + BANK_SHEET_NAME + '」工作表找不到「姓名」欄，請確認加班費程式產生的檔案。');
  }
  var out = [];
  for (var i = 1; i < values.length; i++) {
    var row = values[i] || [];
    var name = String(row[idx.name] || '').trim();
    if (!name) continue;
    out.push({
      name: name,
      annualLeft: idx.annualLeft === undefined ? '' : bankNum_(row[idx.annualLeft]),
      annualExpiry: idx.annualExpiry === undefined ? '' : bankDate_(row[idx.annualExpiry]),
      hoursLeft: idx.hoursLeft === undefined ? '' : bankNum_(row[idx.hoursLeft]),
      updatedAt: idx.updatedAt === undefined ? '' : bankTime_(row[idx.updatedAt])
    });
  }
  return out;
}

/** 整張重寫（這份資料每次都是全量，沒有「只更新某個月」的概念）。 */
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

/** 從 Drive 的 xlsx 匯入。回傳匯入了幾個人。 */
function importLeaveBalance(fileId) {
  var values = readXlsxSheets_(fileId, [BANK_SHEET_NAME])[BANK_SHEET_NAME];
  if (!values) throw new Error('檔案裡找不到工作表「' + BANK_SHEET_NAME + '」。');
  var rows = parseBankValues_(values);
  replaceBank_(rows);
  return rows.length;
}

/**
 * 每天和班表一起匯入（由 cronImportSchedule 呼叫）。
 * 檔案的 modifiedTime 沒變就略過，所以加班費那邊沒有重新匯出時不會白做一次轉檔。
 */
function cronImportLeaveBalance() {
  var cfg = settings_();
  var fileId = extractDriveId_(cfg.bankFileId);
  if (!fileId) return '';                 // 沒設定 = 不顯示特休與庫存時數
  var props = PropertiesService.getScriptProperties();
  var meta, note;
  try {
    meta = driveMeta_(fileId);
  } catch (e) {
    note = '讀不到假別結餘檔（' + e.message + '）';
    setSetting_('上次匯入假別結餘', fmt_(new Date(), 'MM/dd HH:mm') + ' ' + note);
    return note;
  }
  var state = fileId + '|' + meta.modifiedTime;
  if (props.getProperty(BANK_IMPORT_STATE_KEY) === state) return '';
  try {
    var n = importLeaveBalance(fileId);
    props.setProperty(BANK_IMPORT_STATE_KEY, state);
    note = '匯入 ' + n + ' 人';
  } catch (e) {
    note = '匯入失敗：' + e.message;
  }
  setSetting_('上次匯入假別結餘', fmt_(new Date(), 'MM/dd HH:mm') + ' ' + note);
  return note;
}

/** 選單：不等明天，馬上匯入一次。 */
function menuImportLeaveBalance() {
  var ui = SpreadsheetApp.getUi();
  var cfg = settings_();
  var r = ui.prompt('匯入假別結餘（特休、庫存時數）',
    '加班費程式產生的「假別結餘.xlsx」在 Drive 的網址或檔案 ID' +
    (cfg.bankFileId ? '\n（留白 = 用設定表裡的那一個）' : ''), ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  var fileId = extractDriveId_(r.getResponseText()) || extractDriveId_(cfg.bankFileId);
  if (!fileId) return ui.alert('沒有檔案 ID，取消匯入。');
  clearReadCache_();
  try {
    var n = importLeaveBalance(fileId);
    if (fileId !== extractDriveId_(cfg.bankFileId)) setSetting_('假別結餘檔案ID', fileId);
    PropertiesService.getScriptProperties().deleteProperty(BANK_IMPORT_STATE_KEY);
    setSetting_('上次匯入假別結餘', fmt_(new Date(), 'MM/dd HH:mm') + ' 匯入 ' + n + ' 人');
    ui.alert('匯入完成', '共 ' + n + ' 人。同仁在「我的班表與申請」就看得到自己的特休與庫存時數。',
      ui.ButtonSet.OK);
  } catch (e) {
    ui.alert('匯入失敗', e.message, ui.ButtonSet.OK);
  }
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
