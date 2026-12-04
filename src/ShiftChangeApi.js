/**
 * 班表異動（換班、改班、請假）的 API 動作與推播卡片。規則在 ShiftChange.js。
 * 一律由主管（角色 = 主管）核准；加班審核人不能核准（2026-12-01 使用者決定）。
 * 換班不需要對方在系統按同意（申請人勾「已取得對方同意」給主管參考），核准後雙方都會收到通知。
 */

var PHOTO_MAX_CHARS = 3000000;   // base64 字元數（前端會先壓到 1600px、約 300KB）
var PHOTO_FOLDER_NAME = '提前下班系統_請假證明';
var LATEST_DIRTY_KEY = 'LATEST_SCHEDULE_DIRTY';

function lastDayOfMonth_(ym) {
  var p = ym.split('-').map(Number);
  var d = new Date(Date.UTC(p[0], p[1], 0));
  return ym + '-' + pad2(d.getUTCDate());
}

/** 已匯入班表的月份（'yyyy-MM'，排序）。 */
function scheduledMonths_() {
  var seen = {};
  readAll_(TABLES.SCHED).forEach(function (r) { if (r.date) seen[r.date.slice(0, 7)] = true; });
  return Object.keys(seen).sort();
}

function cellLabel_(r) {
  if (!r) return '休假';
  return (r.raw || '') + (r.start && r.end ? '（' + r.start + '–' + r.end + '）' : '（無法辨識）');
}

function cellInfo_(r) {
  return {
    code: r ? (r.raw || '') : OFF_CODE, label: cellLabel_(r),
    start: r && r.start ? r.start : '', end: r && r.end ? r.end : '',
    breakStart: r && r.breakStart ? r.breakStart : '', breakEnd: r && r.breakEnd ? r.breakEnd : ''
  };
}

/**
 * 改班、人事調整可以選的班別代號：護理師 = 班別表＋早班的開門班（「▲ 7-5」）；行政、清潔 = V。
 * 開門班只給最早上班的班別（7-5、7-3、7-1；排班表實際只有 ▲7-5、▲7-3、▲7-1，2026-12-04 使用者要求
 * 改班能選開門班）。用「最早」判斷而不寫死時間，因為 11/1 起 7 點班改成 06:50 上班。
 */
function changeCodes_(role, date) {
  var staff = STAFF_SHIFTS[role];
  if (staff) return [{ code: 'V', label: 'V（' + staff.start + '–' + staff.end + '）' }];
  var st = shiftTable(date), tbl = st.shifts, out = [], earliest = null;
  Object.keys(tbl).forEach(function (k) {
    out.push({ code: k, label: k + '（' + tbl[k][0] + '–' + tbl[k][1] + '）' });
    if (earliest === null || tbl[k][0] < earliest) earliest = tbl[k][0];
  });
  Object.keys(tbl).forEach(function (k) {
    if (tbl[k][0] !== earliest) return;
    out.push({ code: OPENER_MARK + ' ' + k, label: OPENER_MARK + ' ' + k + ' 開門（' +
      minToHm(hmToMin(tbl[k][0]) + st.openerMin) + '–' + minToHm(hmToMin(tbl[k][1]) + st.openerMin) + '）' });
  });
  return out;
}

/** 表單需要的範圍：最早可補申請的日期、已排班的最後一天。 */
function scRange_(now, cfg) {
  var months = scheduledMonths_();
  return {
    months: months,
    minDate: addDays(now.date, -cfg.scBackDays),
    maxDate: months.length ? lastDayOfMonth_(months[months.length - 1]) : ''
  };
}

