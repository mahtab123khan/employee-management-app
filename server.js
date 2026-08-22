// Loads variables from a .env file (if present) into process.env — makes
// local development easier (copy .env.example to .env and edit it) without
// affecting cloud deploys, where env vars are set via the hosting
// provider's dashboard instead and .env normally isn't present.
require('dotenv').config();

const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const XLSX = require('xlsx');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { MongoClient } = require('mongodb');

const app = express();
const PORT = process.env.PORT || 3000;

// On most cloud hosts (Render, Railway, etc.) the app sits behind a reverse
// proxy. This makes req.ip / rate limiting see the real visitor IP instead
// of the proxy's IP.
app.set('trust proxy', 1);

// DATA_DIR/BACKUP_DIR can be pointed at a persistent disk via env vars.
// On platforms with ephemeral filesystems (e.g. Render's free tier), attach
// a persistent volume and set these to its mount path, otherwise db.json
// and backups will be lost on every restart/redeploy.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(__dirname, 'backups');
const DB_FILE = path.join(DATA_DIR, 'db.json');

// Sets the admin PIN the FIRST time the app runs (when db.json doesn't exist
// yet). Change this via the ADMIN_PIN environment variable before first
// launch on a public host - do not leave it as the 1234 default.
const INITIAL_ADMIN_PIN = process.env.ADMIN_PIN || '1234';

// ---------- Storage backend ----------
// If MONGODB_URI is set, all attendance data is stored in MongoDB Atlas
// (survives restarts/redeploys on any hosting plan, including free tiers
// with no persistent disk). If it's not set, data falls back to a local
// data/db.json file - fine for LAN/local use, but lost on redeploy on most
// cloud hosts unless you attach a persistent disk.
const MONGODB_URI = process.env.MONGODB_URI || '';
const MONGODB_DB_NAME = process.env.MONGODB_DB_NAME || 'attendance_app';
let mongoCollection = null; // set once connected, if MONGODB_URI is used

if (!MONGODB_URI) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}
if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });

function defaultDB() {
  return {
    admin: { pin: INITIAL_ADMIN_PIN, name: 'Admin' },
    employees: [],
    templates: [],
    attendance: [],
    tasks: [],
    leaves: [],
    pointsLog: [],
    holidays: [],
    lastBackupDate: null,
    // Office geofence for punch in/out. null/no lat = geofencing disabled
    // (punches allowed from anywhere, same as before this feature). Can be
    // set via OFFICE_LAT/OFFICE_LNG/OFFICE_RADIUS_METERS env vars on first
    // run, or configured later by the admin from the Profile tab.
    officeLocation: (process.env.OFFICE_LAT && process.env.OFFICE_LNG)
      ? {
          lat: Number(process.env.OFFICE_LAT),
          lng: Number(process.env.OFFICE_LNG),
          radiusMeters: Number(process.env.OFFICE_RADIUS_METERS) || 100
        }
      : null
  };
}

// Loads the app's data. Async because MongoDB access is async; when using
// the file fallback it just resolves immediately with the same data as
// before.
async function loadDB() {
  if (MONGODB_URI) {
    const client = new MongoClient(MONGODB_URI);
    await client.connect();
    mongoCollection = client.db(MONGODB_DB_NAME).collection('appdata');
    const doc = await mongoCollection.findOne({ _id: 'db' });
    if (!doc) {
      const fresh = defaultDB();
      await mongoCollection.insertOne({ _id: 'db', ...fresh });
      console.log('MongoDB: connected, created initial data document.');
      return fresh;
    }
    const { _id, ...rest } = doc;
    if (!Array.isArray(rest.holidays)) rest.holidays = [];
    if (!rest.admin) rest.admin = { pin: INITIAL_ADMIN_PIN, name: 'Admin' };
    if (!rest.admin.name) rest.admin.name = 'Admin';
    if (rest.officeLocation === undefined) rest.officeLocation = null;
    console.log('MongoDB: connected, loaded existing data.');
    return rest;
  }

  // ---- File fallback (unchanged behaviour) ----
  if (!fs.existsSync(DB_FILE)) {
    const db = defaultDB();
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
    return db;
  }
  try {
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (!Array.isArray(db.holidays)) db.holidays = [];
    if (!db.admin) db.admin = { pin: '1234', name: 'Admin' };
    if (!db.admin.name) db.admin.name = 'Admin';
    if (db.officeLocation === undefined) db.officeLocation = null;
    return db;
  } catch (e) {
    console.error('db.json was unreadable, starting fresh (old file kept as db.json.bak)', e);
    fs.copyFileSync(DB_FILE, DB_FILE + '.bak');
    return defaultDB();
  }
}

