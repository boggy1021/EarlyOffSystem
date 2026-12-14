/**
 * 班表異動（換班、改班、請假）規則。純函式，不碰 Apps Script 服務，可以在 Node 測試。
 *
 * 原始排班表不動：系統用的班表 = 匯入的排班表 + 已核准的異動（applyScheduleChanges）。
 * 一律由主管核准（2026-12-01 使用者決定）；狀態沿用 Rules.js 的 STATUS：
 * 待主管決定 → 已核准／已駁回／已取消。
 *
 * 班表列 row 是「班表」工作表的一列：{date, empId, name, start, end, baseStart, baseEnd, raw, note,
 * breakStart, breakEnd}，時間是「HH:mm」文字；沒有那一列 = 休假（off）。
 * 格子代號 code 用「班表」的「原始代號」寫法（▲ 換行已換成空白，例如「▲ 7-5」）；休假是 'off'。
 */

// 人事調整（2026-12-02）：「員工」表「班表管理」為「是」的人（人事組）或主管直接調整別人的班，
// 不用核准、立即生效（他們會先徵求當事人同意），系統推播通知當事人。格子異動的寫法和改班相同。
var CHANGE_TYPE = { SWAP: '換班', CHANGE: '改班', LEAVE: '請假', ADJUST: '人事調整' };
var LEAVE_MODE = { HOURS: '時段', DAYS: '整天' };
var OFF_CODE = 'off';
var SC_REASON_MAX = 200;
var LEAVE_MAX_DAYS = 62;
// 「幾點到幾點」的請假以 1 小時為單位（2026-12-14 陳決定，下次勞資會議公告）：扣掉午休後要是整數小時
var LEAVE_UNIT_MIN = 60;

// 假別沿用加班費專案 corrections.py 的 LEAVE_TYPES；「天災停班」由主管登記、「扣時數」先不做，
// 都不開放員工申請（2026-12-01 使用者決定）。
var LEAVE_TYPES = ['特休', '病假', '事假', '喪假', '婚假', '公假', '產假', '陪產檢及陪產假', '生理假',
                   '家庭照顧假', '公傷病假', '原住民族歲時祭儀假'];

function isOffCode(code) {
  var s = String(code === null || code === undefined ? '' : code).trim();
  return !s || OFF_CODES.indexOf(s) >= 0;
}

/** 'yyyy-MM-dd' 到 'yyyy-MM-dd'（含）的每一天。 */
function datesBetween(from, to) {
  var out = [];
  for (var d = from; d <= to && out.length <= 400; d = addDays(d, 1)) out.push(d);
  return out;
}

function hmOrNull_(s) {
  return s ? hmToMin(s) : null;
}

/**
 * 代號 → 班表列（休假回傳 null）。staffShift：這個人是行政、清潔時的 V 時段（ScheduleImport 的 STAFF_SHIFTS），
 * 其他人傳 null。無法辨識的代號回傳沒有時段的列（不算上班，和匯入時一樣）。
 */
function rowFromCode(empId, name, date, code, staffShift) {
  if (isOffCode(code)) return null;
  var c = String(code).trim();
  var row = { date: date, empId: empId, name: name, raw: c, note: '',
              start: '', end: '', baseStart: '', baseEnd: '', breakStart: '', breakEnd: '' };
  if (c === 'V' && staffShift) {
    row.start = row.baseStart = staffShift.start;
    row.end = row.baseEnd = staffShift.end;
    row.breakStart = staffShift.breakStart || '';
    row.breakEnd = staffShift.breakEnd || '';
    return row;
  }
  var p = parseCode(c.replace(/ +/g, '\n'), date);
  if (p.off) return null;
  if (p.unknown) { row.note = '無法辨識'; return row; }
  row.start = minToHm(p.start);
  row.end = minToHm(p.end);
  row.baseStart = minToHm(p.baseStart);
  row.baseEnd = minToHm(p.baseEnd);
  row.note = [p.opener ? '開門' : '', p.note].filter(Boolean).join('；');
  return row;
}

/** 這種異動是改格子代號（換班、改班、人事調整），用 edits 記錄。 */
function isCellEditType(type) {
  return type === CHANGE_TYPE.SWAP || type === CHANGE_TYPE.CHANGE || type === CHANGE_TYPE.ADJUST;
}