function apiScForm_(who) {
  var emps = employees_();
  var emp = employeeByUserId_(who.userId, emps);
  if (!emp || emp.bindStatus !== BIND.OK) {
    return { bindStatus: emp ? emp.bindStatus : BIND.NONE, bindName: emp ? emp.name : '' };
  }
  var now = now_(), cfg = settings_(), rg = scRange_(now, cfg);
  var byKey = scheduleIndex(scheduleRows_());
  var dates = rg.maxDate && rg.maxDate >= rg.minDate ? datesBetween(rg.minDate, rg.maxDate) : [];
  var cellsOf = function (empId) {
    var out = {};
    dates.forEach(function (d) { out[d] = cellInfo_(byKey[empId + '|' + d]); });
    return out;
  };
  var mates = emps.filter(function (e) {
    return e.empId !== emp.empId && e.role === emp.role && e.role !== ROLE.SUPERVISOR;
  });
  return {
    bindStatus: BIND.OK,
    employee: { empId: emp.empId, name: emp.name, role: emp.role },
    today: now.date, backDays: cfg.scBackDays, minDate: rg.minDate, maxDate: rg.maxDate,
    dates: dates,
    myCells: cellsOf(emp.empId),
    colleagues: mates.map(function (e) { return { empId: e.empId, name: e.name, cells: cellsOf(e.empId) }; }),
    codes: changeCodes_(emp.role, now.date),
    leaveTypes: LEAVE_TYPES
  };
}

function scId_(now, emp, all) {
  var base = 'SC' + fmt_(new Date(now.ms), 'yyyyMMdd-HHmmss') + '-' + emp.empId, id = base, n = 1;
  var taken = function (x) { return all.some(function (c) { return c.id === x; }); };
  while (taken(id)) id = base + '-' + (++n);
  return id;
}

