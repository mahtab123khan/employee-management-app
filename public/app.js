const S = {
  db: null,
  session: null, // {role:'admin'} or {role:'employee', id, name}
  token: null,
  loginStage: 'role',
  loginRole: null,
  selectedEmpId: '',
  pin: '',
  loginError: '',
  adminTab: 'today',
  adminAttDate: todayISO(),
  dashEmpId: '',
  dashMonth: monthKey(todayISO()),
  exportScope: 'all',
  exportMonth: monthKey(todayISO()),
  exportYear: String(new Date().getFullYear()),
  newHoliday: { date: todayISO(), name: '' },
  empTab: 'punch',
  newEmp: { name: '', designation: '', pin: '', salary: '', paidLeavesPerMonth: 0 },
  newTemplate: { designation: '', title: '', points: 5 },
  leaveForm: { from: todayISO(), to: todayISO(), reason: '' },
  adjustForm: {},
  adminProfileForm: { name: '', currentPin: '', newPin: '', confirmPin: '' },
  adminProfileMsg: null,
  officeLocForm: { lat: '', lng: '', radiusValue: '100', radiusUnit: 'm' },
  officeLocMsg: null,
  punchBusy: false,
  punchMsg: null,
  empProfileForm: { name: '', currentPin: '', newPin: '', confirmPin: '' },
  empProfileMsg: null
};

function todayISO() { return new Date().toISOString().slice(0, 10); }
function fmtDate(iso) { return new Date(iso + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }); }
function fmtTime(iso) { return iso ? new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '--:--'; }
function monthKey(iso) { return iso.slice(0, 7); }
function shiftMonth(mk, delta) {
  const [y, m] = mk.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}
function daysInMonth(mk) {
  const [y, m] = mk.split('-').map(Number);
  return new Date(y, m, 0).getDate();
}
function monthLabel(mk) {
  const [y, m] = mk.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
}
function dowShort(iso) { return new Date(iso + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'short' }); }
function holidayList() { return (S.db.holidays || []).slice().sort((a, b) => (a.date < b.date ? -1 : 1)); }
function holidayFor(date) { return (S.db.holidays || []).find((h) => h.date === date); }
function esc(s) { return (s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// Formats a meter value for display, switching to km once it's large enough
// to be more readable that way (e.g. 1500 -> "1.5 km", 250 -> "250 m").
function formatRadius(meters) {
  if (meters >= 1000) {
    const km = meters / 1000;
    return (km % 1 === 0 ? km.toFixed(0) : km.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')) + ' km';
  }
  return meters + ' m';
}

async function api(path, method, body) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (S.token) headers['x-session-token'] = S.token;
  const res = await fetch(path, {
    method: method || 'GET',
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
  if (res.status === 401 && S.token) {
    // We had a session but the server no longer recognizes it (expired / server restarted) — send back to login.
    S.session = null; S.token = null; resetLoginForm();
    S.loginError = 'Session expired. Please sign in again.';
    render();
    throw new Error('Session expired');
  }
  if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || 'Request failed'); }
  return res.json();
}

// Wraps the browser Geolocation API in a Promise with a friendly error
// message for each failure case. Used before punch in/out when the office
// geofence is enabled. Requires HTTPS (or localhost) — browsers block
// location access on plain http.
function getLocation() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('Your browser does not support location access.'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy }),
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          reject(new Error('Location access was denied. Please allow location access in your browser settings and try again.'));
        } else if (err.code === err.TIMEOUT) {
          reject(new Error('Could not get your location in time. Please try again.'));
        } else {
          reject(new Error('Could not get your location. Please check your device settings and try again.'));
        }
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );
  });
}

async function loadState() { S.db = await api('/api/state'); render(); }

// Before login we only have public, minimal roster info (id/name) — used for the "which name is yours" picker.
async function loadLoginInfo() {
  const res = await fetch('/api/login-info');
  const data = await res.json();
  S.db = { employees: data.employees || [] };
  render();
}

function empById(id) { return (S.db.employees || []).find((e) => e.id === id); }

// Salary payable for one employee for one calendar month (YYYY-MM), based on
// attendance: absent days are unpaid, and leave days beyond the employee's
// paid-leave quota for that month are unpaid too. Holidays don't count against
// working days or against the employee.
function calcSalary(emp, mk) {
  const nDays = daysInMonth(mk);
  const monthHolidays = holidayList().filter((h) => monthKey(h.date) === mk);
  const workingDays = Math.max(0, nDays - monthHolidays.length);
  const perDay = workingDays > 0 ? (emp.salary || 0) / workingDays : 0;
  const holidayDates = new Set(monthHolidays.map((h) => h.date));
  const recs = (S.db.attendance || []).filter((a) => a.employeeId === emp.id && monthKey(a.date) === mk && !holidayDates.has(a.date));
  const absentDays = recs.filter((r) => r.status === 'absent').length;
  const leaveDays = recs.filter((r) => r.status === 'leave').length;
  const paidLeaveAllowed = Number(emp.paidLeavesPerMonth) || 0;
  const paidLeavesUsed = Math.min(leaveDays, paidLeaveAllowed);
  const unpaidLeaveDays = Math.max(0, leaveDays - paidLeaveAllowed);
  const deductionDays = absentDays + unpaidLeaveDays;
  const deduction = Math.round(deductionDays * perDay);
  const payable = Math.max(0, Math.round((emp.salary || 0) - deduction));
  return { baseSalary: emp.salary || 0, workingDays, perDay: Math.round(perDay), absentDays, leaveDays, paidLeaveAllowed, paidLeavesUsed, unpaidLeaveDays, deductionDays, deduction, payable };
}
function fmtMoney(n) { return '₹' + Number(n || 0).toLocaleString('en-IN'); }

function render() {
  const app = document.getElementById('app');
  if (!S.db) { app.innerHTML = `<div class="wrap"><div class="login-wrap"><div class="empty">Opening the register…</div></div></div>`; return; }
  if (!S.session) { app.innerHTML = renderLogin(); attachLoginEvents(); return; }
  app.innerHTML = renderShell();
  attachShellEvents();
}

// ---------- LOGIN ----------
function renderLogin() {
  let inner = '';
  if (S.loginStage === 'role') {
    inner = `
      <div class="subtitle" style="margin-bottom:18px">Sign in as</div>
      <button class="role-btn" id="role-admin">Admin <span>&rsaquo;</span></button>
      <button class="role-btn" id="role-emp">Employee <span>&rsaquo;</span></button>`;
  } else if (S.loginStage === 'pick') {
    const emps = S.db.employees || [];
    inner = `
      <div class="subtitle" style="margin-bottom:14px">Which name is yours?</div>
      ${emps.length === 0 ? '<p class="empty">No employees added yet. Ask your admin to add you first.</p>' : `
      <div class="field"><select id="emp-select">
        <option value="">Select your name</option>
        ${emps.map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}
      </select></div>`}
      <div style="display:flex;gap:8px;margin-top:10px">
        <button class="btn" id="back-role">Back</button>
        <button class="btn btn-primary" style="flex:1" id="pick-continue">Continue</button>
      </div>`;
  } else if (S.loginStage === 'pin') {
    inner = `
      <div class="subtitle" style="margin-bottom:6px">${S.loginRole === 'admin' ? 'Admin PIN' : 'Enter your PIN'}</div>
      <div class="pin-dots">${[0, 1, 2, 3].map((i) => `<div class="pin-dot ${i < S.pin.length ? 'filled' : ''}"></div>`).join('')}</div>
      <div class="keypad">
        ${['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'del'].map((k) => k === '' ? '<div></div>' : `<button class="key" data-key="${k}">${k === 'del' ? '⌫' : k}</button>`).join('')}
      </div>
      ${S.loginError ? `<p class="err">${esc(S.loginError)}</p>` : ''}
      <div style="display:flex;gap:8px;margin-top:16px">
        <button class="btn" id="back-pin">Back</button>
        <button class="btn btn-primary" style="flex:1" id="do-login" ${S.pin.length !== 4 ? 'disabled' : ''}>Sign in</button>
      </div>
      ${S.loginRole === 'admin' ? '<p class="empty" style="margin-top:14px;font-size:11.5px">Default PIN is 1234. Basic protection only — change it by editing data/db.json.</p>' : ''}`;
  }
  return `<div class="wrap">
    <div class="head"><div class="brand"><span class="punch-hole"></span><span class="punch-hole"></span>
      <div><div class="title">Attendance register</div><div class="subtitle">${(S.db.employees || []).length} on roll</div></div>
    </div></div>
    <div class="login-wrap"><div class="login-card">${inner}</div></div>
  </div>`;
}