/** 某人某天的格子代號：有班表列就是「原始代號」，沒有就是 off。 */
function cellCode(byKey, empId, date) {
  var r = byKey[empId + '|' + date];
  return r ? (r.raw || '') : OFF_CODE;
}

function scheduleIndex(rows) {
  var byKey = {};
  rows.forEach(function (r) { byKey[r.empId + '|' + r.date] = r; });
  return byKey;
}

/**
 * 換班的格子異動：兩人在「我的日期」與「對方的日期」各自互換格子（同一天就只換那一天）。
 * 例：同一天 A 7-5、B 11-5 → A 11-5、B 7-5。不同天：A 上 B 那天的班、B 上 A 那天的班。
 * 回傳 [{empId, name, date, from, to}]，已去掉前後相同的格子。
 */
function swapEdits(a, b, date, otherDate, byKey) {
  var dates = date === otherDate ? [date] : [date, otherDate];
  var out = [];
  dates.forEach(function (d) {
    var ca = cellCode(byKey, a.empId, d), cb = cellCode(byKey, b.empId, d);
    if (ca === cb || (isOffCode(ca) && isOffCode(cb))) return;
    out.push({ empId: a.empId, name: a.name, date: d, from: ca, to: cb });
    out.push({ empId: b.empId, name: b.name, date: d, from: cb, to: ca });
  });
  return out;
}

/**
 * 請假逐日計畫：每天的班別與要不要算。scheduledMonths：已匯入班表的月份（'yyyy-MM'），
 * 還沒匯入的日子 known = false（排班表出來後再對上班別）。
 */
function leavePlan(empId, from, to, byKey, scheduledMonths) {
  return datesBetween(from, to).map(function (d) {
    var known = scheduledMonths.indexOf(d.slice(0, 7)) >= 0;
    var r = byKey[empId + '|' + d];
    var working = !!(r && r.start && r.end);
    return { date: d, known: known, code: r ? r.raw : '', working: working,
             start: working ? r.start : '', end: working ? r.end : '' };
  });
}

/** 時段請假的分鐘數（扣掉午休）。 */
function leaveMinutes(startMin, endMin, shift) {
  var m = endMin - startMin;
  if (shift && typeof shift.breakStart === 'number' && typeof shift.breakEnd === 'number') {
    m -= Math.max(0, Math.min(endMin, shift.breakEnd) - Math.max(startMin, shift.breakStart));
  }
  return Math.max(0, m);
}

/** 這筆異動還算數（會影響班表或佔用時段）：待主管決定或已核准。 */
function isLiveChange(ch) {
  return ch.status === STATUS.SUPERVISOR || ch.status === STATUS.APPROVED;
}

/** 請假涵蓋的日期區間 [from, to]。 */
function leaveRange(ch) {
  return { from: ch.date, to: ch.leaveMode === LEAVE_MODE.DAYS ? (ch.dateTo || ch.date) : ch.date };
}

/**
 * 能不能送出班表異動。
 * ctx: {now, type, backDays, maxDate: 已匯入班表的最後一天, me: {empId, name, role},
 *       other: 換班對象員工|null, date, otherDate, toCode, codes: [可選的班別代號],
 *       leaveType, leaveMode, dateTo, startMin, endMin, shift: 當天班表（分鐘）|null,
 *       plan: leavePlan 結果, edits: 換班／改班的格子異動, mineLive: [自己待決／已核准的請假]}
 * 回傳 {ok: true} 或 {ok: false, reason}
 */