function apiScApply_(who, body) {
  var emps = employees_();
  var emp = requireEmployee_(who.userId, emps);
  var now = now_(), cfg = settings_(), rg = scRange_(now, cfg);
  var type = String(body.type || '');
  var date = String(body.date || '');
  var reason = String(body.reason || '').trim().slice(0, SC_REASON_MAX);
  var photo = String(body.photo || '');
  if (photo.length > PHOTO_MAX_CHARS) throw apiError_('DENIED', '照片太大，請換一張或稍後再補傳。');
  var byKey = scheduleIndex(scheduleRows_());
  var all = changes_();

  var ch = {
    type: type, empId: emp.empId, name: emp.name, date: date, dateTo: '', otherEmpId: '', otherName: '',
    otherDate: '', edits: [], leaveType: '', leaveMode: '', start: null, end: null, minutes: 0, workDays: 0,
    agreed: body.agreed === true, covered: body.covered === true, reason: reason, photoId: '',
    createdMs: now.ms, status: STATUS.SUPERVISOR, supervisorName: '', decidedMs: null, decisionNote: ''
  };
  var ctx = { now: now, type: type, backDays: cfg.scBackDays, maxDate: rg.maxDate, me: emp, date: date,
              edits: [], codes: [] };

  if (type === CHANGE_TYPE.SWAP) {
    var other = null;
    emps.forEach(function (e) {
      if (e.empId === String(body.otherEmpId || '') && e.role === emp.role && e.role !== ROLE.SUPERVISOR) other = e;
    });
    ch.otherDate = String(body.otherDate || date);
    ctx.other = other;
    ctx.otherDate = ch.otherDate;
    if (other) {
      ch.otherEmpId = other.empId;
      ch.otherName = other.name;
      ch.edits = swapEdits(emp, other, date, ch.otherDate, byKey);
    }
    ch.covered = false;
  } else if (type === CHANGE_TYPE.CHANGE) {
    var toCode = String(body.toCode || '');
    ctx.toCode = toCode;
    ctx.codes = changeCodes_(emp.role, date || now.date).map(function (c) { return c.code; });
    var from = cellCode(byKey, emp.empId, date);
    ch.edits = from === toCode ? [] : [{ empId: emp.empId, name: emp.name, date: date, from: from, to: toCode }];
    ch.agreed = false;
    ch.covered = false;
  } else if (type === CHANGE_TYPE.LEAVE) {
    ch.leaveType = String(body.leaveType || '');
    ch.leaveMode = String(body.leaveMode || '');
    ch.agreed = false;
    ctx.leaveType = ch.leaveType;
    ctx.leaveMode = ch.leaveMode;
    ctx.mineLive = all.filter(function (c) {
      return c.empId === emp.empId && c.type === CHANGE_TYPE.LEAVE && isLiveChange(c);
    });
    if (ch.leaveMode === LEAVE_MODE.HOURS) {
      var r = byKey[emp.empId + '|' + date];
      var shift = r && r.start && r.end ? shiftFromRow_(r) : null;
      ch.start = hmOrNaN_(body.start);
      ch.end = hmOrNaN_(body.end);
      ctx.startMin = ch.start;
      ctx.endMin = ch.end;
      ctx.shift = shift;
      ch.minutes = isNaN(ch.start) || isNaN(ch.end) ? 0 : leaveMinutes(ch.start, ch.end, shift);
    } else if (ch.leaveMode === LEAVE_MODE.DAYS) {
      ch.dateTo = String(body.dateTo || '');
      ctx.dateTo = ch.dateTo;
      if (/^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{4}-\d{2}-\d{2}$/.test(ch.dateTo) && ch.dateTo >= date &&
          datesBetween(date, ch.dateTo).length <= LEAVE_MAX_DAYS) {
        ctx.plan = leavePlan(emp.empId, date, ch.dateTo, byKey, rg.months);
        ch.workDays = ctx.plan.filter(function (p) { return p.working; }).length;
      }
    }
  }
  ctx.edits = ch.edits;
  var summary = ch.type ? changeSummary(ch) : '';

  // 重送保護：10 分鐘內同一人、同類型、同內容的待審申請直接回傳原本那筆
  var dup = all.filter(function (c) {
    return c.empId === emp.empId && c.type === type && c.status === STATUS.SUPERVISOR &&
           now.ms - c.createdMs < 10 * 60000 && changeSummary(c) === summary;
  })[0];
  if (dup) return { change: scSummary_(dup), notified: 0, duplicate: true };

  var chk = checkCanApplyChange(ctx);
  if (!chk.ok) throw apiError_('DENIED', chk.reason);

  ch.id = scId_(now, emp, all);
  append_(TABLES.CHG, {
    id: ch.id, type: ch.type, empId: ch.empId, name: ch.name, date: ch.date, dateTo: ch.dateTo,
    otherEmpId: ch.otherEmpId, otherName: ch.otherName, otherDate: type === CHANGE_TYPE.SWAP ? ch.otherDate : '',
    edits: ch.edits.length ? JSON.stringify(ch.edits) : '', summary: summary,
    leaveType: ch.leaveType, leaveMode: ch.leaveMode,
    start: ch.start !== null && !isNaN(ch.start) ? minToHm(ch.start) : '',
    end: ch.end !== null && !isNaN(ch.end) ? minToHm(ch.end) : '',
    minutes: type === CHANGE_TYPE.LEAVE && ch.leaveMode === LEAVE_MODE.HOURS ? ch.minutes : '',
    workDays: type === CHANGE_TYPE.LEAVE && ch.leaveMode === LEAVE_MODE.DAYS ? ch.workDays : '',
    agreed: ch.agreed, covered: ch.covered, reason: reason, createdAt: now.ms, status: ch.status
  });
  if (photo && type === CHANGE_TYPE.LEAVE) {
    ch.photoId = savePhoto_(ch.id, photo, cfg);
    update_(TABLES.CHG, findChange_(ch.id)._row, { photoId: ch.photoId });
  }
  var sups = emps.filter(function (e) {
    return e.role === ROLE.SUPERVISOR && e.bindStatus === BIND.OK && e.userId && e.empId !== emp.empId;
  });
  if (!sups.length) console.warn('沒有已綁定的主管可以通知班表異動：' + ch.id);
  var card = changeCard_(ch);
  sups.forEach(function (s) { push_(s.userId, [card]); });
  return { change: scSummary_(ch), notified: sups.length };
}

function ownChange_(who, id) {
  var emp = requireEmployee_(who.userId);
  var ch = findChange_(id);
  if (ch.empId !== emp.empId) throw apiError_('DENIED', '這不是您的申請。');
  return ch;
}

function apiScCancel_(who, body) {
  var ch = ownChange_(who, body.id);
  var chk = checkCanCancelChange(ch);
  if (!chk.ok) throw apiError_('DENIED', chk.reason);
  ch.status = STATUS.CANCELLED;
  update_(TABLES.CHG, ch._row, { status: ch.status });
  return { change: scSummary_(ch) };
}

