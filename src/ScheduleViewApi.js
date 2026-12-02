/**
 * 班表頁（2026-12-02）：「我的班表與申請」最上方的本週班表，點進去看當月班表，可以往前、往後翻月份。
 * 一般同仁只看同職稱的班表（行政看行政、護理師看護理師）；請假只顯示「請假」，假別只有本人看得到。
 *
 * 人事調整：「員工」表「班表管理」為「是」的人（人事組）和主管，可以在班表頁直接調整別人的班，
 * 不用核准、立即生效（他們會先徵求當事人同意，送出前要勾選），系統推播通知當事人。
 * 調整記在「班表異動」表（類型「人事調整」），和換班、改班一樣疊在原始排班表上，最新班表 xlsx 也會更新。
 * 月初的整份排班照舊在 Drive 的排班表上排；排好後的臨時微調一律在這裡做，當事人才收得到通知。
 */

var SCHED_ROLES_ = ['護理師', '行政人員', '清潔人員'];   // 寫字串：這個檔可能比 Repo.js（ROLE）早載入

/** 可以調整別人班表的人：主管，或「班表管理」為「是」的同仁。 */
function isSchedManager_(e) {
  return !!e && (e.role === ROLE.SUPERVISOR || e.schedManager === true);
}

function dowOf_(date) {
  var p = date.split('-').map(Number);
  return new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay();
}

/** 一格的顯示資料。mine：這格是不是看的人自己的（假別只給本人）。 */
function schedCell_(r, mark, mine, canUndoFn) {
  var cell = {
    code: r ? (r.raw || '') : OFF_CODE,
    time: r && r.start && r.end ? r.start + '–' + r.end : '',
    kind: mark ? mark.edited : '',
    leave: !!(mark && mark.leave),
    leaveText: mark ? mark.leaveText : '',
    items: []
  };
  if (mark) {
    var lastEdit = -1;
    mark.items.forEach(function (it, i) { if (it.type !== CHANGE_TYPE.LEAVE) lastEdit = i; });
    cell.items = mark.items.map(function (it, i) {
      return {
        id: it.id, type: it.type, by: it.by,
        text: it.type === CHANGE_TYPE.LEAVE && mine && it.leaveType ? it.leaveType + ' ' + it.text.replace('請假', '').trim() : it.text,
        // 只能撤銷這格最後一次的格子異動，而且是人事調整
        canUndo: i === lastEdit && it.type === CHANGE_TYPE.ADJUST && canUndoFn(it)
      };
    });
  }
  return cell;
}

/** 本週班表（今天起 7 天），給「我的班表與申請」。 */
function myWeek_(emp, now) {
  var approved = changes_().filter(function (c) { return c.status === STATUS.APPROVED; });
  var byKey = scheduleIndex(applyScheduleChanges(readAll_(TABLES.SCHED), approved, staffShiftResolver_()));
  var marks = scheduleCellMarks(approved, decidedText_);
  var months = scheduledMonths_();
  return datesBetween(now.date, addDays(now.date, 6)).map(function (d) {
    var known = months.indexOf(d.slice(0, 7)) >= 0;
    var c = schedCell_(byKey[emp.empId + '|' + d], marks[emp.empId + '|' + d], true, function () { return false; });
    c.date = d;
    c.dow = dowOf_(d);
    c.known = known;
    return c;
  });
}

