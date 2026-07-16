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

function uuid() { return crypto.randomUUID(); }

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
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
  return payload + '.' + (await hmacHex(secret, payload));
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

function csvEscape(value) {
  const str = String(value === undefined || value === null ? '' : value);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

function tehranDateKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(date);
}

// ─── Employees ───────────────────────────────────────────────────────────
async function findEmployeeByCode(db, code) {
  return db.prepare('SELECT * FROM employees WHERE employee_code = ?').bind(code).first();
}
async function findEmployeeById(db, id) {
  return db.prepare('SELECT * FROM employees WHERE id = ?').bind(id).first();
}
async function getWorkshopById(db, id) {
  return db.prepare('SELECT * FROM workshops WHERE id = ?').bind(id).first();
}
async function getWorkshops(db) {
  return (await db.prepare('SELECT * FROM workshops ORDER BY name').all()).results;
}
async function getEmployees(db) {
  return (await db.prepare('SELECT * FROM employees').all()).results;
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
      has_face: !!employee.face_descriptor,
      workshop: workshop || null
    }
  };
}

// ─── Face descriptor ─────────────────────────────────────────────────────
async function saveFace(db, payload) {
  const emp = await findEmployeeById(db, payload.employee_id);
  if (!emp) return { ok: false, error: 'کارمند یافت نشد.' };
  if (String(emp.pin) !== String(payload.pin)) return { ok: false, error: 'برای ثبت چهره، پین را تأیید کنید.' };
  if (!Array.isArray(payload.descriptor) || payload.descriptor.length < 64) {
    return { ok: false, error: 'داده چهره نامعتبر است.' };
  }
  await db.prepare('UPDATE employees SET face_descriptor = ? WHERE id = ?')
    .bind(JSON.stringify(payload.descriptor), emp.id).run();
  return { ok: true };
}

async function getFace(db, employeeId) {
  const emp = await findEmployeeById(db, employeeId);
  if (!emp || !emp.face_descriptor) return { ok: true, data: { descriptor: null } };
  return { ok: true, data: { descriptor: JSON.parse(emp.face_descriptor) } };
}

// ─── Attendance ──────────────────────────────────────────────────────────
async function getAttendanceHistory(db, employeeId) {
  return (await db.prepare(
    'SELECT * FROM attendance_records WHERE employee_id = ? ORDER BY timestamp DESC LIMIT 60'
  ).bind(employeeId).all()).results;
}

async function getLastRecord(db, employeeId) {
  const accepted = (await getAttendanceHistory(db, employeeId))
    .filter(r => r.status === 'accepted' || r.status === 'pending_supervisor');
  return accepted.length ? accepted[0] : null;
}