/** 請假證明事後補傳（主管決定前後都可以）。 */
function apiScPhoto_(who, body) {
  var ch = ownChange_(who, body.id);
  if (ch.type !== CHANGE_TYPE.LEAVE) throw apiError_('DENIED', '只有請假可以上傳證明照片。');
  if (!isLiveChange(ch)) throw apiError_('DENIED', '這筆請假已經' + ch.status + '，不需要上傳。');
  var photo = String(body.photo || '');
  if (!photo) throw apiError_('DENIED', '請選擇照片。');
  if (photo.length > PHOTO_MAX_CHARS) throw apiError_('DENIED', '照片太大，請換一張。');
  var old = ch.photoId;
  ch.photoId = savePhoto_(ch.id, photo, settings_());
  update_(TABLES.CHG, ch._row, { photoId: ch.photoId });
  if (old) {
    try { DriveApp.getFileById(old).setTrashed(true); } catch (e) { console.warn('舊照片刪除失敗 ' + old); }
  }
  return { change: scSummary_(ch) };
}

/** 存照片到 Drive（只有部署者，也就是管理者看得到），回傳檔案 ID。 */
function savePhoto_(id, dataUrl, cfg) {
  var m = /^data:(image\/[\w.+-]+);base64,(.+)$/.exec(dataUrl);
  if (!m) throw apiError_('DENIED', '照片格式不對，請重新選擇。');
  var folder;
  if (cfg.photoFolderId) {
    folder = DriveApp.getFolderById(extractDriveId_(cfg.photoFolderId) || cfg.photoFolderId);
  } else {
    folder = DriveApp.createFolder(PHOTO_FOLDER_NAME);
    setSetting_('證明照片資料夾ID', folder.getId());
  }
  var ext = m[1] === 'image/png' ? '.png' : '.jpg';
  var blob = Utilities.newBlob(Utilities.base64Decode(m[2]), m[1], id + '_' + Date.now() + ext);
  return folder.createFile(blob).getId();
}

function photoDataUrl_(fileId) {
  try {
    var blob = DriveApp.getFileById(fileId).getBlob();
    return 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes());
  } catch (e) {
    console.warn('讀不到證明照片 ' + fileId + '：' + e.message);
    return '';
  }
}

function scSummary_(ch, viewerEmpId) {
  return {
    id: ch.id, type: ch.type, status: ch.status, name: ch.name, date: ch.date, dateTo: ch.dateTo || '',
    otherName: ch.otherName || '', otherDate: ch.otherDate || '', edits: ch.edits || [],
    summary: changeSummary(ch),
    leaveType: ch.leaveType || '', leaveMode: ch.leaveMode || '',
    start: ch.start !== null && ch.start !== undefined && !isNaN(ch.start) ? minToHm(ch.start) : '',
    end: ch.end !== null && ch.end !== undefined && !isNaN(ch.end) ? minToHm(ch.end) : '',
    minutes: ch.minutes || 0, workDays: ch.workDays || 0,
    agreed: !!ch.agreed, covered: !!ch.covered, reason: ch.reason || '', hasPhoto: !!ch.photoId,
    createdAt: ch.createdMs ? fmt_(new Date(ch.createdMs), 'MM/dd HH:mm') : '',
    decidedBy: ch.supervisorName || '',
    decidedAt: ch.decidedMs ? fmt_(new Date(ch.decidedMs), 'MM/dd HH:mm') : '',
    decisionNote: ch.decisionNote || '',
    asPartner: !!viewerEmpId && ch.empId !== viewerEmpId
  };
}

/** 我的班表異動：自己申請的，加上別人和我換班的；待決定的全部列出，其他列最近 60 天，新到舊。 */
function myRecentChanges_(emp, now, cfg) {
  var since = now.ms - 60 * 24 * 3600000;
  return changes_()
    .filter(function (c) {
      var mine = c.empId === emp.empId ||
                 (c.type === CHANGE_TYPE.SWAP && c.otherEmpId === emp.empId && isLiveChange(c));
      return mine && (c.status === STATUS.SUPERVISOR || c.createdMs >= since);
    })
    .sort(function (a, b) { return b.createdMs - a.createdMs; })
    .slice(0, 30)
    .map(function (c) { return scSummary_(c, emp.empId); });
}