function attachLoginEvents() {
  const q = (id) => document.getElementById(id);
  if (q('role-admin')) q('role-admin').onclick = () => { S.loginRole = 'admin'; S.loginStage = 'pin'; render(); };
  if (q('role-emp')) q('role-emp').onclick = () => { S.loginRole = 'employee'; S.loginStage = 'pick'; render(); };
  if (q('back-role')) q('back-role').onclick = () => { S.loginStage = 'role'; render(); };
  if (q('emp-select')) q('emp-select').onchange = (e) => { S.selectedEmpId = e.target.value; };
  if (q('pick-continue')) q('pick-continue').onclick = () => { if (S.selectedEmpId) { S.loginStage = 'pin'; render(); } };
  if (q('back-pin')) q('back-pin').onclick = () => { S.loginStage = S.loginRole === 'admin' ? 'role' : 'pick'; S.pin = ''; S.loginError = ''; render(); };
  document.querySelectorAll('.key').forEach((btn) => {
    btn.onclick = () => {
      const k = btn.dataset.key;
      if (k === 'del') S.pin = S.pin.slice(0, -1);
      else if (S.pin.length < 4) S.pin += k;
      render();
    };
  });
  if (q('do-login')) q('do-login').onclick = doLogin;
}

async function doLogin() {
  S.loginError = '';
  try {
    if (S.loginRole === 'admin') {
      const r = await api('/api/login', 'POST', { role: 'admin', pin: S.pin });
      if (r.ok) { S.token = r.token; S.session = { role: 'admin' }; resetLoginForm(); await loadState(); }
    } else {
      const r = await api('/api/login', 'POST', { role: 'employee', employeeId: S.selectedEmpId, pin: S.pin });
      if (r.ok) { S.token = r.token; S.session = { role: 'employee', id: r.employee.id, name: r.employee.name }; resetLoginForm(); await loadState(); }
    }
  } catch (e) {
    S.loginError = 'Wrong PIN. Try again.';
    S.pin = '';
    render();
  }
}
function resetLoginForm() { S.loginStage = 'role'; S.loginRole = null; S.pin = ''; S.selectedEmpId = ''; S.loginError = ''; }
function logout() {
  const token = S.token;
  S.session = null; S.token = null; resetLoginForm();
  if (token) fetch('/api/logout', { method: 'POST', headers: { 'x-session-token': token } }).catch(() => {});
  loadLoginInfo();
}

// ---------- SHELL ----------
function renderShell() {
  const headRight = S.session.role === 'admin'
    ? (S.db.admin && S.db.admin.name ? S.db.admin.name : 'Admin')
    : ((empById(S.session.id) || {}).name || S.session.name);
  return `<div class="wrap">
    <div class="head">
      <div class="brand"><span class="punch-hole"></span><span class="punch-hole"></span>
        <div><div class="title">Attendance register</div><div class="subtitle">${S.session.role === 'admin' ? 'Admin view' : 'Employee view'}</div></div>
      </div>
      <div class="who"><span>${esc(headRight)}</span><button class="logout-btn" id="logout-btn">Sign out</button></div>
    </div>
    <div class="body">${S.session.role === 'admin' ? renderAdmin() : renderEmployee()}</div>
  </div>`;
}
function attachShellEvents() {
  document.getElementById('logout-btn').onclick = logout;
  document.querySelectorAll('[data-tab]').forEach((el) => {
    el.onclick = () => {
      if (S.session.role === 'admin') S.adminTab = el.dataset.tab; else S.empTab = el.dataset.tab;
      render();
    };
  });
  bindActions();
}

// ---------- ADMIN ----------
function renderAdmin() {
  const tabs = [['today', 'Attendance'], ['dashboard', 'Dashboard'], ['roster', 'Roster'], ['tasks', 'Tasks'], ['summary', 'Summary'],
    ['leaves', 'Leave requests' + (pendingLeaves().length ? ` (${pendingLeaves().length})` : '')], ['holidays', 'Holidays'], ['rewards', 'Rewards'], ['profile', 'Profile']];
  return `<div class="tabs">${tabs.map(([k, l]) => `<button class="tab ${S.adminTab === k ? 'active' : ''}" data-tab="${k}">${l}</button>`).join('')}</div>
    ${S.adminTab === 'today' ? renderAdminToday() : ''}
    ${S.adminTab === 'dashboard' ? renderAdminDashboard() : ''}
    ${S.adminTab === 'roster' ? renderAdminRoster() : ''}
    ${S.adminTab === 'tasks' ? renderAdminTasks() : ''}
    ${S.adminTab === 'summary' ? renderAdminSummary() : ''}
    ${S.adminTab === 'leaves' ? renderAdminLeaves() : ''}
    ${S.adminTab === 'holidays' ? renderAdminHolidays() : ''}
    ${S.adminTab === 'rewards' ? renderAdminRewards() : ''}
    ${S.adminTab === 'profile' ? renderAdminProfile() : ''}
    ${S.adminTab === 'profile' ? '' : renderAdminExportCard()}`;
}

function renderAdminExportCard() {
  return `<div class="card"><div class="card-title">Export data</div>
      <div class="grid2">
        <div class="field"><label>Range</label>
          <select id="exp-scope">
            <option value="all" ${S.exportScope === 'all' ? 'selected' : ''}>All time (full history)</option>
            <option value="month" ${S.exportScope === 'month' ? 'selected' : ''}>Specific month</option>
            <option value="year" ${S.exportScope === 'year' ? 'selected' : ''}>Specific year</option>
          </select>
        </div>
        ${S.exportScope === 'month' ? `<div class="field"><label>Month</label><input type="month" id="exp-month" value="${S.exportMonth}" max="${monthKey(todayISO())}" /></div>` : ''}
        ${S.exportScope === 'year' ? `<div class="field"><label>Year</label><input type="number" id="exp-year" value="${S.exportYear}" min="2000" max="${new Date().getFullYear()}" /></div>` : ''}
      </div>
      <button class="btn btn-primary" id="export-now">Export to Excel</button>
      <button class="btn" id="backup-now" style="margin-left:8px">Save backup on server</button>
      <span class="empty" style="display:inline;font-size:11.5px;margin-left:10px">Auto-backup also runs daily into the backups/ folder.</span></div>`;
}

function renderAdminToday() {
  const emps = S.db.employees || [];
  const date = S.adminAttDate || todayISO();
  const isToday = date === todayISO();
  const hol = holidayFor(date);
  return `<div class="card">
    <div class="row" style="align-items:center">
      <div><div class="card-title" style="margin:0">${new Date(date + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })}</div>
        ${isToday ? '' : '<div style="font-size:11.5px;color:var(--ink-soft)">Backdated entry</div>'}</div>
      <div class="field" style="max-width:170px;margin:0">
        <input type="date" id="att-date" value="${date}" max="${todayISO()}" />
      </div>
    </div>
    ${hol ? `<div style="background:var(--paper);border:1px solid var(--border);border-radius:6px;padding:8px 12px;margin-bottom:8px;font-size:13px">🎉 Holiday: <strong>${esc(hol.name)}</strong> — not counted as absent</div>` : ''}
    ${emps.length === 0 ? '<p class="empty">No employees yet. Add someone from the Roster tab.</p>' :
      emps.map((emp) => {
        const rec = (S.db.attendance || []).find((a) => a.employeeId === emp.id && a.date === date);
        return `<div class="row">
          <div><div style="font-weight:600;font-size:14px">${esc(emp.name)}</div>
            <div class="mono" style="font-size:11.5px;color:var(--ink-soft)">${rec ? `In ${fmtTime(rec.checkIn)} · Out ${fmtTime(rec.checkOut)}` : (hol ? 'Holiday' : 'Not marked')}</div></div>
          <div style="display:flex;gap:6px">
            <button class="btn ${rec && rec.status === 'present' ? 'on' : ''}" data-act="mark" data-emp="${emp.id}" data-date="${date}" data-status="present">P</button>
            <button class="btn ${rec && rec.status === 'absent' ? 'on' : ''}" data-act="mark" data-emp="${emp.id}" data-date="${date}" data-status="absent">A</button>
            <button class="btn ${rec && rec.status === 'leave' ? 'on' : ''}" data-act="mark" data-emp="${emp.id}" data-date="${date}" data-status="leave">L</button>
            ${rec ? `<button class="btn" data-act="clearmark" data-emp="${emp.id}" data-date="${date}">Clear</button>` : ''}
          </div></div>`;
      }).join('')}
  </div>`;
}