function checkCanApplyChange(ctx) {
  var isDate = function (d) { return /^\d{4}-\d{2}-\d{2}$/.test(d || ''); };
  var minDate = addDays(ctx.now.date, -ctx.backDays);
  if (!isDate(ctx.date)) return { ok: false, reason: '請選擇日期。' };
  if (ctx.date < minDate) {
    return { ok: false, reason: '只能補 ' + ctx.backDays + ' 天內的' + ctx.type + '，更早的請直接找主管。' };
  }
  if (ctx.type === CHANGE_TYPE.SWAP || ctx.type === CHANGE_TYPE.CHANGE) {
    var dates = [ctx.date].concat(ctx.type === CHANGE_TYPE.SWAP ? [ctx.otherDate] : []);
    for (var i = 0; i < dates.length; i++) {
      if (!isDate(dates[i])) return { ok: false, reason: '請選擇日期。' };
      if (dates[i] < minDate) return { ok: false, reason: '只能補 ' + ctx.backDays + ' 天內的換班。' };
      if (!ctx.maxDate || dates[i] > ctx.maxDate) {
        return { ok: false, reason: dates[i].slice(5).replace('-', '/') + ' 的班表還沒排出來，排班表出來後再申請。' };
      }
    }
    if (ctx.type === CHANGE_TYPE.SWAP) {
      if (!ctx.other) return { ok: false, reason: '請選擇要和誰換班。' };
      if (ctx.other.empId === ctx.me.empId) return { ok: false, reason: '不能和自己換班。' };
      if (!ctx.edits.length) return { ok: false, reason: '兩人在這幾天的班別相同，不需要換班。' };
    } else {
      if (!ctx.toCode || ctx.codes.indexOf(ctx.toCode) < 0) return { ok: false, reason: '請選擇要改成哪一個班別。' };
      if (!ctx.edits.length) return { ok: false, reason: '改成的班別和原本相同。' };
    }
  } else if (ctx.type === CHANGE_TYPE.LEAVE) {
    if (LEAVE_TYPES.indexOf(ctx.leaveType) < 0) return { ok: false, reason: '請選擇假別。' };
    var range;
    if (ctx.leaveMode === LEAVE_MODE.HOURS) {
      var s = ctx.startMin, e = ctx.endMin;
      if (typeof s !== 'number' || typeof e !== 'number' || isNaN(s) || isNaN(e)) {
        return { ok: false, reason: '請填寫請假開始與結束時間。' };
      }
      if (e <= s) return { ok: false, reason: '結束時間要晚於開始時間。' };
      if (ctx.shift && (s < ctx.shift.start || e > ctx.shift.end)) {
        return { ok: false, reason: '請假時段要在當天的上班時間（' + minToHm(ctx.shift.start) + '–' +
                 minToHm(ctx.shift.end) + '）內。' };
      }
      if (!ctx.shift && ctx.date <= (ctx.maxDate || '')) return { ok: false, reason: '您當天沒有排班，不需要請假。' };
      var lm = leaveMinutes(s, e, ctx.shift);
      if (lm <= 0 || lm % LEAVE_UNIT_MIN) {
        return { ok: false, reason: '請假以 1 小時為單位（目前是 ' + durationText(Math.max(0, lm)) +
                 (ctx.shift && typeof ctx.shift.breakStart === 'number' ? '，已扣掉午休' : '') +
                 '），請調整開始或結束時間。要請一整天請選「整天」。' };
      }
      range = { from: ctx.date, to: ctx.date };
    } else if (ctx.leaveMode === LEAVE_MODE.DAYS) {
      if (!isDate(ctx.dateTo)) return { ok: false, reason: '請選擇最後一天。' };
      if (ctx.dateTo < ctx.date) return { ok: false, reason: '最後一天不能早於第一天。' };
      if (datesBetween(ctx.date, ctx.dateTo).length > LEAVE_MAX_DAYS) {
        return { ok: false, reason: '一次最多請 ' + LEAVE_MAX_DAYS + ' 天，更長的請分開申請。' };
      }
      var plan = ctx.plan || [];
      if (!plan.some(function (p) { return p.working || !p.known; })) {
        return { ok: false, reason: '這段期間您都沒有排班，不需要請假。' };
      }
      range = { from: ctx.date, to: ctx.dateTo };
    } else {
      return { ok: false, reason: '請選擇怎麼請（幾點到幾點，或整天）。' };
    }
    var mine = ctx.mineLive || [];
    for (var k = 0; k < mine.length; k++) {
      var o = mine[k], r2 = leaveRange(o);
      if (o.type !== CHANGE_TYPE.LEAVE || r2.to < range.from || r2.from > range.to) continue;
      var bothHours = ctx.leaveMode === LEAVE_MODE.HOURS && o.leaveMode === LEAVE_MODE.HOURS;
      if (!bothHours || (ctx.startMin < o.end && ctx.endMin > o.start)) {
        return { ok: false, reason: '和您另一筆請假（' + changeSummary(o) + '）重疊。' };
      }
    }
  } else {
    return { ok: false, reason: '請選擇換班、改班或請假。' };
  }
  return { ok: true };
}