// Saves the app's data. Fire-and-forget on purpose (same trade-off as the
// original synchronous file write): callers don't await this, so a save
// failure only surfaces in the server logs, not as a blocked request.
function saveDB(db) {
  if (mongoCollection) {
    mongoCollection.replaceOne({ _id: 'db' }, { _id: 'db', ...db }, { upsert: true })
      .catch((e) => console.error('MongoDB save failed:', e));
    return;
  }
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

// Populated once loadDB() resolves inside start(), at the bottom of this
// file. Routes below reference this variable by closure, so it's fine that
// it's assigned after they're defined - it just needs to be set before the
// server starts accepting requests.
let db;

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

// Distance in meters between two lat/lng points (Haversine formula) — used
// to check whether an employee is close enough to the office to punch in/out.
function distanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000; // Earth radius in meters
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// ---------- AUTH ----------
// In-memory sessions: token -> { role: 'admin'|'employee', employeeId }
// Sessions reset on server restart, which just means everyone logs in again — fine for this app.
const sessions = {};
function newToken() { return crypto.randomBytes(24).toString('hex'); }

function stripPin(obj) {
  if (!obj) return obj;
  const { pin, ...rest } = obj;
  return rest;
}
function sanitizeDB(source) {
  return {
    ...source,
    admin: stripPin(source.admin),
    employees: (source.employees || []).map(stripPin)
  };
}

function requireAuth(req, res, next) {
  const token = req.headers['x-session-token'];
  const session = token && sessions[token];
  if (!session) return res.status(401).json({ error: 'Please sign in again.' });
  req.session = session;
  next();
}
function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.session.role !== 'admin') return res.status(403).json({ error: 'Admins only.' });
    next();
  });
}
// Allows the admin, or the employee acting on their own record (by the employeeId this request targets).
function requireSelfOrAdmin(getEmployeeId) {
  return (req, res, next) => {
    requireAuth(req, res, () => {
      if (req.session.role === 'admin') return next();
      if (req.session.employeeId === getEmployeeId(req)) return next();
      return res.status(403).json({ error: 'Not allowed.' });
    });
  };
}

// Every employee gets one task per active template that matches their designation, for the current date.
function ensureTasksForToday() {
  const date = todayISO();
  let changed = false;
  db.employees.forEach((emp) => {
    const templates = db.templates.filter((t) => t.designation === emp.designation && t.active !== false);
    templates.forEach((t) => {
      const exists = db.tasks.find((x) => x.employeeId === emp.id && x.date === date && x.templateId === t.id);
      if (!exists) {
        db.tasks.push({
          id: uid(),
          employeeId: emp.id,
          date,
          templateId: t.id,
          title: t.title,
          points: t.points,
          completed: false,
          completedAt: null
        });
        changed = true;
      }
    });
  });
  if (changed) saveDB(db);
}

// Basic security headers. CSP is disabled because the frontend uses inline
// scripts/styles; if you tighten this later, test the UI carefully.
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Limits login attempts per IP so a 4-digit PIN can't be brute-forced over
// the internet. 20 tries per 10 minutes is generous for real users, painful
// for a script.
const loginLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Too many login attempts. Please wait a few minutes and try again.' }
});

