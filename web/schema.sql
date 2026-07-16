CREATE TABLE IF NOT EXISTS workshops (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  lat REAL,
  lng REAL,
  radius REAL DEFAULT 200,
  max_accuracy REAL DEFAULT 250,
  method TEXT NOT NULL DEFAULT 'gps',
  work_start TEXT,
  work_end TEXT,
  late_threshold INTEGER DEFAULT 15
);

CREATE TABLE IF NOT EXISTS employees (
  id TEXT PRIMARY KEY,
  full_name TEXT NOT NULL,
  employee_code TEXT NOT NULL UNIQUE,
  pin TEXT NOT NULL,
  assigned_workshop_id TEXT
);

CREATE TABLE IF NOT EXISTS attendance_records (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL,
  type TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  lat REAL,
  lng REAL,
  accuracy REAL,
  distance_m REAL,
  photo_image TEXT,
  device_info TEXT,
  status TEXT NOT NULL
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

-- ─── Migration for existing deployments ──────────────────────────────────
-- ALTER TABLE workshops ADD COLUMN max_accuracy REAL DEFAULT 250;
-- ALTER TABLE workshops ADD COLUMN work_start TEXT;
-- ALTER TABLE workshops ADD COLUMN work_end TEXT;
-- ALTER TABLE workshops ADD COLUMN late_threshold INTEGER DEFAULT 15;
-- ALTER TABLE attendance_records ADD COLUMN lat REAL;
-- ALTER TABLE attendance_records ADD COLUMN lng REAL;
-- ALTER TABLE attendance_records ADD COLUMN accuracy REAL;
-- ALTER TABLE attendance_records ADD COLUMN distance_m REAL;
-- ALTER TABLE attendance_records ADD COLUMN photo_image TEXT;
-- UPDATE workshops SET method = 'gps' WHERE method = 'face';
-- UPDATE workshops SET method = 'gps' WHERE method = 'supervisor';

-- داده نمونه
INSERT OR IGNORE INTO workshops (id, name, lat, lng, radius, max_accuracy, method)
VALUES ('1', 'کارگاه چیتگر', 35.7575, 51.3230, 200, 250, 'both');

INSERT OR IGNORE INTO employees (id, full_name, employee_code, pin, assigned_workshop_id)
VALUES
  ('1', 'محمدعلی دربانی', '1001', '12345', '1'),
  ('2', 'محمدرضا ملکی',   '1002', '6789',  '1');