/** 主管能不能決定這筆異動。 */
function checkCanDecideChange(ch, supervisorEmpId) {
  if (ch.status !== STATUS.SUPERVISOR) {
    return { ok: false, reason: '這筆' + ch.type + '申請目前是「' + ch.status + '」，不需要決定。' };
  }
  if (ch.empId === supervisorEmpId) return { ok: false, reason: '不能決定自己的申請，請由其他主管決定。' };
  return { ok: true };
}

/** 申請人能不能取消（主管決定前才可以）。 */
function checkCanCancelChange(ch) {
  if (ch.status !== STATUS.SUPERVISOR) {
    return { ok: false, reason: '這筆' + ch.type + '申請已經' + ch.status + '，無法取消。' };
  }
  return { ok: true };
}

function md_(date) {
  var p = date.split('-');
  return (+p[1]) + '/' + (+p[2]);
}

function durationText(min) {
  var h = Math.floor(min / 60), m = min % 60;
  return (h ? h + ' 小時' : '') + (m ? (h ? ' ' : '') + m + ' 分' : '') || '0 分';
}

/** 一行說明，給推播、我的申請、重疊提示用。 */
function changeSummary(ch) {
  if (ch.type === CHANGE_TYPE.LEAVE) {
    if (ch.leaveMode === LEAVE_MODE.DAYS) {
      return ch.leaveType + ' ' + md_(ch.date) + (ch.dateTo && ch.dateTo !== ch.date ? '–' + md_(ch.dateTo) : '') +
             ' 整天' + (ch.workDays ? '（' + ch.workDays + ' 個上班日）' : '');
    }
    return ch.leaveType + ' ' + md_(ch.date) + ' ' + minToHm(ch.start) + '–' + minToHm(ch.end) +
           '（' + durationText(ch.minutes) + '）';
  }
  return (ch.edits || []).map(function (e) {
    return md_(e.date) + ' ' + e.name + ' ' + e.from + ' → ' + e.to;
  }).join('；');
}

/**
 * 系統用的班表 = 匯入的班表列 + 已核准的異動（依核准先後套用）。回傳新的列陣列，不改動傳入的列。
 * changes：已核准的異動 [{type, empId, edits, leaveMode, date, dateTo, start, end, decidedMs}]，
 *   start/end 是分鐘。
 * staffShiftOf(empId)：行政、清潔人員的 V 時段，其他人回傳 null。
 * 換班、改班：把格子換成新代號（備註標「換班」「改班」）。
 * 請假：整天 → 那天不上班；時段 → 頭尾的請假直接縮短上下班時間，中間的記在 leaveStart／leaveEnd
 *   （提前下班判斷「正在上班」時會排除）。
 */
function applyScheduleChanges(rows, changes, staffShiftOf) {
  var byKey = {};
  rows.forEach(function (r) { byKey[r.empId + '|' + r.date] = Object.assign({}, r); });
  changes.slice().sort(function (a, b) { return (a.decidedMs || 0) - (b.decidedMs || 0); }).forEach(function (ch) {
    if (isCellEditType(ch.type)) {
      (ch.edits || []).forEach(function (e) {
        var key = e.empId + '|' + e.date;
        var name = byKey[key] ? byKey[key].name : e.name;
        var row = rowFromCode(e.empId, name, e.date, e.to, staffShiftOf(e.empId));
        if (row) {
          row.note = [row.note, ch.type].filter(Boolean).join('；');
          byKey[key] = row;
        } else {
          delete byKey[key];
        }
      });
      return;
    }
    if (ch.type !== CHANGE_TYPE.LEAVE) return;
    var rg = leaveRange(ch);
    datesBetween(rg.from, rg.to).forEach(function (d) {
      var key = ch.empId + '|' + d, r = byKey[key];
      if (!r || !r.start || !r.end) return;
      if (ch.leaveMode === LEAVE_MODE.DAYS) { delete byKey[key]; return; }
      var s = hmToMin(r.start), e = hmToMin(r.end), ls = ch.start, le = ch.end;
      if (ls <= s && le >= e) { delete byKey[key]; return; }
      var note = [r.note, '請假 ' + minToHm(ls) + '–' + minToHm(le)].filter(Boolean).join('；');
      if (ls <= s) {
        r.start = minToHm(le);
        if (r.baseStart && hmToMin(r.baseStart) < le) r.baseStart = r.start;
      } else if (le >= e) {
        r.end = minToHm(ls);
        if (r.baseEnd && hmToMin(r.baseEnd) > ls) r.baseEnd = r.end;
      } else {
        r.leaveStart = minToHm(ls);
        r.leaveEnd = minToHm(le);
      }
      r.note = note;
    });
  });
  return Object.keys(byKey).map(function (k) { return byKey[k]; });
}