function renderAdminDashboard() {
  const emps = S.db.employees || [];
  if (emps.length === 0) return `<div class="card"><p class="empty">No employees yet. Add someone from the Roster tab.</p></div>`;
  if (!S.dashEmpId || !emps.find((e) => e.id === S.dashEmpId)) S.dashEmpId = emps[0].id;
  const emp = emps.find((e) => e.id === S.dashEmpId);
  const mk = S.dashMonth || monthKey(todayISO());
  const today = todayISO();
  const nDays = daysInMonth(mk);
  const monthHolidays = holidayList().filter((h) => monthKey(h.date) === mk);
  const holidayDates = new Set(monthHolidays.map((h) => h.date));
  const recs = (S.db.attendance || []).filter((r) => r.employeeId === emp.id && monthKey(r.date) === mk);
  const statRecs = recs.filter((r) => !holidayDates.has(r.date));
  const p = statRecs.filter((r) => r.status === 'present').length;
  const a = statRecs.filter((r) => r.status === 'absent').length;
  const l = statRecs.filter((r) => r.status === 'leave').length;
  const marked = statRecs.length;
  const workingDays = nDays - monthHolidays.length;

  const days = [];
  for (let d = 1; d <= nDays; d++) {
    const date = `${mk}-${String(d).padStart(2, '0')}`;
    const rec = recs.find((r) => r.date === date);
    const isFuture = date > today;
    const hol = holidayDates.has(date) ? monthHolidays.find((h) => h.date === date) : null;
    days.push({ date, d, dow: dowShort(date), rec, isFuture, hol });
  }

  const isCurrentOrFutureMonth = mk >= monthKey(today);
  const empLeaves = (S.db.leaves || []).filter((l) => l.employeeId === emp.id).sort((a, b) => (a.from < b.from ? 1 : -1));
  const leaveApproved = empLeaves.filter((l) => l.status === 'approved').length;
  const leavePending = empLeaves.filter((l) => l.status === 'pending').length;
  const leaveRejected = empLeaves.filter((l) => l.status === 'rejected').length;

  return `<div class="card">
    <div class="row" style="align-items:center;flex-wrap:wrap">
      <div><div class="card-title" style="margin:0">${esc(emp.name)}</div>
        <div style="font-size:12px;color:var(--ink-soft)">${esc(emp.designation)} · <span class="points-pill">${emp.points || 0} pts</span></div></div>
      <div class="field" style="width:180px;margin:0">
        <select id="dash-emp">
          ${emps.map((e) => `<option value="${e.id}" ${e.id === emp.id ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}
        </select>
      </div>
    </div>
    <div class="grid2">
      <div class="field"><label>Joining date</label><input type="date" id="dp-joined" data-emp="${emp.id}" value="${emp.joinedDate}" max="${todayISO()}" /></div>
      <div class="field"><label>Monthly salary</label><input id="dp-salary" data-emp="${emp.id}" inputmode="numeric" value="${emp.salary || 0}" /></div>
    </div>
    <div class="field" style="max-width:220px"><label>Paid leaves allowed / month</label><input id="dp-paidleaves" data-emp="${emp.id}" type="number" min="0" value="${emp.paidLeavesPerMonth || 0}" /></div>
    <button class="btn" id="dp-save">Save profile</button>
  </div>

  <div class="card"><div class="card-title">Salary — ${monthLabel(mk)}</div>
    ${(() => {
      const sal = calcSalary(emp, mk);
      return `
      <div class="row" style="border-bottom:none;flex-wrap:wrap">
        <div class="mono" style="display:flex;gap:14px;font-size:13px;flex-wrap:wrap">
          <span>Base ${fmtMoney(sal.baseSalary)}</span>
          <span style="color:var(--ink-soft)">${fmtMoney(sal.perDay)}/day</span>
        </div>
      </div>
      <div class="row" style="border-bottom:none;flex-wrap:wrap">
        <div class="mono" style="display:flex;gap:14px;font-size:12.5px;flex-wrap:wrap;color:var(--ink-soft)">
          <span style="color:var(--absent)">${sal.absentDays} absent</span>
          <span style="color:var(--leave)">${sal.leaveDays} leave (${sal.paidLeavesUsed} paid / ${sal.unpaidLeaveDays} unpaid)</span>
          <span>quota ${sal.paidLeaveAllowed}/mo</span>
        </div>
      </div>
      ${sal.deduction > 0 ? `<div style="background:var(--paper);border:1px solid var(--border);border-radius:6px;padding:8px 12px;margin:8px 0;font-size:13px">
        ⚠️ ${sal.deductionDays} unpaid day${sal.deductionDays > 1 ? 's' : ''} → automatic deduction of <strong>${fmtMoney(sal.deduction)}</strong></div>` : ''}
      <div class="row" style="border-bottom:none;align-items:center">
        <div class="subtitle" style="margin:0">Payable salary</div>
        <div style="font-family:'Fraunces',serif;font-weight:900;font-size:26px;color:${sal.deduction > 0 ? 'var(--danger)' : 'var(--gold)'}">${fmtMoney(sal.payable)}</div>
      </div>`;
    })()}
  </div>

  <div class="card"><div class="card-title">Leave record</div>
    <div class="row" style="border-bottom:none">
      <div class="mono" style="display:flex;gap:14px;font-size:13px">
        <span style="color:var(--present)">${leaveApproved} approved</span>
        <span style="color:var(--leave)">${leavePending} pending</span>
        <span style="color:var(--danger)">${leaveRejected} rejected</span>
      </div>
    </div>
    ${empLeaves.length === 0 ? '<p class="empty">No leave requests yet.</p>' : empLeaves.slice(0, 6).map((lv) => `
      <div class="row">
        <div style="font-size:13px">${fmtDate(lv.from)} – ${fmtDate(lv.to)}<div style="font-size:11.5px;color:var(--ink-soft)">${esc(lv.reason)}</div></div>
        <span class="badge ${lv.status}">${lv.status}</span>
      </div>`).join('')}
  </div>

  <div class="card">
    <div class="row" style="align-items:center">
      <button class="btn" data-act="dash-prev">‹ Prev</button>
      <div style="font-weight:600;font-size:14px">${monthLabel(mk)}</div>
      <button class="btn" data-act="dash-next" ${isCurrentOrFutureMonth ? 'disabled' : ''}>Next ›</button>
    </div>
    <div class="row" style="align-items:center;border-bottom:none;flex-wrap:wrap">
      <div class="mono" style="display:flex;gap:14px;font-size:13px;flex-wrap:wrap">
        <span style="color:var(--present)">${p}P</span><span style="color:var(--absent)">${a}A</span><span style="color:var(--leave)">${l}L</span>
        <span style="color:var(--ink-soft)">${workingDays - marked} unmarked</span>
        ${monthHolidays.length ? `<span style="color:var(--ink-soft)">${monthHolidays.length} holiday${monthHolidays.length > 1 ? 's' : ''}</span>` : ''}
      </div>
    </div>
    ${days.map((day) => `
      <div class="row">
        <div><div style="font-weight:600;font-size:13.5px">${day.dow} ${day.d}${day.hol ? ` · 🎉 ${esc(day.hol.name)}` : ''}</div>
          <div class="mono" style="font-size:11px;color:var(--ink-soft)">${day.rec ? `In ${fmtTime(day.rec.checkIn)} · Out ${fmtTime(day.rec.checkOut)}` : (day.isFuture ? 'Upcoming' : (day.hol ? 'Holiday' : 'Not marked'))}</div></div>
        <div style="display:flex;gap:6px">
          <button class="btn ${day.rec && day.rec.status === 'present' ? 'on' : ''}" ${day.isFuture ? 'disabled' : ''} data-act="mark" data-emp="${emp.id}" data-date="${day.date}" data-status="present">P</button>
          <button class="btn ${day.rec && day.rec.status === 'absent' ? 'on' : ''}" ${day.isFuture ? 'disabled' : ''} data-act="mark" data-emp="${emp.id}" data-date="${day.date}" data-status="absent">A</button>
          <button class="btn ${day.rec && day.rec.status === 'leave' ? 'on' : ''}" ${day.isFuture ? 'disabled' : ''} data-act="mark" data-emp="${emp.id}" data-date="${day.date}" data-status="leave">L</button>
          ${day.rec ? `<button class="btn" data-act="clearmark" data-emp="${emp.id}" data-date="${day.date}">Clear</button>` : ''}
        </div>
      </div>`).join('')}
  </div>`;
}

function renderAdminRoster() {
  const emps = S.db.employees || [];
  return `<div class="card"><div class="card-title">Add employee</div>
    <div class="grid2">
      <div class="field"><label>Name</label><input id="ne-name" value="${esc(S.newEmp.name)}" placeholder="Employee's name" /></div>
      <div class="field"><label>Designation</label><input id="ne-desig" list="desig-list" value="${esc(S.newEmp.designation)}" placeholder="e.g. Editor" /></div>
    </div>
    <datalist id="desig-list">${designationList().map((d) => `<option value="${esc(d)}">`).join('')}</datalist>
    <div class="grid2">
      <div class="field" style="max-width:160px"><label>4-digit PIN</label><input id="ne-pin" maxlength="4" inputmode="numeric" value="${esc(S.newEmp.pin)}" placeholder="1234" /></div>
      <div class="field" style="max-width:160px"><label>Monthly salary</label><input id="ne-salary" inputmode="numeric" value="${esc(S.newEmp.salary)}" placeholder="e.g. 25000" /></div>
    </div>
    <div class="field" style="max-width:220px"><label>Paid leaves allowed / month</label><input id="ne-paidleaves" type="number" min="0" value="${S.newEmp.paidLeavesPerMonth || 0}" /></div>
    <button class="btn btn-primary" id="add-emp">Add to roster</button>
  </div>
  <div class="card"><div class="card-title">Roster (${emps.length})</div>
    ${emps.length === 0 ? '<p class="empty">Nobody on the roster yet.</p>' : emps.map((e) => `
      <div class="row" style="align-items:center;flex-wrap:wrap;gap:8px">
        <div style="font-size:12px;color:var(--ink-soft);width:100%">joined ${fmtDate(e.joinedDate)} · <span class="points-pill">${e.points || 0} pts</span></div>
        <input class="emp-name" data-emp="${e.id}" value="${esc(e.name)}" placeholder="Name" style="max-width:150px" title="Name" />
        <input class="emp-desig" data-emp="${e.id}" list="desig-list" value="${esc(e.designation)}" style="max-width:140px" title="Designation" />
        <input class="emp-salary" data-emp="${e.id}" inputmode="numeric" value="${e.salary || 0}" style="max-width:110px" title="Monthly salary" />
        <input class="emp-paidleaves" data-emp="${e.id}" type="number" min="0" value="${e.paidLeavesPerMonth || 0}" style="max-width:70px" title="Paid leaves allowed per month" />
        <input class="emp-pin" data-emp="${e.id}" maxlength="4" inputmode="numeric" value="" placeholder="New PIN" style="max-width:100px" title="Leave blank to keep current PIN" />
        <div style="display:flex;gap:6px">
          <button class="btn" data-act="save-emp" data-emp="${e.id}">Save</button>
          <button class="btn-icon" data-act="rmemp" data-emp="${e.id}" title="Remove">Remove</button>
        </div></div>`).join('')}
    <p class="empty" style="font-size:11.5px;margin-top:8px">Leave the PIN box blank to keep an employee's current PIN unchanged. "Paid leaves/month" sets how many leave days per month are unpaid-free before salary starts getting deducted.</p>
  </div>`;
}

function designationList() {
  return [...new Set((S.db.employees || []).map((e) => e.designation).filter(Boolean))];
}

function renderAdminTasks() {
  const templates = (S.db.templates || []).filter((t) => t.active !== false);
  const date = todayISO();
  const emps = S.db.employees || [];
  return `<div class="card"><div class="card-title">Add task for a designation</div>
    <div class="grid2">
      <div class="field"><label>Designation</label><input id="nt-desig" list="desig-list" value="${esc(S.newTemplate.designation)}" placeholder="e.g. Editor" /></div>
      <div class="field"><label>Points</label><input id="nt-points" type="number" value="${S.newTemplate.points}" min="0" /></div>
    </div>
    <datalist id="desig-list">${designationList().map((d) => `<option value="${esc(d)}">`).join('')}</datalist>
    <div class="field"><label>Task</label><input id="nt-title" value="${esc(S.newTemplate.title)}" placeholder="e.g. Edit and post one reel" /></div>
    <button class="btn btn-primary" id="add-template">Add daily task</button>
    <p class="empty" style="font-size:11.5px;margin-top:10px">This task auto-appears every day for every employee with this designation.</p>
  </div>
  <div class="card"><div class="card-title">Active daily tasks</div>
    ${templates.length === 0 ? '<p class="empty">No task templates yet.</p>' : templates.map((t) => `
      <div class="row"><div><div style="font-weight:600;font-size:14px">${esc(t.title)}</div>
        <div style="font-size:12px;color:var(--ink-soft)">${esc(t.designation)} · <span class="points-pill">${t.points} pts</span></div></div>
        <button class="btn-icon" data-act="rmtemplate" data-tpl="${t.id}">Remove</button></div>`).join('')}
  </div>
  <div class="card"><div class="card-title">Today's completion</div>
    ${emps.length === 0 ? '<p class="empty">No employees yet.</p>' : emps.map((emp) => {
      const tasks = (S.db.tasks || []).filter((t) => t.employeeId === emp.id && t.date === date);
      return `<div style="margin-bottom:14px"><div style="font-weight:600;font-size:13.5px;margin-bottom:4px">${esc(emp.name)}</div>
        ${tasks.length === 0 ? '<p class="empty" style="padding:4px 0">No tasks for today.</p>' : tasks.map((t) => `
          <div class="task-row ${t.completed ? 'done' : ''}">
            <input type="checkbox" class="task-check" data-act="toggletask" data-task="${t.id}" ${t.completed ? 'checked' : ''} />
            <div class="task-title" style="flex:1;font-size:13px">${esc(t.title)}</div>
            <span class="points-pill" style="font-size:11.5px">${t.points} pts</span>
          </div>`).join('')}</div>`;
    }).join('')}
  </div>`;
}

function renderAdminSummary() {
  const mk = monthKey(todayISO());
  const emps = S.db.employees || [];
  const holidayDates = new Set(holidayList().filter((h) => monthKey(h.date) === mk).map((h) => h.date));
  return `<div class="card"><div class="card-title">This month</div>
    ${emps.length === 0 ? '<p class="empty">No employees yet.</p>' : emps.map((emp) => {
      const recs = (S.db.attendance || []).filter((r) => r.employeeId === emp.id && monthKey(r.date) === mk && !holidayDates.has(r.date));
      const p = recs.filter((r) => r.status === 'present').length;
      const a = recs.filter((r) => r.status === 'absent').length;
      const l = recs.filter((r) => r.status === 'leave').length;
      const sal = calcSalary(emp, mk);
      return `<div class="row" style="align-items:flex-start"><div style="font-weight:600;font-size:14px">${esc(emp.name)}</div>
        <div style="text-align:right">
          <div class="mono" style="display:flex;gap:14px;justify-content:flex-end">
            <span style="color:var(--present)">${p}P</span><span style="color:var(--absent)">${a}A</span><span style="color:var(--leave)">${l}L</span>
          </div>
          <div style="font-size:12.5px;margin-top:3px">
            ${sal.deduction > 0 ? `<span style="color:var(--danger)">-${fmtMoney(sal.deduction)}</span> · ` : ''}
            <span style="font-weight:600">${fmtMoney(sal.payable)} payable</span>
          </div>
        </div></div>`;
    }).join('')}
  </div>`;
}

function pendingLeaves() { return (S.db.leaves || []).filter((l) => l.status === 'pending'); }
function renderAdminLeaves() {
  const pending = pendingLeaves();
  const decided = (S.db.leaves || []).filter((l) => l.status !== 'pending');
  return `<div class="card"><div class="card-title">Pending requests</div>
    ${pending.length === 0 ? '<p class="empty">Nothing waiting on you.</p>' : pending.map((l) => {
      const emp = empById(l.employeeId);
      return `<div class="row" style="align-items:flex-start"><div>
        <div style="font-weight:600;font-size:14px">${esc(emp ? emp.name : 'Unknown')}</div>
        <div style="font-size:12.5px;color:var(--ink-soft);margin-top:2px">${fmtDate(l.from)} – ${fmtDate(l.to)}</div>
        <div style="font-size:12.5px;margin-top:3px">${esc(l.reason)}</div></div>
        <div style="display:flex;gap:6px">
          <button class="btn" data-act="leave-decide" data-leave="${l.id}" data-approve="1">Approve</button>
          <button class="btn" data-act="leave-decide" data-leave="${l.id}" data-approve="0">Reject</button>
        </div></div>`;
    }).join('')}
  </div>
  ${decided.length ? `<div class="card"><div class="card-title">History</div>
    ${decided.map((l) => { const emp = empById(l.employeeId); return `<div class="row">
      <div style="font-size:13px">${esc(emp ? emp.name : 'Unknown')} · ${fmtDate(l.from)}–${fmtDate(l.to)}</div>
      <span class="badge ${l.status}">${l.status}</span></div>`; }).join('')}</div>` : ''}`;
}

function renderAdminHolidays() {
  const holidays = holidayList();
  return `<div class="card"><div class="card-title">Add festival / holiday</div>
    <div class="grid2">
      <div class="field"><label>Date</label><input type="date" id="nh-date" value="${S.newHoliday.date}" /></div>
      <div class="field"><label>Festival / holiday name</label><input id="nh-name" value="${esc(S.newHoliday.name)}" placeholder="e.g. Diwali" /></div>
    </div>
    <button class="btn btn-primary" id="add-holiday">Add holiday</button>
  </div>
  <div class="card"><div class="card-title">Holidays (${holidays.length})</div>
    <p class="empty" style="padding:0 0 10px">Days marked here are excluded from absent/unmarked counts in the Dashboard and Excel exports.</p>
    ${holidays.length === 0 ? '<p class="empty">No festivals or holidays added yet.</p>' : holidays.map((h) => `
      <div class="row" style="align-items:center;flex-wrap:wrap;gap:8px">
        <input type="date" class="hol-date" data-hol="${h.id}" value="${h.date}" style="max-width:150px" />
        <input class="hol-name" data-hol="${h.id}" value="${esc(h.name)}" style="flex:1;min-width:120px" />
        <div style="display:flex;gap:6px">
          <button class="btn" data-act="save-holiday" data-hol="${h.id}">Save</button>
          <button class="btn-icon" data-act="rmholiday" data-hol="${h.id}">Remove</button>
        </div>
      </div>`).join('')}
  </div>`;
}

function renderAdminRewards() {
  const emps = [...(S.db.employees || [])].sort((a, b) => (b.points || 0) - (a.points || 0));
  return `<div class="card"><div class="card-title">Leaderboard</div>
    ${emps.length === 0 ? '<p class="empty">No employees yet.</p>' : emps.map((e, i) => `
      <div class="row"><div style="font-size:13.5px"><span class="mono" style="color:var(--ink-soft);margin-right:8px">#${i + 1}</span>${esc(e.name)}</div>
      <span class="points-pill">${e.points || 0} pts</span></div>`).join('')}
  </div>
  <div class="card"><div class="card-title">Award or deduct points</div>
    <div class="grid2">
      <div class="field"><label>Employee</label><select id="adj-emp">
        <option value="">Select</option>${emps.map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}</select></div>
      <div class="field"><label>Points (use minus to deduct)</label><input id="adj-delta" type="number" value="5" /></div>
    </div>
    <div class="field"><label>Reason</label><input id="adj-reason" placeholder="e.g. Great client feedback" /></div>
    <button class="btn btn-primary" id="adj-submit">Apply</button>
  </div>`;
}

function renderAdminProfile() {
  const name = S.adminProfileForm.name || (S.db.admin && S.db.admin.name) || 'Admin';
  return `<div class="card"><div class="card-title">Admin profile</div>
    <div class="field"><label>Display name</label><input id="ap-name" value="${esc(name)}" placeholder="Admin" /></div>
    <button class="btn" id="ap-save-name">Save name</button>
    <p class="empty" style="font-size:11.5px;margin-top:8px">Enter your current PIN in the box below to confirm this change.</p>
  </div>
  <div class="card"><div class="card-title">Change password (PIN)</div>
    <div class="field"><label>Current PIN</label><input id="ap-current" maxlength="4" inputmode="numeric" type="password" value="${esc(S.adminProfileForm.currentPin)}" placeholder="••••" /></div>
    <div class="grid2">
      <div class="field"><label>New PIN</label><input id="ap-new" maxlength="4" inputmode="numeric" type="password" value="${esc(S.adminProfileForm.newPin)}" placeholder="4 digits" /></div>
      <div class="field"><label>Confirm new PIN</label><input id="ap-confirm" maxlength="4" inputmode="numeric" type="password" value="${esc(S.adminProfileForm.confirmPin)}" placeholder="4 digits" /></div>
    </div>
    <button class="btn btn-primary" id="ap-save-pin">Update PIN</button>
    ${S.adminProfileMsg ? `<p class="${S.adminProfileMsg.ok ? 'empty' : 'err'}" style="margin-top:10px">${esc(S.adminProfileMsg.text)}</p>` : ''}
  </div>
  ${renderOfficeLocationCard()}`;
}

function renderOfficeLocationCard() {
  const cur = S.db.officeLocation;
  const lat = S.officeLocForm.lat || (cur ? String(cur.lat) : '');
  const lng = S.officeLocForm.lng || (cur ? String(cur.lng) : '');
  const radiusValue = S.officeLocForm.radiusValue || (cur ? String(cur.radiusMeters) : '100');
  const radiusUnit = S.officeLocForm.radiusUnit || 'm';
  const mapUrl = (lat && lng) ? `https://www.google.com/maps?q=${encodeURIComponent(lat)},${encodeURIComponent(lng)}` : '';
  return `<div class="card"><div class="card-title">Office location (punch geofence)</div>
    <p class="empty" style="font-size:11.5px;margin-bottom:10px">
      ${cur ? `Currently ON — employees must be within <b>${formatRadius(cur.radiusMeters)}</b> of the saved location to punch in/out.` : 'Currently OFF — employees can punch in/out from anywhere.'}
    </p>
    <button class="btn" id="ol-use-my-location">Use my current location</button>
    <p class="empty" style="font-size:11px;margin:6px 0 12px">Stand at the office and tap this to fill the coordinates below, or type them in manually.</p>
    <div class="grid2">
      <div class="field"><label>Latitude</label><input id="ol-lat" inputmode="decimal" value="${esc(lat)}" placeholder="e.g. 19.2952" /></div>
      <div class="field"><label>Longitude</label><input id="ol-lng" inputmode="decimal" value="${esc(lng)}" placeholder="e.g. 72.8544" /></div>
    </div>
    ${mapUrl ? `<p style="margin:2px 0 12px"><a href="${mapUrl}" target="_blank" rel="noopener" style="font-size:12px">📍 View this location on Google Maps</a></p>` : ''}
    <div class="field">
      <label>Allowed radius</label>
      <div style="display:flex;gap:8px">
        <input id="ol-radius" inputmode="decimal" value="${esc(radiusValue)}" placeholder="100" style="flex:1;min-width:0" />
        <select id="ol-radius-unit" style="flex:0 0 110px;width:110px">
          <option value="m" ${radiusUnit === 'm' ? 'selected' : ''}>meters</option>
          <option value="km" ${radiusUnit === 'km' ? 'selected' : ''}>kilometers</option>
        </select>
      </div>
      <p class="empty" style="font-size:11px;margin-top:6px">Min 10m, max 5km. Example: type 100 + meters, or 1.5 + kilometers.</p>
    </div>
    <button class="btn btn-primary" id="ol-save">Save geofence</button>
    ${cur ? `<button class="btn-icon" id="ol-disable" style="margin-left:8px">Turn off geofence</button>` : ''}
    <p class="empty" style="font-size:11px;margin-top:10px">
      Note: this uses the employee's device GPS/WiFi location — accuracy varies (a few meters outdoors on phones,
      much less precise on some laptops/desktops). Set the radius generously (100m+) to avoid false rejections,
      and note that this is a helpful check, not a foolproof one (location can be spoofed).
    </p>
    ${S.officeLocMsg ? `<p class="${S.officeLocMsg.ok ? 'empty' : 'err'}" style="margin-top:10px">${esc(S.officeLocMsg.text)}</p>` : ''}
  </div>`;
}