function apiSchedView_(who, body) {
  var emps = employees_();
  var me = requireEmployee_(who.userId, emps);
  var mgr = isSchedManager_(me);
  var now = now_(), cfg = settings_();
  var months = scheduledMonths_();
  var month = String(body.month || '');
  if (months.indexOf(month) < 0) {
    var cur = now.date.slice(0, 7);
    month = months.indexOf(cur) >= 0 ? cur : (months[months.length - 1] || '');
  }
  // 主管不在班表上，看的時候預設看護理師；人事組可以切換職稱
  var ownRole = me.role === ROLE.SUPERVISOR ? ROLE.NURSE : me.role;
  var role = mgr && SCHED_ROLES_.indexOf(body.role) >= 0 ? body.role : ownRole;
  var minDate = addDays(now.date, -cfg.scBackDays);
  var out = {
    employee: { empId: me.empId, name: me.name, role: me.role },
    today: now.date, months: months, month: month, role: role,
    roles: mgr ? SCHED_ROLES_ : [], canAdjust: mgr, minDate: minDate,
    codes: [], days: [], people: [], cycles: []
  };
  if (!month) return out;

  var raw = readAll_(TABLES.SCHED);
  var approved = changes_().filter(function (c) { return c.status === STATUS.APPROVED; });
  var rows = applyScheduleChanges(raw, approved, staffShiftResolver_());
  var byKey = scheduleIndex(rows);
  var marks = scheduleCellMarks(approved, decidedText_);
  var days = datesBetween(month + '-01', lastDayOfMonth_(month));
  out.days = days.map(function (d) { return { date: d, dow: dowOf_(d) }; });
  if (mgr) {
    out.codes = changeCodes_(role, month + '-01').map(function (c) { return c.code; }).concat([OFF_CODE]);
  }

  // 人員順序照排班表（匯入時的列順序）
  var order = {};
  raw.forEach(function (r, i) {
    if (r.date && r.date.slice(0, 7) === month && !(r.empId in order)) order[r.empId] = i;
  });
  var canUndo = function (date) {
    return function () { return mgr && date >= minDate; };
  };
  out.people = emps
    .filter(function (e) { return e.role === role && (e.empId in order); })
    .sort(function (a, b) { return order[a.empId] - order[b.empId]; })
    .map(function (e) {
      var mine = e.empId === me.empId;
      return {
        empId: e.empId, name: e.name, me: mine,
        cells: days.map(function (d) {
          return schedCell_(byKey[e.empId + '|' + d], marks[e.empId + '|' + d], mine, canUndo(d));
        })
      };
    });
  // 四週週期的排定時數（這個月碰到的每一期）：人事組要放人休假時找時數最多的人
  var shown = {};
  out.people.forEach(function (p) { shown[p.empId] = true; });
  var starts = [];
  days.forEach(function (d) { var c = cycleStartOf(d); if (starts.indexOf(c) < 0) starts.push(c); });
  out.cycles = starts.map(function (c) {
    var end = addDays(c, CYCLE_DAYS - 1), mins = cycleMinutes(rows, c), minutes = {};
    // 時數只給有調整資格的人看全部；一般同仁只拿得到自己的（人事組 2026-12-02：避免大家互相比較時數）
    Object.keys(shown).forEach(function (id) { if (mgr || id === me.empId) minutes[id] = mins[id] || 0; });
    // 週期裡還沒匯入班表的日子：時數只算到已排班的部分
    var missing = datesBetween(c, end).filter(function (d) { return months.indexOf(d.slice(0, 7)) < 0; });
    return { start: c, end: end, minutes: minutes, missingFrom: missing[0] || '', missingTo: missing[missing.length - 1] || '' };
  });
  return out;
}

function requireSchedManager_(who, emps) {
  var me = requireEmployee_(who.userId, emps);
  if (!isSchedManager_(me)) throw apiError_('DENIED', '只有人事組（班表管理）或主管可以調整班表。');
  return me;
}