// ── 最新班表（原始排班表的複本 + 已核准的異動）────────────────────────

var LATEST_SWAP_BG = '#FFF2CC';    // 換班、改班：黃底
var LATEST_LEAVE_BG = '#DDEBF7';   // 請假：淡藍底（代號不動，加班費程式從打卡檔讀請假）

/**
 * 已核准的異動 → 要寫進排班表格子的內容（依核准先後；同一格後面的蓋前面的）。
 * 回傳 {'yyyy-MM-dd|empId': {date, empId, name, code: 新代號|null（null = 不改代號）, bg, notes: [],
 *        tag: 請假時在班別代號下一行加的字（「請假」或「請假 13:00–16:50」），沒有請假是 ''}}
 * decidedText(ch) 回傳「庚 12/2 核准」這類文字。
 * 最新班表會給全體同仁看，所以格子與註解都只寫「請假」，不寫假別（病假、生理假等屬於個人隱私）。
 */
function latestCellEdits(changes, decidedText) {
  var out = {};
  var cell = function (date, empId, name) {
    var k = date + '|' + empId;
    if (!out[k]) out[k] = { date: date, empId: empId, name: name, code: null, bg: '', notes: [], tag: '' };
    return out[k];
  };
  changes.slice().sort(function (a, b) { return (a.decidedMs || 0) - (b.decidedMs || 0); }).forEach(function (ch) {
    var by = decidedText(ch);
    if (isCellEditType(ch.type)) {
      (ch.edits || []).forEach(function (e) {
        var c = cell(e.date, e.empId, e.name);
        c.code = e.to;
        c.bg = LATEST_SWAP_BG;
        c.notes.push(ch.type + '：' + e.from + ' → ' + e.to +
                     (ch.type === CHANGE_TYPE.SWAP ? '（' + ch.name + ' ⇄ ' + ch.otherName + '）' : '') + '，' + by);
      });
    } else if (ch.type === CHANGE_TYPE.LEAVE) {
      var rg = leaveRange(ch);
      datesBetween(rg.from, rg.to).forEach(function (d) {
        var c = cell(d, ch.empId, ch.name);
        if (!c.bg) c.bg = LATEST_LEAVE_BG;
        var what = ch.leaveMode === LEAVE_MODE.DAYS ? '請假' : '請假 ' + minToHm(ch.start) + '–' + minToHm(ch.end);
        c.tag = c.tag ? c.tag + '、' + what.replace('請假 ', '') : what;
        c.notes.push(what + (ch.leaveMode === LEAVE_MODE.DAYS ? '（整天）' : '（' + durationText(ch.minutes) + '）') + '，' + by);
      });
    }
  });
  return out;
}

/**
 * 請假的格子：在班別代號下一行加「請假」。加班費程式和本系統的 parseCode 都把班別以外的字當備註，
 * 仍讀成原本的班，不會算錯；看 Excel 的人一眼就知道這格請假。
 * 只加在能辨識的上班代號上：休假（off）不用加；行政、清潔的 V 必須單獨一格才讀得懂（加班費
 * staff.py 比對整格 == 'V'），所以 V 和無法辨識的代號只加底色與註解。回傳新的格子文字，不加就回傳 null。
 */