// ---------- EMPLOYEE ----------
function renderEmployee() {
  const tabs = [['punch', 'Punch'], ['tasks', 'Tasks'], ['history', 'My history'], ['leave', 'Leave'], ['rewards', 'Rewards'], ['profile', 'Profile']];
  return `<div class="tabs">${tabs.map(([k, l]) => `<button class="tab ${S.empTab === k ? 'active' : ''}" data-tab="${k}">${l}</button>`).join('')}</div>
    ${S.empTab === 'punch' ? renderEmpPunch() : ''}
    ${S.empTab === 'tasks' ? renderEmpTasks() : ''}
    ${S.empTab === 'history' ? renderEmpHistory() : ''}
    ${S.empTab === 'leave' ? renderEmpLeave() : ''}
    ${S.empTab === 'rewards' ? renderEmpRewards() : ''}
    ${S.empTab === 'profile' ? renderEmpProfile() : ''}`;
}

function renderEmpProfile() {
  const me = empById(S.session.id) || {};
  const name = S.empProfileForm.name || me.name || '';
  return `<div class="card"><div class="card-title">My profile</div>
    <div class="field"><label>Display name</label><input id="ep-name" value="${esc(name)}" /></div>
    <div class="field"><label>Designation</label><input value="${esc(me.designation || '')}" disabled /></div>
    <button class="btn" id="ep-save-name">Save name</button>
    <p class="empty" style="font-size:11.5px;margin-top:8px">Enter your current PIN in the box below to confirm this change.</p>
  </div>
  <div class="card"><div class="card-title">Change my PIN</div>
    <div class="field"><label>Current PIN</label><input id="ep-current" maxlength="4" inputmode="numeric" type="password" value="${esc(S.empProfileForm.currentPin)}" placeholder="••••" /></div>
    <div class="grid2">
      <div class="field"><label>New PIN</label><input id="ep-new" maxlength="4" inputmode="numeric" type="password" value="${esc(S.empProfileForm.newPin)}" placeholder="4 digits" /></div>
      <div class="field"><label>Confirm new PIN</label><input id="ep-confirm" maxlength="4" inputmode="numeric" type="password" value="${esc(S.empProfileForm.confirmPin)}" placeholder="4 digits" /></div>
    </div>
    <button class="btn btn-primary" id="ep-save-pin">Update PIN</button>
    ${S.empProfileMsg ? `<p class="${S.empProfileMsg.ok ? 'empty' : 'err'}" style="margin-top:10px">${esc(S.empProfileMsg.text)}</p>` : ''}
  </div>`;
}