function apiScDecideView_(who, body) {
  var sup = requireSupervisor_(who);
  var ch = findChange_(body.id);
  var out = { change: scSummary_(ch), canDecide: checkCanDecideChange(ch, sup.empId), photo: '', plan: [] };
  if (ch.photoId) out.photo = photoDataUrl_(ch.photoId);
  if (ch.type === CHANGE_TYPE.LEAVE && ch.leaveMode === LEAVE_MODE.DAYS) {
    var byKey = scheduleIndex(scheduleRows_());
    out.plan = leavePlan(ch.empId, ch.date, ch.dateTo || ch.date, byKey, scheduledMonths_());
  }
  return out;
}

function apiScDecide_(who, body) {
  var sup = requireSupervisor_(who);
  var ch = findChange_(body.id);
  var chk = checkCanDecideChange(ch, sup.empId);
  if (!chk.ok) throw apiError_('DENIED', chk.reason);
  var ok = body.approve === true, nowMs = Date.now();
  var note = String(body.note || '').trim().slice(0, SC_REASON_MAX);
  ch.status = ok ? STATUS.APPROVED : STATUS.REJECTED;
  ch.supervisorEmpId = sup.empId;
  ch.supervisorName = sup.name;
  ch.decidedMs = nowMs;
  ch.decisionNote = note;
  update_(TABLES.CHG, ch._row, {
    status: ch.status, supervisorEmpId: sup.empId, supervisorName: sup.name, decidedAt: nowMs, decisionNote: note
  });
  // 核准後要重新產生「最新班表」xlsx（換班、改班改格子，請假加標示；定時工作會處理）
  if (ok) markLatestDirty_();
  var what = changeSummary(ch);
  var applicant = findEmployee_(ch.empId);
  push_(applicant && applicant.userId, [textMsg_((ok
    ? '✅ ' + sup.name + ' 已核准您的' + ch.type + '申請：\n' + what
    : sup.name + ' 這次沒有核准您的' + ch.type + '申請：\n' + what) +
    (note ? '\n審核意見：' + note : '') +
    (ok ? '' : '\n如有疑問請直接詢問。'))]);
  if (ok && ch.type === CHANGE_TYPE.SWAP && ch.otherEmpId) {
    var partner = findEmployee_(ch.otherEmpId);
    push_(partner && partner.userId, [textMsg_(
      '📅 ' + ch.name + ' 和您的換班已由 ' + sup.name + ' 核准：\n' + what + '\n請依新的班別上班。')]);
  }
  return { change: scSummary_(ch) };
}

// ── 推播卡片 ─────────────────────────────────────────────

/** 推播給主管的班表異動卡片。 */
function changeCard_(ch) {
  var rows = [];
  if (ch.type === CHANGE_TYPE.LEAVE) {
    rows.push(flexRow_('假別', ch.leaveType));
    rows.push(flexRow_('時間', changeSummary(ch).replace(ch.leaveType + ' ', '')));
    rows.push(flexRow_('代班', ch.covered ? '已找好' : '未勾選'));
    rows.push(flexRow_('證明', ch.photoId ? '有照片' : '沒有'));
  } else {
    if (ch.type === CHANGE_TYPE.SWAP) {
      rows.push(flexRow_('對象', ch.otherName));
      rows.push(flexRow_('對方同意', ch.agreed ? '已取得（申請人勾選）' : '未勾選'));
    }
    ch.edits.forEach(function (e) {
      rows.push(flexRow_(md_(e.date) + ' ' + e.name, e.from + ' → ' + e.to));
    });
  }
  rows.push(flexRow_('原因', ch.reason || '—'));
  return {
    type: 'flex',
    altText: ch.type + '申請需要您決定：' + ch.name,
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm',
        contents: [
          flexText_(ch.type + '申請・需要主管決定', { weight: 'bold', size: 'sm', color: '#B45309' }),
          flexText_(ch.type === CHANGE_TYPE.SWAP ? ch.name + ' ⇄ ' + ch.otherName : ch.name,
                    { weight: 'bold', size: 'xl', margin: 'md' })
        ].concat(rows)
      },
      footer: {
        type: 'box', layout: 'vertical',
        contents: [uriButton_('查看並決定', liffUrl_('scDecide', ch.id), 'primary')]
      }
    }
  };
}