app.get('/api/state', requireAuth, (req, res) => {
  ensureTasksForToday();
  res.json(sanitizeDB(db));
});

// Public, minimal info needed to render the login screen (name picker + roll count).
// No PINs, no attendance, no salary — just id/name.
app.get('/api/login-info', (req, res) => {
  res.json({ employees: db.employees.map((e) => ({ id: e.id, name: e.name })) });
});

app.post('/api/login', loginLimiter, (req, res) => {
  const { role, employeeId, pin } = req.body;
  if (role === 'admin') {
    if (pin !== db.admin.pin) return res.status(401).json({ ok: false, error: 'Wrong PIN' });
    const token = newToken();
    sessions[token] = { role: 'admin' };
    return res.json({ ok: true, token, admin: stripPin(db.admin) });
  }
  const emp = db.employees.find((e) => e.id === employeeId);
  if (!emp || emp.pin !== pin) return res.status(401).json({ ok: false, error: 'Wrong PIN' });
  const token = newToken();
  sessions[token] = { role: 'employee', employeeId: emp.id };
  res.json({ ok: true, token, employee: stripPin(emp) });
});

app.post('/api/logout', requireAuth, (req, res) => {
  const token = req.headers['x-session-token'];
  delete sessions[token];
  res.json({ ok: true });
});

// Admin changes their own name and/or PIN. Must confirm the current PIN.
app.put('/api/admin', requireAdmin, (req, res) => {
  const { currentPin, name, newPin } = req.body;
  if (currentPin !== db.admin.pin) return res.status(401).json({ error: 'Current PIN is wrong' });
  if (name && name.trim()) db.admin.name = name.trim();
  if (newPin) {
    if (!/^\d{4}$/.test(newPin)) return res.status(400).json({ error: 'New PIN must be 4 digits' });
    db.admin.pin = newPin;
  }
  saveDB(db);
  res.json({ ok: true, admin: { name: db.admin.name } });
});

// Sets/updates the office geofence used by /api/punch. Send { enabled:false }
// to turn geofencing off (punches allowed from anywhere again).
app.put('/api/office-location', requireAdmin, (req, res) => {
  const { lat, lng, radiusMeters, enabled } = req.body;
  if (enabled === false) {
    db.officeLocation = null;
    saveDB(db);
    return res.json({ ok: true, officeLocation: null });
  }
  const latNum = Number(lat);
  const lngNum = Number(lng);
  const radiusNum = Number(radiusMeters);
  if (!Number.isFinite(latNum) || latNum < -90 || latNum > 90) {
    return res.status(400).json({ error: 'Latitude must be a number between -90 and 90.' });
  }
  if (!Number.isFinite(lngNum) || lngNum < -180 || lngNum > 180) {
    return res.status(400).json({ error: 'Longitude must be a number between -180 and 180.' });
  }
  if (!Number.isFinite(radiusNum) || radiusNum < 10 || radiusNum > 5000) {
    return res.status(400).json({ error: 'Radius must be between 10 and 5000 meters.' });
  }
  db.officeLocation = { lat: latNum, lng: lngNum, radiusMeters: Math.round(radiusNum) };
  saveDB(db);
  res.json({ ok: true, officeLocation: db.officeLocation });
});

// Employee changes their own profile/PIN. Must confirm their current PIN.
app.put('/api/employees/:id/self', requireSelfOrAdmin((req) => req.params.id), (req, res) => {
  const emp = db.employees.find((e) => e.id === req.params.id);
  if (!emp) return res.status(404).json({ error: 'Not found' });
  const { currentPin, name, newPin } = req.body;
  if (currentPin !== emp.pin) return res.status(401).json({ error: 'Current PIN is wrong' });
  if (name && name.trim()) emp.name = name.trim();
  if (newPin) {
    if (!/^\d{4}$/.test(newPin)) return res.status(400).json({ error: 'New PIN must be 4 digits' });
    emp.pin = newPin;
  }
  saveDB(db);
  res.json({ ok: true, employee: stripPin(emp) });
});