function myTodayRec() { return (S.db.attendance || []).find((a) => a.employeeId === S.session.id && a.date === todayISO()); }

async function doPunch(type) {
  S.punchBusy = true;
  S.punchMsg = null;
  render();
  const geofenceOn = !!(S.db.officeLocation && S.db.officeLocation.lat != null);
  let loc = {};
  try {
    if (geofenceOn) {
      loc = await getLocation();
    }
    await api('/api/punch', 'POST', { employeeId: S.session.id, type, lat: loc.lat, lng: loc.lng, accuracy: loc.accuracy });
    S.punchBusy = false;
    S.punchMsg = null;
    await loadState();
  } catch (e) {
    S.punchBusy = false;
    S.punchMsg = { ok: false, text: e.message };
    render();
  }
}
function renderEmpPunch() {
  const rec = myTodayRec();
  let btn;
  if (S.punchBusy) btn = `<button class="punch-btn" disabled>Checking location…</button>`;
  else if (!rec || !rec.checkIn) btn = `<button class="punch-btn" id="punch-in">Punch in</button>`;
  else if (!rec.checkOut) btn = `<button class="punch-btn punched" id="punch-out">Punch out</button>`;
  else btn = `<div class="punch-btn punched" style="cursor:default">Day closed</div>`;
  const geofenceOn = !!(S.db.officeLocation && S.db.officeLocation.lat != null);
  return `<div class="card punch-face">
    <div class="subtitle" style="margin-bottom:14px">${new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })}</div>
    ${btn}
    <div class="time-lg">In: ${fmtTime(rec && rec.checkIn)} &nbsp;·&nbsp; Out: ${fmtTime(rec && rec.checkOut)}</div>
    ${geofenceOn ? `<p class="empty" style="font-size:11.5px;margin-top:10px">You must be within ${formatRadius(S.db.officeLocation.radiusMeters)} of the office to punch in/out.</p>` : ''}
    ${S.punchMsg ? `<p class="${S.punchMsg.ok ? 'empty' : 'err'}" style="margin-top:10px">${esc(S.punchMsg.text)}</p>` : ''}
  </div>`;
}