function apiSchedAdjust_(who, body) {
  var emps = employees_();
  var me = requireSchedManager_(who, emps);
  var now = now_(), cfg = settings_();
  var target = emps.filter(function (e) { return e.empId === String(body.empId || ''); })[0] || null;
  var date = String(body.date || '');
  var toCode = String(body.toCode || '');
  var reason = String(body.reason || '').trim().slice(0, SC_REASON_MAX);
  var byKey = scheduleIndex(scheduleRows_());
  var all = changes_();
  var from = target ? cellCode(byKey, target.empId, date) : '';
  var chk = checkCanAdjust({
    manager: me, target: target, date: date, toCode: toCode, from: from,
    codes: target ? changeCodes_(target.role, date || now.date).map(function (c) { return c.code; }).concat([OFF_CODE]) : [],
    months: scheduledMonths_(), minDate: addDays(now.date, -cfg.scBackDays),
    leaveOnDate: !!target && all.some(function (c) {
      if (c.empId !== target.empId || c.type !== CHANGE_TYPE.LEAVE || !isLiveChange(c)) return false;
      var rg = leaveRange(c);
      return rg.from <= date && date <= rg.to;
    })
  });
  if (!chk.ok) throw apiError_('DENIED', chk.reason);
  if (body.agreed !== true) throw apiError_('DENIED', '請先徵求當事人同意，再勾選「已徵得當事人同意」。');

  var ch = {
    id: scId_(now, target, all), type: CHANGE_TYPE.ADJUST, empId: target.empId, name: target.name, date: date,
    dateTo: '', otherEmpId: '', otherName: '', otherDate: '',
    edits: [{ empId: target.empId, name: target.name, date: date, from: from, to: toCode }],
    leaveType: '', leaveMode: '', start: null, end: null, minutes: 0, workDays: 0,
    agreed: true, covered: false, reason: reason, photoId: '', createdMs: now.ms,
    status: STATUS.APPROVED, supervisorEmpId: me.empId, supervisorName: me.name, decidedMs: now.ms, decisionNote: ''
  };
  append_(TABLES.CHG, {
    id: ch.id, type: ch.type, empId: ch.empId, name: ch.name, date: date, edits: JSON.stringify(ch.edits),
    summary: changeSummary(ch), agreed: true, covered: false, reason: reason, createdAt: now.ms,
    status: ch.status, supervisorEmpId: me.empId, supervisorName: me.name, decidedAt: now.ms
  });
  markLatestDirty_();
  push_(target.userId, [textMsg_('📅 ' + me.name + ' 調整了您的班：\n' + md_(date) + ' ' + from + ' → ' + toCode +
    (reason ? '\n原因：' + reason : '') + '\n請依新的班別上班，有疑問請直接詢問。')]);
  return { change: scSummary_(ch) };
}

/** 撤銷人事調整（只能撤銷那一格最後一次的調整，恢復成調整前的班別）。 */
function apiSchedUndo_(who, body) {
  var emps = employees_();
  var me = requireSchedManager_(who, emps);
  var now = now_(), cfg = settings_();
  var ch = findChange_(body.id);
  if (ch.type !== CHANGE_TYPE.ADJUST || ch.status !== STATUS.APPROVED) {
    throw apiError_('DENIED', '這筆不是生效中的人事調整，不能撤銷。');
  }
  var e = ch.edits[0];
  if (!e) throw apiError_('DENIED', '這筆調整沒有內容。');
  if (e.date < addDays(now.date, -cfg.scBackDays)) throw apiError_('DENIED', '太久以前的調整不能撤銷。');
  // 「之後」= 核准時間較晚；同一毫秒就看列順序（applyScheduleChanges 的排序是穩定的，同時間照列順序套用）
  var t0 = ch.decidedMs || 0;
  var later = changes_().some(function (c) {
    var t = c.decidedMs || 0;
    return c.id !== ch.id && c.status === STATUS.APPROVED && isCellEditType(c.type) &&
           (t > t0 || (t === t0 && c._row > ch._row)) &&
           c.edits.some(function (x) { return x.empId === e.empId && x.date === e.date; });
  });
  if (later) throw apiError_('DENIED', '這一格之後又有其他異動，不能撤銷這次調整；請直接再調整一次。');
  ch.status = STATUS.CANCELLED;
  update_(TABLES.CHG, ch._row, { status: ch.status });
  markLatestDirty_();
  var target = findEmployee_(ch.empId);
  push_(target && target.userId, [textMsg_('↩️ ' + me.name + ' 撤銷了您 ' + md_(e.date) + ' 的班表調整（' +
    e.from + ' → ' + e.to + '），恢復為 ' + e.from + '。')]);
  return { change: scSummary_(ch) };
}
