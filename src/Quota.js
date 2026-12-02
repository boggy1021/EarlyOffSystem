/**
 * LINE 每月推播額度監看（2026-12-02，備援計畫第 1 層）。
 * - 每 5 分鐘的 cronExpire 每小時最多查一次 LINE（查額度本身不佔訊息量），結果寫在設定「本月訊息用量」。
 * - 用到 80%、用完時寄 Email（用 Google 的額度，不佔 LINE）給設定「額度提醒Email」（留白 = 系統擁有者），
 *   每個月每個等級只寄一次。
 * - 推播被 LINE 以額度用完拒絕（429）時，下一次排程馬上重查。
 * 額度用完時系統照常運作：主管、加班審核人在「我的班表與申請」的「待我審核」看得到要決定的申請（第 2 層）。
 */

var QUOTA_CHECKED_KEY = 'QUOTA_CHECKED_AT';
var QUOTA_ALERTED_KEY = 'QUOTA_ALERTED';
var QUOTA_WARN_RATIO = 0.8;

function lineGet_(path) {
  var res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/' + path, {
    method: 'get',
    headers: { Authorization: 'Bearer ' + prop_('CHANNEL_ACCESS_TOKEN') },
    muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) {
    throw new Error('LINE ' + path + ' ' + res.getResponseCode() + '：' + res.getContentText());
  }
  return JSON.parse(res.getContentText());
}

/** { limit: 200 或 null（沒有上限）, used: 本月已用則數 } */
function lineQuota_() {
  var q = lineGet_('quota'), c = lineGet_('quota/consumption');
  return { limit: q.type === 'limited' ? Number(q.value) : null, used: Number(c.totalUsage) || 0 };
}

function quotaText_(u) {
  if (u.limit === null) return '本月已用 ' + u.used + ' 則（沒有上限）';
  return u.used + '／' + u.limit + '（剩 ' + Math.max(0, u.limit - u.used) + ' 則）';
}

/** 推播收到 429（額度用完）時呼叫：讓下一次排程馬上重查、寄提醒。 */
function noteQuotaRejected_() {
  try { PropertiesService.getScriptProperties().deleteProperty(QUOTA_CHECKED_KEY); } catch (e) { /* 忽略 */ }
}

/** 查詢額度並寫入設定表、需要時寄 Email。force = true 不管一小時的間隔。回傳 {limit, used} 或 null。 */
function checkQuota_(force) {
  var props = PropertiesService.getScriptProperties();
  var nowMs = Date.now();
  if (!force && nowMs - Number(props.getProperty(QUOTA_CHECKED_KEY) || 0) < 3600000) return null;
  props.setProperty(QUOTA_CHECKED_KEY, String(nowMs));
  var u;
  try {
    u = lineQuota_();
  } catch (e) {
    console.warn('查詢 LINE 訊息額度失敗：' + e.message);
    return null;
  }
  setSetting_('本月訊息用量', quotaText_(u) + '　' + fmt_(new Date(nowMs), 'MM/dd HH:mm') + ' 查詢');
  var level = quotaLevel_(u);
  var month = fmt_(new Date(nowMs), 'yyyy-MM');
  var alerted = props.getProperty(QUOTA_ALERTED_KEY) || '';
  var done = alerted === month + ':' + level || (level === 'warn' && alerted === month + ':full');
  if (level && !done && sendQuotaMail_(u, level)) props.setProperty(QUOTA_ALERTED_KEY, month + ':' + level);
  return u;
}

/** ''、'warn'（≥ 80%）、'full'（用完）。 */
function quotaLevel_(u) {
  if (!u || !u.limit) return '';
  return u.used >= u.limit ? 'full' : u.used >= u.limit * QUOTA_WARN_RATIO ? 'warn' : '';
}

function sendQuotaMail_(u, level) {
  try {
    var to = settings_().quotaEmail || Session.getEffectiveUser().getEmail();
    if (!to) return false;
    var subject = level === 'full'
      ? '【提前下班系統】本月 LINE 免費訊息已用完'
      : '【提前下班系統】本月 LINE 免費訊息已用 ' + Math.round(u.used / u.limit * 100) + '%';
    var body = [
      '本月 LINE 訊息用量：' + quotaText_(u),
      '',
      level === 'full'
        ? '額度用完後，到月底系統不會再推播通知（下個月 1 日自動恢復）。系統其他功能照常：'
        : '額度用完後，到月底系統就不會再推播通知（下個月 1 日自動恢復）。屆時系統其他功能照常：',
      '・主管、加班審核人：打開「我的班表與申請」，最上方「待我審核」列出所有等您決定的申請。',
      '・申請人：在「我的班表與申請」查看自己的申請結果。',
      '・提前下班的同仁同意仍在 LINE 群組進行，不受影響。',
      '',
      '建議先在群組提醒主管每天看一下「待我審核」。如果每個月都不夠用，可以考慮 LINE 官方帳號的付費方案。',
      '（用量也寫在試算表「設定」表的「本月訊息用量」。）'
    ].join('\n');
    MailApp.sendEmail(to, subject, body);
    return true;
  } catch (e) {
    console.warn('寄送額度提醒失敗：' + e.message);
    return false;
  }
}

/** 選單：立即查詢本月用量（第一次執行時會要求授權寄 Email）。 */
function menuCheckQuota() {
  var u = checkQuota_(true);
  clearReadCache_();
  SpreadsheetApp.getUi().alert('LINE 訊息用量',
    u ? '本月：' + quotaText_(u) + '\n\n用到 80% 和用完時會寄 Email 提醒（每月各一次）。'
      : '查詢失敗，請確認 LINE 金鑰是否正確（詳情在 Apps Script 執行紀錄）。',
    SpreadsheetApp.getUi().ButtonSet.OK);
}