async function logAttendance(db, employeeId, type, faceImage, deviceInfo, status) {
  const id = uuid();
  const timestamp = new Date().toISOString();
  await db.prepare(
    `INSERT INTO attendance_records (id, employee_id, type, timestamp, face_image, device_info, status)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, employeeId, type, timestamp, faceImage || null, deviceInfo || null, status).run();
  return { id, employee_id: employeeId, type, timestamp, face_image: faceImage, status };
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
  await db.prepare(
    `INSERT INTO attendance_issues (id, employee_id, issue_type, work_date, status, created_at)
     VALUES (?, ?, 'missing_checkout', ?, 'pending', ?)`
  ).bind(id, employeeId, lastDate, new Date().toISOString()).run();
  return { id };
}

async function recordAttendance(db, payload, type) {
  const employee = await findEmployeeById(db, payload.employee_id);
  if (!employee) return { ok: false, error: 'کارمند یافت نشد.' };
  const workshop = employee.assigned_workshop_id ? await getWorkshopById(db, employee.assigned_workshop_id) : null;
  if (!workshop) return { ok: false, error: 'کارگاه تخصیص‌یافته یافت نشد.' };

  const method = workshop.method || 'face';
  const faceImage = String(payload.face_image || '').slice(0, 200000) || null;
  const deviceInfo = String(payload.device_info || '').slice(0, 500);
  const faceVerified = !!payload.face_verified;

  // Face required if method is 'face' or 'both'
  if ((method === 'face' || method === 'both')) {
    if (!employee.face_descriptor) {
      return { ok: false, error: 'ابتدا چهره خود را در پروفایل ثبت کنید.' };
    }
    if (!faceVerified) {
      return { ok: false, error: 'احراز چهره ناموفق بود.' };
    }
    if (!faceImage) {
      return { ok: false, error: 'تصویر چهره ارسال نشده است.' };
    }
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
      return { ok: false, error: 'شیفت قبلی شما با خروج بسته نشده است. تا تعیین تکلیف، ثبت جدید قفل است.' };
    }
    if (lastRecord.type === type) {
      return {
        ok: false,
        error: type === 'check-in' ? 'شما قبلاً ورود ثبت کرده‌اید.' : 'شما هنوز ورود ثبت نکرده‌اید.'
      };
    }
  } else if (type === 'check-out') {
    return { ok: false, error: 'سابقه ورود برای ثبت خروج یافت نشد.' };
  }

  // Method decides status
  const status = (method === 'supervisor' || method === 'both') ? 'pending_supervisor' : 'accepted';
  const record = await logAttendance(db, employee.id, type, faceImage, deviceInfo, status);

  return {
    ok: true,
    data: {
      message: status === 'pending_supervisor'
        ? (type === 'check-in' ? 'ورود ثبت شد و منتظر تأیید سرپرست است.' : 'خروج ثبت شد و منتظر تأیید سرپرست است.')
        : (type === 'check-in' ? 'ورود با موفقیت ثبت شد.' : 'خروج با موفقیت ثبت شد.'),
      record
    }
  };
}

async function getLastStatus(db, employeeId) {
  const last = await getLastRecord(db, employeeId);
  if (!last) return { status: 'no-record' };
  return { status: last.type === 'check-in' ? 'checked-in' : 'checked-out', last_record: last };
}

async function reviewAttendance(db, secret, token, recordId, decision) {
  const adminId = await verifyAdminToken(secret, token);
  if (!adminId) return { ok: false, error: 'نیاز به ورود مجدد دارید.' };
  const admin = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(adminId).first();
  if (!admin || !SUPERVISOR_ROLES.has(admin.role)) return { ok: false, error: 'دسترسی غیرمجاز.' };

  const rec = await db.prepare('SELECT * FROM attendance_records WHERE id = ?').bind(recordId).first();
  if (!rec) return { ok: false, error: 'رکورد یافت نشد.' };

  // Supervisor may only review employees in own workshop
  if (admin.role === 'supervisor') {
    const emp = await findEmployeeById(db, rec.employee_id);
    if (!emp || String(emp.assigned_workshop_id) !== String(admin.assigned_workshop_id)) {
      return { ok: false, error: 'این رکورد در کارگاه شما نیست.' };
    }
  }

  const status = decision === 'approve' ? 'accepted' : 'rejected';
  await db.prepare(
    'UPDATE attendance_records SET status = ?, supervisor_id = ?, reviewed_at = ? WHERE id = ?'
  ).bind(status, admin.id, new Date().toISOString(), recordId).run();
  return { ok: true };
}

// ─── Requests (leave/mission) ────────────────────────────────────────────
async function createRequest(db, payload, requestType) {
  const employee = await findEmployeeById(db, payload.employee_id);
  if (!employee) return { ok: false, error: 'کارمند یافت نشد.' };
  const durationType = payload.duration_type === 'hourly' ? 'hourly' : 'daily';
  const startTime = String(payload.start_time || '').trim();
  const endTime = String(payload.end_time || '').trim();
  const reason = String(payload.reason || '').trim().slice(0, 1000);
  if (!startTime) return { ok: false, error: 'زمان شروع الزامی است.' };
  if (durationType === 'hourly' && !endTime) return { ok: false, error: 'برای درخواست ساعتی، زمان پایان الزامی است.' };
  await db.prepare(
    `INSERT INTO time_off_requests
      (id, employee_id, request_type, duration_type, start_time, end_time, reason, status, requested_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
  ).bind(uuid(), employee.id, requestType, durationType, startTime, endTime || null, reason, new Date().toISOString()).run();
  return { ok: true };
}

async function listRequests(db, status, employeeId, requestType) {
  const clauses = [], binds = [];
  if (status) { clauses.push('status = ?'); binds.push(status); }
  if (employeeId) { clauses.push('employee_id = ?'); binds.push(employeeId); }
  if (requestType) { clauses.push('request_type = ?'); binds.push(requestType); }
  const sql = `SELECT * FROM time_off_requests ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''} ORDER BY requested_at DESC`;
  return (await db.prepare(sql).bind(...binds).all()).results;
}

async function listIssues(db, status, employeeId) {
  const clauses = [], binds = [];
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
    `UPDATE time_off_requests SET status = ?, decided_at = ?, decided_by = ?, decision_note = ? WHERE id = ?`
  ).bind(decision, new Date().toISOString(), admin.username, String(note || '').slice(0, 500), requestId).run();
  return { ok: true };
}

