const ACCURACY_THRESHOLD_METERS = 100;
const MIN_SECONDS_BETWEEN_RECORDS = 60;
const ADMIN_SESSION_TTL_SECONDS = 6 * 60 * 60;
const SUPERVISOR_ROLES = new Set(['admin', 'supervisor']);

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*'
    }
  });
}

function uuid() {
  return crypto.randomUUID();
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function signAdminToken(secret, adminId) {
  const expires = Date.now() + ADMIN_SESSION_TTL_SECONDS * 1000;
  const payload = adminId + '.' + expires;
  const sig = await hmacHex(secret, payload);
  return payload + '.' + sig;
}

async function verifyAdminToken(secret, token) {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [adminId, expires, sig] = parts;
  const expected = await hmacHex(secret, adminId + '.' + expires);
  if (expected !== sig) return null;
  if (Date.now() > Number(expires)) return null;
  return adminId;
}

function haversineDistanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = deg => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function csvEscape(value) {
  const str = String(value === undefined || value === null ? '' : value);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

function formatDateKeyTehran(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(date);
}

// ---------------------------------------------------------------------------
// کارمندان / ورود
// ---------------------------------------------------------------------------

async function findEmployeeByCode(db, code) {
  return db.prepare('SELECT * FROM employees WHERE employee_code = ?').bind(code).first();
}

async function findEmployeeById(db, id) {
  return db.prepare('SELECT * FROM employees WHERE id = ?').bind(id).first();
}

async function getWorkshopById(db, id) {
  return db.prepare('SELECT * FROM workshops WHERE id = ?').bind(id).first();
}

function tehranDateKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tehran',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

function tehranDateTimeParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tehran',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return {
    dateKey: `${map.year}-${map.month}-${map.day}`,
    timeText: `${map.hour}:${map.minute}:${map.second}`
  };
}

async function login(db, employeeCode, pin) {
  const employee = await findEmployeeByCode(db, employeeCode);
  if (!employee) return { ok: false, error: 'کد پرسنلی یافت نشد.' };
  if (String(employee.pin) !== String(pin)) return { ok: false, error: 'کد پین اشتباه است.' };
  const workshop = employee.assigned_workshop_id ? await getWorkshopById(db, employee.assigned_workshop_id) : null;
  return {
    ok: true,
    data: {
      id: employee.id,
      full_name: employee.full_name,
      employee_code: employee.employee_code,
      workshop: workshop || null
    }
  };
}

// ---------------------------------------------------------------------------
// ورود / خروج (Geofence + ضدتقلب)
// ---------------------------------------------------------------------------

async function getAttendanceHistory(db, employeeId) {
  const { results } = await db.prepare(
    'SELECT * FROM attendance_records WHERE employee_id = ? ORDER BY timestamp DESC'
  ).bind(employeeId).all();
  return results;
}

async function getLastRecord(db, employeeId) {
  const accepted = (await getAttendanceHistory(db, employeeId)).filter(r => r.status === 'accepted');
  return accepted.length ? accepted[0] : null;
}

