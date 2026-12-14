/**
 * LIFF 小網頁呼叫的 API。每個動作都先驗證 ID token，並在 script lock 內執行，
 * 避免兩個人同時按同意造成重複核准，或核准與凍結互相搶先。
 */

var API_ACTIONS = {
  me: apiMe_,
  apply: apiApply_,
  shareCard: apiShareCard_,
  cancel: apiCancel_,
  view: apiView_,
  agree: apiAgree_,
  report: apiReport_,
  decideView: apiDecideView_,
  decide: apiDecide_,
  otForm: apiOtForm_,
  otApply: apiOtApply_,
  otCancel: apiOtCancel_,
  otDecideView: apiOtDecideView_,
  otDecide: apiOtDecide_,
  // 班表異動在 ShiftChangeApi.js（比這個檔晚載入），呼叫時才取函式
  scForm: function (w, b) { return apiScForm_(w, b); },
  scApply: function (w, b) { return apiScApply_(w, b); },
  scCancel: function (w, b) { return apiScCancel_(w, b); },
  scPhoto: function (w, b) { return apiScPhoto_(w, b); },
  scDecideView: function (w, b) { return apiScDecideView_(w, b); },
  scDecide: function (w, b) { return apiScDecide_(w, b); },
  // 班表頁、人事調整在 ScheduleViewApi.js
  schedView: function (w, b) { return apiSchedView_(w, b); },
  schedAdjust: function (w, b) { return apiSchedAdjust_(w, b); },
  schedUndo: function (w, b) { return apiSchedUndo_(w, b); },
  bindOptions: apiBindOptions_,
  bind: apiBind_,
  // 加班費程式送特休、庫存時數進來（不是同仁的動作，用連線金鑰驗證，見 MACHINE_ACTIONS_）
  bankPush: function (w, b) { return apiBankPush_(w, b); },
  // 加班費程式取回區間內的請假（只讀，2026-12-14）
  leaveList: function (w, b) { return apiLeaveList_(w, b); }
};

// 這些動作不是同仁從 LINE 來的，沒有 LIFF ID token；改用連線金鑰驗證（LeaveBalance.js）
var MACHINE_ACTIONS_ = ['bankPush', 'leaveList'];

// 會用到提前下班申請狀態的動作，才需要先把逾時的申請改成已失效（加班、綁定不用，省一次讀表）
var EXPIRY_ACTIONS_ = ['me', 'apply', 'shareCard', 'cancel', 'view', 'agree', 'report', 'decideView', 'decide'];