app.post('/api/employees', requireAdmin, (req, res) => {
  const { name, designation, pin, salary, paidLeavesPerMonth } = req.body;
  if (!name || !pin) return res.status(400).json({ error: 'Missing fields' });
  const emp = { id: uid(), name, designation: designation || 'Team member', pin, salary: Number(salary) || 0, paidLeavesPerMonth: Number(paidLeavesPerMonth) || 0, points: 0, joinedDate: todayISO() };
  db.employees.push(emp);
  saveDB(db);
  ensureTasksForToday();
  res.json(stripPin(emp));
});

app.put('/api/employees/:id', requireAdmin, (req, res) => {
  const emp = db.employees.find((e) => e.id === req.params.id);
  if (!emp) return res.status(404).json({ error: 'Not found' });
  const { name, designation, pin, salary, joinedDate, paidLeavesPerMonth } = req.body;
  if (name) emp.name = name;
  if (designation) emp.designation = designation;
  if (pin) emp.pin = pin;
  if (salary !== undefined && salary !== '') emp.salary = Number(salary) || 0;
  if (joinedDate) emp.joinedDate = joinedDate;
  if (paidLeavesPerMonth !== undefined && paidLeavesPerMonth !== '') emp.paidLeavesPerMonth = Number(paidLeavesPerMonth) || 0;
  saveDB(db);
  res.json(stripPin(emp));
});

app.delete('/api/employees/:id', requireAdmin, (req, res) => {
  db.employees = db.employees.filter((e) => e.id !== req.params.id);
  db.tasks = db.tasks.filter((t) => t.employeeId !== req.params.id);
  db.attendance = db.attendance.filter((a) => a.employeeId !== req.params.id);
  saveDB(db);
  res.json({ ok: true });
});

app.post('/api/templates', requireAdmin, (req, res) => {
  const { designation, title, points } = req.body;
  if (!designation || !title) return res.status(400).json({ error: 'Missing fields' });
  const t = { id: uid(), designation, title, points: Number(points) || 0, active: true };
  db.templates.push(t);
  saveDB(db);
  ensureTasksForToday();
  res.json(t);
});

app.delete('/api/templates/:id', requireAdmin, (req, res) => {
  db.templates = db.templates.map((t) => (t.id === req.params.id ? { ...t, active: false } : t));
  saveDB(db);
  res.json({ ok: true });
});

app.post('/api/tasks/:id/toggle', requireAuth, (req, res) => {
  const task = db.tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'Not found' });
  if (req.session.role !== 'admin' && req.session.employeeId !== task.employeeId) {
    return res.status(403).json({ error: 'Not allowed.' });
  }
  task.completed = !task.completed;
  task.completedAt = task.completed ? new Date().toISOString() : null;
  const emp = db.employees.find((e) => e.id === task.employeeId);
  if (emp) {
    const delta = task.completed ? task.points : -task.points;
    emp.points = (emp.points || 0) + delta;
    db.pointsLog.push({ id: uid(), employeeId: emp.id, delta, reason: `Task: ${task.title}`, at: new Date().toISOString() });
  }
  saveDB(db);
  res.json(task);
});

app.post('/api/points/adjust', requireAdmin, (req, res) => {
  const { employeeId, delta, reason } = req.body;
  const emp = db.employees.find((e) => e.id === employeeId);
  if (!emp) return res.status(404).json({ error: 'Not found' });
  emp.points = (emp.points || 0) + Number(delta);
  db.pointsLog.push({ id: uid(), employeeId, delta: Number(delta), reason: reason || 'Manual adjustment', at: new Date().toISOString() });
  saveDB(db);
  res.json(stripPin(emp));
});

app.post('/api/attendance', requireAdmin, (req, res) => {
  const { employeeId, date, status } = req.body;
  let rec = db.attendance.find((a) => a.employeeId === employeeId && a.date === date);
  if (rec) rec.status = status;
  else db.attendance.push({ id: uid(), employeeId, date, status, checkIn: null, checkOut: null });
  saveDB(db);
  res.json({ ok: true });
});

