/* 提前下班申請 LIFF 前端。依網址參數 page 切換畫面：
 * apply（我想提前下班）、mine（我的班表與申請）、agree（同意）、report（通知主管）、
 * decide（主管決定）、bind（綁定）、overtime（申請加班）、otDecide（主管決定加班）、
 * swap（換班）、change（改班）、leave（請假）、scDecide（主管決定班表異動）、schedule（當月班表）。
 * mine 現在是「我的班表與申請」：最上方是本週班表，點了進 schedule。
 */
(function () {
  'use strict';

  var C = window.APP_CONFIG || {};
  var app = document.getElementById('app');

  // ── 小工具 ───────────────────────────────────────────

  function h(tag, attrs) {
    var el = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === 'class') el.className = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }

  function append(el, child) {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) return child.forEach(function (c) { append(el, c); });
    el.appendChild(child.nodeType ? child : document.createTextNode(String(child)));
  }

  function render() {
    app.innerHTML = '';
    for (var i = 0; i < arguments.length; i++) append(app, arguments[i]);
    window.scrollTo(0, 0);
  }

  function msg(kind, text) { return h('div', { class: 'msg ' + kind }, text); }
  function row(k, v) { return h('div', { class: 'row' }, h('span', { class: 'k' }, k), h('span', null, v)); }
  function badge(status) { return h('span', { class: 'badge ' + status }, status); }

  function loading(text) { render(h('p', { class: 'muted center' }, text || '載入中…')); }

  function liffLink(page, id) {
    return 'https://liff.line.me/' + C.LIFF_ID + '?page=' + page + (id ? '&id=' + encodeURIComponent(id) : '');
  }

  function closeButton() {
    if (!liff.isInClient()) return null;
    return h('button', { class: 'secondary', onclick: function () { liff.closeWindow(); } }, '關閉');
  }

  function progress(req) {
    var pct = Math.min(100, Math.round(req.countedVotes / req.threshold * 100));
    return [
      h('div', { class: 'progress' }, h('div', { style: 'width:' + pct + '%' })),
      h('div', { class: 'muted' }, '已同意 ' + req.countedVotes + '／' + req.threshold)
    ];
  }

  function requestCard(req, extra) {
    return h('div', { class: 'card' },
      h('h2', null, req.name, ' ', badge(req.status)),
      row('班別', req.start + '–' + req.end),
      row('申請時間', req.createdAt),
      req.status === '進行中' ? row('有效到', req.expiresAt) : null,
      req.approvedAt && req.status === '已核准' ? row('核准時間', req.approvedAt) : null,
      req.status === '待主管決定' ? h('p', { class: 'muted' }, '已有同仁通知主管，等待主管決定。') : null,
      progress(req),
      extra || null);
  }

  var WEEKDAYS = '日一二三四五六';

  function dateLabel(date, today) {
    var p = date.split('-').map(Number);
    var wd = WEEKDAYS[new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay()];
    return p[1] + '/' + p[2] + '（' + wd + '）' + (date === today ? ' 今天' : '');
  }

  function overtimeCard(o, extra) {
    return h('div', { class: 'card' },
      h('h2', null, dateLabel(o.date), ' ', badge(o.status)),
      row('班別', o.shift || '沒有排班'),
      row('加班', o.untilPunch ? o.start + '–打卡下班（以實際打卡為準）' : o.start + '–' + o.end + '（' + o.minutes + ' 分）'),
      row('原因', o.reason),
      row('申請時間', o.createdAt),
      o.decidedAt ? row(o.decidedBy + ' 決定', o.decidedAt) : null,
      o.decisionNote ? row('審核意見', o.decisionNote) : null,
      extra || null);
  }

  // ── API ──────────────────────────────────────────────

  var API_TIMEOUT_MS = 45000;   // Apps Script 冷啟動有時要 10 秒以上，留足時間

  function api(action, extra) {
    var body = Object.assign({ action: action, idToken: liff.getIDToken() }, extra || {});
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, API_TIMEOUT_MS) : null;
    return fetch(C.API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },   // 避免 CORS 預檢
      body: JSON.stringify(body),
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (timer) clearTimeout(timer);
      return j;
    }, function () {
      // 逾時、斷線或伺服器回了看不懂的內容：請求可能已經送到伺服器，也可能沒有
      if (timer) clearTimeout(timer);
      var e = new Error('連線太慢或中斷了。申請可能已經送出，請先到「我的班表與申請」確認。');
      e.code = 'NETWORK';
      throw e;
    }).then(function (j) {
      if (j.ok) return j.data;
      if (j.code === 'TOKEN' && !retriedLogin()) {
        liff.logout();
        liff.login({ redirectUri: location.href });
        return new Promise(function () {});   // 等待跳轉
      }
      var e = new Error(j.error || '發生錯誤');
      e.code = j.code;
      throw e;
    });
  }

  /** 送出時蓋一層「送出中」畫面，避免以為當掉而關掉視窗。回傳關閉函式。 */
  function busy(text) {
    var el = h('div', { class: 'busy', role: 'status', 'aria-live': 'polite' },
      h('div', { class: 'busy-box' },
        h('div', { class: 'spinner', 'aria-hidden': 'true' }),
        h('b', null, text || '送出中…'),
        h('span', null, '大約需要幾秒鐘，請不要關閉視窗')));
    document.body.appendChild(el);
    return function () { if (el.parentNode) el.parentNode.removeChild(el); };
  }

  // 表單草稿：每次輸入就存在這支手機上，視窗被關掉再打開可以還原
  function loadDraft(key) {
    try {
      var d = JSON.parse(localStorage.getItem(key) || 'null');
      return d && Date.now() - d.savedAt < 24 * 3600 * 1000 ? d : null;
    } catch (e) { return null; }
  }
  function saveDraft(key, value) {
    try { localStorage.setItem(key, JSON.stringify(Object.assign({ savedAt: Date.now() }, value))); } catch (e) { /* 忽略 */ }
  }
  function clearDraft(key) {
    try { localStorage.removeItem(key); } catch (e) { /* 忽略 */ }
  }

  function retriedLogin() {
    try {
      if (sessionStorage.getItem('relogin')) return true;
      sessionStorage.setItem('relogin', '1');
    } catch (e) { /* 無痕模式等情況 */ }
    return false;
  }

  function showError(e) {
    if (e.code === 'NOT_BOUND') {
      return render(msg('warn', e.message),
        h('button', { onclick: function () { location.href = liffLink('bind'); } }, '前往綁定'));
    }
    if (e.code === 'BIND_PENDING') {
      return render(msg('warn', e.message), h('p', { class: 'muted' }, '管理者確認後就可以使用。'), closeButton());
    }
    render(msg('err', e.message || String(e)), closeButton());
  }

  // ── 分享卡片 ─────────────────────────────────────────

  function share(flex, groupName, after) {
    if (!liff.isApiAvailable('shareTargetPicker')) {
      return Promise.resolve(after(false, '請在手機的 LINE App 裡開啟，才能分享到群組。'));
    }
    // isMultiple: false 只能選一位好友、不會列出群組，所以必須是 true
    return liff.shareTargetPicker([flex], { isMultiple: true }).then(function (res) {
      after(!!res, res ? '' : '您沒有選擇聊天室，申請卡片還沒送出。');
    }).catch(function (e) {
      after(false, '分享失敗：' + (e.message || e));
    });
  }

  function shareResult(req, flex, groupName) {
    return function (ok, err) {
      render(
        ok ? msg('ok', '已送出到群組，等待同仁同意。') : msg('warn', err),
        requestCard(req),
        ok ? h('p', { class: 'muted' }, '核准時會收到官方帳號的通知；也可以在「我的班表與申請」查看進度。') : null,
        !ok ? h('button', { onclick: function () { share(flex, groupName, shareResult(req, flex, groupName)); } },
          '分享到「' + groupName + '」群組') : null,
        closeButton());
    };
  }

  // ── 頁面 ─────────────────────────────────────────────

  var pages = {};

  // 待我審核（主管、加班審核人；2026-12-02 備援：LINE 推播額度用完時，從這裡就看得到要決定的申請）
  function pendingCard(d) {
    if (!d.pending) return null;
    var list = d.pending;
    return h('div', { class: 'card pending' },
      h('h2', null, '待我審核', list.length ? h('span', { class: 'count' }, list.length) : null),
      list.length ? list.map(function (x) {
        return h('a', { class: 'pending-item', href: liffLink(x.page, x.id) },
          h('div', null, h('span', { class: 'kind' }, x.kind), ' ', h('b', null, x.name)),
          h('div', null, x.what),
          h('div', { class: 'muted' }, '申請時間 ' + x.at));
      }) : h('p', { class: 'muted' }, '目前沒有等您決定的申請。'),
      d.quotaText ? h('p', { class: 'muted small' }, 'LINE 通知本月用量：' + d.quotaText) : null);
  }

  function backToPending() {
    return h('button', { class: 'secondary', onclick: function () { location.href = liffLink('mine'); } }, '回到待我審核');
  }

  pages.apply = function () {
    return api('me').then(function (d) {
      if (d.bindStatus !== '已確認') return showBind(d);
      var active = d.requests.filter(function (r) { return r.status === '進行中' || r.status === '待主管決定'; });
      var parts = [h('h1', null, '我想提前下班')];
      parts.push(h('div', { class: 'card' },
        row('姓名', d.employee.name),
        row('今天班別', d.shift ? d.shift.start + '–' + d.shift.end : '沒有排班')));
      if (!d.canApply.ok) {
        parts.push(msg('warn', d.canApply.reason));
        if (active.length) parts.push(requestCard(active[0]),
          h('button', { class: 'secondary', onclick: function () { location.href = liffLink('mine'); } }, '查看我的班表與申請'));
        parts.push(closeButton());
        return render(parts);
      }
      parts.push(h('div', { class: 'card' },
        h('p', null, '送出後請在「群組」分頁勾選「', h('b', null, d.groupName), '」，再按傳送。'),
        h('p', { class: 'muted' }, '接下來在班、可以同意的同仁 ' + d.eligibleCount + ' 位，需要 ' + d.threshold +
          ' 位同意；' + d.timeoutMin + ' 分鐘內未達門檻會自動失效。')));
      var btn = h('button', {
        onclick: function () {
          btn.disabled = true;
          loading('送出中…');
          api('apply').then(function (r) {
            var after = shareResult(r.request, r.flex, r.groupName);
            return share(r.flex, r.groupName, after);
          }).catch(showError);
        }
      }, '送出申請');
      parts.push(btn);
      render(parts);
    });
  };

  pages.mine = function () {
    return api('me').then(function (d) {
      if (d.bindStatus !== '已確認') return showBind(d);
      var parts = [h('h1', null, '我的班表與申請'), pendingCard(d), weekCard(d), bankCard(d),
                   h('h2', null, '提前下班（今天）')];
      if (!d.requests.length) parts.push(h('p', { class: 'muted' }, '今天還沒有申請。'));
      d.requests.forEach(function (r) {
        var active = r.status === '進行中' || r.status === '待主管決定';
        parts.push(requestCard(r, active ? [
          h('button', {
            class: 'secondary',
            onclick: function () {
              loading();
              api('shareCard', { id: r.id }).then(function (s) {
                return share(s.flex, s.groupName, function (ok, err) {
                  pages.mine().then(function () {
                    app.insertBefore(ok ? msg('ok', '已重新分享。') : msg('warn', err), app.firstChild);
                  });
                });
              }).catch(showError);
            }
          }, '重新分享到群組'),
          h('button', {
            class: 'danger',
            onclick: function () {
              if (!confirm('確定要取消這筆申請？')) return;
              loading();
              api('cancel', { id: r.id }).then(function () { return pages.mine(); }).catch(showError);
            }
          }, '取消申請')
        ] : null));
      });
      parts.push(h('h2', null, '加班'));
      if (!d.overtimes.length) parts.push(h('p', { class: 'muted' }, '最近沒有加班申請。'));
      d.overtimes.forEach(function (o) {
        parts.push(overtimeCard(o, o.status === '待主管決定' ? h('button', {
          class: 'danger',
          onclick: function () {
            if (!confirm('確定要取消這筆加班申請？')) return;
            loading();
            api('otCancel', { id: o.id }).then(function () { return pages.mine(); }).catch(showError);
          }
        }, '取消加班申請') : null));
      });
      parts.push(h('h2', null, '換班・改班・請假'));
      if (!d.changes || !d.changes.length) parts.push(h('p', { class: 'muted' }, '最近沒有換班、改班或請假申請。'));
      (d.changes || []).forEach(function (c) {
        var extra = [];
        var live = c.status === '待主管決定' || c.status === '已核准';
        if (!c.asPartner && c.type === '請假' && live) extra.push(uploadPhotoButton(c));
        if (!c.asPartner && c.status === '待主管決定') {
          extra.push(h('button', {
            class: 'danger',
            onclick: function () {
              if (!confirm('確定要取消這筆' + c.type + '申請？')) return;
              loading();
              api('scCancel', { id: c.id }).then(function () { return pages.mine(); }).catch(showError);
            }
          }, '取消' + c.type + '申請'));
        }
        parts.push(changeCard(c, extra));
      });
      parts.push(closeButton());
      render(parts);
    });
  };

  pages.overtime = function () {
    return api('otForm').then(function (d) {
      if (d.bindStatus !== '已確認') return showBind(d);
      var byDate = {};
      d.days.forEach(function (x) { byDate[x.date] = x; });
      var dateSel = h('select', null, d.days.map(function (x) {
        return h('option', { value: x.date }, dateLabel(x.date, d.today));
      }));
      var shiftInfo = h('p', { class: 'muted' });
      var start = h('input', { type: 'time' });
      var end = h('input', { type: 'time' });
      var reason = h('textarea', { maxlength: '200', placeholder: '例如：病人延遲下機、交班事項多' });
      // 結束時間兩種：到打卡下班（預設，加班費以實際打卡下班計算）、自己填時間
      var untilPunch = true;
      var segP = h('button', { type: 'button', class: 'seg on' }, '到打卡下班');
      var segT = h('button', { type: 'button', class: 'seg' }, '自己填時間');
      var endBox = h('div', null, h('label', null, '加班結束'), end);
      var modeHint = h('p', { class: 'muted' });
      var setMode = function (p) {
        untilPunch = p;
        segP.className = 'seg' + (p ? ' on' : '');
        segT.className = 'seg' + (p ? '' : ' on');
        endBox.style.display = p ? 'none' : '';
        modeHint.textContent = p
          ? '加班到幾點不用填，主管核准後以您實際打卡下班的時間計算（按分鐘）。'
          : '填實際加班的時段，可以填到分鐘；午休加班請用這個。';
      };
      segP.addEventListener('click', function () { setMode(true); });
      segT.addEventListener('click', function () { setMode(false); });
      var pick = function () {
        var x = byDate[dateSel.value];
        shiftInfo.textContent = x.shift
          ? '當天班別 ' + x.shift.start + '–' + x.shift.end +
            (x.shift.breakStart ? '（午休 ' + x.shift.breakStart + '–' + x.shift.breakEnd + ' 有工作可申請加班）' : '') +
            '；加班時段不能和上班時間重疊。'
          : '當天沒有排班（休假加班）。';
        start.value = x.defaults.start;
        end.value = x.defaults.end;
        setMode(x.defaults.untilPunch !== false);
      };
      dateSel.addEventListener('change', pick);
      pick();

      // 還原上次沒送出的內容（視窗被關掉、送出失敗）
      var DRAFT = 'otDraft';
      var draft = loadDraft(DRAFT);
      var restored = null;
      if (draft && byDate[draft.date]) {
        dateSel.value = draft.date;
        pick();
        start.value = draft.start || start.value;
        end.value = draft.end || end.value;
        if (typeof draft.untilPunch === 'boolean') setMode(draft.untilPunch);
        reason.value = draft.reason || '';
        restored = msg('warn', '已還原上次還沒送出的內容，確認後再按送出。');
      }
      var keep = function () {
        saveDraft(DRAFT, { date: dateSel.value, start: start.value, end: end.value, untilPunch: untilPunch, reason: reason.value });
      };
      [dateSel, start, end, reason].forEach(function (el) {
        el.addEventListener('input', keep);
        el.addEventListener('change', keep);
      });
      [segP, segT].forEach(function (el) { el.addEventListener('click', keep); });

      var btn = h('button', {
        onclick: function () {
          if (!start.value) return alert('請填寫加班開始時間。');
          if (!untilPunch && !end.value) return alert('請填寫加班結束時間，或選「到打卡下班」。');
          if (!reason.value.trim()) return alert('請填寫加班原因。');
          keep();
          btn.disabled = true;
          var done = busy('加班申請送出中…');
          api('otApply', { date: dateSel.value, start: start.value, end: untilPunch ? '' : end.value,
                           untilPunch: untilPunch, reason: reason.value })
            .then(function (r) {
              done();
              clearDraft(DRAFT);
              render(msg('ok', r.duplicate ? '這筆申請剛剛已經送出過了，不會重複送出，請等待審核。'
                             : r.notified ? '已送出，等待審核；核准結果會由官方帳號通知您。'
                             : '已送出，但目前沒有可通知的審核人，請直接告知主管。'),
                overtimeCard(r.overtime),
                h('button', { class: 'secondary', onclick: function () { location.href = liffLink('mine'); } }, '查看我的班表與申請'),
                closeButton());
            }).catch(function (e) {
              done();
              if (e.code === 'DENIED' || e.code === 'NETWORK' || e.code === 'BUSY' || e.code === 'SERVER') {
                // 表單內容保留；再按一次送出也不會重複（伺服器會認出 10 分鐘內同一筆）
                btn.disabled = false;
                return alert(e.message + (e.code === 'DENIED' ? '' : '\n\n內容已保留，可以直接再按一次送出，不會重複申請。'));
              }
              showError(e);
            });
        }
      }, '送出加班申請');
      render(
        h('h1', null, '申請加班'),
        restored,
        h('div', { class: 'card' },
          row('姓名', d.employee.name),
          h('label', null, '日期'), dateSel, shiftInfo,
          h('label', null, '加班開始'), start,
          h('label', null, '加班到幾點'), h('div', { class: 'segs' }, segP, segT), modeHint,
          endBox,
          h('label', null, '原因'), reason,
          h('p', { class: 'muted' }, '可事前申請今天的加班，也可補登 ' + d.backDays + ' 天內的加班；送出後由主管或加班審核人（護理長、組長）核准。')),
        btn, closeButton());
    });
  };

  pages.otDecide = function (id) {
    return api('otDecideView', { id: id }).then(function (d) {
      var o = d.overtime;
      var parts = [h('h1', null, '加班申請・審核'), h('p', null, h('b', null, o.name)), overtimeCard(o)];
      if (!d.canDecide.ok) {
        parts.push(msg('warn', d.canDecide.reason));
      } else {
        var note = h('textarea', { maxlength: '200', placeholder: '例如：請記得打卡、下次請事先告知（可不填）' });
        var go = function (approve) {
          return function () {
            if (!confirm(approve ? '確定核准這筆加班？' : '確定不核准這筆加班？')) return;
            loading('處理中…');
            api('otDecide', { id: id, approve: approve, note: note.value }).then(function (x) {
              render(msg('ok', '已' + (approve ? '核准' : '不核准') + '，系統已通知申請人。'),
                overtimeCard(x.overtime), backToPending(), closeButton());
            }).catch(showError);
          };
        };
        parts.push(h('div', { class: 'card' },
                     h('label', null, '審核意見（選填）'), note,
                     h('p', { class: 'muted' }, '填寫的內容會一起通知申請人。')),
                   h('button', { onclick: go(true) }, '准'),
                   h('button', { class: 'danger', onclick: go(false) }, '不准'));
      }
      parts.push(closeButton());
      render(parts);
    });
  };

  pages.agree = function (id) {
    loading('記錄中…');
    return api('agree', { id: id }).then(function (d) {
      var r = d.request;
      render(
        d.counted ? msg('ok', '已記錄您的同意。') : msg('warn', d.reason),
        r.status === '已核准' && d.counted && r.closeBy === '同仁同意'
          ? msg('ok', '已達門檻，申請核准。') : null,
        requestCard(r),
        closeButton());
    });
  };

  pages.report = function (id) {
    return api('view', { id: id }).then(function (d) {
      var r = d.request;
      if (!d.canReport.ok) return render(msg('warn', d.canReport.reason), requestCard(r), closeButton());
      var reason = h('textarea', { maxlength: '200', placeholder: '例如：病房還很忙（可不填）' });
      var btn = h('button', {
        class: 'danger',
        onclick: function () {
          btn.disabled = true;
          loading('通知中…');
          api('report', { id: id, reason: reason.value }).then(function (x) {
            render(msg('ok', '已通知主管，這筆申請改由主管決定。'), requestCard(x.request), closeButton());
          }).catch(showError);
        }
      }, '確認通知主管');
      render(
        h('h1', null, '通知主管'),
        requestCard(r),
        h('div', { class: 'card' },
          h('p', null, '通知後，這筆申請會暫停，改由主管決定' +
            (r.status === '已核准' ? '（已核准的申請也會改回待主管決定）' : '') + '。'),
          h('p', { class: 'muted' }, '申請人看不到是誰通知的；主管看得到。'),
          h('label', null, '原因（選填）'), reason),
        btn, closeButton());
    });
  };

  pages.decide = function (id) {
    return api('decideView', { id: id }).then(function (d) {
      var r = d.request;
      var parts = [h('h1', null, '主管決定'), requestCard(r)];
      parts.push(h('div', { class: 'card' },
        h('h2', null, '通報'),
        d.reports.length ? d.reports.map(function (x) {
          return h('p', null, h('b', null, x.name), ' ', h('span', { class: 'muted' }, x.at),
            x.reason ? h('div', null, x.reason) : null);
        }) : h('p', { class: 'muted' }, '無'),
        h('h2', null, '已同意'),
        h('p', null, d.voters.length ? d.voters.join('、') : '無')));
      if (d.decided) {
        parts.push(msg('ok', (d.decided.by || '主管') + ' 已於 ' + d.decided.at + ' 決定：' + d.decided.decision));
      } else if (!d.canDecide.ok) {
        parts.push(msg('warn', d.canDecide.reason));
      } else {
        var go = function (approve) {
          return function () {
            if (!confirm(approve ? '確定核准？' : '確定不核准？')) return;
            loading('處理中…');
            api('decide', { id: id, approve: approve }).then(function (x) {
              render(msg('ok', '已' + (approve ? '核准' : '不核准') + '，系統已通知申請人。'),
                requestCard(x.request), backToPending(), closeButton());
            }).catch(showError);
          };
        };
        parts.push(h('button', { onclick: go(true) }, '准'),
                   h('button', { class: 'danger', onclick: go(false) }, '不准'));
      }
      parts.push(closeButton());
      render(parts);
    });
  };

  // ── 班表異動（換班、改班、請假）──────────────────────────

  // ── 班表頁 ─────────────────────────────────────────

  // 代號顯示：「▲ 7-5」→「▲7-5」；整天請假顯示「假」
  function codeText(c) {
    if (c.leave && c.code === 'off') return '假';
    return String(c.code || '').replace('▲ ', '▲');
  }

  // 班表格子：「消RO 11-6」這類兩段的代號分兩行，欄寬才不會被撐開
  function cellText(c) {
    return codeText(c).replace(/ +/g, '\n');
  }

  function cellClass(c) {
    return [c.kind ? 'edited' : '', c.leave ? 'leave' : '', c.code === 'off' && !c.leave ? 'off' : '']
      .filter(Boolean).join(' ');
  }

  /**
   * 我的特休與庫存時數（2026-12-10）。資料是辦公室的加班費程式匯出的，一天更新一次，
   * 所以卡片上寫「更新時間」。伺服器只會送本人的數字（看不到別人的）。
   */
  function bankCard(d) {
    var b = d.bank;
    if (!b) return null;
    var num = function (v, unit) {
      return v === null || v === undefined ? h('span', { class: 'muted' }, '—')
        : h('span', null, h('b', { class: 'bank-n' }, String(v)), ' ' + unit);
    };
    var expiry = b.annualExpiry ? b.annualExpiry.replace(/-/g, '/') : '';
    return h('div', { class: 'card bank' },
      h('h2', null, '我的特休與庫存時數'),
      h('div', { class: 'row' }, h('span', { class: 'k' }, '特休還可以休'), num(b.annualLeft, '天')),
      expiry ? h('p', { class: 'muted small' }, expiry + ' 到期（到期沒休完要和人事確認）') : null,
      h('div', { class: 'row' }, h('span', { class: 'k' }, '庫存時數'), num(b.hoursLeft, '小時')),
      h('p', { class: 'muted small' },
        (b.updatedAt ? '資料更新時間 ' + b.updatedAt + '　' : '') + '有疑問請找人事組或會計核對。'));
  }

  /** 「我的班表與申請」最上方：本週班表（今天起 7 天），點了看當月班表。 */
  function weekCard(d) {
    var week = d.week || [];
    if (!week.length) return null;
    var go = function () { location.href = liffLink('schedule'); };
    var lines = week.map(function (c) {
      var what = !c.known ? h('span', { class: 'muted' }, '還沒排班')
        : h('span', null,
            h('b', { class: 'wk-code ' + cellClass(c) }, c.code === 'off' && !c.leave ? '休' : codeText(c)),
            c.time ? ' ' + c.time : '',
            c.leave ? h('span', { class: 'muted' }, ' ' + c.leaveText) : null);
      return h('div', { class: 'row' + (c.date === week[0].date ? ' today' : '') },
        h('span', { class: 'k' }, dateLabel(c.date, week[0].date)), what);
    });
    return h('div', { class: 'card tap', onclick: go },
      h('h2', null, '本週班表'),
      lines,
      h('button', { class: 'secondary', onclick: function (ev) { ev.stopPropagation(); go(); } },
        '看整個月的班表' + (d.canAdjust ? '（可調整）' : '') + ' ›'));
  }

  pages.schedule = function () {
    var state = { month: '', role: '' };
    var detail = h('div');

    var load = function (note) {
      loading();
      return api('schedView', { month: state.month, role: state.role }).then(function (d) {
        state.month = d.month;
        state.role = d.role;
        draw(d, note);
      }).catch(showError);
    };

    var monthTitle = function (ym) {
      var p = ym.split('-');
      return p[0] + ' 年 ' + (+p[1]) + ' 月';
    };

    var fail = function (done, btn) {
      return function (e) {
        done();
        if (btn) btn.disabled = false;
        if (e.code === 'DENIED') alert(e.message); else showError(e);
      };
    };

    var showCell = function (d, person, day, cell, td) {
      Array.prototype.forEach.call(document.querySelectorAll('td.sel'), function (x) { x.classList.remove('sel'); });
      td.classList.add('sel');
      detail.innerHTML = '';
      var lines = [
        row('班別', cell.code === 'off' ? (cell.leave ? '請假' : '休假') : codeText(cell) + (cell.time ? '（' + cell.time + '）' : '')),
        cell.leave ? row('請假', cell.leaveText.replace('請假', '').trim() || '整天') : null
      ];
      // 四週週期的排定時數：人事組放人休假時，找時數最多的人
      var cy = (d.cycles || []).filter(function (c) { return c.start <= day.date && day.date <= c.end; })[0];
      if (cy && person.empId in cy.minutes) {
        var mine = cy.minutes[person.empId];
        var ranked = Object.keys(cy.minutes).map(function (k) { return cy.minutes[k]; }).sort(function (a, b) { return b - a; });
        var hrs = function (m) { return (Math.round(m / 6) / 10) + ' 小時'; };
        // 一般同仁只拿得到自己的時數（伺服器不送別人的），也不顯示排名
        lines.push(h('div', { class: 'cycle' },
          row('四週時數', h('b', null, hrs(mine))),
          !d.canAdjust ? h('div', { class: 'muted' }, '週期 ' + md(cy.start) + '–' + md(cy.end)) : h('div', { class: 'muted' },
            '週期 ' + md(cy.start) + '–' + md(cy.end) + '，' + d.role + ' ' + ranked.length + ' 人中第 ' +
            (ranked.indexOf(mine) + 1) + ' 多（最多 ' + hrs(ranked[0]) + '）')));
      }
      cell.items.forEach(function (it) {
        lines.push(h('div', { class: 'item' },
          h('span', { class: 'chip' }, it.type), ' ', it.text, h('div', { class: 'muted' }, it.by),
          it.canUndo ? h('button', {
            class: 'secondary',
            onclick: function () {
              if (!confirm('確定要撤銷這次調整？會恢復成調整前的班別，並通知' + person.name + '。')) return;
              var done = busy('撤銷中…');
              api('schedUndo', { id: it.id })
                .then(function () { done(); load('已撤銷，並通知 ' + person.name + '。'); })
                .catch(fail(done));
            }
          }, '撤銷這次調整') : null));
      });
      var form = null;
      if (d.canAdjust && !person.me && day.date >= d.minDate) {
        var toSel = h('select', null, h('option', { value: '' }, '請選擇'),
          d.codes.filter(function (c) { return c !== cell.code; }).map(function (c) {
            return h('option', { value: c }, c === 'off' ? 'off（休假）' : c.indexOf('▲') === 0 ? c + '（開門）' : c);
          }));
        var agreed = h('input', { type: 'checkbox' });
        var reason = h('textarea', { maxlength: '200', placeholder: '例如：病人數減少' });
        var btn = h('button', {
          onclick: function () {
            if (!toSel.value) return alert('請選擇要改成哪一個班別。');
            if (!agreed.checked) return alert('請先徵求' + person.name + '同意，再勾選「已徵得當事人同意」。');
            btn.disabled = true;
            var done = busy('調整中…');
            api('schedAdjust', { empId: person.empId, date: day.date, toCode: toSel.value, agreed: true, reason: reason.value })
              .then(function () { done(); load('已調整，並通知 ' + person.name + '。'); })
              .catch(fail(done, btn));
          }
        }, '確定調整');
        form = h('div', { class: 'preview' },
          h('b', null, '調整這一格'),
          h('label', null, '改成'), toSel,
          h('label', { class: 'check' }, agreed, '已徵得當事人同意'),
          h('label', null, '原因（選填）'), reason,
          h('p', { class: 'muted' }, '送出後立即生效，系統會用 LINE 通知' + person.name + '。'),
          btn);
      }
      detail.appendChild(h('div', { class: 'card' },
        h('h2', null, person.name + '　' + dateLabel(day.date, d.today)), lines, form));
      detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };

    var draw = function (d, note) {
      detail = h('div');
      if (!d.month) return render(h('h1', null, '班表'), msg('warn', '系統裡還沒有班表。'), closeButton());
      var i = d.months.indexOf(d.month);
      var nav = h('div', { class: 'monthnav' },
        h('button', { class: 'secondary', disabled: i <= 0,
                      onclick: function () { state.month = d.months[i - 1]; load(); } }, '‹ 上個月'),
        h('b', null, monthTitle(d.month)),
        h('button', { class: 'secondary', disabled: i >= d.months.length - 1,
                      onclick: function () { state.month = d.months[i + 1]; load(); } }, '下個月 ›'));
      var roleBar = d.roles.length ? h('div', { class: 'segs' }, d.roles.map(function (r) {
        return h('button', { class: 'seg' + (r === d.role ? ' on' : ''),
                             onclick: function () { state.role = r; load(); } }, r.replace('人員', ''));
      })) : null;
      var head = h('tr', null, h('th', { class: 'name' }, ''), d.days.map(function (day) {
        return h('th', { class: (day.dow === 0 || day.dow === 6 ? 'we ' : '') + (day.date === d.today ? 'today' : '') },
          +day.date.slice(8), h('br'), WEEKDAYS[day.dow]);
      }));
      var body = d.people.map(function (p) {
        return h('tr', { class: p.me ? 'me' : '' }, h('th', { class: 'name' }, p.name), p.cells.map(function (c, j) {
          var day = d.days[j];
          var td = h('td', { class: cellClass(c) + (day.date === d.today ? ' today' : '') },
            c.leave && c.code !== 'off' ? [cellText(c), h('i', null, '假')] : cellText(c));
          td.addEventListener('click', function () { showCell(d, p, day, c, td); });
          return td;
        }));
      });
      render(
        h('h1', null, '班表'),
        note ? msg('ok', note) : null,
        nav, roleBar,
        d.people.length
          ? h('div', { class: 'sched-wrap' },
              h('table', { class: 'sched' }, h('thead', null, head), h('tbody', null, body)))
          : msg('warn', '這個月沒有' + d.role + '的班表。'),
        h('p', { class: 'muted legend' },
          h('span', { class: 'sw edited' }), '換班・改班・人事調整　',
          h('span', { class: 'sw leave' }), '請假　▲ 開門　點格子看詳細' + (d.canAdjust ? '、調整' : '')),
        detail,
        h('button', { class: 'secondary', onclick: function () { location.href = liffLink('mine'); } }, '回到我的班表與申請'),
        closeButton());
      // 捲到今天那一欄
      var t = document.querySelector('.sched th.today');
      var wrap = document.querySelector('.sched-wrap');
      if (t && wrap) wrap.scrollLeft = Math.max(0, t.offsetLeft - 120);
    };

    return load();
  };

  function md(date) {
    var p = date.split('-');
    return (+p[1]) + '/' + (+p[2]);
  }

  function changeTitle(c) {
    if (c.type === '請假' && c.leaveMode === '整天' && c.dateTo && c.dateTo !== c.date) {
      return md(c.date) + '–' + md(c.dateTo);
    }
    return dateLabel(c.date);
  }

  function changeCard(c, extra) {
    var lines = [];
    if (c.type === '請假') {
      lines.push(row(c.leaveType, c.leaveMode === '整天'
        ? '整天' + (c.workDays ? '，' + c.workDays + ' 個上班日' : '')
        : c.start + '–' + c.end + '（' + durationText(c.minutes) + '）'));
      lines.push(row('代班', c.covered ? '已找好' : '未勾選'));
      lines.push(row('證明照片', c.hasPhoto ? '已上傳' : '沒有'));
    } else {
      if (c.type === '換班') {
        lines.push(row(c.asPartner ? c.name + ' 和我換' : '和' + c.otherName + '換', c.agreed ? '已取得對方同意' : ''));
      }
      c.edits.forEach(function (e) { lines.push(row(md(e.date) + ' ' + e.name, e.from + ' → ' + e.to)); });
    }
    return h('div', { class: 'card' },
      h('h2', null, h('span', { class: 'chip' }, c.type), ' ', changeTitle(c), ' ', badge(c.status)),
      lines,
      c.reason ? row('原因', c.reason) : null,
      c.type === '人事調整' ? null : row('申請時間', c.createdAt),
      c.decidedAt ? row(c.decidedBy + (c.type === '人事調整' ? ' 調整' : ' 決定'), c.decidedAt) : null,
      c.decisionNote ? row('審核意見', c.decisionNote) : null,
      extra || null);
  }

  function durationText(min) {
    var hr = Math.floor(min / 60), m = min % 60;
    return ((hr ? hr + ' 小時' : '') + (m ? (hr ? ' ' : '') + m + ' 分' : '')) || '0 分';
  }

  function hmMin(s) {
    if (!/^\d{1,2}:\d{2}$/.test(s || '')) return NaN;
    var p = s.split(':');
    return +p[0] * 60 + +p[1];
  }

  function addDaysStr(date, n) {
    var p = date.split('-').map(Number);
    var d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n));
    return d.toISOString().slice(0, 10);
  }

  /** 照片壓縮：長邊最多 1600px、JPEG，避免上傳太久。回傳 data URL。 */
  function compressPhoto(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error('讀不到照片，請換一張。')); };
      reader.onload = function () {
        var img = new Image();
        img.onerror = function () { reject(new Error('這個檔案不是照片，請換一張。')); };
        img.onload = function () {
          var scale = Math.min(1, 1600 / Math.max(img.width, img.height));
          var cv = document.createElement('canvas');
          cv.width = Math.round(img.width * scale);
          cv.height = Math.round(img.height * scale);
          cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
          resolve(cv.toDataURL('image/jpeg', 0.8));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  /** 證明照片選擇器。回傳 {el, get()}；get() 是 Promise<data URL 或 ''>。 */
  function photoPicker() {
    var input = h('input', { type: 'file', accept: 'image/*', class: 'file-hidden', id: 'photo' });
    var preview = h('div');
    var pending = Promise.resolve('');
    input.addEventListener('change', function () {
      var f = input.files && input.files[0];
      preview.innerHTML = '';
      if (!f) { pending = Promise.resolve(''); return; }
      preview.appendChild(h('p', { class: 'muted' }, '照片處理中…'));
      pending = compressPhoto(f).then(function (url) {
        preview.innerHTML = '';
        preview.appendChild(h('img', { src: url, class: 'photo', alt: '證明照片預覽' }));
        return url;
      }, function (e) {
        preview.innerHTML = '';
        preview.appendChild(msg('warn', e.message));
        input.value = '';
        return '';
      });
    });
    var el = [h('label', { for: 'photo', class: 'upload' }, '📷 拍照或選照片'), input, preview];
    return { el: el, get: function () { return pending; } };
  }

  function submitChange(btn, payload, busyText) {
    btn.disabled = true;
    var done = busy(busyText);
    return api('scApply', payload).then(function (r) {
      done();
      render(msg('ok', r.duplicate ? '這筆申請剛剛已經送出過了，不會重複送出，請等待主管決定。'
                     : r.notified ? '已送出，等待主管決定；結果會由官方帳號通知您。'
                     : '已送出，但目前沒有可通知的主管，請直接告知主管。'),
        changeCard(r.change),
        h('button', { class: 'secondary', onclick: function () { location.href = liffLink('mine'); } }, '查看我的班表與申請'),
        closeButton());
    }).catch(function (e) {
      done();
      if (e.code === 'DENIED' || e.code === 'NETWORK' || e.code === 'BUSY' || e.code === 'SERVER') {
        btn.disabled = false;
        return alert(e.message + (e.code === 'DENIED' ? '' : '\n\n可以直接再按一次送出，不會重複申請。'));
      }
      showError(e);
    });
  }

  function scForm() {
    return api('scForm').then(function (d) {
      if (d.bindStatus !== '已確認') { showBind(d); return null; }
      return d;
    });
  }

  function noSchedule() {
    render(msg('warn', '系統裡還沒有班表，暫時無法申請換班或改班，請直接找主管。'), closeButton());
  }

  function dateOptions(d) {
    var start = d.dates.indexOf(d.today) >= 0 ? d.today : d.dates[0];
    return { sel: h('select', null, d.dates.map(function (x) {
      return h('option', { value: x, selected: x === start }, dateLabel(x, d.today));
    })) };
  }

  pages.swap = function () {
    return scForm().then(function (d) {
      if (!d) return;
      if (!d.dates.length) return noSchedule();
      if (!d.colleagues.length) return render(msg('warn', '沒有可以換班的同職稱同仁。'), closeButton());
      var mySel = dateOptions(d).sel;
      var otherSel = dateOptions(d).sel;
      var who = h('select', null, h('option', { value: '' }, '請選擇'),
        d.colleagues.map(function (c) { return h('option', { value: c.empId }, c.name); }));
      var myInfo = h('p', { class: 'muted' }), otherInfo = h('p', { class: 'muted' }), preview = h('div');
      var agreed = h('input', { type: 'checkbox' });
      var reason = h('textarea', { maxlength: '200', placeholder: '例如：家裡有事，下午才能到' });
      var mate = function () {
        return d.colleagues.filter(function (c) { return c.empId === who.value; })[0] || null;
      };
      var update = function () {
        myInfo.textContent = '我當天的班：' + d.myCells[mySel.value].label;
        var m = mate();
        otherInfo.textContent = m ? '對方當天的班：' + m.cells[otherSel.value].label : '';
        preview.innerHTML = '';
        if (!m) return;
        var dates = mySel.value === otherSel.value ? [mySel.value] : [mySel.value, otherSel.value];
        var lines = [];
        dates.forEach(function (x) {
          var a = d.myCells[x].code, b = m.cells[x].code;
          if (a === b) return;
          lines.push(row(md(x) + ' ' + d.employee.name, a + ' → ' + b));
          lines.push(row(md(x) + ' ' + m.name, b + ' → ' + a));
        });
        preview.appendChild(h('div', { class: 'preview' }, h('b', null, '換班後'),
          lines.length ? lines : h('p', { class: 'muted' }, '兩人這幾天的班別相同，不需要換班。')));
      };
      [mySel, otherSel, who].forEach(function (el) { el.addEventListener('change', update); });
      update();
      var btn = h('button', {
        onclick: function () {
          if (!who.value) return alert('請選擇要和誰換班。');
          submitChange(btn, { type: '換班', date: mySel.value, otherEmpId: who.value, otherDate: otherSel.value,
                              agreed: agreed.checked, reason: reason.value }, '換班申請送出中…');
        }
      }, '送出換班申請');
      render(
        h('h1', null, '換班申請'),
        h('p', { class: 'muted' }, '和另一位同仁互換班別，同一天或不同天都可以。對方不用在系統按同意。'),
        h('div', { class: 'card' },
          row('姓名', d.employee.name),
          h('label', null, '我的日期'), mySel, myInfo,
          h('label', null, '和誰換'), who,
          h('label', null, '對方的日期'), otherSel, otherInfo,
          preview,
          h('label', { class: 'check' }, agreed, '已取得對方同意'),
          h('p', { class: 'muted' }, '主管審核時會看到這一項。'),
          h('label', null, '原因（選填）'), reason),
        h('p', { class: 'muted' }, '送出後由主管核准；主管決定前可以取消。核准後系統班表才會更新，雙方都會收到通知。'),
        btn, closeButton());
    });
  };

  pages.change = function () {
    return scForm().then(function (d) {
      if (!d) return;
      if (!d.dates.length) return noSchedule();
      var dateSel = dateOptions(d).sel;
      var toSel = h('select', null, h('option', { value: '' }, '請選擇'),
        d.codes.map(function (c) { return h('option', { value: c.code }, c.label); }));
      var info = h('p', { class: 'muted' }), preview = h('div');
      var reason = h('textarea', { maxlength: '200', placeholder: '例如：早上要帶小孩看診' });
      var update = function () {
        var cur = d.myCells[dateSel.value];
        info.textContent = '原本的班：' + cur.label;
        preview.innerHTML = '';
        if (toSel.value) {
          preview.appendChild(h('div', { class: 'preview' }, h('b', null, '改班後'),
            h('div', null, md(dateSel.value) + ' ' + d.employee.name + '：' + cur.code + ' → ' + toSel.value)));
        }
      };
      [dateSel, toSel].forEach(function (el) { el.addEventListener('change', update); });
      update();
      var btn = h('button', {
        onclick: function () {
          if (!toSel.value) return alert('請選擇要改成哪一個班別。');
          submitChange(btn, { type: '改班', date: dateSel.value, toCode: toSel.value, reason: reason.value },
                       '改班申請送出中…');
        }
      }, '送出改班申請');
      render(
        h('h1', null, '改班申請'),
        h('p', { class: 'muted' }, '只改自己某一天的班別，不和別人交換。'),
        h('div', { class: 'card' },
          row('姓名', d.employee.name),
          h('label', null, '日期'), dateSel, info,
          h('label', null, '改成'), toSel,
          h('p', { class: 'muted' }, '選單列出排班表現有的班別代號。'),
          preview,
          h('label', null, '原因（選填）'), reason),
        h('p', { class: 'muted' }, '送出後由主管核准；主管決定前可以取消。'),
        btn, closeButton());
    });
  };

  pages.leave = function () {
    return scForm().then(function (d) {
      if (!d) return;
      var mode = '時段';
      var type = h('select', null, h('option', { value: '' }, '請選擇'),
        d.leaveTypes.map(function (t) { return h('option', { value: t }, t); }));
      var segH = h('button', { type: 'button', class: 'seg on' }, '幾點到幾點');
      var segD = h('button', { type: 'button', class: 'seg' }, '整天（可多天）');
      var date = h('input', { type: 'date', min: d.minDate, value: d.today });
      var dateTo = h('input', { type: 'date', min: d.minDate, value: d.today });
      var start = h('input', { type: 'time', step: '1800' });
      var end = h('input', { type: 'time', step: '1800' });
      var info = h('p', { class: 'muted' }), dur = h('p', { class: 'muted' }), plan = h('div');
      var hoursBox = h('div'), daysBox = h('div');
      var covered = h('input', { type: 'checkbox' });
      var reason = h('textarea', { maxlength: '200' });
      var photo = photoPicker();
      var cellOf = function (x) {
        if (d.myCells[x]) return d.myCells[x];
        return x <= d.maxDate ? { code: 'off', label: '休假', start: '' } : null;   // null = 還沒排班
      };
      var fillTimes = function () {
        var c = cellOf(date.value);
        info.textContent = !c ? '這天還沒排班。' : c.start ? '當天的班：' + c.label : '這天您沒有排班。';
        if (c && c.start) { start.value = c.start; end.value = c.end; }
        updateDur();
      };
      var updateDur = function () {
        var s = hmMin(start.value), e = hmMin(end.value);
        dur.textContent = !isNaN(s) && !isNaN(e) && e > s ? '共 ' + durationText(e - s) + '（請假以 1 小時為單位，有午休的班會扣掉午休）' : '';
      };
      var updatePlan = function () {
        plan.innerHTML = '';
        if (!date.value || !dateTo.value || dateTo.value < date.value) return;
        var lines = [], n = 0, unknown = 0;
        for (var x = date.value, i = 0; x <= dateTo.value && i < 62; x = addDaysStr(x, 1), i++) {
          var c = cellOf(x);
          if (!c) { unknown++; lines.push(row(dateLabel(x), '還沒排班')); continue; }
          if (c.start) n++;
          lines.push(row(dateLabel(x), c.start ? c.code + ' 整天' : '休假日，不算'));
        }
        plan.appendChild(h('div', { class: 'preview' },
          h('b', null, '依排班算，共 ' + n + ' 個上班日' + (unknown ? '（另有 ' + unknown + ' 天還沒排班）' : '')),
          lines,
          unknown ? h('p', { class: 'muted' }, '還沒排班的日子先記下來，排班表出來後再對上班別。') : null));
      };
      var setMode = function (m) {
        mode = m;
        segH.className = 'seg' + (m === '時段' ? ' on' : '');
        segD.className = 'seg' + (m === '整天' ? ' on' : '');
        hoursBox.style.display = m === '時段' ? '' : 'none';
        daysBox.style.display = m === '整天' ? '' : 'none';
        if (m === '整天') {
          if (dateTo.value < date.value) dateTo.value = date.value;
          updatePlan();
        }
      };
      segH.addEventListener('click', function () { setMode('時段'); });
      segD.addEventListener('click', function () { setMode('整天'); });
      date.addEventListener('change', function () { fillTimes(); updatePlan(); });
      dateTo.addEventListener('change', updatePlan);
      [start, end].forEach(function (el) { el.addEventListener('input', updateDur); });
      append(hoursBox, [info, h('div', { class: 'grid2' },
        h('div', null, h('label', null, '開始'), start), h('div', null, h('label', null, '結束'), end)), dur]);
      append(daysBox, [h('label', null, '最後一天'), dateTo, plan]);
      fillTimes();
      setMode('時段');
      var btn = h('button', {
        onclick: function () {
          if (!type.value) return alert('請選擇假別。');
          if (mode === '時段' && (!start.value || !end.value)) return alert('請填寫請假開始與結束時間。');
          btn.disabled = true;
          photo.get().then(function (p) {
            btn.disabled = false;
            submitChange(btn, {
              type: '請假', leaveType: type.value, leaveMode: mode, date: date.value, dateTo: dateTo.value,
              start: start.value, end: end.value, covered: covered.checked, reason: reason.value, photo: p
            }, p ? '請假申請與照片送出中…' : '請假申請送出中…');
          });
        }
      }, '送出請假申請');
      render(
        h('h1', null, '請假申請'),
        h('div', { class: 'card' },
          row('姓名', d.employee.name),
          h('label', null, '假別'), type,
          h('label', null, '怎麼請'), h('div', { class: 'segs' }, segH, segD),
          h('label', null, '日期（整天請時是第一天）'), date,
          hoursBox, daysBox,
          h('label', { class: 'check' }, covered, '已找好代班'),
          h('label', null, '證明照片（選填）'), photo.el,
          h('p', { class: 'muted' }, '例如診斷證明。只有主管看得到；可以送出後再補，也可以直接拿給主管看。'),
          h('label', null, '原因（選填）'), reason),
        h('p', { class: 'muted' }, '可以請今天以後的假，也可以補請 ' + d.backDays + ' 天內的假。送出後由主管核准；主管決定前可以取消。'),
        btn, closeButton());
    });
  };

  /** 「我的申請」裡補傳請假證明。 */
  function uploadPhotoButton(c) {
    var input = h('input', { type: 'file', accept: 'image/*', class: 'file-hidden', id: 'p-' + c.id });
    input.addEventListener('change', function () {
      var f = input.files && input.files[0];
      if (!f) return;
      var done = busy('照片上傳中…');
      compressPhoto(f).then(function (url) {
        return api('scPhoto', { id: c.id, photo: url });
      }).then(function () {
        done();
        return pages.mine().then(function () { app.insertBefore(msg('ok', '證明照片已上傳。'), app.firstChild); });
      }).catch(function (e) { done(); alert(e.message); });
    });
    return [h('label', { for: 'p-' + c.id, class: 'upload small' }, c.hasPhoto ? '📷 換一張證明照片' : '📷 補傳證明照片'), input];
  }

  pages.scDecide = function (id) {
    return api('scDecideView', { id: id }).then(function (d) {
      var c = d.change;
      var parts = [h('h1', null, c.type + '申請・審核'), h('p', null, h('b', null, c.name)), changeCard(c)];
      if (d.plan && d.plan.length) {
        parts.push(h('div', { class: 'card' }, h('h2', null, '逐日班別'),
          d.plan.map(function (p) {
            return row(dateLabel(p.date), !p.known ? '還沒排班' : p.working ? p.code + '（' + p.start + '–' + p.end + '）' : '休假日，不算');
          })));
      }
      if (d.photo) {
        parts.push(h('div', { class: 'card' }, h('h2', null, '證明照片'),
          h('a', { href: d.photo, target: '_blank' }, h('img', { src: d.photo, class: 'photo', alt: '請假證明照片' })),
          h('p', { class: 'muted' }, '點照片可以放大。')));
      }
      if (!d.canDecide.ok) {
        parts.push(msg('warn', d.canDecide.reason));
      } else {
        var note = h('textarea', { maxlength: '200', placeholder: '例如：下次請提早一週申請（可不填）' });
        var go = function (approve) {
          return function () {
            if (!confirm(approve ? '確定核准？' : '確定不核准？')) return;
            loading('處理中…');
            api('scDecide', { id: id, approve: approve, note: note.value }).then(function (x) {
              render(msg('ok', '已' + (approve ? '核准' : '不核准') + '，系統已通知申請人' +
                (approve && c.type === '換班' ? '和換班的同仁' : '') + '。'), changeCard(x.change), backToPending(), closeButton());
            }).catch(showError);
          };
        };
        parts.push(h('div', { class: 'card' },
                     h('label', null, '審核意見（選填）'), note,
                     h('p', { class: 'muted' }, '填寫的內容會一起通知申請人。')),
                   h('button', { onclick: go(true) }, '准'),
                   h('button', { class: 'danger', onclick: go(false) }, '不准'));
      }
      parts.push(closeButton());
      render(parts);
    });
  };

  function showBind(d) {
    if (d.bindStatus === '待確認') {
      return render(msg('warn', '您已申請綁定為「' + d.bindName + '」，等待管理者確認。'),
        h('button', { class: 'secondary', onclick: function () { location.href = liffLink('bind'); } }, '選錯了，重新選擇'),
        closeButton());
    }
    render(msg('warn', '第一次使用請先綁定員工身分。'),
      h('button', { onclick: function () { location.href = liffLink('bind'); } }, '前往綁定'));
  }

  pages.bind = function () {
    return api('bindOptions').then(function (d) {
      if (d.bindStatus === '已確認') {
        return render(msg('ok', '您已綁定為「' + d.bindName + '」。'), closeButton());
      }
      var sel = h('select', null, h('option', { value: '' }, '請選擇'),
        d.options.map(function (o) { return h('option', { value: o.empId }, o.name); }));
      var btn = h('button', {
        onclick: function () {
          var v = sel.value;
          if (!v) return alert('請選擇您的名字。');
          btn.disabled = true;
          api('bind', { empIdOrName: v }).then(function (x) {
            render(msg('ok', '已送出綁定「' + x.bindName + '」，等待管理者確認後即可使用。'), closeButton());
          }).catch(function (e) { btn.disabled = false; alert(e.message); });
        }
      }, '送出');
      render(
        h('h1', null, '綁定員工身分'),
        d.bindStatus === '待確認' ? msg('warn', '目前申請綁定為「' + d.bindName + '」，等待確認中；可以重新選擇。') : null,
        h('div', { class: 'card' }, h('label', null, '我的名字'), sel,
          h('p', { class: 'muted' }, '清單裡找不到自己的名字，或名字已被選走，請找管理者。')),
        btn);
    });
  };

  // ── 啟動 ─────────────────────────────────────────────

  // LINE 小網頁的視窗標題顯示 document.title，依頁面換掉，避免加班頁也寫著「提前下班」
  var TITLES = {
    apply: '提前下班申請', agree: '提前下班申請', report: '提前下班申請', decide: '提前下班申請',
    overtime: '加班申請', otDecide: '加班申請', mine: '我的班表與申請', bind: '綁定員工身分', schedule: '班表',
    swap: '換班申請', change: '改班申請', leave: '請假申請', scDecide: '班表異動審核'
  };

  function start() {
    if (!C.LIFF_ID || !C.API_URL) return render(msg('err', '尚未設定 config.js 的 LIFF_ID / API_URL。'));
    liff.init({ liffId: C.LIFF_ID }).then(function () {
      if (!liff.isLoggedIn()) {
        liff.login({ redirectUri: location.href });
        return;
      }
      var q = new URLSearchParams(location.search);
      var page = q.get('page') || 'apply';
      var fn = pages[page];
      if (!fn) return render(msg('err', '未知的頁面：' + page));
      if (TITLES[page]) document.title = TITLES[page];
      if ((page === 'agree' || page === 'report' || page === 'decide' || page === 'otDecide' || page === 'scDecide') && !q.get('id')) {
        return render(msg('err', '網址缺少申請編號。'));
      }
      loading();
      return fn(q.get('id'));
    }).then(function () {
      try { sessionStorage.removeItem('relogin'); } catch (e) { /* 忽略 */ }
    }).catch(showError);
  }

  start();
})();