function renderEmpTasks() {
  const date = todayISO();
  const tasks = (S.db.tasks || []).filter((t) => t.employeeId === S.session.id && t.date === date);
  return `<div class="card"><div class="card-title">Today's tasks</div>
    ${tasks.length === 0 ? '<p class="empty">No tasks assigned for today.</p>' : tasks.map((t) => `
      <div class="task-row ${t.completed ? 'done' : ''}">
        <input type="checkbox" class="task-check" data-act="toggletask" data-task="${t.id}" ${t.completed ? 'checked' : ''} />
        <div class="task-title" style="flex:1;font-size:13.5px">${esc(t.title)}</div>
        <span class="points-pill" style="font-size:11.5px">${t.points} pts</span>
      </div>`).join('')}
  </div>`;
}

function renderEmpHistory() {
  const me = empById(S.session.id) || {};
  const mk = monthKey(todayISO());
  const sal = calcSalary(me, mk);
  const list = (S.db.attendance || []).filter((r) => r.employeeId === S.session.id).sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 30);
  return `${me.salary ? `<div class="card"><div class="card-title">Salary — ${monthLabel(mk)}</div>
    <div class="mono" style="display:flex;gap:14px;font-size:12.5px;flex-wrap:wrap;color:var(--ink-soft)">
      <span style="color:var(--absent)">${sal.absentDays} absent</span>
      <span style="color:var(--leave)">${sal.leaveDays} leave (${sal.paidLeavesUsed} paid / ${sal.unpaidLeaveDays} unpaid)</span>
      <span>quota ${sal.paidLeaveAllowed}/mo</span>
    </div>
    ${sal.deduction > 0 ? `<div style="background:var(--paper);border:1px solid var(--border);border-radius:6px;padding:8px 12px;margin:8px 0;font-size:13px">
      ⚠️ ${sal.deductionDays} unpaid day${sal.deductionDays > 1 ? 's' : ''} → deduction of <strong>${fmtMoney(sal.deduction)}</strong></div>` : ''}
    <div class="row" style="border-bottom:none;align-items:center">
      <div class="subtitle" style="margin:0">Payable this month</div>
      <div style="font-family:'Fraunces',serif;font-weight:900;font-size:24px;color:${sal.deduction > 0 ? 'var(--danger)' : 'var(--gold)'}">${fmtMoney(sal.payable)}</div>
    </div>
  </div>` : ''}
  <div class="card"><div class="card-title">Last 30 marked days</div>
    ${list.length === 0 ? '<p class="empty">Nothing recorded yet.</p>' : list.map((r) => `
      <div class="row"><div style="font-size:13.5px">${fmtDate(r.date)}</div>
        <div style="display:flex;gap:10px;align-items:center">
          ${r.status === 'present' ? `<span class="mono" style="font-size:11.5px;color:var(--ink-soft)">${fmtTime(r.checkIn)}–${fmtTime(r.checkOut)}</span>` : ''}
          <span class="badge ${r.status}">${r.status}</span></div></div>`).join('')}
  </div>`;
}

