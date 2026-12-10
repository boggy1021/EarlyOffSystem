/**
 * Google Sheets 資料存取。欄位依第 1 列的表頭名稱對應，管理者調整欄位順序不影響程式。
 */

var TZ = 'Asia/Taipei';

// 欄位型別：text（預設）、date（yyyy-MM-dd 文字）、time（HH:mm 文字）、ts（時間戳，Date）、bool
var TABLES = {
  EMP: {
    name: '員工',
    cols: [
      ['empId', '員工編號'], ['name', '姓名'], ['aliases', '別名'], ['userId', 'LINE userId'],
      ['lineName', 'LINE 名稱'], ['bindStatus', '綁定狀態'], ['bindAt', '綁定申請時間', 'ts'],
      ['role', '角色'], ['otApprover', '加班審核', 'bool'],
      ['schedManager', '班表管理', 'bool']
    ]
  },
  SCHED: {
    name: '班表',
    cols: [
      ['date', '日期', 'date'], ['empId', '員工編號'], ['name', '姓名'],
      ['start', '上班時間', 'time'], ['end', '下班時間', 'time'],
      ['baseStart', '比對上班', 'time'], ['baseEnd', '比對下班', 'time'],
      ['raw', '原始代號', 'code'], ['note', '備註'],
      ['breakStart', '午休開始', 'time'], ['breakEnd', '午休結束', 'time']
    ]
  },
  REQ: {
    name: '申請',
    cols: [
      ['id', '申請ID'], ['empId', '員工編號'], ['name', '姓名'], ['date', '日期', 'date'],
      ['start', '表定上班', 'time'], ['end', '表定下班', 'time'],
      ['baseStart', '比對上班', 'time'], ['baseEnd', '比對下班', 'time'],
      ['createdAt', '申請時間', 'ts'], ['expiresAt', '失效時間', 'ts'], ['status', '狀態'],
      ['closedAt', '結案時間', 'ts'], ['closeBy', '結案方式'], ['approvedAt', '核准時間', 'ts']
    ]
  },
  VOTE: {
    name: '同意紀錄',
    cols: [
      ['reqId', '申請ID'], ['voterEmpId', '點選者編號'], ['voterName', '點選者姓名'],
      ['at', '時間', 'ts'], ['counted', '是否計入', 'bool'], ['reason', '不計原因']
    ]
  },
  REPORT: {
    name: '通報紀錄',
    cols: [
      ['reqId', '申請ID'], ['reporterEmpId', '通報人編號'], ['reporterName', '通報人姓名'],
      ['at', '時間', 'ts'], ['reason', '原因'], ['supervisorEmpId', '主管編號'],
      ['decision', '決定'], ['decidedAt', '決定時間', 'ts']
    ]
  },
  OT: {
    name: '加班申請',
    cols: [
      ['id', '申請ID'], ['empId', '員工編號'], ['name', '姓名'], ['date', '日期', 'date'],
      ['shiftStart', '表定上班', 'time'], ['shiftEnd', '表定下班', 'time'],
      ['start', '加班開始', 'time'], ['end', '加班結束', 'time'], ['minutes', '加班分鐘'],
      ['reason', '原因'], ['createdAt', '申請時間', 'ts'], ['status', '狀態'],
      ['supervisorEmpId', '主管編號'], ['supervisorName', '主管姓名'], ['decidedAt', '決定時間', 'ts'],
      ['decisionNote', '審核意見'],
      // 2026-12-04：結束「到打卡下班」時「是」，加班結束、加班分鐘留白，加班費程式用實際打卡下班
      ['untilPunch', '到打卡下班', 'bool']
    ]
  },
  // 換班、改班、請假共用一張表（「類型」欄區分）。「異動內容」是換班／改班的格子異動（JSON）。
  CHG: {
    name: '班表異動',
    cols: [
      ['id', '申請ID'], ['type', '類型'], ['empId', '員工編號'], ['name', '姓名'],
      ['date', '日期', 'date'], ['dateTo', '結束日期', 'date'],
      ['otherEmpId', '對方編號'], ['otherName', '對方姓名'], ['otherDate', '對方日期', 'date'],
      ['edits', '異動內容'], ['summary', '異動說明'],
      ['leaveType', '假別'], ['leaveMode', '請假方式'], ['start', '開始時間', 'time'], ['end', '結束時間', 'time'],
      ['minutes', '請假分鐘'], ['workDays', '上班日數'],
      ['agreed', '已取得對方同意', 'bool'], ['covered', '已找好代班', 'bool'], ['reason', '原因'],
      ['photoId', '證明照片'], ['createdAt', '申請時間', 'ts'], ['status', '狀態'],
      ['supervisorEmpId', '主管編號'], ['supervisorName', '主管姓名'], ['decidedAt', '決定時間', 'ts'],
      ['decisionNote', '審核意見']
    ]
  },
  // 特休與庫存時數結餘（2026-12-10）：由加班費專案匯出到 Drive，每天自動匯入這張表。
  // 員工在 LINE 只看得到**自己那一列**（myBalance_ 依綁定的員工比對姓名，前端拿不到別人的）。
  BANK: {
    name: '假別結餘',
    cols: [
      ['name', '姓名'], ['annualLeft', '特休剩餘'], ['annualExpiry', '特休到期日', 'date'],
      ['hoursLeft', '庫存時數剩餘'], ['updatedAt', '更新時間']
    ]
  },
  SETTINGS: {
    name: '設定',
    cols: [['key', '項目'], ['value', '值'], ['desc', '說明']]
  }
};

