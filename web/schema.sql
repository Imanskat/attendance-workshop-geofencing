CREATE TABLE IF NOT EXISTS workshops (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  lat REAL,
  lng REAL,
  radius REAL,
  method TEXT NOT NULL DEFAULT 'face'
);

CREATE TABLE IF NOT EXISTS employees (
  id TEXT PRIMARY KEY,
  full_name TEXT NOT NULL,
  employee_code TEXT NOT NULL UNIQUE,
  pin TEXT NOT NULL,
  assigned_workshop_id TEXT,
  face_descriptor TEXT
);

CREATE TABLE IF NOT EXISTS attendance_records (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL,
  type TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  face_image TEXT,
  device_info TEXT,
  status TEXT NOT NULL,
  supervisor_id TEXT,
  reviewed_at TEXT
);

CREATE TABLE IF NOT EXISTS admins (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  assigned_workshop_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS time_off_requests (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL,
  request_type TEXT NOT NULL,
  duration_type TEXT NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  requested_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  decision_note TEXT
);

CREATE TABLE IF NOT EXISTS attendance_issues (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL,
  issue_type TEXT NOT NULL,
  work_date TEXT NOT NULL,
  requested_check_in TEXT,
  requested_check_out TEXT,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  decision_note TEXT
);

-- ─── Migration for existing deployments (run once on remote DB) ───────────
-- ALTER TABLE workshops ADD COLUMN method TEXT NOT NULL DEFAULT 'face';
-- ALTER TABLE employees ADD COLUMN face_descriptor TEXT;
-- ALTER TABLE attendance_records ADD COLUMN face_image TEXT;
-- ALTER TABLE attendance_records ADD COLUMN supervisor_id TEXT;
-- ALTER TABLE attendance_records ADD COLUMN reviewed_at TEXT;
-- ALTER TABLE attendance_issues ADD COLUMN requested_check_in TEXT;
-- ALTER TABLE attendance_issues ADD COLUMN requested_check_out TEXT;
-- ALTER TABLE attendance_issues ADD COLUMN reason TEXT;

-- داده نمونه
INSERT OR IGNORE INTO workshops (id, name, method)
VALUES ('1', 'کارگاه چیتگر', 'face');

INSERT OR IGNORE INTO employees (id, full_name, employee_code, pin, assigned_workshop_id)
VALUES
  ('1', 'محمدعلی دربانی', '1001', '12345', '1'),
  ('2', 'محمدرضا ملکی',   '1002', '6789',  '1');

-- برای ساخت اولین ادمین، مستقیماً روی دیتابیس اجرا کنید:
--   INSERT INTO admins (id, username, password_hash, role, created_at)
--   VALUES ('<uuid>', 'admin', '<sha256-hex-of-your-password>', 'admin', '<iso-timestamp>');