app.post('/api/attendance/clear', requireAdmin, (req, res) => {
  const { employeeId, date } = req.body;
  db.attendance = db.attendance.filter((a) => !(a.employeeId === employeeId && a.date === date));
  saveDB(db);
  res.json({ ok: true });
});

app.post('/api/punch', requireSelfOrAdmin((req) => req.body.employeeId), (req, res) => {
  const { employeeId, type, lat, lng, accuracy } = req.body;
  const date = todayISO();

  // Geofence check: only applies if the admin has configured an office
  // location. If not configured, punching works from anywhere (unchanged
  // behaviour). Admins marking attendance manually elsewhere aren't affected —
  // this only guards the punch-in/punch-out button itself.
  const office = db.officeLocation;
  let distance = null;
  if (office && office.lat != null && office.lng != null && office.radiusMeters) {
    if (typeof lat !== 'number' || typeof lng !== 'number') {
      return res.status(400).json({ error: 'Location is required to punch in/out. Please allow location access in your browser and try again.' });
    }
    distance = distanceMeters(lat, lng, office.lat, office.lng);
    if (distance > office.radiusMeters) {
      return res.status(403).json({
        error: `You're about ${Math.round(distance)}m from the office. You need to be within ${office.radiusMeters}m to punch ${type === 'in' ? 'in' : 'out'}.`
      });
    }
  }

  let rec = db.attendance.find((a) => a.employeeId === employeeId && a.date === date);
  const now = new Date().toISOString();
  if (!rec) {
    rec = { id: uid(), employeeId, date, status: 'present', checkIn: null, checkOut: null };
    db.attendance.push(rec);
  }
  if (type === 'in') {
    rec.checkIn = now;
    rec.status = 'present';
    if (distance !== null) rec.checkInDistance = Math.round(distance);
  } else if (type === 'out') {
    rec.checkOut = now;
    if (distance !== null) rec.checkOutDistance = Math.round(distance);
  }
  saveDB(db);
  res.json(rec);
});

app.post('/api/leaves', requireSelfOrAdmin((req) => req.body.employeeId), (req, res) => {
  const { employeeId, from, to, reason } = req.body;
  const item = { id: uid(), employeeId, from, to, reason, status: 'pending', requestedAt: new Date().toISOString() };
  db.leaves.push(item);
  saveDB(db);
  res.json(item);
});

app.post('/api/leaves/:id/decide', requireAdmin, (req, res) => {
  const { approve } = req.body;
  const lv = db.leaves.find((l) => l.id === req.params.id);
  if (!lv) return res.status(404).json({ error: 'Not found' });
  lv.status = approve ? 'approved' : 'rejected';
  if (approve) {
    let d = new Date(lv.from + 'T00:00:00');
    const end = new Date(lv.to + 'T00:00:00');
    while (d <= end) {
      const date = d.toISOString().slice(0, 10);
      let rec = db.attendance.find((a) => a.employeeId === lv.employeeId && a.date === date);
      if (rec) rec.status = 'leave';
      else db.attendance.push({ id: uid(), employeeId: lv.employeeId, date, status: 'leave', checkIn: null, checkOut: null });
      d.setDate(d.getDate() + 1);
    }
  }
  saveDB(db);
  res.json(lv);
});

// Festivals & holidays: dates the admin declares as non-working, so they're
// excluded from absent/unmarked counts in the dashboard and exports.
app.post('/api/holidays', requireAdmin, (req, res) => {
  const { date, name } = req.body;
  if (!date || !name) return res.status(400).json({ error: 'Missing fields' });
  const item = { id: uid(), date, name };
  db.holidays.push(item);
  db.holidays.sort((a, b) => (a.date < b.date ? -1 : 1));
  saveDB(db);
  res.json(item);
});