// ─── Correction requests (attendance_issues) ─────────────────────────────
async function createCorrection(db, payload) {
  const employee = await findEmployeeById(db, payload.employee_id);
  if (!employee) return { ok: false, error: 'کارمند یافت نشد.' };
  const workDate = String(payload.work_date || tehranDateKey()).slice(0, 10);
  const reason = String(payload.reason || '').trim().slice(0, 1000);
  if (!reason) return { ok: false, error: 'دلیل درخواست را وارد کنید.' };
  await db.prepare(
    `INSERT INTO attendance_issues
      (id, employee_id, issue_type, work_date, requested_check_in, requested_check_out, reason, status, created_at)
     VALUES (?, ?, 'correction', ?, ?, ?, ?, 'pending', ?)`
  ).bind(
    uuid(), employee.id, workDate,
    payload.requested_check_in || null,
    payload.requested_check_out || null,
    reason, new Date().toISOString()
  ).run();
  return { ok: true };
}

async function decideIssue(db, secret, token, issueId, decision, note) {
  const adminId = await verifyAdminToken(secret, token);
  if (!adminId) return { ok: false, error: 'نیاز به ورود مجدد دارید.' };
  const admin = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(adminId).first();
  if (!admin || admin.role !== 'admin') return { ok: false, error: 'فقط ادمین می‌تواند تصحیح‌ها را بررسی کند.' };
  const issue = await db.prepare('SELECT * FROM attendance_issues WHERE id = ?').bind(issueId).first();
  if (!issue) return { ok: false, error: 'پرونده یافت نشد.' };

  await db.prepare(
    `UPDATE attendance_issues SET status = ?, decided_at = ?, decided_by = ?, decision_note = ? WHERE id = ?`
  ).bind(decision, new Date().toISOString(), admin.username, String(note || '').slice(0, 500), issueId).run();

  // If approved correction — insert accepted attendance records
  if (decision === 'approved' && issue.issue_type === 'correction') {
    if (issue.requested_check_in) {
      await db.prepare(
        `INSERT INTO attendance_records (id, employee_id, type, timestamp, status, device_info)
         VALUES (?, ?, 'check-in', ?, 'accepted', 'correction')`
      ).bind(uuid(), issue.employee_id, issue.requested_check_in).run();
    }
    if (issue.requested_check_out) {
      await db.prepare(
        `INSERT INTO attendance_records (id, employee_id, type, timestamp, status, device_info)
         VALUES (?, ?, 'check-out', ?, 'accepted', 'correction')`
      ).bind(uuid(), issue.employee_id, issue.requested_check_out).run();
    }
  }
  return { ok: true };
}