function handleApi_(body) {
  clearReadCache_();
  beginPushQueue_();
  try {
    var fn = API_ACTIONS[body.action];
    if (!fn) throw apiError_('BAD_REQUEST', '未知的動作：' + body.action);
    var who = MACHINE_ACTIONS_.indexOf(body.action) >= 0
      ? verifyMachineToken_(body.token)
      : verifyIdToken_(body.idToken);
    var data = withLock_(function () {
      prefetchTables_();   // 一次讀完所有表（取得鎖之後才讀，資料才是最新的）
      if (EXPIRY_ACTIONS_.indexOf(body.action) >= 0) expireDue_();
      return fn(who, body);
    });
    // 資料已寫入、鎖已放開，再平行送出推播；推播失敗不影響申請結果
    try {
      flushPushQueue_();
    } catch (pe) {
      console.error('推播失敗：' + (pe && pe.stack || pe));
    }
    return { ok: true, data: data };
  } catch (e) {
    discardPushQueue_();
    if (e.apiCode) return { ok: false, code: e.apiCode, error: e.message };
    console.error(e && e.stack || e);
    return { ok: false, code: 'SERVER', error: '系統錯誤，請稍後再試。（' + e.message + '）' };
  }
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw apiError_('BUSY', '系統忙碌中，請稍後再試。');
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/** 把已過失效時間的進行中申請改成已失效。API 與時間觸發器都會呼叫。 */
function expireDue_() {
  var nowMs = Date.now();
  requests_().forEach(function (r) {
    if (shouldExpire(r, nowMs)) {
      saveRequestPatch_(r, { status: STATUS.EXPIRED, closedMs: nowMs, closeBy: CLOSE_BY.TIMEOUT });
    }
  });
}

// ── 共用 ─────────────────────────────────────────────────

function countedVotes_(reqId) {
  return votesFor_(reqId).filter(function (v) { return v.counted; });
}

function hmOf_(ms) {
  return ms ? fmt_(new Date(ms), 'HH:mm') : '';
}

function summary_(req, cfg) {
  return {
    id: req.id, name: req.name, status: req.status, date: req.date,
    start: minToHm(req.start), end: minToHm(req.end),
    createdAt: hmOf_(req.createdMs), expiresAt: hmOf_(req.expiresMs),
    approvedAt: hmOf_(req.approvedMs), closeBy: req.closeBy,
    countedVotes: countedVotes_(req.id).length, threshold: cfg.threshold
  };
}

function myShiftOn_(empId, date) {
  var all = shiftsOn_(date);
  for (var i = 0; i < all.length; i++) if (all[i].empId === empId) return all[i];
  return null;
}

function approvedEmpIdsOn_(date, reqs) {
  return (reqs || requests_())
    .filter(function (r) { return r.date === date && r.status === STATUS.APPROVED; })
    .map(function (r) { return r.empId; });
}

/** 已綁定、且和申請人同職稱的員工編號。 */
function boundEmpIds_(emps, role) {
  return emps.filter(function (e) { return e.bindStatus === BIND.OK && e.userId && e.role === role; })
             .map(function (e) { return e.empId; });
}

/**
 * 這些職稱的提前下班，主管按同意也算一票（2026-11-16：行政只有 3 人，常湊不到 2 位同仁，
 * 門檻 2 = 一位行政同仁 + 主管）。
 */
var SUPERVISOR_VOTES_FOR_ = ['行政人員'];

function supervisorVotes_(voterRole, applicantRole) {
  return voterRole === ROLE.SUPERVISOR && SUPERVISOR_VOTES_FOR_.indexOf(applicantRole) >= 0;
}

/** 申請人與同仁都可以使用的資格檢查（同意、通知主管共用）。 */
function colleagueEligibility_(req, emp, now) {
  var applicant = findEmployee_(req.empId);
  return checkColleague({
    supervisorVotes: supervisorVotes_(emp.role, applicant ? applicant.role : ''),
    voterRole: emp.role,
    applicantRole: applicant ? applicant.role : '',
    request: req,
    voter: myShiftOn_(emp.empId, req.date),
    voterEmpId: emp.empId,
    voterApprovedToday: approvedEmpIdsOn_(req.date).indexOf(emp.empId) >= 0,
    now: now,
    toleranceMin: settings_().toleranceMin
  });
}

function applyContext_(emp, now, cfg) {
  var emps = employees_();
  var reqs = requests_();
  var today = shiftsOn_(now.date);
  var me = null;
  today.forEach(function (s) { if (s.empId === emp.empId && !me) me = s; });
  var mine = reqs.filter(function (r) { return r.empId === emp.empId && r.date === now.date; });
  // 申請有效期間 = 現在 ～ min(現在 + 逾時分鐘, 表定下班)；這段時間有上班的同仁都可能同意
  var toMin = me ? Math.min(now.min + cfg.timeoutMin, me.end) : now.min;
  var eligible = me ? eligibleColleagues({
    me: me, fromMin: now.min, toMin: toMin, toleranceMin: cfg.toleranceMin, todayShifts: today,
    approvedEmpIds: approvedEmpIdsOn_(now.date, reqs), boundEmpIds: boundEmpIds_(emps, emp.role)
  }) : [];
  // 行政人員：已綁定的主管也可以同意，算進人數
  var sups = SUPERVISOR_VOTES_FOR_.indexOf(emp.role) >= 0
    ? emps.filter(function (e) {
        return e.role === ROLE.SUPERVISOR && e.bindStatus === BIND.OK && e.userId && e.empId !== emp.empId;
      }).length
    : 0;
  var count = eligible.length + sups;
  var check = checkCanApply({
    now: now, me: me, myRequestsToday: mine, eligibleCount: count, threshold: cfg.threshold,
    windowMin: Math.max(0, toMin - now.min), supervisorCount: sups
  });
  return { me: me, mine: mine, eligibleCount: count, check: check };
}

// ── 申請人 ───────────────────────────────────────────────

function apiMe_(who) {
  var emps = employees_();
  var emp = employeeByUserId_(who.userId, emps);
  if (!emp || emp.bindStatus !== BIND.OK) {
    return { bindStatus: emp ? emp.bindStatus : BIND.NONE, bindName: emp ? emp.name : '' };
  }
  var now = now_(), cfg = settings_();
  var ctx = applyContext_(emp, now, cfg);
  return {
    bindStatus: BIND.OK,
    employee: { empId: emp.empId, name: emp.name, role: emp.role },
    shift: ctx.me ? { start: minToHm(ctx.me.start), end: minToHm(ctx.me.end) } : null,
    canApply: ctx.check,
    eligibleCount: ctx.eligibleCount,
    threshold: cfg.threshold, timeoutMin: cfg.timeoutMin, groupName: cfg.groupName,
    requests: ctx.mine.slice().reverse().map(function (r) { return summary_(r, cfg); }),
    overtimes: myRecentOvertimes_(emp, now, cfg),
    changes: myRecentChanges_(emp, now, cfg),
    week: myWeek_(emp, now),
    canAdjust: isSchedManager_(emp),
    // 特休與庫存時數（2026-12-10）：**只有本人那一列**，見 LeaveBalance.js 的 myBalance_
    bank: myBalance_(emp),
    // 備援第 2 層（2026-12-02）：推播額度用完也能在這裡看到要決定的申請
    pending: isApprover_(emp) ? pendingForMe_(emp, now) : null,
    quotaText: isApprover_(emp) ? cfg.quotaText : ''
  };
}

/** 會收到審核推播的人：主管、加班審核人。 */
function isApprover_(e) {
  return e.role === ROLE.SUPERVISOR || isOtApprover_(e);
}

/**
 * 待我審核：等這個人決定的申請，舊到新。
 * 主管：今天的提前下班（待主管決定）、加班、換班／改班／請假；加班審核人：只有加班。自己的不列。
 */
function pendingForMe_(emp, now) {
  var sup = emp.role === ROLE.SUPERVISOR, out = [];
  var when = function (ms) { return ms ? fmt_(new Date(ms), 'MM/dd HH:mm') : ''; };
  if (sup) {
    requests_().forEach(function (r) {
      if (r.status !== STATUS.SUPERVISOR || r.date !== now.date || r.empId === emp.empId) return;
      out.push({ page: 'decide', id: r.id, kind: '提前下班', name: r.name,
                 what: '今天 ' + minToHm(r.start) + '–' + minToHm(r.end) + ' 班', at: when(r.createdMs), ms: r.createdMs });
    });
  }
  overtimes_().forEach(function (o) {
    if (o.status !== STATUS.SUPERVISOR || o.empId === emp.empId) return;
    out.push({ page: 'otDecide', id: o.id, kind: '加班', name: o.name,
               what: md_(o.date) + ' ' + overtimeTimeText(o), at: when(o.createdMs), ms: o.createdMs });
  });
  if (sup) {
    changes_().forEach(function (c) {
      if (c.status !== STATUS.SUPERVISOR || c.empId === emp.empId || c.type === CHANGE_TYPE.ADJUST) return;
      out.push({ page: 'scDecide', id: c.id, kind: c.type, name: c.name,
                 what: changeSummary(c), at: when(c.createdMs), ms: c.createdMs });
    });
  }
  return out.sort(function (a, b) { return (a.ms || 0) - (b.ms || 0); })
            .map(function (x) { delete x.ms; return x; });
}

function apiApply_(who) {
  var emp = requireEmployee_(who.userId);
  var now = now_(), cfg = settings_();
  var ctx = applyContext_(emp, now, cfg);
  if (!ctx.check.ok) throw apiError_('DENIED', ctx.check.reason);
  var me = ctx.me;
  var req = {
    id: 'R' + fmt_(new Date(now.ms), 'yyyyMMdd-HHmmss') + '-' + emp.empId,
    empId: emp.empId, name: emp.name, date: now.date,
    start: me.start, end: me.end, baseStart: me.baseStart, baseEnd: me.baseEnd,
    createdMs: now.ms,
    expiresMs: computeExpiry(now.ms, cfg.timeoutMin, dateMinToMs_(now.date, me.end)),
    status: STATUS.PENDING
  };
  append_(TABLES.REQ, {
    id: req.id, empId: req.empId, name: req.name, date: req.date,
    start: minToHm(req.start), end: minToHm(req.end),
    baseStart: minToHm(req.baseStart), baseEnd: minToHm(req.baseEnd),
    createdAt: req.createdMs, expiresAt: req.expiresMs, status: req.status
  });
  return { request: summary_(req, cfg), flex: shareCard_(req, cfg), groupName: cfg.groupName };
}

function ownActiveRequest_(who, id) {
  var emp = requireEmployee_(who.userId);
  var req = findRequest_(id);
  if (req.empId !== emp.empId) throw apiError_('DENIED', '這不是您的申請。');
  return req;
}

function apiShareCard_(who, body) {
  var req = ownActiveRequest_(who, body.id);
  if (!isActiveStatus(req.status)) throw apiError_('DENIED', '這筆申請已經' + req.status + '。');
  var cfg = settings_();
  return { flex: shareCard_(req, cfg), groupName: cfg.groupName };
}

function apiCancel_(who, body) {
  var req = ownActiveRequest_(who, body.id);
  var chk = checkCanCancel(req);
  if (!chk.ok) throw apiError_('DENIED', chk.reason);
  saveRequestPatch_(req, { status: STATUS.CANCELLED, closedMs: Date.now(), closeBy: CLOSE_BY.CANCEL });
  return { request: summary_(req, settings_()) };
}

// ── 同仁 ─────────────────────────────────────────────────

/** 「通知主管」：主管本人可以同意行政人員的申請，但不需要通知自己。 */
function reportCheck_(req, emp, elig) {
  if (emp.role === ROLE.SUPERVISOR) {
    return { ok: false, reason: '主管不需要通知主管；不同意就不要按，逾時會自動失效。', freeze: false };
  }
  return checkCanReport(req, elig, now_());
}

function apiView_(who, body) {
  var emp = requireEmployee_(who.userId);
  var req = findRequest_(body.id);
  var cfg = settings_();
  var elig = colleagueEligibility_(req, emp, now_());
  var mineCounted = countedVotes_(req.id).some(function (v) { return v.voterEmpId === emp.empId; });
  var report = reportCheck_(req, emp, elig);
  return {
    request: summary_(req, cfg),
    iAmApplicant: req.empId === emp.empId,
    eligibility: elig,
    alreadyAgreed: mineCounted,
    canReport: report
  };
}

function apiAgree_(who, body) {
  var emp = requireEmployee_(who.userId);
  var req = findRequest_(body.id);
  var cfg = settings_();
  var elig = colleagueEligibility_(req, emp, now_());
  var res = evaluateVote({
    request: req, eligibility: elig, existingVotes: votesFor_(req.id),
    voterEmpId: emp.empId, threshold: cfg.threshold
  });
  var nowMs = Date.now();
  append_(TABLES.VOTE, {
    reqId: req.id, voterEmpId: emp.empId, voterName: emp.name, at: nowMs,
    counted: res.counted, reason: res.counted ? '' : res.reason
  });
  if (res.approve) {
    saveRequestPatch_(req, { status: STATUS.APPROVED, approvedMs: nowMs, closedMs: nowMs, closeBy: CLOSE_BY.VOTES });
    var applicant = findEmployee_(req.empId);
    push_(applicant && applicant.userId, [textMsg_(
      '✅ 您的提前下班申請已核准（' + hmOf_(nowMs) + '），可以下班了。\n正式下班時間仍以打卡為準。')]);
  }
  return { counted: res.counted, reason: res.reason, request: summary_(req, cfg) };
}

function apiReport_(who, body) {
  var emp = requireEmployee_(who.userId);
  var req = findRequest_(body.id);
  var elig = colleagueEligibility_(req, emp, now_());
  var chk = reportCheck_(req, emp, elig);
  if (!chk.ok) throw apiError_('DENIED', chk.reason);
  var reason = String(body.reason || '').trim().slice(0, 200);
  append_(TABLES.REPORT, {
    reqId: req.id, reporterEmpId: emp.empId, reporterName: emp.name, at: Date.now(), reason: reason
  });
  if (chk.freeze) {
    saveRequestPatch_(req, { status: STATUS.SUPERVISOR, closedMs: null, closeBy: '' });
    notifySupervisors_(req);
  }
  return { request: summary_(req, settings_()) };
}

function notifySupervisors_(req) {
  var sups = employees_().filter(function (e) {
    return e.role === ROLE.SUPERVISOR && e.bindStatus === BIND.OK && e.userId;
  });
  if (!sups.length) console.warn('沒有已綁定的主管可以通知：' + req.id);
  var card = supervisorCard_(req, countedVotes_(req.id).length, reportsFor_(req.id));
  sups.forEach(function (s) { push_(s.userId, [card]); });
}

function findEmployee_(empId) {
  var emps = employees_();
  for (var i = 0; i < emps.length; i++) if (emps[i].empId === empId) return emps[i];
  return null;
}

// ── 主管 ─────────────────────────────────────────────────

function requireSupervisor_(who) {
  var emp = requireEmployee_(who.userId);
  if (emp.role !== ROLE.SUPERVISOR) throw apiError_('DENIED', '只有主管可以查看。');
  return emp;
}

function apiDecideView_(who, body) {
  requireSupervisor_(who);
  var req = findRequest_(body.id);
  var reports = reportsFor_(req.id);
  var decided = reports.filter(function (r) { return r.decision; })[0];
  var decider = decided ? findEmployee_(decided.supervisorEmpId) : null;
  return {
    request: summary_(req, settings_()),
    reports: reports.map(function (r) {
      return { name: r.reporterName, reason: r.reason, at: hmOf_(r.at) };
    }),
    voters: countedVotes_(req.id).map(function (v) { return v.voterName; }),
    canDecide: checkCanDecide(req),
    decided: decided ? { decision: decided.decision, by: decider ? decider.name : '', at: hmOf_(decided.decidedAt) } : null
  };
}

function apiDecide_(who, body) {
  var sup = requireSupervisor_(who);
  var req = findRequest_(body.id);
  var chk = checkCanDecide(req);
  if (!chk.ok) throw apiError_('DENIED', chk.reason);
  var ok = body.approve === true, nowMs = Date.now();
  saveRequestPatch_(req, ok
    ? { status: STATUS.APPROVED, approvedMs: nowMs, closedMs: nowMs, closeBy: CLOSE_BY.SUPERVISOR_OK }
    : { status: STATUS.REJECTED, closedMs: nowMs, closeBy: CLOSE_BY.SUPERVISOR_NO });
  reportsFor_(req.id).forEach(function (r) {
    if (!r.decision) {
      update_(TABLES.REPORT, r._row, {
        supervisorEmpId: sup.empId, decision: ok ? DECISION.OK : DECISION.NO, decidedAt: nowMs
      });
    }
  });
  var applicant = findEmployee_(req.empId);
  push_(applicant && applicant.userId, [textMsg_(ok
    ? '✅ 主管已核准您的提前下班申請（' + hmOf_(nowMs) + '），可以下班了。\n正式下班時間仍以打卡為準。'
    : '主管這次沒有核准您的提前下班申請，請依表定時間下班。')]);
  return { request: summary_(req, settings_()) };
}

// ── 加班 ─────────────────────────────────────────────────

function otSummary_(ot) {
  return {
    id: ot.id, name: ot.name, status: ot.status, date: ot.date,
    shift: ot.shiftStart !== null ? minToHm(ot.shiftStart) + '–' + minToHm(ot.shiftEnd) : '',
    start: minToHm(ot.start), end: ot.untilPunch ? '' : minToHm(ot.end), untilPunch: !!ot.untilPunch,
    minutes: ot.untilPunch ? null : ot.end - ot.start, reason: ot.reason,
    createdAt: ot.createdMs ? fmt_(new Date(ot.createdMs), 'MM/dd HH:mm') : '',
    decidedBy: ot.supervisorName || '',
    decidedAt: ot.decidedMs ? fmt_(new Date(ot.decidedMs), 'MM/dd HH:mm') : '',
    decisionNote: ot.decisionNote || ''
  };
}

/** 自己在補登期間內的加班申請，新到舊。 */
function myRecentOvertimes_(emp, now, cfg) {
  var from = addDays(now.date, -cfg.otBackDays);
  return overtimes_()
    .filter(function (o) { return o.empId === emp.empId && o.date >= from; })
    .sort(function (a, b) { return (b.date + b.createdMs) < (a.date + a.createdMs) ? -1 : 1; })
    .map(otSummary_);
}

function apiOtForm_(who) {
  var emp = employeeByUserId_(who.userId);
  if (!emp || emp.bindStatus !== BIND.OK) {
    return { bindStatus: emp ? emp.bindStatus : BIND.NONE, bindName: emp ? emp.name : '' };
  }
  var now = now_(), cfg = settings_();
  var dates = overtimeDates(now.date, cfg.otBackDays);
  var mine = {};
  scheduleRows_().forEach(function (r) {
    if (r.empId === emp.empId && r.start && r.end && dates.indexOf(r.date) >= 0 && !mine[r.date]) {
      mine[r.date] = shiftFromRow_(r);
    }
  });
  return {
    bindStatus: BIND.OK,
    employee: { empId: emp.empId, name: emp.name },
    today: now.date, backDays: cfg.otBackDays,
    days: dates.map(function (d) {
      var sh = mine[d] || null;
      return {
        date: d,
        shift: sh ? {
          start: minToHm(sh.start), end: minToHm(sh.end),
          breakStart: sh.breakStart !== null ? minToHm(sh.breakStart) : '',
          breakEnd: sh.breakEnd !== null ? minToHm(sh.breakEnd) : ''
        } : null,
        defaults: overtimeDefaults(sh)
      };
    })
  };
}

function hmOrNaN_(v) {
  return /^\d{1,2}:\d{2}$/.test(String(v || '')) ? hmToMin(String(v)) : NaN;
}

function apiOtApply_(who, body) {
  var emp = requireEmployee_(who.userId);
  var now = now_(), cfg = settings_();
  var date = String(body.date || '');
  var untilPunch = body.untilPunch === true;
  var startMin = hmOrNaN_(body.start), endMin = untilPunch ? null : hmOrNaN_(body.end);
  var reason = String(body.reason || '').trim().slice(0, OT_REASON_MAX);
  var shift = /^\d{4}-\d{2}-\d{2}$/.test(date) ? myShiftOn_(emp.empId, date) : null;
  var all = overtimes_();
  // 重送保護：網路慢、視窗被關掉後再按一次送出，10 分鐘內同一時段的待審申請直接回傳原本那筆
  var dup = all.filter(function (o) {
    return o.empId === emp.empId && o.date === date && o.start === startMin &&
           o.untilPunch === untilPunch && (untilPunch || o.end === endMin) &&
           o.status === STATUS.SUPERVISOR && now.ms - o.createdMs < 10 * 60000;
  })[0];
  if (dup) return { overtime: otSummary_(dup), notified: 0, duplicate: true };
  var chk = checkCanApplyOvertime({
    now: now, date: date, shift: shift, startMin: startMin, endMin: endMin, untilPunch: untilPunch, reason: reason,
    backDays: cfg.otBackDays,
    existing: all.filter(function (o) { return o.empId === emp.empId && o.date === date; })
  });
  if (!chk.ok) throw apiError_('DENIED', chk.reason);
  // 加班可以同時有多筆，同一秒送出兩筆時加序號避免 ID 重複
  var id = 'OT' + fmt_(new Date(now.ms), 'yyyyMMdd-HHmmss') + '-' + emp.empId, base = id, n = 1;
  var taken = function (x) { return all.some(function (o) { return o.id === x; }); };
  while (taken(id)) id = base + '-' + (++n);
  var ot = {
    id: id,
    empId: emp.empId, name: emp.name, date: date,
    shiftStart: shift ? shift.start : null, shiftEnd: shift ? shift.end : null,
    start: startMin, end: endMin, untilPunch: untilPunch, reason: reason, createdMs: now.ms, status: STATUS.SUPERVISOR,
    supervisorName: '', decidedMs: null
  };
  append_(TABLES.OT, {
    id: ot.id, empId: ot.empId, name: ot.name, date: ot.date,
    shiftStart: shift ? minToHm(shift.start) : '', shiftEnd: shift ? minToHm(shift.end) : '',
    start: minToHm(startMin), end: untilPunch ? '' : minToHm(endMin), minutes: untilPunch ? '' : endMin - startMin,
    untilPunch: untilPunch, reason: reason, createdAt: now.ms, status: ot.status
  });
  var sups = employees_().filter(function (e) {
    return isOtApprover_(e) && e.bindStatus === BIND.OK && e.userId && e.empId !== emp.empId;
  });
  if (!sups.length) console.warn('沒有已綁定的加班審核人可以通知加班申請：' + ot.id);
  var card = overtimeCard_(ot);
  sups.forEach(function (s) { push_(s.userId, [card]); });
  return { overtime: otSummary_(ot), notified: sups.length };
}

function apiOtCancel_(who, body) {
  var emp = requireEmployee_(who.userId);
  var ot = findOvertime_(body.id);
  if (ot.empId !== emp.empId) throw apiError_('DENIED', '這不是您的申請。');
  var chk = checkCanCancelOvertime(ot);
  if (!chk.ok) throw apiError_('DENIED', chk.reason);
  ot.status = STATUS.CANCELLED;
  update_(TABLES.OT, ot._row, { status: ot.status });
  return { overtime: otSummary_(ot) };
}

/** 加班審核人 = 主管，或「員工」表「加班審核」為「是」的同仁（例如護理長、組長）。 */
function isOtApprover_(e) {
  return e.role === ROLE.SUPERVISOR || e.otApprover === true;
}

function requireOtApprover_(who) {
  var emp = requireEmployee_(who.userId);
  if (!isOtApprover_(emp)) throw apiError_('DENIED', '只有主管或加班審核人可以查看。');
  return emp;
}

function apiOtDecideView_(who, body) {
  var sup = requireOtApprover_(who);
  var ot = findOvertime_(body.id);
  return { overtime: otSummary_(ot), canDecide: checkCanDecideOvertime(ot, sup.empId) };
}

function apiOtDecide_(who, body) {
  var sup = requireOtApprover_(who);
  var ot = findOvertime_(body.id);
  var chk = checkCanDecideOvertime(ot, sup.empId);
  if (!chk.ok) throw apiError_('DENIED', chk.reason);
  var ok = body.approve === true, nowMs = Date.now();
  // 審核意見選填，會一起通知申請人
  var note = String(body.note || '').trim().slice(0, OT_REASON_MAX);
  ot.status = ok ? STATUS.APPROVED : STATUS.REJECTED;
  ot.supervisorEmpId = sup.empId;
  ot.supervisorName = sup.name;
  ot.decidedMs = nowMs;
  ot.decisionNote = note;
  update_(TABLES.OT, ot._row, {
    status: ot.status, supervisorEmpId: sup.empId, supervisorName: sup.name, decidedAt: nowMs,
    decisionNote: note
  });
  var applicant = findEmployee_(ot.empId);
  var what = ot.date.slice(5).replace('-', '/') + ' ' + overtimeTimeText(ot);
  push_(applicant && applicant.userId, [textMsg_((ok
    ? '✅ ' + sup.name + ' 已核准您的加班申請（' + what + '）。'
    : sup.name + ' 這次沒有核准您的加班申請（' + what + '）。') +
    (note ? '\n審核意見：' + note : '') +
    (ok ? '\n加班費仍以打卡紀錄核算。' : '\n如有疑問請直接詢問。'))]);
  return { overtime: otSummary_(ot) };
}

// ── 綁定 ─────────────────────────────────────────────────

function apiBindOptions_(who) {
  var emps = employees_();
  var emp = employeeByUserId_(who.userId, emps);
  return {
    bindStatus: emp ? emp.bindStatus : BIND.NONE,
    bindName: emp ? emp.name : '',
    options: emps.filter(function (e) { return !e.userId; })
                 .map(function (e) { return { empId: e.empId, name: e.name }; })
  };
}

function apiBind_(who, body) {
  var emps = employees_();
  var current = employeeByUserId_(who.userId, emps);
  if (current && current.bindStatus === BIND.OK) {
    throw apiError_('DENIED', '您已經綁定為「' + current.name + '」。如需更改請洽管理者。');
  }
  var key = normName(body.empIdOrName);
  var target = null;
  emps.forEach(function (e) {
    if (target) return;
    var names = [e.name].concat(String(e.aliases || '').split(/[,，、]/)).map(normName).filter(Boolean);
    if (e.empId === key || names.indexOf(key) >= 0) target = e;
  });
  if (!target) throw apiError_('DENIED', '找不到這位員工，請確認員工編號或姓名。');
  if (target.userId && target.userId !== who.userId) {
    throw apiError_('DENIED', '「' + target.name + '」已經被綁定，如有錯誤請洽管理者。');
  }
  // 待確認期間選錯人，可以改選：先清掉原本那一列
  if (current && current._row !== target._row) {
    update_(TABLES.EMP, current._row, { userId: '', lineName: '', bindStatus: BIND.NONE, bindAt: null });
  }
  update_(TABLES.EMP, target._row, {
    userId: who.userId, lineName: who.lineName, bindStatus: BIND.PENDING, bindAt: Date.now()
  });
  return { bindStatus: BIND.PENDING, bindName: target.name };
}