app.put('/api/holidays/:id', requireAdmin, (req, res) => {
  const h = db.holidays.find((x) => x.id === req.params.id);
  if (!h) return res.status(404).json({ error: 'Not found' });
  const { date, name } = req.body;
  if (date) h.date = date;
  if (name) h.name = name;
  db.holidays.sort((a, b) => (a.date < b.date ? -1 : 1));
  saveDB(db);
  res.json(h);
});

app.delete('/api/holidays/:id', requireAdmin, (req, res) => {
  db.holidays = db.holidays.filter((h) => h.id !== req.params.id);
  saveDB(db);
  res.json({ ok: true });
});

function nameOf(id) {
  const e = db.employees.find((x) => x.id === id);
  return e ? e.name : id;
}

function daysInMonthOf(mk) {
  const [y, m] = mk.split('-').map(Number);
  return new Date(y, m, 0).getDate();
}

// Salary payable for one employee for one calendar month (YYYY-MM), based on
// attendance: absent days are unpaid, and leave days beyond the employee's
// paid-leave quota for that month are unpaid too. Holidays don't count against
// working days or against the employee.
function monthlySalaryBreakdown(emp, mk) {
  const nDays = daysInMonthOf(mk);
  const monthHolidays = (db.holidays || []).filter((h) => h.date.slice(0, 7) === mk);
  const workingDays = Math.max(0, nDays - monthHolidays.length);
  const perDay = workingDays > 0 ? (emp.salary || 0) / workingDays : 0;
  const holidayDates = new Set(monthHolidays.map((h) => h.date));
  const recs = db.attendance.filter((a) => a.employeeId === emp.id && a.date.slice(0, 7) === mk && !holidayDates.has(a.date));
  const absentDays = recs.filter((r) => r.status === 'absent').length;
  const leaveDays = recs.filter((r) => r.status === 'leave').length;
  const paidLeaveAllowed = Number(emp.paidLeavesPerMonth) || 0;
  const paidLeavesUsed = Math.min(leaveDays, paidLeaveAllowed);
  const unpaidLeaveDays = Math.max(0, leaveDays - paidLeaveAllowed);
  const deductionDays = absentDays + unpaidLeaveDays;
  const deduction = Math.round(deductionDays * perDay);
  const payable = Math.max(0, Math.round((emp.salary || 0) - deduction));
  return { month: mk, baseSalary: emp.salary || 0, workingDays, perDay: Math.round(perDay), absentDays, leaveDays, paidLeaveAllowed, paidLeavesUsed, unpaidLeaveDays, deductionDays, deduction, payable };
}

function doBackup(dateLabel) {
  const wb = XLSX.utils.book_new();
  const holidayDates = new Set((db.holidays || []).map((h) => h.date));
  const sheets = {
    Employees: db.employees.map((e) => ({ Name: e.name, Designation: e.designation, Salary: e.salary || 0, 'Paid leaves/mo': e.paidLeavesPerMonth || 0, Points: e.points, Joined: e.joinedDate })),
    Attendance: db.attendance.map((a) => ({ Employee: nameOf(a.employeeId), Date: a.date, Status: holidayDates.has(a.date) ? `${a.status} (holiday)` : a.status, CheckIn: a.checkIn, CheckOut: a.checkOut })),
    Tasks: db.tasks.map((t) => ({ Employee: nameOf(t.employeeId), Date: t.date, Task: t.title, Points: t.points, Completed: t.completed ? 'Yes' : 'No' })),
    Leaves: db.leaves.map((l) => ({ Employee: nameOf(l.employeeId), From: l.from, To: l.to, Reason: l.reason, Status: l.status })),
    Holidays: (db.holidays || []).map((h) => ({ Date: h.date, Festival_Holiday: h.name })),
    PointsLog: db.pointsLog.map((p) => ({ Employee: nameOf(p.employeeId), Points: p.delta, Reason: p.reason, At: p.at })),
    'Salary (this month)': db.employees.map((e) => {
      const b = monthlySalaryBreakdown(e, todayISO().slice(0, 7));
      return { Name: e.name, 'Base salary': b.baseSalary, 'Per day rate': b.perDay, Absent: b.absentDays, 'Leave taken': b.leaveDays, 'Paid leave allowed': b.paidLeaveAllowed, 'Unpaid leave days': b.unpaidLeaveDays, Deduction: b.deduction, 'Payable salary': b.payable };
    })
  };
  Object.entries(sheets).forEach(([name, rows]) => {
    const ws = XLSX.utils.json_to_sheet(rows.length ? rows : [{ Note: 'No data yet' }]);
    XLSX.utils.book_append_sheet(wb, ws, name);
  });
  const file = path.join(BACKUP_DIR, `backup-${dateLabel}.xlsx`);
  XLSX.writeFile(wb, file);
  return file;
}