// ─── Admin panel ─────────────────────────────────────────────────────────
async function adminLogin(db, secret, username, password) {
  const admin = await db.prepare('SELECT * FROM admins WHERE username = ?').bind(username).first();
  if (!admin) return { ok: false, error: 'یوزرنیم یا پسورد اشتباه است.' };
  if ((await sha256Hex(String(password))) !== admin.password_hash) {
    return { ok: false, error: 'یوزرنیم یا پسورد اشتباه است.' };
  }
  const token = await signAdminToken(secret, admin.id);
  return { ok: true, data: { token, username: admin.username, role: admin.role || 'admin', workshop_id: admin.assigned_workshop_id } };
}

async function getDailySummary(db, dateStr, workshopId) {
  const targetKey = dateStr ? String(dateStr).slice(0, 10) : tehranDateKey();
  const employees = await getEmployees(db);
  const workshops = await getWorkshops(db);
  const allRecords = (await db.prepare('SELECT * FROM attendance_records').all()).results;
  const records = allRecords.filter(r =>
    (r.status === 'accepted' || r.status === 'pending_supervisor') &&
    tehranDateKey(new Date(r.timestamp)) === targetKey
  );

  return employees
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
        workedHours = ((new Date(checkOut.timestamp) - new Date(checkIn.timestamp)) / 3600000).toFixed(2);
      }
      return {
        employee_id: emp.id,
        full_name: emp.full_name,
        employee_code: emp.employee_code,
        workshop_name: workshop ? workshop.name : '',
        check_in_time: checkIn ? checkIn.timestamp : '',
        check_out_time: checkOut ? checkOut.timestamp : '',
        check_in_status: checkIn ? checkIn.status : '',
        check_out_status: checkOut ? checkOut.status : '',
        worked_hours: workedHours,
        status: checkIn ? (checkOut ? 'تکمیل شده' : 'در حال کار') : 'غایب'
      };
    });
}

async function listPendingAttendance(db, workshopId) {
  const sql = workshopId
    ? `SELECT r.*, e.full_name, e.employee_code FROM attendance_records r
       JOIN employees e ON e.id = r.employee_id
       WHERE r.status = 'pending_supervisor' AND e.assigned_workshop_id = ?
       ORDER BY r.timestamp DESC LIMIT 100`
    : `SELECT r.*, e.full_name, e.employee_code FROM attendance_records r
       JOIN employees e ON e.id = r.employee_id
       WHERE r.status = 'pending_supervisor'
       ORDER BY r.timestamp DESC LIMIT 100`;
  const stmt = workshopId ? db.prepare(sql).bind(workshopId) : db.prepare(sql);
  return (await stmt.all()).results;
}

async function exportAttendanceCsv(db, dateStr) {
  const allRecords = (await db.prepare('SELECT * FROM attendance_records').all()).results;
  const employees = (await db.prepare('SELECT * FROM employees').all()).results;
  const filtered = dateStr
    ? allRecords.filter(r => tehranDateKey(new Date(r.timestamp)) === dateStr)
    : allRecords;
  const header = ['id', 'employee_code', 'full_name', 'type', 'timestamp', 'status'];
  const lines = [header.join(',')];
  filtered.forEach(r => {
    const emp = employees.find(e => String(e.id) === String(r.employee_id));
    lines.push([r.id, emp ? emp.employee_code : '', emp ? emp.full_name : '', r.type, r.timestamp, r.status]
      .map(csvEscape).join(','));
  });
  return lines.join('\n');
}

