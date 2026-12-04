/**
 * 「最新班表」：複製 Drive 上的原始排班表（每年一個檔），把已核准的換班、改班寫進複本的格子
 * （黃底＋註解），請假在班別代號下一行加「請假」＋淡藍底＋註解（不寫假別），存成「NNN年排班表_最新.xlsx」。
 * 原始排班表不動（2026-12-01 使用者決定）。加班費專案改讀這個檔。
 *
 * 檔名保留「NNN年」：加班費專案 config.year_file 會把「115年」換成別的年份找跨年的檔。
 * 存放在「最新班表資料夾ID」（留白會自動建立「最新排班表勿動」）。2026-12-02 使用者把資料夾搬到
 * 診所帳號共用的「婉郁-人力資源組/排班表/」底下（使用者有編輯權限），資料夾 ID 不變。
 * 加請假那一行之前，代號會先寫成一行（「消RO\n11-6」→「消RO 11-6」），再用 parseCode 驗證讀回來一樣。
 *
 * 什麼時候重產：主管核准異動、每日自動匯入有更新時，會設 Script Property LATEST_DIRTY_KEY；
 * 每 5 分鐘的 cronExpire 看到就重產（產生要 20 秒以上，不放在核准的請求裡）。
 */

// 名稱避開全形符號（2026-12-02 使用者要求）。舊名是「排班表（最新）」／「115年排班表（最新）.xlsx」，
// 產生時會把舊名的資料夾和檔案改成新名（沿用同一個檔案 ID）。
var LATEST_FOLDER_NAME = '最新排班表勿動';
var LATEST_OLD_FOLDER_NAME = '排班表（最新）';

function latestFileName_(roc) { return roc + '年排班表_最新.xlsx'; }
function latestOldFileName_(roc) { return roc + '年排班表（最新）.xlsx'; }

function markLatestDirty_() {
  PropertiesService.getScriptProperties().setProperty(LATEST_DIRTY_KEY, String(Date.now()));
}

/** cronExpire 每次呼叫：有標記才重產。重產期間又有新的核准，標記會留著，下一輪再產。 */
function rebuildLatestIfDirty_() {
  var props = PropertiesService.getScriptProperties();
  var flag = props.getProperty(LATEST_DIRTY_KEY);
  if (!flag) return;
  try {
    rebuildLatestSchedule_();
    if (props.getProperty(LATEST_DIRTY_KEY) === flag) props.deleteProperty(LATEST_DIRTY_KEY);
  } catch (e) {
    console.error('最新班表產生失敗：' + (e && e.stack || e));
    setSetting_('上次產生最新班表', fmt_(new Date(), 'yyyy-MM-dd HH:mm') + '　失敗：' + e.message);
    // 標記留著，下一輪重試；連續失敗只會記在設定表，不推播（避免每 5 分鐘一則）
  }
}

/** 選單：立即產生最新班表。 */
function menuRebuildLatest() {
  clearReadCache_();
  var msg = rebuildLatestSchedule_();
  PropertiesService.getScriptProperties().deleteProperty(LATEST_DIRTY_KEY);
  SpreadsheetApp.getUi().alert('最新班表', msg, SpreadsheetApp.getUi().ButtonSet.OK);
}

function decidedText_(ch) {
  return (ch.supervisorName || '主管') + ' ' + (ch.decidedMs ? fmt_(new Date(ch.decidedMs), 'M/d') : '') +
         (ch.type === CHANGE_TYPE.ADJUST ? ' 調整' : ' 核准');
}