var BIND = { NONE: '未綁定', PENDING: '待確認', OK: '已確認' };
// 提前下班只能由同職稱的同仁同意（護理師同意護理師、行政人員同意行政人員）；主管只負責決定
var ROLE = { NURSE: '護理師', ADMIN: '行政人員', CLEANER: '清潔人員', SUPERVISOR: '主管' };
var DECISION = { OK: '准', NO: '不准' };

var SETTING_DEFAULTS = [
  ['同意門檻', 2, '需要幾位在班同仁同意'],
  ['逾時分鐘', 30, '未達門檻的申請幾分鐘後失效（不會晚於表定下班）'],
  ['留守寬容分鐘', 15, '同意者的表定下班最多可以比申請人早幾分鐘（例如 11-5 申請時 7-5 仍可同意）'],
  ['群組名稱', '淨新洗腎室', '申請頁提示要分享到哪個 LINE 群組（只填名稱，畫面會顯示成「淨新洗腎室」群組）'],
  ['加班補登天數', 7, '加班申請最多可以補登幾天前（0 = 只能申請今天）'],
  ['異動補登天數', 7, '換班、改班、請假最多可以補申請幾天前（0 = 只能申請今天以後）'],
  ['證明照片資料夾ID', '', '請假證明照片存放的 Drive 資料夾（留白 = 第一次上傳時自動建立，只有管理者看得到）'],
  ['班表檔案ID', '', 'Google Drive 上排班表 xlsx 的檔案 ID 或網址（匯入班表時會自動更新）'],
  ['上次自動匯入', '', '每天清晨自動匯入班表的結果（系統寫入，不用改）'],
  ['最新班表資料夾ID', '', '「NNN年排班表_最新.xlsx」存放的 Drive 資料夾（留白 = 自動在我的雲端硬碟建立「最新排班表勿動」）'],
  ['上次產生最新班表', '', '最新班表的產生結果（系統寫入，不用改）'],
  ['快速讀取', '', '一次讀完所有表的狀態；寫著「失敗」代表系統變慢了，請在試算表選單執行「速度測試」（系統寫入，不用改）'],
  ['本月訊息用量', '', 'LINE 免費推播額度的本月用量，每小時更新（系統寫入，不用改）'],
  ['額度提醒Email', '', '訊息用到 80%、用完時寄提醒到這個 Email（留白 = 寄給系統擁有者）'],
  ['假別結餘檔案ID', '', '加班費程式產生的「假別結餘.xlsx」在 Drive 的檔案 ID 或網址（留白 = 不顯示特休與庫存時數）'],
  ['上次匯入假別結餘', '', '每天自動匯入特休與庫存時數的結果（系統寫入，不用改）']
];