async function getDashboard(db, admin) {
  const workshopId = admin.role === 'supervisor' ? admin.assigned_workshop_id : null;
  const employees = await getEmployees(db);
  const workshops = await getWorkshops(db);
  const todayKey = tehranDateKey();
  const allRecords = (await db.prepare('SELECT * FROM attendance_records').all()).results;
  const todayRecords = allRecords.filter(r =>
    (r.status === 'accepted' || r.status === 'pending_supervisor') &&
    tehranDateKey(new Date(r.timestamp)) === todayKey
  );
  const requests = await listRequests(db, 'pending');
  const issues = await listIssues(db, 'pending');
  const pendingAttendance = await listPendingAttendance(db, workshopId);

  const scopedEmployees = workshopId
    ? employees.filter(e => String(e.assigned_workshop_id) === String(workshopId))
    : employees;

  return {
    admin,
    employees,
    workshops,
    summary: await getDailySummary(db, todayKey, workshopId),
    pending_requests: requests,
    pending_issues: issues,
    pending_attendance: pendingAttendance,
    kpi: {
      total_employees: scopedEmployees.length,
      checked_in_today: new Set(todayRecords.filter(r => r.type === 'check-in').map(r => r.employee_id)).size,
      pending_requests: requests.length,
      open_issues: issues.length,
      pending_attendance: pendingAttendance.length
    }
  };
}

// ─── Workshop / user management ──────────────────────────────────────────
async function saveWorkshop(db, secret, token, payload) {
  const adminId = await verifyAdminToken(secret, token);
  if (!adminId) return { ok: false, error: 'نیاز به ورود مجدد دارید.' };
  const admin = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(adminId).first();
  if (!admin || admin.role !== 'admin') return { ok: false, error: 'دسترسی غیرمجاز.' };
  const name = String(payload.name || '').trim();
  const method = ['face', 'supervisor', 'both'].includes(payload.method) ? payload.method : 'face';
  if (!name) return { ok: false, error: 'نام کارگاه الزامی است.' };
  if (payload.id) {
    await db.prepare('UPDATE workshops SET name = ?, method = ? WHERE id = ?')
      .bind(name, method, payload.id).run();
  } else {
    await db.prepare('INSERT INTO workshops (id, name, method) VALUES (?, ?, ?)')
      .bind(uuid(), name, method).run();
  }
  return { ok: true };
}

async function setWorkshopMethod(db, secret, token, workshopId, method) {
  const adminId = await verifyAdminToken(secret, token);
  if (!adminId) return { ok: false, error: 'نیاز به ورود مجدد دارید.' };
  const admin = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(adminId).first();
  if (!admin || admin.role !== 'admin') return { ok: false, error: 'دسترسی غیرمجاز.' };
  if (!['face', 'supervisor', 'both'].includes(method)) return { ok: false, error: 'روش نامعتبر.' };
  await db.prepare('UPDATE workshops SET method = ? WHERE id = ?').bind(method, workshopId).run();
  return { ok: true };
}