function leaveCellText(cellText, tag, date) {
  if (!tag) return null;
  var p = parseCode(cellText, date);
  if (p.off || p.unknown) return null;
  // 代號寫成一行再加請假：「消RO\n11-6」直接在後面加一行會變成「消RO」「11-6」「請假」三段，
  // 拼不回「消RO 11-6」而被讀成 11-6（或「消RO\n11-7'」變成無法辨識），所以先整理成「消RO 11-6」。
  var text = (p.opener ? OPENER_MARK + '\n' : '') + p.code + (p.note ? '\n' + p.note : '') + '\n' + tag;
  // 寫完再解析一次，班別、時段、開門都要和原本一樣才用；不一樣就只加底色與註解
  var q = parseCode(text, date);
  if (q.unknown || q.code !== p.code || q.start !== p.start || q.end !== p.end || q.opener !== p.opener) return null;
  return text;
}

/** 班表代號 → 排班表格子的寫法（「▲ 7-5」→「▲\n7-5」；off 照寫）。 */
function codeToCellText(code) {
  var s = String(code || '').trim();
  if (s.indexOf(OPENER_MARK) === 0) return OPENER_MARK + '\n' + s.slice(OPENER_MARK.length).trim();
  return s;
}

/**
 * 在一個月份工作表的 values 裡找某人某天的格子（0 起算的 {row, col}），找不到回傳 null。
 * names：這個人的姓名與別名（normName 後）。日期只比對表頭的「日」（和匯入相同）。
 */
function locateCell(values, names, day) {
  var header = values[SCHEDULE_HEADER_ROW - 1] || [];
  var col = -1;
  for (var c = SCHEDULE_FIRST_DAY_COL - 1; c < SCHEDULE_FIRST_DAY_COL - 1 + 32 && c < header.length; c++) {
    if (!isDateValue(header[c])) break;
    if (header[c].getDate() === day) { col = c; break; }
  }
  if (col < 0) return null;
  for (var r = SCHEDULE_FIRST_ROW - 1; r < values.length; r++) {
    var name = normName(values[r][0]);
    if (!name || name.charAt(0) === OPENER_MARK || name.charAt(0) === '※') break;
    if (names.indexOf(name) >= 0) return { row: r, col: col };
  }
  // 行政、清潔在註腳下方（V 列）：繼續往下找同名的列
  for (var r2 = SCHEDULE_FIRST_ROW - 1; r2 < values.length; r2++) {
    if (names.indexOf(normName(values[r2][0])) >= 0) return { row: r2, col: col };
  }
  return null;
}

// ── 班表頁（我的班表與申請 → 當月班表）──────────────────────

/**
 * 已核准的異動 → 每一格的標記，給班表頁顯示顏色與說明。
 * 回傳 {'empId|yyyy-MM-dd': {edited: 換班／改班／人事調整的類型（最後一筆）| '', leave: 是否請假,
 *        leaveText: '請假' 或 '請假 13:00–16:50'（整天寫「請假（整天）」）,
 *        items: [{id, type, text, by, leaveType}]}}
 * decidedText(ch) 回傳「庚 12/2 核准」這類文字。假別放在 leaveType，由呼叫端決定要不要給（只給本人看）。
 */
function scheduleCellMarks(changes, decidedText) {
  var out = {};
  var cell = function (empId, date) {
    var k = empId + '|' + date;
    if (!out[k]) out[k] = { edited: '', leave: false, leaveText: '', items: [] };
    return out[k];
  };
  changes.slice().sort(function (a, b) { return (a.decidedMs || 0) - (b.decidedMs || 0); }).forEach(function (ch) {
    var by = decidedText(ch);
    if (isCellEditType(ch.type)) {
      (ch.edits || []).forEach(function (e) {
        var c = cell(e.empId, e.date);
        c.edited = ch.type;
        c.items.push({ id: ch.id, type: ch.type, by: by, leaveType: '',
                       text: e.from + ' → ' + e.to + (ch.type === CHANGE_TYPE.SWAP ? '（' + ch.name + ' ⇄ ' + ch.otherName + '）' : '') });
      });
    } else if (ch.type === CHANGE_TYPE.LEAVE) {
      var rg = leaveRange(ch);
      datesBetween(rg.from, rg.to).forEach(function (d) {
        var c = cell(ch.empId, d);
        var what = ch.leaveMode === LEAVE_MODE.DAYS ? '請假（整天）' : '請假 ' + minToHm(ch.start) + '–' + minToHm(ch.end);
        c.leave = true;
        c.leaveText = c.leaveText ? c.leaveText + '、' + what.replace('請假 ', '') : what;
        c.items.push({ id: ch.id, type: ch.type, by: by, leaveType: ch.leaveType || '', text: what });
      });
    }
  });
  return out;
}