function ss_() {
  var id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
}

function sheet_(t) {
  var sh = ss_().getSheetByName(t.name);
  if (!sh) throw new Error('找不到工作表「' + t.name + '」，請先執行「初始化工作表」。');
  return sh;
}

// ── 值轉換 ─────────────────────────────────────────────

function fmt_(d, pattern) {
  return Utilities.formatDate(d, TZ, pattern);
}

function normDateText_(v, disp) {
  var m = /(\d{4})\D(\d{1,2})\D(\d{1,2})/.exec(String(disp || v || ''));
  return m ? m[1] + '-' + pad2(+m[2]) + '-' + pad2(+m[3]) : '';
}

/**
 * 班別代號被試算表轉成日期的補救（2026-12-02 發現）：「原始代號」欄沒設純文字時，「7-5」「11-5」
 * 會被存成 7/5、11/5 的日期，讀出來變成「Sun Jul 05 2026 00:00:00 GMT+0800 (台北標準時間)」。
 * 讀的時候換回「7-5」；換班、改班記下的 edits 也可能已經是這種文字，一併換回。
 */
function fixCodeText_(s) {
  var m = /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) (\d{1,2}) \d{4} \d{2}:\d{2}:\d{2} GMT/.exec(String(s || ''));
  if (!m) return s;
  var mon = 'JanFebMarAprMayJunJulAugSepOctNovDec'.indexOf(m[1]) / 3 + 1;
  return mon >= 1 ? mon + '-' + (+m[2]) : s;
}

function normTimeText_(v, disp) {
  var m = /(\d{1,2}):(\d{2})/.exec(String(disp || v || ''));
  return m ? pad2(+m[1]) + ':' + m[2] : '';
}

function readCell_(type, v, disp) {
  switch (type) {
    case 'date': return normDateText_(v, disp);
    case 'time': return normTimeText_(v, disp);
    case 'ts': return isDateValue(v) ? v.getTime() : (v ? new Date(v).getTime() || null : null);
    case 'bool': return v === true || v === 'TRUE' || v === '是';
    case 'code': return isDateValue(v) ? fmt_(v, 'yyyy-MM-dd').slice(5).split('-').map(Number).join('-') : fixCodeText_(v === null || v === undefined ? '' : String(v).trim());
    default: return v === null || v === undefined ? '' : String(v).trim();
  }
}

function writeCell_(type, v) {
  if (v === null || v === undefined) return '';
  switch (type) {
    case 'ts': return typeof v === 'number' ? new Date(v) : v;
    case 'bool': return v ? '是' : '否';
    default: return v;
  }
}

// ── 通用表格操作 ─────────────────────────────────────────

// 同一次請求內，同一張表只讀一次（讀表是最慢的部分）；寫入該表時清掉快取。
// 每次 API 請求開頭 clearReadCache_()，不會讀到上一次請求的舊資料。
var READ_CACHE_ = {};

function clearReadCache_() { READ_CACHE_ = {}; }

function copyRows_(rows) {
  return rows.map(function (o) { return Object.assign({}, o); });
}

/** 讀整張表，回傳 [{_row, 欄位...}]。 */
function readAll_(t) {
  if (READ_CACHE_[t.name]) return copyRows_(READ_CACHE_[t.name]);
  var out = readAllFromSheet_(t);
  READ_CACHE_[t.name] = out;
  return copyRows_(out);
}

/**
 * 一次讀完所有表，放進 READ_CACHE_（2026-12-02）。速度測試：每讀一張表約 0.25 秒、和列數幾乎無關，
 * 「我的班表與申請」要讀 8 張表 ≈ 2 秒；改用 Sheets API batchGet 一次讀完。
 * 讀不到（例如還沒初始化、Sheets 服務沒開）就照舊一張一張讀。
 */
