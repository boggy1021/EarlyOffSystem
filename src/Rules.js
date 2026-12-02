/**
 * 申請規則：資格判斷與狀態流轉。純函式，不碰 Apps Script 服務，可以在 Node 測試。
 *
 * 時間慣例：now = {date: 'yyyy-MM-dd', min: 當天分鐘數, ms: epoch 毫秒}。
 * 班表列 shift = {empId, date, start, end, baseStart, baseEnd}（分鐘），沒排班為 null。
 */

var STATUS = {
  PENDING: '進行中',
  SUPERVISOR: '待主管決定',
  APPROVED: '已核准',
  REJECTED: '已駁回',
  EXPIRED: '已失效',
  CANCELLED: '已取消'
};

var CLOSE_BY = {
  VOTES: '同仁同意',
  SUPERVISOR_OK: '主管核准',
  SUPERVISOR_NO: '主管不准',
  TIMEOUT: '逾時',
  CANCEL: '申請人取消'
};

function isActiveStatus(s) {
  return s === STATUS.PENDING || s === STATUS.SUPERVISOR;
}

function isWorking(shift) {
  return !!shift && shift.start !== null && shift.start !== undefined && shift.start !== '' &&
         shift.end !== null && shift.end !== undefined && shift.end !== '';
}

/** 某個時刻（當天分鐘）是否在上班時間內：上班時間（含）～下班時間（不含），用實際排定時段（▲ 已提早）。 */
function onDutyAt(shift, min) {
  // 班中間請了時段假（ShiftChange.js 的 leaveStart／leaveEnd）：那段時間不算在班
  var onLeave = typeof shift === 'object' && shift !== null && typeof shift.leaveStart === 'number' &&
                shift.leaveStart <= min && min < shift.leaveEnd;
  return isWorking(shift) && shift.start <= min && min < shift.end && !onLeave;
}

/** 比較下班時間用沒有 ▲ 提早的時段（開門班和同班別視為同時下班）。 */
function baseEndOf(s) {
  return (s.baseEnd === null || s.baseEnd === undefined || s.baseEnd === '') ? s.end : s.baseEnd;
}

/** 會不會留守：同意者的表定下班，不早於申請人表定下班前 toleranceMin 分鐘。 */
function staysUntilApplicantEnd(voter, applicant, toleranceMin) {
  return baseEndOf(voter) >= baseEndOf(applicant) - (toleranceMin || 0);
}

/**
 * 這筆申請有效期間內「可以同意」的同仁編號：在 [fromMin, toMin) 期間有上班、會留守到申請人
 * 表定下班（容許 toleranceMin）、不是本人、今天沒有已核准的提前下班、已完成綁定。
 * 同職稱的限制由呼叫端放在 boundEmpIds（只傳同職稱的已綁定同仁）。
 * 用來判斷申請送出時人數夠不夠。
 * ctx: {me: shift, fromMin, toMin, toleranceMin, todayShifts: [shift], approvedEmpIds: [id], boundEmpIds: [id]}
 */
function eligibleColleagues(ctx) {
  return ctx.todayShifts.filter(function (s) {
    return s.empId !== ctx.me.empId &&
           isWorking(s) && s.start < ctx.toMin && s.end > ctx.fromMin &&
           staysUntilApplicantEnd(s, ctx.me, ctx.toleranceMin) &&
           ctx.approvedEmpIds.indexOf(s.empId) < 0 &&
           ctx.boundEmpIds.indexOf(s.empId) >= 0;
  }).map(function (s) { return s.empId; });
}

/**
 * 能不能送出申請。
 * ctx: {now, me: shift|null, myRequestsToday: [request], eligibleCount, threshold}
 * 回傳 {ok: true} 或 {ok: false, reason}
 */
function checkCanApply(ctx) {
  var me = ctx.me;
  if (!isWorking(me)) return { ok: false, reason: '您今天沒有排班，無法申請。' };
  if (ctx.now.min < me.start) {
    return { ok: false, reason: '還沒到您的上班時間（' + minToHm(me.start) + '），無法申請。' };
  }
  if (ctx.now.min >= me.end) {
    return { ok: false, reason: '已過您的表定下班時間（' + minToHm(me.end) + '），不需要申請。' };
  }
  var mine = ctx.myRequestsToday || [];
  for (var i = 0; i < mine.length; i++) {
    if (isActiveStatus(mine[i].status)) return { ok: false, reason: '您已經有一筆進行中的申請。' };
    if (mine[i].status === STATUS.APPROVED) return { ok: false, reason: '您今天的申請已經核准了。' };
  }
  if (ctx.eligibleCount < ctx.threshold) {
    return {
      ok: false,
      reason: '接下來 ' + ctx.windowMin + ' 分鐘內在班、會留到您表定下班的同職稱同仁' +
              (ctx.supervisorCount ? '（加上主管 ' + ctx.supervisorCount + ' 位）' : '') +
              '只有 ' + ctx.eligibleCount + ' 位，未達 ' + ctx.threshold + ' 人門檻，請直接詢問主管。'
    };
  }
  return { ok: true };
}

/** 申請的失效時間：申請時間 + 逾時分鐘，但不晚於表定下班時間。 */
function computeExpiry(createdMs, timeoutMin, shiftEndMs) {
  return Math.min(createdMs + timeoutMin * 60000, shiftEndMs);
}