/**
 * 人事調整能不能做。ctx: {manager: 調整的人, target: 被調整的員工|null, date, toCode, from: 目前代號,
 *   codes: [可選代號], months: [已匯入班表的月份], minDate: 最早可調整的日期, leaveOnDate: 那天有沒有待決／已核准的請假}
 */
function checkCanAdjust(ctx) {
  if (!ctx.target) return { ok: false, reason: '找不到要調整的同仁。' };
  if (ctx.target.role === '主管') return { ok: false, reason: '主管不在班表上，不能調整。' };
  if (ctx.target.empId === ctx.manager.empId) {
    return { ok: false, reason: '不能調整自己的班，請用「改班」申請，由主管核准。' };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ctx.date || '')) return { ok: false, reason: '請選擇日期。' };
  if (ctx.months.indexOf(ctx.date.slice(0, 7)) < 0) return { ok: false, reason: '這個月份還沒有匯入班表，無法調整。' };
  if (ctx.date < ctx.minDate) return { ok: false, reason: '只能調整 ' + md_(ctx.minDate) + ' 以後的班。' };
  if (ctx.codes.indexOf(ctx.toCode) < 0) return { ok: false, reason: '請從選單選擇班別。' };
  if (ctx.toCode === ctx.from || (isOffCode(ctx.toCode) && isOffCode(ctx.from))) {
    return { ok: false, reason: '和原本的班別相同，不需要調整。' };
  }
  if (ctx.leaveOnDate) return { ok: false, reason: '這位同仁這天有請假申請，請先由主管處理請假，再調整班別。' };
  return { ok: true };
}

// ── 四週變形工時的週期時數（給人事組調整人力時參考）──────────────

// 和加班費專案 config.PERIOD_ANCHOR 相同：2026-11-01（日）起每 28 天一期（第一期 11/1–11/28）
var CYCLE_ANCHOR = '2026-11-01';
var CYCLE_DAYS = 28;

function dayNumber_(date) {
  var p = date.split('-').map(Number);
  return Math.round(Date.UTC(p[0], p[1] - 1, p[2]) / 86400000);
}

/** 這一天所在週期的第一天（'yyyy-MM-dd'）。 */
function cycleStartOf(date) {
  var k = Math.floor((dayNumber_(date) - dayNumber_(CYCLE_ANCHOR)) / CYCLE_DAYS);
  return addDays(CYCLE_ANCHOR, k * CYCLE_DAYS);
}

function overlapMin_(a, b, s, e) {
  return s === null || e === null ? 0 : Math.max(0, Math.min(b, e) - Math.max(a, s));
}

/**
 * 一列班表的排定分鐘數：上班（▲ 開門已提早）到下班，扣午休與中間請假的時段（重疊只扣一次），
 * 和加班費專案 loaders.Plan.minutes 相同。沒有時段（休假、無法辨識）是 0。
 */
function rowWorkMinutes(r) {
  if (!r || !r.start || !r.end) return 0;
  var s = hmToMin(r.start), e = hmToMin(r.end);
  var bs = hmOrNull_(r.breakStart), be = hmOrNull_(r.breakEnd);
  var ls = hmOrNull_(r.leaveStart), le = hmOrNull_(r.leaveEnd);
  var both = bs !== null && ls !== null ? overlapMin_(Math.max(bs, ls), Math.min(be, le), s, e) : 0;
  return Math.max(0, e - s - overlapMin_(s, e, bs, be) - overlapMin_(s, e, ls, le) + both);
}

/** 一個週期內每個人的排定分鐘數：{empId: 分鐘}。rows 是系統班表（已套用異動）。 */
function cycleMinutes(rows, cycleStart) {
  var end = addDays(cycleStart, CYCLE_DAYS - 1), out = {};
  rows.forEach(function (r) {
    if (r.date < cycleStart || r.date > end) return;
    out[r.empId] = (out[r.empId] || 0) + rowWorkMinutes(r);
  });
  return out;
}