function prefetchTables_() {
  if (typeof Sheets === 'undefined') return;
  var keys = Object.keys(TABLES);
  var res;
  try {
    res = Sheets.Spreadsheets.Values.batchGet(ss_().getId(), {
      ranges: keys.map(function (k) { return "'" + TABLES[k].name + "'"; }),
      valueRenderOption: 'UNFORMATTED_VALUE',
      dateTimeRenderOption: 'SERIAL_NUMBER'
    });
  } catch (e) {
    console.warn('一次讀完所有表失敗，改成一張一張讀：' + e.message);
    notePrefetch_(false, e.message);
    return;
  }
  notePrefetch_(true);
  var offset = tzOffsetMs_();
  (res.valueRanges || []).forEach(function (vr, i) {
    var t = TABLES[keys[i]];
    if (t) READ_CACHE_[t.name] = rowsFromValues_(t, serialToValues_(t, vr.values || [], offset));
  });
}

/**
 * 快速讀取失敗時在「設定」表記一行（使用者 2026-12-02 要求），恢復時也記一行。
 * 失敗期間每 6 小時最多記一次，避免每個請求都寫設定表。
 */
var PREFETCH_FAIL_KEY = 'PREFETCH_FAILED_AT';
function notePrefetch_(ok, msg) {
  try {
    var props = PropertiesService.getScriptProperties();
    var last = +props.getProperty(PREFETCH_FAIL_KEY) || 0;
    var now = fmt_(new Date(), 'yyyy-MM-dd HH:mm');
    if (ok) {
      if (!last) return;
      setSetting_('快速讀取', now + '　已恢復正常');
      props.deleteProperty(PREFETCH_FAIL_KEY);
    } else if (Date.now() - last > 6 * 3600000) {
      setSetting_('快速讀取', now + '　失敗，已改回一張一張讀（開啟會比較慢）：' + msg +
                  '。請在試算表選單執行「速度測試」，有授權視窗就按允許。');
      props.setProperty(PREFETCH_FAIL_KEY, String(Date.now()));
    }
  } catch (e) {
    console.warn('記錄快速讀取狀態失敗：' + e.message);
  }
}

/** 台北時間和 UTC 的差（毫秒）。 */
function tzOffsetMs_() {
  var d = new Date(), s = fmt_(d, 'yyyy-MM-dd HH:mm:ss').split(/\D/).map(Number);
  return Math.round((Date.UTC(s[0], s[1] - 1, s[2], s[3], s[4], s[5]) - d.getTime()) / 60000) * 60000;
}

/**
 * batchGet 的值 → 和 getValues 相同的樣子：每列補到表頭寬度；日期時間是「序號」（1899-12-30 起的天數，
 * 試算表時區），依欄位型別換回：ts → Date、date → 'yyyy-MM-dd'、time → 'HH:mm'、code → 「7-5」。
 */
function serialToValues_(t, raw, offset) {
  var header = raw[0] || [];
  var idx = colIndex_(t, header), typeAt = {};
  t.cols.forEach(function (c) { if (idx[c[0]] !== undefined) typeAt[idx[c[0]]] = c[2]; });
  var day = function (v) { return new Date((Math.floor(v) - 25569) * 86400000); };   // UTC 欄位就是當地日期
  return raw.map(function (row, r) {
    var out = [];
    for (var i = 0; i < header.length; i++) {
      var v = row[i] === undefined || row[i] === null ? '' : row[i];
      var type = typeAt[i];
      if (r > 0 && typeof v === 'number' && type) {
        if (type === 'ts') v = new Date(Math.round((v - 25569) * 86400000) - offset);
        else if (type === 'date') { var d = day(v); v = d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()); }
        else if (type === 'time') { var m = Math.round((v - Math.floor(v)) * 1440); v = pad2(Math.floor(m / 60) % 24) + ':' + pad2(m % 60); }
        else if (type === 'code') { var c = day(v); v = (c.getUTCMonth() + 1) + '-' + c.getUTCDate(); }
      }
      out.push(v);
    }
    return out;
  });
}

function readAllFromSheet_(t) {
  var sh = sheet_(t);
  var rng = sh.getDataRange();
  return rowsFromValues_(t, rng.getValues(), function () { return rng.getDisplayValues(); });
}

