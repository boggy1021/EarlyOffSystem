/**
 * 試算表選單、初始化、金鑰設定、觸發器。
 */

function onOpen() {
  SpreadsheetApp.getUi().createMenu('提前下班系統')
    .addItem('匯入班表…', 'menuImportSchedule')
    .addSeparator()
    .addItem('初始化工作表', 'setupSheets')
    .addItem('設定 LINE 金鑰…', 'menuSetSecrets')
    .addItem('安裝自動排程（逾時檢查、每日匯入班表）', 'installTriggers')
    .addItem('立即執行一次自動匯入', 'menuRunAutoImport')
    .addItem('立即產生最新班表（含換班、改班、請假標示）', 'menuRebuildLatest')
    .addItem('設定加班費程式連線金鑰（特休、庫存時數）…', 'menuSetBankToken')
    .addItem('查看 LINE 訊息用量', 'menuCheckQuota')
    .addSeparator()
    .addItem('速度測試（看哪裡比較慢）', 'menuSpeedTest')
    .addToUi();
}

/** 速度測試：每張表讀一次的時間，以及「我的班表與申請」「班表」頁在伺服器上要花多久（2026-12-02）。 */
function menuSpeedTest() {
  var lines = [], t0, emp;
  var time = function (label, fn) {
    t0 = Date.now();
    var out = fn();
    lines.push(label + '：' + (Date.now() - t0) + ' ms');
    return out;
  };
  Object.keys(TABLES).forEach(function (k) {
    var t = TABLES[k], n = 0;
    time(t.name, function () { n = readAllFromSheet_(t).length; return n; });
    lines[lines.length - 1] += '（' + n + ' 列）';
  });
  clearReadCache_();
  time('一次讀完所有表（新做法）', function () { prefetchTables_(); });
  lines[lines.length - 1] += Object.keys(READ_CACHE_).length === Object.keys(TABLES).length ? '' : '（失敗，改回一張一張讀）';
  lines.push('');
  emp = employees_().filter(function (e) {
    return e.bindStatus === BIND.OK && e.userId && e.role === ROLE.NURSE;
  })[0];
  if (emp) {
    var who = { userId: emp.userId };
    time('取得鎖', function () { var l = LockService.getScriptLock(); l.tryLock(20000); l.releaseLock(); });
    clearReadCache_();
    time('我的班表與申請（含逾時檢查）', function () { prefetchTables_(); expireDue_(); return apiMe_(who); });
    clearReadCache_();
    time('班表頁（當月）', function () { prefetchTables_(); return apiSchedView_(who, {}); });
    clearReadCache_();
    time('換班／改班表單', function () { prefetchTables_(); return apiScForm_(who); });
  }
  SpreadsheetApp.getUi().alert('速度測試', lines.join('\n') +
    '\n\n另外每次從 LINE 打開，Google 啟動程式本身約 1–2 秒（量不到，不在上面）。', SpreadsheetApp.getUi().ButtonSet.OK);
}

/** 「狀態」欄的下拉選項：提前下班申請有六種；加班、班表異動只用到四種。 */
function statusChoices_(tableKey) {
  if (tableKey === 'REQ') return Object.keys(STATUS).map(function (k) { return STATUS[k]; });
  return [STATUS.SUPERVISOR, STATUS.APPROVED, STATUS.REJECTED, STATUS.CANCELLED];
}

/**
 * 在試算表上手動改「班表異動」的狀態（例如改成已取消）時，標記最新班表要重產（每 5 分鐘的排程會處理）。
 * 簡單觸發器，不用安裝；系統自己寫入（API）不會觸發，那邊已經自己標記。
 */
function onEdit(e) {
  try {
    var sh = e && e.range && e.range.getSheet();
    if (!sh || sh.getName() !== TABLES.CHG.name || e.range.getRow() < 2) return;
    var col = header_(sh).indexOf('狀態') + 1;
    if (col >= e.range.getColumn() && col <= e.range.getLastColumn()) markLatestDirty_();
  } catch (err) {
    console.warn('onEdit：' + err.message);
  }
}