function renderEmpLeave() {
  const mine = (S.db.leaves || []).filter((l) => l.employeeId === S.session.id).sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1));
  return `<div class="card"><div class="card-title">Request leave</div>
    <div class="grid2">
      <div class="field"><label>From</label><input type="date" id="lv-from" value="${S.leaveForm.from}" /></div>
      <div class="field"><label>To</label><input type="date" id="lv-to" value="${S.leaveForm.to}" min="${S.leaveForm.from}" /></div>
    </div>
    <div class="field"><label>Reason</label><textarea id="lv-reason">${esc(S.leaveForm.reason)}</textarea></div>
    <button class="btn btn-primary" id="lv-submit">Submit request</button>
  </div>
  <div class="card"><div class="card-title">Your requests</div>
    ${mine.length === 0 ? '<p class="empty">No requests yet.</p>' : mine.map((l) => `
      <div class="row" style="align-items:flex-start"><div><div style="font-size:13.5px">${fmtDate(l.from)} – ${fmtDate(l.to)}</div>
      <div style="font-size:12px;color:var(--ink-soft);margin-top:2px">${esc(l.reason)}</div></div>
      <span class="badge ${l.status}">${l.status}</span></div>`).join('')}
  </div>`;
}

function renderEmpRewards() {
  const me = empById(S.session.id) || {};
  const log = (S.db.pointsLog || []).filter((p) => p.employeeId === S.session.id).sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 30);
  return `<div class="card" style="text-align:center"><div class="subtitle">Your points</div>
    <div style="font-family:'Fraunces',serif;font-weight:900;font-size:38px;color:var(--gold)">${me.points || 0}</div></div>
  <div class="card"><div class="card-title">Recent activity</div>
    ${log.length === 0 ? '<p class="empty">No activity yet.</p>' : log.map((p) => `
      <div class="row"><div style="font-size:13px">${esc(p.reason)}</div>
      <span class="points-pill">${p.delta > 0 ? '+' : ''}${p.delta}</span></div>`).join('')}
  </div>`;
}