/** 表格值（第一列是表頭）→ [{_row, 欄位...}]。getDisp：需要顯示文字時才呼叫。 */
function rowsFromValues_(t, vals, getDisp) {
  if (!vals.length) return [];
  var idx = colIndex_(t, vals[0]);
  // 顯示文字只有日期、時間欄被試算表轉成日期（不是純文字）時才需要；多讀一次很花時間（2026-12-02）
  var needDisp = false;
  t.cols.forEach(function (c) {
    var i = idx[c[0]];
    if (needDisp || i === undefined || (c[2] !== 'date' && c[2] !== 'time')) return;
    for (var r = 1; r < vals.length; r++) {
      if (typeof vals[r][i] !== 'string') { if (vals[r][i] !== null && vals[r][i] !== undefined) { needDisp = true; break; } }
    }
  });
  var disp = needDisp && getDisp ? getDisp() : vals;
  var out = [];
  for (var r = 1; r < vals.length; r++) {
    var o = { _row: r + 1 }, empty = true;
    t.cols.forEach(function (c) {
      var i = idx[c[0]];
      if (i === undefined) return;
      o[c[0]] = readCell_(c[2], vals[r][i], disp[r][i]);
      if (vals[r][i] !== '' && vals[r][i] !== null) empty = false;
    });
    if (!empty) out.push(o);
  }
  return out;
}

function colIndex_(t, headerRow) {
  var idx = {};
  t.cols.forEach(function (c) {
    var i = headerRow.indexOf(c[1]);
    if (i >= 0) idx[c[0]] = i;
  });
  return idx;
}

function header_(sh) {
  return sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
}

function toRowArray_(t, header, obj) {
  var row = header.map(function () { return ''; });
  var idx = colIndex_(t, header);
  t.cols.forEach(function (c) {
    if (idx[c[0]] !== undefined && obj.hasOwnProperty(c[0])) row[idx[c[0]]] = writeCell_(c[2], obj[c[0]]);
  });
  return row;
}

/**
 * 新版加了欄位、但管理者還沒重新「初始化工作表」時，要寫入的值不能默默丟掉：
 * 把缺少的欄位表頭補在最後面。回傳更新後的表頭。
 */
function ensureCols_(t, sh, header, obj) {
  var idx = colIndex_(t, header), missing = [];
  t.cols.forEach(function (c) {
    if (idx[c[0]] === undefined && obj.hasOwnProperty(c[0]) && obj[c[0]] !== '' && obj[c[0]] != null) {
      missing.push(c[1]);
    }
  });
  if (!missing.length) return header;
  var last = 0;
  header.forEach(function (h, i) { if (String(h) !== '') last = i + 1; });
  sh.getRange(1, last + 1, 1, missing.length).setValues([missing]);
  return header_(sh);
}

function append_(t, obj) {
  delete READ_CACHE_[t.name];
  var sh = sheet_(t);
  sh.appendRow(toRowArray_(t, ensureCols_(t, sh, header_(sh), obj), obj));
}

function appendMany_(t, objs) {
  if (!objs.length) return;
  delete READ_CACHE_[t.name];
  var sh = sheet_(t), header = header_(sh);
  var rows = objs.map(function (o) { return toRowArray_(t, header, o); });
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, header.length).setValues(rows);
}

/** 只更新 patch 裡有的欄位。 */
function update_(t, rowNum, patch) {
  delete READ_CACHE_[t.name];
  var sh = sheet_(t), header = ensureCols_(t, sh, header_(sh), patch), idx = colIndex_(t, header);
  t.cols.forEach(function (c) {
    if (patch.hasOwnProperty(c[0]) && idx[c[0]] !== undefined) {
      sh.getRange(rowNum, idx[c[0]] + 1).setValue(writeCell_(c[2], patch[c[0]]));
    }
  });
}

// ── 設定 ─────────────────────────────────────────────────