// The export link is a direct browser navigation (for the file download), so it
// can't carry a custom header — accept the session token as a query param too.
function requireAdminHeaderOrQuery(req, res, next) {
  const token = req.headers['x-session-token'] || req.query.token;
  const session = token && sessions[token];
  if (!session) return res.status(401).json({ error: 'Please sign in again.' });
  if (session.role !== 'admin') return res.status(403).json({ error: 'Admins only.' });
  req.session = session;
  next();
}

app.post('/api/backup', requireAdmin, (req, res) => {
  const file = doBackup(todayISO());
  db.lastBackupDate = todayISO();
  saveDB(db);
  res.json({ ok: true, file: path.basename(file) });
});

// Direct export: builds the workbook in memory and streams it straight to
// the browser as a download (no file is left behind on the server).
// Query params: scope=all|month|year, month=YYYY-MM, year=YYYY, token=<session token>
app.get('/api/export', requireAdminHeaderOrQuery, (req, res) => {
  const scope = req.query.scope === 'month' || req.query.scope === 'year' ? req.query.scope : 'all';
  const monthParam = (req.query.month || '').slice(0, 7);
  const yearParam = (req.query.year || '').slice(0, 4);

  function inScope(dateStr) {
    if (!dateStr) return false;
    if (scope === 'month') return monthParam && dateStr.slice(0, 7) === monthParam;
    if (scope === 'year') return yearParam && dateStr.slice(0, 4) === yearParam;
    return true;
  }

  const attendance = db.attendance.filter((a) => inScope(a.date));
  const tasks = db.tasks.filter((t) => inScope(t.date));
  const leaves = db.leaves.filter((l) => inScope(l.from) || inScope(l.to));
  const pointsLog = db.pointsLog.filter((p) => inScope((p.at || '').slice(0, 10)));
  const holidays = (db.holidays || []).filter((h) => inScope(h.date)).sort((a, b) => (a.date < b.date ? -1 : 1));
  const holidayDates = new Set(holidays.map((h) => h.date));

  const wb = XLSX.utils.book_new();

  // Which calendar months this export covers, for salary calculation.
  let salaryMonths = [];
  if (scope === 'month') {
    if (monthParam) salaryMonths = [monthParam];
  } else {
    const monthSet = new Set();
    db.attendance.forEach((a) => { if (inScope(a.date)) monthSet.add(a.date.slice(0, 7)); });
    (db.holidays || []).forEach((h) => { if (inScope(h.date)) monthSet.add(h.date.slice(0, 7)); });
    salaryMonths = Array.from(monthSet).sort();
  }

  const summaryRows = db.employees.map((e) => {
    const recs = attendance.filter((a) => a.employeeId === e.id && !holidayDates.has(a.date));
    const present = recs.filter((r) => r.status === 'present').length;
    const absent = recs.filter((r) => r.status === 'absent').length;
    const leave = recs.filter((r) => r.status === 'leave').length;
    const monthly = salaryMonths.map((mk) => monthlySalaryBreakdown(e, mk));
    const totalDeduction = monthly.reduce((sum, b) => sum + b.deduction, 0);
    const totalBase = monthly.reduce((sum, b) => sum + b.baseSalary, 0);
    const payable = Math.max(0, totalBase - totalDeduction);
    return {
      Name: e.name,
      Designation: e.designation,
      Present: present,
      Absent: absent,
      Leave: leave,
      'Days marked': recs.length,
      Holidays: holidays.length,
      Salary: e.salary || 0,
      'Paid leave allowed/mo': e.paidLeavesPerMonth || 0,
      'Months in range': salaryMonths.length,
      'Salary deduction': totalDeduction,
      'Payable salary': payable,
      'Total points': e.points || 0
    };
  });

  const sheets = {
    Summary: summaryRows,
    Employees: db.employees.map((e) => ({ Name: e.name, Designation: e.designation, Salary: e.salary || 0, 'Paid leaves/mo': e.paidLeavesPerMonth || 0, Points: e.points, Joined: e.joinedDate })),
    Attendance: attendance.map((a) => ({ Employee: nameOf(a.employeeId), Date: a.date, Status: holidayDates.has(a.date) ? `${a.status} (holiday)` : a.status, CheckIn: a.checkIn, CheckOut: a.checkOut })),
    Tasks: tasks.map((t) => ({ Employee: nameOf(t.employeeId), Date: t.date, Task: t.title, Points: t.points, Completed: t.completed ? 'Yes' : 'No' })),
    Leaves: leaves.map((l) => ({ Employee: nameOf(l.employeeId), From: l.from, To: l.to, Reason: l.reason, Status: l.status })),
    Holidays: holidays.map((h) => ({ Date: h.date, Festival_Holiday: h.name })),
    PointsLog: pointsLog.map((p) => ({ Employee: nameOf(p.employeeId), Points: p.delta, Reason: p.reason, At: p.at }))
  };
  Object.entries(sheets).forEach(([name, rows]) => {
    const ws = XLSX.utils.json_to_sheet(rows.length ? rows : [{ Note: 'No data for this range' }]);
    XLSX.utils.book_append_sheet(wb, ws, name);
  });

  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  let label = 'full-history';
  if (scope === 'month' && monthParam) label = monthParam;
  if (scope === 'year' && yearParam) label = yearParam;
  const filename = `attendance-export-${label}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buf);
});

// Checks every 5 minutes; if the date has rolled over since the last backup, backs up automatically.
setInterval(() => {
  const today = todayISO();
  if (db.lastBackupDate !== today) {
    doBackup(today);
    db.lastBackupDate = today;
    saveDB(db);
    console.log('Daily backup saved for', today);
  }
}, 5 * 60 * 1000);

function getLanIP() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return 'localhost';
}

async function start() {
  db = await loadDB();

  app.listen(PORT, '0.0.0.0', () => {
    ensureTasksForToday();
    console.log('');
    console.log('Attendance server is running.');
    console.log(`  Storage: ${mongoCollection ? 'MongoDB Atlas (' + MONGODB_DB_NAME + ')' : 'local file (' + DB_FILE + ')'}`);
    if (process.env.NODE_ENV === 'production' || process.env.PUBLIC_URL) {
      console.log(`  Public URL: ${process.env.PUBLIC_URL || '(check your hosting provider / domain)'}`);
    } else {
      console.log(`  On this PC:        http://localhost:${PORT}`);
      console.log(`  From other devices on the same WiFi/LAN: http://${getLanIP()}:${PORT}`);
    }
    if (INITIAL_ADMIN_PIN === '1234' && (process.env.NODE_ENV === 'production')) {
      console.log('  WARNING: Admin PIN is still the default 1234. Set the ADMIN_PIN env var (and clear existing data) before going live.');
    }
    if (!mongoCollection && process.env.NODE_ENV === 'production') {
      console.log('  NOTE: Using local file storage in production. Data will be lost on redeploy/restart unless MONGODB_URI is set or a persistent disk is attached.');
    }
    console.log('');
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