/** 依目前已核准的異動，重產有關年份（上個月、這個月、下個月所在的年份）的最新班表。回傳結果文字。 */
function rebuildLatestSchedule_() {
  clearReadCache_();
  var cfg = settings_();
  var baseId = extractDriveId_(cfg.scheduleFileId);
  if (!baseId) throw new Error('「設定」表沒有「班表檔案ID」，請先匯入一次班表。');
  var approved = changes_().filter(function (c) { return c.status === STATUS.APPROVED; });
  var edits = latestCellEdits(approved, decidedText_);
  var namesOf = {};
  employees_().forEach(function (e) {
    namesOf[e.empId] = [e.name].concat(String(e.aliases || '').split(/[,，、]/)).map(normName).filter(Boolean);
  });

  var years = {};
  autoImportMonths(now_().date).forEach(function (m) { years[m.roc] = true; });
  var folder = latestFolder_(cfg);
  var done = [];
  Object.keys(years).forEach(function (roc) {
    var src = scheduleFileForYear_(baseId, +roc);
    if (!src) return;
    var mine = Object.keys(edits).map(function (k) { return edits[k]; })
      .filter(function (c) { return +c.date.slice(0, 4) - 1911 === +roc; });
    var r = writeLatestYear_(src, +roc, mine, namesOf, folder);
    done.push(roc + '年：改 ' + r.changed + ' 格、標示請假 ' + r.leaves + ' 格' +
              (r.missing.length ? '、找不到 ' + r.missing.length + ' 格（' + r.missing.slice(0, 5).join('、') + '）' : ''));
  });
  var msg = done.length ? done.join('\n') : '沒有找到排班表檔案。';
  setSetting_('上次產生最新班表', fmt_(new Date(), 'yyyy-MM-dd HH:mm') + '　' + msg.replace(/\n/g, '；'));
  return msg;
}

function latestFolder_(cfg) {
  if (cfg.latestFolderId) {
    var id = extractDriveId_(cfg.latestFolderId) || cfg.latestFolderId;
    var folder = DriveApp.getFolderById(id);
    if (folder.getName() === LATEST_OLD_FOLDER_NAME) folder.setName(LATEST_FOLDER_NAME);   // 只改系統自己建的舊名
    return id;
  }
  var f = DriveApp.createFolder(LATEST_FOLDER_NAME);
  setSetting_('最新班表資料夾ID', f.getId());
  return f.getId();
}

/** 一個年度：複製成 Google 試算表 → 改格子 → 匯出 xlsx → 覆蓋（或新建）「NNN年排班表_最新.xlsx」。 */
function writeLatestYear_(src, roc, cells, namesOf, folderId) {
  var tmp = Drive.Files.copy(
    { name: '_tmp_最新班表_' + Date.now(), mimeType: MimeType.GOOGLE_SHEETS }, src.id, { supportsAllDrives: true });
  var res = { changed: 0, leaves: 0, missing: [] };
  try {
    var ss = SpreadsheetApp.openById(tmp.id);
    ss.setSpreadsheetTimeZone(TZ);
    var bySheet = {};
    cells.forEach(function (c) {
      var name = roc + c.date.slice(5, 7);
      (bySheet[name] = bySheet[name] || []).push(c);
    });
    Object.keys(bySheet).forEach(function (name) {
      var sh = ss.getSheetByName(name);
      if (!sh) return;
      var values = sh.getDataRange().getValues();
      bySheet[name].forEach(function (c) {
        var pos = locateCell(values, namesOf[c.empId] || [normName(c.name)], +c.date.slice(8, 10));
        if (!pos) { res.missing.push(c.name + ' ' + c.date.slice(5)); return; }
        var rng = sh.getRange(pos.row + 1, pos.col + 1);
        var text = c.code !== null ? (isOffCode(c.code) ? 'off' : codeToCellText(c.code))
                                   : String(values[pos.row][pos.col] || '');
        var withLeave = leaveCellText(text, c.tag, c.date);
        if (withLeave !== null) text = withLeave;
        if (c.code !== null || withLeave !== null) {
          // 先設成純文字：不然「11-5」「7-3」會被試算表自動轉成日期（11/5），加班費程式就讀不懂（2026-12-04 發現）
          rng.setNumberFormat('@');
          rng.setValue(text);
        }
        if (c.code !== null) res.changed++;
        if (c.tag) res.leaves++;
        rng.setBackground(c.bg);
        rng.setNote(c.notes.join('\n'));
      });
    });
    SpreadsheetApp.flush();
    var blob = UrlFetchApp.fetch('https://docs.google.com/spreadsheets/d/' + tmp.id + '/export?format=xlsx', {
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }
    }).getBlob();
    var fname = latestFileName_(roc);
    blob.setName(fname);
    var existing = driveFind_(folderId, fname) || driveFind_(folderId, latestOldFileName_(roc));
    if (existing) {
      Drive.Files.update({ name: fname }, existing.id, blob, { supportsAllDrives: true });
    } else {
      Drive.Files.create({ name: fname, parents: [folderId] }, blob, { supportsAllDrives: true });
    }
  } finally {
    DriveApp.getFileById(tmp.id).setTrashed(true);
  }
  return res;
}