function settings_() {
  var out = {};
  SETTING_DEFAULTS.forEach(function (d) { out[d[0]] = d[1]; });
  readAll_(TABLES.SETTINGS).forEach(function (r) { if (r.key && r.value !== '') out[r.key] = r.value; });
  return {
    threshold: parseInt(out['同意門檻'], 10) || 2,
    timeoutMin: parseInt(out['逾時分鐘'], 10) || 30,
    toleranceMin: isNaN(parseInt(out['留守寬容分鐘'], 10)) ? 15 : parseInt(out['留守寬容分鐘'], 10),
    groupName: String(out['群組名稱'] || ''),
    otBackDays: isNaN(parseInt(out['加班補登天數'], 10)) ? 7 : Math.max(0, parseInt(out['加班補登天數'], 10)),
    scBackDays: isNaN(parseInt(out['異動補登天數'], 10)) ? 7 : Math.max(0, parseInt(out['異動補登天數'], 10)),
    photoFolderId: String(out['證明照片資料夾ID'] || ''),
    latestFolderId: String(out['最新班表資料夾ID'] || ''),
    scheduleFileId: String(out['班表檔案ID'] || ''),
    lastAutoImport: String(out['上次自動匯入'] || ''),
    quotaText: String(out['本月訊息用量'] || ''),
    quotaEmail: String(out['額度提醒Email'] || '').trim(),
    bankFileId: String(out['假別結餘檔案ID'] || ''),
    lastBankImport: String(out['上次匯入假別結餘'] || '')
  };
}

function setSetting_(key, value) {
  var rows = readAll_(TABLES.SETTINGS);
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].key === key) return update_(TABLES.SETTINGS, rows[i]._row, { value: value });
  }
  append_(TABLES.SETTINGS, { key: key, value: value, desc: '' });
}

function prop_(key) {
  var v = PropertiesService.getScriptProperties().getProperty(key);
  if (!v) throw new Error('尚未設定 ' + key + '，請在試算表選單執行「設定 LINE 金鑰」。');
  return v;
}

// ── 領域物件 ─────────────────────────────────────────────

function employees_() {
  return readAll_(TABLES.EMP);
}

function shiftFromRow_(r) {
  var t = function (s) { return s ? hmToMin(s) : null; };
  return { empId: r.empId, name: r.name, date: r.date, start: t(r.start), end: t(r.end),
           baseStart: t(r.baseStart), baseEnd: t(r.baseEnd), raw: r.raw,
           breakStart: t(r.breakStart), breakEnd: t(r.breakEnd),
           leaveStart: t(r.leaveStart), leaveEnd: t(r.leaveEnd), note: r.note || '' };
}

/** 行政、清潔人員的 V 時段（依「員工」表角色）；其他人 null。 */
function staffShiftResolver_() {
  var roleOf = {};
  employees_().forEach(function (e) { roleOf[e.empId] = e.role; });
  return function (empId) { return STAFF_SHIFTS[roleOf[empId]] || null; };
}

/**
 * 系統用的班表列 = 匯入的「班表」+ 已核准的換班、改班、請假（ShiftChange.js）。
 * 提前下班、加班、班表異動都讀這裡，不直接讀「班表」工作表。
 */
function scheduleRows_() {
  var approved = changes_().filter(function (c) { return c.status === STATUS.APPROVED; });
  return applyScheduleChanges(readAll_(TABLES.SCHED), approved, staffShiftResolver_());
}

/** 某天的班表（只回傳有上班時段的人）。 */
function shiftsOn_(date) {
  return scheduleRows_()
    .filter(function (r) { return r.date === date && r.start && r.end; })
    .map(shiftFromRow_);
}

// ── 班表異動 ─────────────────────────────────────────────