async function logAttendance(db, employeeId, type, lat, lng, accuracy, deviceInfo, distance, status) {
  const id = uuid();
  const timestamp = new Date().toISOString();
  await db.prepare(
    `INSERT INTO attendance_records (id, employee_id, type, timestamp, lat, lng, accuracy, device_info, distance_m, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id, employeeId, type, timestamp, lat, lng,
    isNaN(accuracy) ? null : accuracy, deviceInfo,
    distance === null ? null : Math.round(distance), status
  ).run();

  return { id, employee_id: employeeId, type, timestamp, lat, lng, accuracy, device_info: deviceInfo, distance_m: distance, status };
}

async function ensureOpenShiftIssue(db, employeeId) {
  const last = await getLastRecord(db, employeeId);
  if (!last || last.type !== 'check-in') return null;
  const lastDate = tehranDateKey(new Date(last.timestamp));
  const today = tehranDateKey(new Date());
  if (lastDate === today) return null;

  const existing = await db.prepare(
    "SELECT * FROM attendance_issues WHERE employee_id = ? AND issue_type = 'missing_checkout' AND work_date = ? AND status = 'pending'"
  ).bind(employeeId, lastDate).first();
  if (existing) return existing;

  const id = uuid();
  const created_at = new Date().toISOString();
  await db.prepare(
    `INSERT INTO attendance_issues (id, employee_id, issue_type, work_date, status, created_at)
     VALUES (?, ?, 'missing_checkout', ?, 'pending', ?)`
  ).bind(id, employeeId, lastDate, created_at).run();
  return { id, employee_id: employeeId, issue_type: 'missing_checkout', work_date: lastDate, status: 'pending', created_at };
}

async function detectPossibleSpoof(db, employeeId, lat, lng) {
  const last = await getLastRecord(db, employeeId);
  if (!last) return { suspicious: false };

  const secondsSinceLast = (Date.now() - new Date(last.timestamp).getTime()) / 1000;
  if (secondsSinceLast <= 0) return { suspicious: false };

  const distanceFromLast = haversineDistanceMeters(lat, lng, Number(last.lat), Number(last.lng));
  const impliedSpeedKmh = (distanceFromLast / 1000) / (secondsSinceLast / 3600);

  if (impliedSpeedKmh > 250) {
    return { suspicious: true, reason: 'تغییر موقعیت با سرعت غیرممکن (' + Math.round(impliedSpeedKmh) + ' کیلومتر بر ساعت).' };
  }
  return { suspicious: false };
}

async function recordAttendance(db, payload, type) {
  const employee = await findEmployeeById(db, payload.employee_id);
  if (!employee) return { ok: false, error: 'کارمند یافت نشد.' };

  const workshop = employee.assigned_workshop_id ? await getWorkshopById(db, employee.assigned_workshop_id) : null;
  if (!workshop) return { ok: false, error: 'کارگاه تخصیص‌یافته یافت نشد.' };

  const lat = Number(payload.lat);
  const lng = Number(payload.lng);
  const accuracy = Number(payload.accuracy);
  const deviceInfo = String(payload.device_info || '').slice(0, 500);

  if (isNaN(lat) || isNaN(lng)) return { ok: false, error: 'موقعیت جغرافیایی نامعتبر است.' };

  if (!isNaN(accuracy) && accuracy > ACCURACY_THRESHOLD_METERS) {
    await logAttendance(db, employee.id, type, lat, lng, accuracy, deviceInfo, null, 'rejected_accuracy');
    return { ok: false, error: 'دقت موقعیت‌یابی کافی نیست (' + Math.round(accuracy) + ' متر). لطفاً در فضای باز یا با GPS روشن دوباره تلاش کنید.' };
  }

  const spoofCheck = await detectPossibleSpoof(db, employee.id, lat, lng);
  if (spoofCheck.suspicious) {
    await logAttendance(db, employee.id, type, lat, lng, accuracy, deviceInfo, null, 'rejected_spoof_suspected');
    return { ok: false, error: 'موقعیت ارسالی غیرعادی تشخیص داده شد: ' + spoofCheck.reason };
  }

  const lastRecord = await getLastRecord(db, employee.id);
  if (lastRecord) {
    const secondsSinceLast = (Date.now() - new Date(lastRecord.timestamp).getTime()) / 1000;
    if (secondsSinceLast < MIN_SECONDS_BETWEEN_RECORDS) {
      return { ok: false, error: 'یک ثبت اخیر برای شما وجود دارد. کمی صبر کنید.' };
    }
    const lastDate = tehranDateKey(new Date(lastRecord.timestamp));
    const currentDate = tehranDateKey(new Date());
    if (lastRecord.type === 'check-in' && lastDate !== currentDate) {
      await ensureOpenShiftIssue(db, employee.id);
      return {
        ok: false,
        error: 'شیفت قبلی شما با خروج بسته نشده است. پرونده برای سرپرست و ادمین اصلی ارسال شده و تا تعیین تکلیف، ثبت جدید قفل است.'
      };
    }
    if (lastRecord.type === type) {
      return {
        ok: false,
        error: type === 'check-in'
          ? 'شما قبلاً ورود ثبت کرده‌اید و باید ابتدا خروج بزنید.'
          : 'شما هنوز ورودی فعال ثبت نکرده‌اید.'
      };
    }
  } else if (type === 'check-out') {
    return { ok: false, error: 'سابقه ورودی برای ثبت خروج یافت نشد.' };
  }

  const distance = haversineDistanceMeters(lat, lng, workshop.lat, workshop.lng);

  if (distance > workshop.radius) {
    await logAttendance(db, employee.id, type, lat, lng, accuracy, deviceInfo, distance, 'rejected_out_of_range');
    return {
      ok: false,
      error: 'شما خارج از محدوده کارگاه "' + workshop.name + '" هستید (' + Math.round(distance) + ' متر، محدوده مجاز ' + workshop.radius + ' متر).',
      distance_m: Math.round(distance)
    };
  }

  const record = await logAttendance(db, employee.id, type, lat, lng, accuracy, deviceInfo, distance, 'accepted');

  return {
    ok: true,
    data: {
      message: type === 'check-in' ? 'ورود با موفقیت ثبت شد.' : 'خروج با موفقیت ثبت شد.',
      record
    }
  };
}

async function getLastStatus(db, employeeId) {
  const last = await getLastRecord(db, employeeId);
  if (!last) return { status: 'no-record' };
  return { status: last.type === 'check-in' ? 'checked-in' : 'checked-out', last_record: last };
}

async function getWorkshops(db) {
  const { results } = await db.prepare('SELECT * FROM workshops').all();
  return results;
}

async function getEmployees(db) {
  const { results } = await db.prepare('SELECT * FROM employees').all();
  return results;
}

async function createRequest(db, payload, requestType) {
  const employee = await findEmployeeById(db, payload.employee_id);
  if (!employee) return { ok: false, error: 'کارمند یافت نشد.' };
  const durationType = payload.duration_type === 'hourly' ? 'hourly' : 'daily';
  const startTime = String(payload.start_time || '').trim();
  const endTime = String(payload.end_time || '').trim();
  const reason = String(payload.reason || '').trim().slice(0, 1000);
  if (!startTime) return { ok: false, error: 'زمان شروع الزامی است.' };
  if (durationType === 'hourly' && !endTime) return { ok: false, error: 'برای درخواست ساعتی، زمان پایان الزامی است.' };
  const id = uuid();
  const requestedAt = new Date().toISOString();
  await db.prepare(
    `INSERT INTO time_off_requests
      (id, employee_id, request_type, duration_type, start_time, end_time, reason, status, requested_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
  ).bind(id, employee.id, requestType, durationType, startTime, endTime || null, reason, requestedAt).run();
  return { ok: true };
}

async function listRequests(db, status, employeeId, requestType) {
  const clauses = [];
  const binds = [];
  if (status) { clauses.push('status = ?'); binds.push(status); }
  if (employeeId) { clauses.push('employee_id = ?'); binds.push(employeeId); }
  if (requestType) { clauses.push('request_type = ?'); binds.push(requestType); }
  const sql = `SELECT * FROM time_off_requests ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''} ORDER BY requested_at DESC`;
  return (await db.prepare(sql).bind(...binds).all()).results;
}

async function listIssues(db, status, employeeId) {
  const clauses = [];
  const binds = [];
  if (status) { clauses.push('status = ?'); binds.push(status); }
  if (employeeId) { clauses.push('employee_id = ?'); binds.push(employeeId); }
  const sql = `SELECT * FROM attendance_issues ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''} ORDER BY created_at DESC`;
  return (await db.prepare(sql).bind(...binds).all()).results;
}

async function decideRequest(db, secret, token, requestId, decision, note) {
  const adminId = await verifyAdminToken(secret, token);
  if (!adminId) return { ok: false, error: 'نیاز به ورود مجدد دارید.' };
  const admin = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(adminId).first();
  if (!admin || !SUPERVISOR_ROLES.has(admin.role)) return { ok: false, error: 'دسترسی غیرمجاز.' };
  const req = await db.prepare('SELECT * FROM time_off_requests WHERE id = ?').bind(requestId).first();
  if (!req) return { ok: false, error: 'درخواست یافت نشد.' };
  await db.prepare(
    `UPDATE time_off_requests
     SET status = ?, decided_at = ?, decided_by = ?, decision_note = ?
     WHERE id = ?`
  ).bind(decision, new Date().toISOString(), admin.username, String(note || '').slice(0, 500), requestId).run();
  return { ok: true };
}

async function decideIssue(db, secret, token, issueId, decision, note) {
  const adminId = await verifyAdminToken(secret, token);
  if (!adminId) return { ok: false, error: 'نیاز به ورود مجدد دارید.' };
  const admin = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(adminId).first();
  if (!admin) return { ok: false, error: 'دسترسی غیرمجاز.' };
  const issue = await db.prepare('SELECT * FROM attendance_issues WHERE id = ?').bind(issueId).first();
  if (!issue) return { ok: false, error: 'پرونده یافت نشد.' };
  await db.prepare(
    `UPDATE attendance_issues
     SET status = ?, decided_at = ?, decided_by = ?, decision_note = ?
     WHERE id = ?`
  ).bind(decision, new Date().toISOString(), admin.username, String(note || '').slice(0, 500), issueId).run();
  return { ok: true };
}

async function addAdminUser(db, secret, token, payload) {
  const adminId = await verifyAdminToken(secret, token);
  if (!adminId) return { ok: false, error: 'نیاز به ورود مجدد دارید.' };
  const admin = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(adminId).first();
  if (!admin || admin.role !== 'admin') return { ok: false, error: 'دسترسی غیرمجاز.' };

  const username = String(payload.username || '').trim();
  const password = String(payload.password || '').trim();
  const role = payload.role === 'supervisor' ? 'supervisor' : 'admin';
  const assignedWorkshopId = String(payload.workshop || '').trim() || null;

  if (!username || !password) return { ok: false, error: 'نام کاربری و رمز الزامی است.' };
  if (role === 'supervisor' && !assignedWorkshopId) return { ok: false, error: 'برای سرپرست، کارگاه الزامی است.' };

  const exists = await db.prepare('SELECT * FROM admins WHERE username = ?').bind(username).first();
  if (exists) return { ok: false, error: 'این نام کاربری قبلاً ثبت شده است.' };

  await db.prepare(
    `INSERT INTO admins (id, username, password_hash, role, assigned_workshop_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(uuid(), username, await sha256Hex(password), role, assignedWorkshopId, new Date().toISOString()).run();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// پنل مدیر
// ---------------------------------------------------------------------------

async function adminLogin(db, secret, username, password) {
  const admin = await db.prepare('SELECT * FROM admins WHERE username = ?').bind(username).first();
  if (!admin) return { ok: false, error: 'یوزرنیم یا پسورد اشتباه است.' };

  const hash = await sha256Hex(String(password));
  if (hash !== admin.password_hash) return { ok: false, error: 'یوزرنیم یا پسورد اشتباه است.' };

  const token = await signAdminToken(secret, admin.id);
  return { ok: true, data: { token, username: admin.username, role: admin.role || 'admin' } };
}

async function getDailySummary(db, dateStr, workshopId) {
  const targetDate = dateStr ? new Date(dateStr) : new Date();
  const targetKey = formatDateKeyTehran(targetDate);
  const employees = await getEmployees(db);
  const workshops = await getWorkshops(db);
  const allRecords = (await db.prepare('SELECT * FROM attendance_records').all()).results;
  const records = allRecords.filter(r => r.status === 'accepted' && formatDateKeyTehran(new Date(r.timestamp)) === targetKey);

  const result = employees
    .filter(emp => !workshopId || String(emp.assigned_workshop_id) === String(workshopId))
    .map(emp => {
    const empRecords = records
      .filter(r => String(r.employee_id) === String(emp.id))
      .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

    const checkIn = empRecords.find(r => r.type === 'check-in');
    const checkOut = [...empRecords].reverse().find(r => r.type === 'check-out');
    const workshop = workshops.find(w => String(w.id) === String(emp.assigned_workshop_id));
    let workedHours = '';
    if (checkIn && checkOut) {
      workedHours = (((new Date(checkOut.timestamp) - new Date(checkIn.timestamp)) / 3600000).toFixed(2));
    }

    return {
      employee_id: emp.id,
      full_name: emp.full_name,
      employee_code: emp.employee_code,
      workshop_name: workshop ? workshop.name : '',
      check_in_time: checkIn ? checkIn.timestamp : '',
      check_out_time: checkOut ? checkOut.timestamp : '',
      worked_hours: workedHours,
      status: checkIn ? (checkOut ? 'تکمیل شده' : 'در حال کار') : 'غایب'
    };
  });
  return result;
}

async function exportAttendanceCsv(db, dateStr) {
  const allRecords = (await db.prepare('SELECT * FROM attendance_records').all()).results;
  const employees = (await db.prepare('SELECT * FROM employees').all()).results;

  const filtered = dateStr
    ? allRecords.filter(r => formatDateKeyTehran(new Date(r.timestamp)) === dateStr)
    : allRecords;

  const header = ['id', 'employee_code', 'full_name', 'type', 'timestamp', 'lat', 'lng', 'accuracy', 'distance_m', 'status'];
  const lines = [header.join(',')];

  filtered.forEach(r => {
    const emp = employees.find(e => String(e.id) === String(r.employee_id));
    lines.push([
      r.id, emp ? emp.employee_code : '', emp ? emp.full_name : '',
      r.type, r.timestamp, r.lat, r.lng, r.accuracy, r.distance_m, r.status
    ].map(csvEscape).join(','));
  });

  return lines.join('\n');
}

async function getSupervisorDashboard(db, admin) {
  const employees = await getEmployees(db);
  const workshops = await getWorkshops(db);
  const todayKey = formatDateKeyTehran(new Date());
  const allRecords = (await db.prepare('SELECT * FROM attendance_records').all()).results;
  const todayRecords = allRecords.filter(r => r.status === 'accepted' && formatDateKeyTehran(new Date(r.timestamp)) === todayKey);
  const requests = await listRequests(db, 'pending');
  const issues = await listIssues(db, 'pending');

  return {
    admin,
    employees,
    workshops,
    summary: await getDailySummary(db, todayKey, admin.role === 'supervisor' ? admin.assigned_workshop_id : null),
    pending_requests: requests,
    pending_issues: issues,
    kpi: {
      total_employees: employees.length,
      checked_in_today: new Set(todayRecords.filter(r => r.type === 'check-in').map(r => r.employee_id)).size,
      pending_requests: requests.length,
      open_issues: issues.length
    }
  };
}

// ---------------------------------------------------------------------------
// روتر
// ---------------------------------------------------------------------------

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const action = url.searchParams.get('action');
  const db = env.DB;

  try {
    switch (action) {
      case 'workshops':
        return json({ ok: true, data: await getWorkshops(db) });
      case 'history':
        return json({ ok: true, data: await getAttendanceHistory(db, url.searchParams.get('employeeId')) });
      case 'last-status':
        return json({ ok: true, data: await getLastStatus(db, url.searchParams.get('employeeId')) });
      case 'admin-summary': {
        const adminId = await verifyAdminToken(env.ADMIN_TOKEN_SECRET, url.searchParams.get('token'));
        if (!adminId) return json({ ok: false, error: 'نیاز به ورود مجدد به پنل مدیر دارید.' }, 401);
        const admin = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(adminId).first();
        return json({ ok: true, data: await getDailySummary(db, url.searchParams.get('date'), admin && admin.role === 'supervisor' ? admin.assigned_workshop_id : null) });
      }
      case 'admin-export-csv': {
        const adminId = await verifyAdminToken(env.ADMIN_TOKEN_SECRET, url.searchParams.get('token'));
        if (!adminId) return json({ ok: false, error: 'نیاز به ورود مجدد به پنل مدیر دارید.' }, 401);
        const csv = await exportAttendanceCsv(db, url.searchParams.get('date'));
        return new Response(csv, {
          headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Access-Control-Allow-Origin': '*' }
        });
      }
      case 'admin-dashboard': {
        const adminId = await verifyAdminToken(env.ADMIN_TOKEN_SECRET, url.searchParams.get('token'));
        if (!adminId) return json({ ok: false, error: 'نیاز به ورود مجدد دارید.' }, 401);
        const admin = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(adminId).first();
        return json({ ok: true, data: await getSupervisorDashboard(db, admin) });
      }
      case 'requests':
        return json({ ok: true, data: await listRequests(db, url.searchParams.get('status')) });
      case 'issues':
        return json({ ok: true, data: await listIssues(db, url.searchParams.get('status')) });
      default:
        return json({ ok: false, error: 'عملیات نامعتبر است.' }, 400);
    }
  } catch (err) {
    return json({ ok: false, error: err.message }, 500);
  }
}

export async function onRequestPost({ request, env }) {
  const url = new URL(request.url);
  const action = url.searchParams.get('action');
  const db = env.DB;

  let payload;
  try {
    payload = JSON.parse(await request.text());
  } catch (err) {
    return json({ ok: false, error: 'بدنه درخواست نامعتبر است.' }, 400);
  }

  try {
    switch (action) {
      case 'login':
        return json(await login(db, payload.employee_code, payload.pin));
      case 'check-in':
        return json(await recordAttendance(db, payload, 'check-in'));
      case 'check-out':
        return json(await recordAttendance(db, payload, 'check-out'));
      case 'admin-login':
        return json(await adminLogin(db, env.ADMIN_TOKEN_SECRET, payload.username, payload.password));
      case 'add-user':
        return json(await addAdminUser(db, env.ADMIN_TOKEN_SECRET, payload.token, payload));
      case 'request-leave':
        return json(await createRequest(db, payload, 'leave'));
      case 'request-mission':
        return json(await createRequest(db, payload, 'mission'));
      case 'decide-request':
        return json(await decideRequest(db, env.ADMIN_TOKEN_SECRET, payload.token, payload.request_id, payload.decision, payload.note));
      case 'decide-issue':
        return json(await decideIssue(db, env.ADMIN_TOKEN_SECRET, payload.token, payload.issue_id, payload.decision, payload.note));
      default:
        return json({ ok: false, error: 'عملیات نامعتبر است.' }, 400);
    }
  } catch (err) {
    return json({ ok: false, error: err.message }, 500);
  }
}

export async function onRequestOptions() {
  return new Response(null, {
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    }
  });
}