/**
 * 某人點「同意」或「通知主管」時，是否有資格：按下的那一刻正在上班（不限同一班別），
 * 而且表定下班不早於申請人表定下班前 toleranceMin 分鐘（會留守的人才算）。
 * 另外必須和申請人同職稱（護理師只能同意護理師、行政人員只能同意行政人員）。
 * 例外：supervisorVotes（行政人員的申請，主管按同意算一票）時，主管不看班表、不看留守。
 * ctx: {request, voter: 申請日當天的班表|null, voterEmpId, voterApprovedToday: bool, now, toleranceMin,
 *       voterRole, applicantRole, supervisorVotes: bool}
 * 回傳 {ok: true} 或 {ok: false, reason}
 */
function checkColleague(ctx) {
  var r = ctx.request, v = ctx.voter, now = ctx.now;
  if (ctx.voterEmpId === r.empId) return { ok: false, reason: '您是申請人本人，無法操作。' };
  if (ctx.supervisorVotes) {
    if (now.date !== r.date) return { ok: false, reason: '這是其他日期的申請，無法操作。' };
    return { ok: true };
  }
  if (ctx.voterRole !== ctx.applicantRole) {
    return { ok: false, reason: '這筆申請只有' + (ctx.applicantRole || '同職稱') + '可以操作（您的職稱是「' +
             (ctx.voterRole || '未設定') + '」）。' };
  }
  if (!isWorking(v)) return { ok: false, reason: '您今天休假或沒有排班，無法操作。' };
  if (now.date !== r.date) return { ok: false, reason: '這是其他日期的申請，無法操作。' };
  if (now.min < v.start) {
    return { ok: false, reason: '您還沒到上班時間（' + minToHm(v.start) + '），無法操作。' };
  }
  if (now.min >= v.end) {
    return { ok: false, reason: '您已過下班時間（' + minToHm(v.end) + '），無法操作。' };
  }
  if (!staysUntilApplicantEnd(v, r, ctx.toleranceMin)) {
    return { ok: false, reason: '您的表定下班時間（' + minToHm(baseEndOf(v)) + '）早於申請人（' +
             minToHm(baseEndOf(r)) + '），只有會留守的同仁可以操作。' };
  }
  if (ctx.voterApprovedToday) return { ok: false, reason: '您今天已核准提前下班，無法操作。' };
  return { ok: true };
}

/**
 * 記一票同意。
 * ctx: {request, eligibility: checkColleague 結果, existingVotes: [vote], voterEmpId, threshold}
 * vote = {voterEmpId, counted: bool}
 * 回傳 {counted, reason, countedTotal, approve: bool}
 */
function evaluateVote(ctx) {
  var r = ctx.request;
  var countedBefore = ctx.existingVotes.filter(function (v) { return v.counted; });
  var res = { counted: false, reason: '', countedTotal: countedBefore.length, approve: false };
  if (!isActiveStatus(r.status)) {
    res.reason = '這筆申請已經' + r.status + '。';
    return res;
  }
  if (!ctx.eligibility.ok) {
    res.reason = ctx.eligibility.reason;
    return res;
  }
  var dup = countedBefore.some(function (v) { return v.voterEmpId === ctx.voterEmpId; });
  if (dup) {
    res.reason = '您已經同意過了。';
    return res;
  }
  res.counted = true;
  res.countedTotal = countedBefore.length + 1;
  // 待主管決定時，同意照樣記錄，但不會觸發核准
  res.approve = r.status === STATUS.PENDING && res.countedTotal >= ctx.threshold;
  return res;
}

/**
 * 能不能「通知主管」。進行中、待主管決定（追加通報）可以；
 * 已核准且還沒到表定下班、且不是主管決定的結果，也可以。
 * 回傳 {ok, reason, freeze: bool（是否要改成待主管決定並推播主管）}
 */
function checkCanReport(request, eligibility, now) {
  if (!eligibility.ok) return { ok: false, reason: eligibility.reason, freeze: false };
  var s = request.status;
  if (s === STATUS.PENDING) return { ok: true, freeze: true };
  if (s === STATUS.SUPERVISOR) return { ok: true, freeze: false };
  if (s === STATUS.APPROVED) {
    if (request.closeBy === CLOSE_BY.SUPERVISOR_OK) {
      return { ok: false, reason: '這筆申請已經由主管核准。', freeze: false };
    }
    if (now.date !== request.date || now.min >= request.end) {
      return { ok: false, reason: '已過申請人的表定下班時間。', freeze: false };
    }
    return { ok: true, freeze: true };
  }
  return { ok: false, reason: '這筆申請已經' + s + '。', freeze: false };
}

/** 進行中且已過失效時間 → 應改成已失效。 */
function shouldExpire(request, nowMs) {
  return request.status === STATUS.PENDING && nowMs >= request.expiresMs;
}

/** 主管能不能做決定。 */
function checkCanDecide(request) {
  if (request.status !== STATUS.SUPERVISOR) {
    return { ok: false, reason: '這筆申請目前是「' + request.status + '」，不需要決定。' };
  }
  return { ok: true };
}

/** 申請人能不能取消。 */
function checkCanCancel(request) {
  if (!isActiveStatus(request.status)) {
    return { ok: false, reason: '這筆申請已經' + request.status + '，無法取消。' };
  }
  return { ok: true };
}