function changeFromRow_(r) {
  var edits = [];
  try { edits = r.edits ? JSON.parse(r.edits) : []; } catch (e) { edits = []; }
  edits.forEach(function (e) { e.from = fixCodeText_(e.from); e.to = fixCodeText_(e.to); });
  return {
    _row: r._row, id: r.id, type: r.type, empId: r.empId, name: r.name, date: r.date, dateTo: r.dateTo,
    otherEmpId: r.otherEmpId, otherName: r.otherName, otherDate: r.otherDate, edits: edits,
    leaveType: r.leaveType, leaveMode: r.leaveMode,
    start: r.start ? hmToMin(r.start) : null, end: r.end ? hmToMin(r.end) : null,
    minutes: parseInt(r.minutes, 10) || 0, workDays: parseInt(r.workDays, 10) || 0,
    agreed: r.agreed, covered: r.covered, reason: r.reason, photoId: r.photoId,
    createdMs: r.createdAt, status: r.status, supervisorEmpId: r.supervisorEmpId,
    supervisorName: r.supervisorName, decidedMs: r.decidedAt, decisionNote: r.decisionNote || ''
  };
}

/** 全部異動紀錄。還沒跑「初始化工作表」（沒有「班表異動」表）時當作沒有。 */
function changes_() {
  if (!ss_().getSheetByName(TABLES.CHG.name)) return [];
  return readAll_(TABLES.CHG).map(changeFromRow_);
}

function findChange_(id) {
  var all = changes_();
  for (var i = 0; i < all.length; i++) if (all[i].id === id) return all[i];
  throw apiError_('NOT_FOUND', '找不到這筆申請。');
}

function requestFromRow_(r) {
  var t = function (s) { return s ? hmToMin(s) : null; };
  return {
    _row: r._row, id: r.id, empId: r.empId, name: r.name, date: r.date,
    start: t(r.start), end: t(r.end), baseStart: t(r.baseStart), baseEnd: t(r.baseEnd),
    createdMs: r.createdAt, expiresMs: r.expiresAt, status: r.status,
    closedMs: r.closedAt, closeBy: r.closeBy, approvedMs: r.approvedAt
  };
}

function requests_() {
  return readAll_(TABLES.REQ).map(requestFromRow_);
}

function findRequest_(id) {
  var all = requests_();
  for (var i = 0; i < all.length; i++) if (all[i].id === id) return all[i];
  throw apiError_('NOT_FOUND', '找不到這筆申請。');
}

function votesFor_(reqId) {
  return readAll_(TABLES.VOTE).filter(function (v) { return v.reqId === reqId; });
}

function reportsFor_(reqId) {
  return readAll_(TABLES.REPORT).filter(function (v) { return v.reqId === reqId; });
}

function overtimeFromRow_(r) {
  var t = function (s) { return s ? hmToMin(s) : null; };
  return {
    _row: r._row, id: r.id, empId: r.empId, name: r.name, date: r.date,
    shiftStart: t(r.shiftStart), shiftEnd: t(r.shiftEnd), start: t(r.start), end: t(r.end),
    untilPunch: r.untilPunch === true, reason: r.reason, createdMs: r.createdAt, status: r.status,
    supervisorEmpId: r.supervisorEmpId, supervisorName: r.supervisorName, decidedMs: r.decidedAt,
    decisionNote: r.decisionNote || ''
  };
}

function overtimes_() {
  return readAll_(TABLES.OT).map(overtimeFromRow_);
}

function findOvertime_(id) {
  var all = overtimes_();
  for (var i = 0; i < all.length; i++) if (all[i].id === id) return all[i];
  throw apiError_('NOT_FOUND', '找不到這筆加班申請。');
}

function saveRequestPatch_(req, patch) {
  var p = {};
  Object.keys(patch).forEach(function (k) {
    req[k] = patch[k];
    var map = { closedMs: 'closedAt', approvedMs: 'approvedAt', expiresMs: 'expiresAt' };
    p[map[k] || k] = patch[k];
  });
  update_(TABLES.REQ, req._row, p);
}

/** 'yyyy-MM-dd' + 分鐘 → epoch 毫秒（台灣沒有日光節約時間）。 */
function dateMinToMs_(date, min) {
  return new Date(date + 'T' + minToHm(min) + ':00+08:00').getTime();
}

function now_() {
  var d = new Date();
  return { ms: d.getTime(), date: fmt_(d, 'yyyy-MM-dd'), min: hmToMin(fmt_(d, 'HH:mm')) };
}