// ---------- ACTIONS ----------
function bindActions() {
  const q = (id) => document.getElementById(id);
  document.querySelectorAll('[data-act="mark"]').forEach((el) => {
    el.onclick = async () => { await api('/api/attendance', 'POST', { employeeId: el.dataset.emp, date: el.dataset.date || todayISO(), status: el.dataset.status }); await loadState(); };
  });
  document.querySelectorAll('[data-act="clearmark"]').forEach((el) => {
    el.onclick = async () => { await api('/api/attendance/clear', 'POST', { employeeId: el.dataset.emp, date: el.dataset.date || todayISO() }); await loadState(); };
  });
  if (q('att-date')) q('att-date').onchange = (e) => { S.adminAttDate = e.target.value || todayISO(); render(); };
  if (q('dash-emp')) q('dash-emp').onchange = (e) => { S.dashEmpId = e.target.value; render(); };
  if (q('dp-save')) q('dp-save').onclick = async () => {
    const joinedEl = q('dp-joined'), salaryEl = q('dp-salary'), paidLeavesEl = q('dp-paidleaves');
    const id = joinedEl.dataset.emp;
    await api('/api/employees/' + id, 'PUT', { joinedDate: joinedEl.value, salary: salaryEl.value.trim(), paidLeavesPerMonth: paidLeavesEl.value.trim() });
    await loadState();
  };
  document.querySelectorAll('[data-act="dash-prev"]').forEach((el) => {
    el.onclick = () => { S.dashMonth = shiftMonth(S.dashMonth || monthKey(todayISO()), -1); render(); };
  });
  document.querySelectorAll('[data-act="dash-next"]').forEach((el) => {
    el.onclick = () => {
      const next = shiftMonth(S.dashMonth || monthKey(todayISO()), 1);
      if (next > monthKey(todayISO())) return;
      S.dashMonth = next;
      render();
    };
  });
  document.querySelectorAll('[data-act="rmemp"]').forEach((el) => {
    el.onclick = async () => { if (confirm('Remove this employee and their records?')) { await api('/api/employees/' + el.dataset.emp, 'DELETE'); await loadState(); } };
  });
  document.querySelectorAll('[data-act="rmtemplate"]').forEach((el) => {
    el.onclick = async () => { await api('/api/templates/' + el.dataset.tpl, 'DELETE'); await loadState(); };
  });
  document.querySelectorAll('[data-act="toggletask"]').forEach((el) => {
    el.onchange = async () => { await api('/api/tasks/' + el.dataset.task + '/toggle', 'POST'); await loadState(); };
  });
  document.querySelectorAll('[data-act="leave-decide"]').forEach((el) => {
    el.onclick = async () => { await api('/api/leaves/' + el.dataset.leave + '/decide', 'POST', { approve: el.dataset.approve === '1' }); await loadState(); };
  });
  if (q('add-holiday')) q('add-holiday').onclick = async () => {
    const date = q('nh-date').value, name = q('nh-name').value.trim();
    if (!date || !name) return alert('Enter a date and a name for the holiday.');
    await api('/api/holidays', 'POST', { date, name });
    S.newHoliday = { date: todayISO(), name: '' };
    await loadState();
  };
  document.querySelectorAll('[data-act="save-holiday"]').forEach((el) => {
    el.onclick = async () => {
      const id = el.dataset.hol;
      const date = document.querySelector(`.hol-date[data-hol="${id}"]`).value;
      const name = document.querySelector(`.hol-name[data-hol="${id}"]`).value.trim();
      if (!date || !name) return alert('Date and name are required.');
      await api('/api/holidays/' + id, 'PUT', { date, name });
      await loadState();
    };
  });
  document.querySelectorAll('[data-act="rmholiday"]').forEach((el) => {
    el.onclick = async () => { if (confirm('Remove this holiday?')) { await api('/api/holidays/' + el.dataset.hol, 'DELETE'); await loadState(); } };
  });
  if (q('add-emp')) q('add-emp').onclick = async () => {
    const name = q('ne-name').value.trim(), desig = q('ne-desig').value.trim(), pin = q('ne-pin').value.trim(), salary = q('ne-salary').value.trim();
    const paidLeavesPerMonth = q('ne-paidleaves').value.trim();
    if (!name || pin.length !== 4) return alert('Enter name and a 4-digit PIN.');
    await api('/api/employees', 'POST', { name, designation: desig, pin, salary, paidLeavesPerMonth });
    S.newEmp = { name: '', designation: '', pin: '', salary: '', paidLeavesPerMonth: 0 };
    await loadState();
  };
  document.querySelectorAll('[data-act="save-emp"]').forEach((el) => {
    el.onclick = async () => {
      const id = el.dataset.emp;
      const name = document.querySelector(`.emp-name[data-emp="${id}"]`).value.trim();
      const designation = document.querySelector(`.emp-desig[data-emp="${id}"]`).value.trim();
      const salary = document.querySelector(`.emp-salary[data-emp="${id}"]`).value.trim();
      const paidLeavesPerMonth = document.querySelector(`.emp-paidleaves[data-emp="${id}"]`).value.trim();
      const pin = document.querySelector(`.emp-pin[data-emp="${id}"]`).value.trim();
      if (!name) return alert("Name can't be empty.");
      if (pin && !/^\d{4}$/.test(pin)) return alert('PIN must be exactly 4 digits, or leave it blank.');
      const body = { name, designation, salary, paidLeavesPerMonth };
      if (pin) body.pin = pin;
      await api('/api/employees/' + id, 'PUT', body);
      await loadState();
    };
  });
  if (q('add-template')) q('add-template').onclick = async () => {
    const desig = q('nt-desig').value.trim(), title = q('nt-title').value.trim(), points = q('nt-points').value;
    if (!desig || !title) return alert('Enter a designation and task.');
    await api('/api/templates', 'POST', { designation: desig, title, points });
    S.newTemplate = { designation: '', title: '', points: 5 };
    await loadState();
  };
  if (q('adj-submit')) q('adj-submit').onclick = async () => {
    const employeeId = q('adj-emp').value, delta = q('adj-delta').value, reason = q('adj-reason').value.trim();
    if (!employeeId) return alert('Pick an employee.');
    await api('/api/points/adjust', 'POST', { employeeId, delta, reason });
    await loadState();
  };
  if (q('backup-now')) q('backup-now').onclick = async () => { const r = await api('/api/backup', 'POST'); alert('Backup saved: ' + r.file); };
  if (q('exp-scope')) q('exp-scope').onchange = (e) => { S.exportScope = e.target.value; render(); };
  if (q('exp-month')) q('exp-month').onchange = (e) => { S.exportMonth = e.target.value; };
  if (q('exp-year')) q('exp-year').onchange = (e) => { S.exportYear = e.target.value; };
  if (q('export-now')) q('export-now').onclick = () => {
    const params = new URLSearchParams({ scope: S.exportScope });
    if (S.exportScope === 'month') params.set('month', S.exportMonth || monthKey(todayISO()));
    if (S.exportScope === 'year') params.set('year', S.exportYear || String(new Date().getFullYear()));
    window.location.href = '/api/export?' + params.toString();
  };
  if (q('punch-in')) q('punch-in').onclick = () => doPunch('in');
  if (q('punch-out')) q('punch-out').onclick = () => doPunch('out');
  if (q('lv-submit')) q('lv-submit').onclick = async () => {
    const from = q('lv-from').value, to = q('lv-to').value, reason = q('lv-reason').value.trim();
    if (!reason) return alert('Enter a reason.');
    await api('/api/leaves', 'POST', { employeeId: S.session.id, from, to, reason });
    S.leaveForm = { from: todayISO(), to: todayISO(), reason: '' };
    await loadState();
  };

  // Admin: edit own display name
  if (q('ap-save-name')) q('ap-save-name').onclick = async () => {
    const name = q('ap-name').value.trim();
    if (!name) return alert("Name can't be empty.");
    const currentPin = q('ap-current') ? q('ap-current').value.trim() : '';
    if (!currentPin) { S.adminProfileMsg = { ok: false, text: 'Enter your current PIN below to confirm this change.' }; return render(); }
    try {
      await api('/api/admin', 'PUT', { currentPin, name });
      S.adminProfileMsg = { ok: true, text: 'Name updated.' };
      S.adminProfileForm = { name: '', currentPin: '', newPin: '', confirmPin: '' };
      await loadState();
    } catch (e) {
      S.adminProfileMsg = { ok: false, text: e.message };
      render();
    }
  };
  // Admin: change own PIN
  if (q('ap-save-pin')) q('ap-save-pin').onclick = async () => {
    const currentPin = q('ap-current').value.trim();
    const newPin = q('ap-new').value.trim();
    const confirmPin = q('ap-confirm').value.trim();
    if (!currentPin) { S.adminProfileMsg = { ok: false, text: 'Enter your current PIN.' }; return render(); }
    if (!/^\d{4}$/.test(newPin)) { S.adminProfileMsg = { ok: false, text: 'New PIN must be 4 digits.' }; return render(); }
    if (newPin !== confirmPin) { S.adminProfileMsg = { ok: false, text: "New PIN and confirmation don't match." }; return render(); }
    try {
      await api('/api/admin', 'PUT', { currentPin, newPin });
      S.adminProfileMsg = { ok: true, text: 'PIN updated.' };
      S.adminProfileForm = { name: '', currentPin: '', newPin: '', confirmPin: '' };
      await loadState();
    } catch (e) {
      S.adminProfileMsg = { ok: false, text: e.message };
      render();
    }
  };

  // Admin: office geofence settings
  if (q('ol-use-my-location')) q('ol-use-my-location').onclick = async () => {
    S.officeLocMsg = { ok: true, text: 'Getting your current location…' };
    render();
    try {
      const loc = await getLocation();
      S.officeLocForm.lat = String(loc.lat);
      S.officeLocForm.lng = String(loc.lng);
      S.officeLocMsg = { ok: true, text: `Got it (accuracy ~${Math.round(loc.accuracy)}m). Review and Save below.` };
      render();
    } catch (e) {
      S.officeLocMsg = { ok: false, text: e.message };
      render();
    }
  };
  // Keep typed-but-not-yet-saved values around across re-renders (e.g. after
  // switching the unit dropdown) instead of losing what the admin typed.
  if (q('ol-lat')) q('ol-lat').oninput = (e) => { S.officeLocForm.lat = e.target.value; };
  if (q('ol-lng')) q('ol-lng').oninput = (e) => { S.officeLocForm.lng = e.target.value; };
  if (q('ol-radius')) q('ol-radius').oninput = (e) => { S.officeLocForm.radiusValue = e.target.value; };
  if (q('ol-radius-unit')) q('ol-radius-unit').onchange = (e) => {
    S.officeLocForm.radiusValue = q('ol-radius').value.trim();
    S.officeLocForm.radiusUnit = e.target.value;
    render();
  };
  if (q('ol-save')) q('ol-save').onclick = async () => {
    const lat = q('ol-lat').value.trim();
    const lng = q('ol-lng').value.trim();
    const radiusValue = Number(q('ol-radius').value.trim());
    const radiusUnit = q('ol-radius-unit').value;
    const radiusMeters = radiusUnit === 'km' ? radiusValue * 1000 : radiusValue;
    try {
      await api('/api/office-location', 'PUT', { lat: Number(lat), lng: Number(lng), radiusMeters });
      S.officeLocForm = { lat: '', lng: '', radiusValue: '100', radiusUnit: 'm' };
      S.officeLocMsg = { ok: true, text: `Geofence saved: ${formatRadius(radiusMeters)} radius.` };
      await loadState();
    } catch (e) {
      S.officeLocMsg = { ok: false, text: e.message };
      render();
    }
  };
  if (q('ol-disable')) q('ol-disable').onclick = async () => {
    try {
      await api('/api/office-location', 'PUT', { enabled: false });
      S.officeLocForm = { lat: '', lng: '', radiusValue: '100', radiusUnit: 'm' };
      S.officeLocMsg = { ok: true, text: 'Geofence turned off. Punches now allowed from anywhere.' };
      await loadState();
    } catch (e) {
      S.officeLocMsg = { ok: false, text: e.message };
      render();
    }
  };

  // Employee: edit own display name
  if (q('ep-save-name')) q('ep-save-name').onclick = async () => {
    const name = q('ep-name').value.trim();
    if (!name) return alert("Name can't be empty.");
    const currentPin = q('ep-current') ? q('ep-current').value.trim() : '';
    if (!currentPin) { S.empProfileMsg = { ok: false, text: 'Enter your current PIN below to confirm this change.' }; return render(); }
    try {
      await api('/api/employees/' + S.session.id + '/self', 'PUT', { currentPin, name });
      S.empProfileMsg = { ok: true, text: 'Name updated.' };
      S.empProfileForm = { name: '', currentPin: '', newPin: '', confirmPin: '' };
      await loadState();
    } catch (e) {
      S.empProfileMsg = { ok: false, text: e.message };
      render();
    }
  };
  // Employee: change own PIN
  if (q('ep-save-pin')) q('ep-save-pin').onclick = async () => {
    const currentPin = q('ep-current').value.trim();
    const newPin = q('ep-new').value.trim();
    const confirmPin = q('ep-confirm').value.trim();
    if (!currentPin) { S.empProfileMsg = { ok: false, text: 'Enter your current PIN.' }; return render(); }
    if (!/^\d{4}$/.test(newPin)) { S.empProfileMsg = { ok: false, text: 'New PIN must be 4 digits.' }; return render(); }
    if (newPin !== confirmPin) { S.empProfileMsg = { ok: false, text: "New PIN and confirmation don't match." }; return render(); }
    try {
      await api('/api/employees/' + S.session.id + '/self', 'PUT', { currentPin, newPin });
      S.empProfileMsg = { ok: true, text: 'PIN updated.' };
      S.empProfileForm = { name: '', currentPin: '', newPin: '', confirmPin: '' };
      await loadState();
    } catch (e) {
      S.empProfileMsg = { ok: false, text: e.message };
      render();
    }
  };
}

loadLoginInfo();