async function saveEmployee(db, secret, token, payload) {
  const adminId = await verifyAdminToken(secret, token);
  if (!adminId) return { ok: false, error: 'نیاز به ورود مجدد دارید.' };
  const admin = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(adminId).first();
  if (!admin || admin.role !== 'admin') return { ok: false, error: 'دسترسی غیرمجاز.' };
  const fullName = String(payload.full_name || '').trim();
  const code = String(payload.employee_code || '').trim();
  const pin = String(payload.pin || '').trim();
  const workshopId = String(payload.assigned_workshop_id || '').trim() || null;
  if (!fullName || !code || !pin) return { ok: false, error: 'نام، کد پرسنلی و پین الزامی است.' };
  if (payload.id) {
    await db.prepare('UPDATE employees SET full_name = ?, employee_code = ?, pin = ?, assigned_workshop_id = ? WHERE id = ?')
      .bind(fullName, code, pin, workshopId, payload.id).run();
  } else {
    await db.prepare('INSERT INTO employees (id, full_name, employee_code, pin, assigned_workshop_id) VALUES (?, ?, ?, ?, ?)')
      .bind(uuid(), fullName, code, pin, workshopId).run();
  }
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

// ─── Router ──────────────────────────────────────────────────────────────
export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const action = url.searchParams.get('action');
  const db = env.DB;
  try {
    switch (action) {
      case 'workshops':
        return json({ ok: true, data: await getWorkshops(db) });
      case 'employees':
        return json({ ok: true, data: await getEmployees(db) });
      case 'history':
        return json({ ok: true, data: await getAttendanceHistory(db, url.searchParams.get('employeeId')) });
      case 'last-status':
        return json({ ok: true, data: await getLastStatus(db, url.searchParams.get('employeeId')) });
      case 'get-face':
        return json(await getFace(db, url.searchParams.get('employeeId')));
      case 'admin-summary': {
        const adminId = await verifyAdminToken(env.ADMIN_TOKEN_SECRET, url.searchParams.get('token'));
        if (!adminId) return json({ ok: false, error: 'نیاز به ورود مجدد به پنل مدیر دارید.' }, 401);
        const admin = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(adminId).first();
        return json({ ok: true, data: await getDailySummary(db, url.searchParams.get('date'), admin && admin.role === 'supervisor' ? admin.assigned_workshop_id : null) });
      }
      case 'admin-export-csv': {
        const adminId = await verifyAdminToken(env.ADMIN_TOKEN_SECRET, url.searchParams.get('token'));
        if (!adminId) return json({ ok: false, error: 'نیاز به ورود مجدد دارید.' }, 401);
        const csv = await exportAttendanceCsv(db, url.searchParams.get('date'));
        return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }
      case 'admin-dashboard': {
        const adminId = await verifyAdminToken(env.ADMIN_TOKEN_SECRET, url.searchParams.get('token'));
        if (!adminId) return json({ ok: false, error: 'نیاز به ورود مجدد دارید.' }, 401);
        const admin = await db.prepare('SELECT * FROM admins WHERE id = ?').bind(adminId).first();
        return json({ ok: true, data: await getDashboard(db, admin) });
      }
      case 'requests':
        return json({ ok: true, data: await listRequests(db, url.searchParams.get('status')) });
      case 'issues':
        return json({ ok: true, data: await listIssues(db, url.searchParams.get('status')) });
      case 'my-requests':
        return json({ ok: true, data: await listRequests(db, null, url.searchParams.get('employeeId')) });
      case 'my-issues':
        return json({ ok: true, data: await listIssues(db, null, url.searchParams.get('employeeId')) });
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
  try { payload = JSON.parse(await request.text()); }
  catch { return json({ ok: false, error: 'بدنه درخواست نامعتبر است.' }, 400); }

  try {
    switch (action) {
      case 'login':          return json(await login(db, payload.employee_code, payload.pin));
      case 'save-face':      return json(await saveFace(db, payload));
      case 'check-in':       return json(await recordAttendance(db, payload, 'check-in'));
      case 'check-out':      return json(await recordAttendance(db, payload, 'check-out'));
      case 'admin-login':    return json(await adminLogin(db, env.ADMIN_TOKEN_SECRET, payload.username, payload.password));
      case 'add-user':       return json(await addAdminUser(db, env.ADMIN_TOKEN_SECRET, payload.token, payload));
      case 'save-workshop':  return json(await saveWorkshop(db, env.ADMIN_TOKEN_SECRET, payload.token, payload));
      case 'set-method':     return json(await setWorkshopMethod(db, env.ADMIN_TOKEN_SECRET, payload.token, payload.workshop_id, payload.method));
      case 'save-employee':  return json(await saveEmployee(db, env.ADMIN_TOKEN_SECRET, payload.token, payload));
      case 'request-leave':  return json(await createRequest(db, payload, 'leave'));
      case 'request-mission': return json(await createRequest(db, payload, 'mission'));
      case 'request-correction': return json(await createCorrection(db, payload));
      case 'review-attendance': return json(await reviewAttendance(db, env.ADMIN_TOKEN_SECRET, payload.token, payload.record_id, payload.decision));
      case 'decide-request': return json(await decideRequest(db, env.ADMIN_TOKEN_SECRET, payload.token, payload.request_id, payload.decision, payload.note));
      case 'decide-issue':   return json(await decideIssue(db, env.ADMIN_TOKEN_SECRET, payload.token, payload.issue_id, payload.decision, payload.note));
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