/** 建立缺少的工作表與欄位；已有的資料不會被清除。 */
function setupSheets() {
  clearReadCache_();
  var ss = ss_();
  Object.keys(TABLES).forEach(function (k) {
    var t = TABLES[k];
    var sh = ss.getSheetByName(t.name) || ss.insertSheet(t.name);
    var lastCol = Math.max(sh.getLastColumn(), 1);
    var header = sh.getRange(1, 1, 1, lastCol).getValues()[0].filter(String);
    t.cols.forEach(function (c) {
      if (header.indexOf(c[1]) < 0) header.push(c[1]);
    });
    sh.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold');
    sh.setFrozenRows(1);
    // 日期、時間存成純文字，避免試算表自動轉型
    t.cols.forEach(function (c) {
      var col = header.indexOf(c[1]) + 1;
      var rng = sh.getRange(2, col, sh.getMaxRows() - 1, 1);
      if (c[2] === 'date' || c[2] === 'time' || c[2] === 'code' || c[0] === 'empId' || c[0] === 'voterEmpId' ||
          c[0] === 'reporterEmpId' || c[0] === 'supervisorEmpId' || c[0] === 'otherEmpId' ||
          c[0] === 'value' || c[0] === 'edits') {
        rng.setNumberFormat('@');
      } else if (c[2] === 'ts') {
        rng.setNumberFormat('yyyy-mm-dd hh:mm:ss');
      }
      // 下拉選單（2026-12-02 使用者要求，避免手動輸入打錯）：是／否欄、各申請表的「狀態」欄
      var list = c[2] === 'bool' ? ['是', '否'] : c[0] === 'status' ? statusChoices_(k) : null;
      if (list) {
        rng.setDataValidation(SpreadsheetApp.newDataValidation()
          .requireValueInList(list, true).setAllowInvalid(false).build());
      }
      // 「異動內容」是給程式讀的 JSON，人看「異動說明」就好（2026-12-21 使用者要求隱藏）。
      // 依表頭名稱找欄，不寫死 J 欄。
      if (c[0] === 'edits') sh.hideColumns(col);
    });
  });

  var emp = ss.getSheetByName(TABLES.EMP.name), eh = header_(emp);
  emp.getRange(2, eh.indexOf('綁定狀態') + 1, emp.getMaxRows() - 1, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList([BIND.NONE, BIND.PENDING, BIND.OK]).build());
  emp.getRange(2, eh.indexOf('角色') + 1, emp.getMaxRows() - 1, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList([ROLE.NURSE, ROLE.ADMIN, ROLE.CLEANER, ROLE.SUPERVISOR]).build());

  var have = readAll_(TABLES.SETTINGS).map(function (r) { return r.key; });
  SETTING_DEFAULTS.forEach(function (d) {
    if (have.indexOf(d[0]) < 0) append_(TABLES.SETTINGS, { key: d[0], value: d[1], desc: d[2] });
  });

  var blank = ss.getSheetByName('工作表1') || ss.getSheetByName('Sheet1');
  if (blank && blank.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(blank);
  PropertiesService.getScriptProperties().setProperty('SPREADSHEET_ID', ss.getId());
  try { SpreadsheetApp.getUi().alert('工作表已就緒。'); } catch (e) { /* 從編輯器執行時沒有 UI */ }
}

/** 選單：設定 LINE 金鑰。存在 Script Properties，不寫進程式碼或試算表。 */
function menuSetSecrets() {
  var ui = SpreadsheetApp.getUi();
  var props = PropertiesService.getScriptProperties();
  var items = [
    ['CHANNEL_ACCESS_TOKEN', 'Messaging API 的 Channel access token（長期）'],
    ['LOGIN_CHANNEL_ID', 'LINE Login channel 的 Channel ID（數字）'],
    ['LIFF_ID', 'LIFF app 的 LIFF ID（例如 1234567890-AbCdEfGh）']
  ];
  for (var i = 0; i < items.length; i++) {
    var has = props.getProperty(items[i][0]) ? '（已設定，留白 = 不變）' : '';
    var r = ui.prompt('設定 LINE 金鑰 ' + (i + 1) + '/' + items.length, items[i][1] + has, ui.ButtonSet.OK_CANCEL);
    if (r.getSelectedButton() !== ui.Button.OK) return;
    var v = r.getResponseText().trim();
    if (v) props.setProperty(items[i][0], v);
  }
  ui.alert('已儲存。');
}

/**
 * 安裝時間觸發器（重複執行不會裝出兩份）：
 * - 每 5 分鐘把逾時的申請改成已失效（API 呼叫時也會檢查，這裡讓試算表狀態即時）。
 * - 每天 AUTO_IMPORT_HOUR 點自動匯入班表。
 */
function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var fn = t.getHandlerFunction();
    if (fn === 'cronExpire' || fn === 'cronImportSchedule') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('cronExpire').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('cronImportSchedule').timeBased().everyDays(1).atHour(AUTO_IMPORT_HOUR).create();
  try {
    SpreadsheetApp.getUi().alert('已安裝：\n・每 5 分鐘檢查逾時申請\n・每天 ' + AUTO_IMPORT_HOUR +
      ' 點左右自動匯入班表（上個月、這個月、下個月；排班表沒變更就略過）');
  } catch (e) { /* 編輯器執行 */ }
}

/** 選單：不等明天，馬上跑一次自動匯入（排班表沒變更也會重新匯入）。 */
function menuRunAutoImport() {
  PropertiesService.getScriptProperties().deleteProperty(AUTO_IMPORT_STATE_KEY);
  cronImportSchedule();
  clearReadCache_();
  SpreadsheetApp.getUi().alert('自動匯入完成', settings_().lastAutoImport || '（沒有結果）', SpreadsheetApp.getUi().ButtonSet.OK);
}

function cronExpire() {
  clearReadCache_();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return;
  try {
    expireDue_();
  } finally {
    lock.releaseLock();
  }
  rebuildLatestIfDirty_();   // 有核准的異動或排班表更新時，重產最新班表（鎖外執行，要 20 秒以上）
  try {
    checkQuota_(false);       // 每小時最多查一次 LINE 訊息用量
  } catch (e) {
    console.warn('查詢訊息用量：' + e.message);
  }
}
