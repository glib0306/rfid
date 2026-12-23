-- SmartCampus RFID: academic timetable, classrooms, library, labs, transport,
-- parent portal, MFA, AI anomalies (SRS 3.8-3.13, 3.17, 8.1).

-- ---------- Academic (SCM-008) ----------
CREATE TABLE subjects (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(20) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL
) ENGINE=InnoDB;

CREATE TABLE terms (
  id INT AUTO_INCREMENT PRIMARY KEY,
  academic_year_id INT NOT NULL,
  name VARCHAR(50) NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  UNIQUE KEY uq_term (academic_year_id, name),
  FOREIGN KEY (academic_year_id) REFERENCES academic_years(id)
) ENGINE=InnoDB;

CREATE TABLE holidays (
  id INT AUTO_INCREMENT PRIMARY KEY,
  holiday_date DATE NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL
) ENGINE=InnoDB;

-- Classrooms, labs, library and other rooms (SCM-009..011).
CREATE TABLE rooms (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(30) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL,
  building_id INT NOT NULL,
  room_type ENUM('classroom','lab','library','hall','other') NOT NULL DEFAULT 'classroom',
  capacity INT NULL,
  open_time TIME NULL,
  close_time TIME NULL,
  FOREIGN KEY (building_id) REFERENCES buildings(id)
) ENGINE=InnoDB;

ALTER TABLE classes ADD COLUMN home_room_id INT NULL, ADD FOREIGN KEY (home_room_id) REFERENCES rooms(id);

CREATE TABLE timetables (
  id INT AUTO_INCREMENT PRIMARY KEY,
  academic_year_id INT NOT NULL,
  class_id INT NOT NULL,
  subject_id INT NOT NULL,
  teacher_id INT NULL,
  room_id INT NULL,
  weekday TINYINT NOT NULL,           -- 0 = Sunday .. 6 = Saturday
  start_time TIME NOT NULL,
  end_time TIME NOT NULL,
  KEY ix_tt_class (class_id, weekday, start_time),
  KEY ix_tt_room (room_id, weekday, start_time),
  KEY ix_tt_teacher (teacher_id, weekday, start_time),
  FOREIGN KEY (academic_year_id) REFERENCES academic_years(id),
  FOREIGN KEY (class_id) REFERENCES classes(id),
  FOREIGN KEY (subject_id) REFERENCES subjects(id),
  FOREIGN KEY (teacher_id) REFERENCES users(id),
  FOREIGN KEY (room_id) REFERENCES rooms(id)
) ENGINE=InnoDB;

-- ---------- Devices in rooms and buses ----------
ALTER TABLE devices
  MODIFY device_type ENUM('controller','reader','counter','camera','gateway','room_reader','bus_reader') NOT NULL,
  ADD COLUMN room_id INT NULL,
  ADD COLUMN bus_id INT NULL,
  ADD FOREIGN KEY (room_id) REFERENCES rooms(id);

-- Taps on classroom, lab and library readers.
CREATE TABLE room_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  event_id VARCHAR(64) NOT NULL UNIQUE,
  device_id INT NOT NULL,
  room_id INT NOT NULL,
  credential_id VARCHAR(64) NOT NULL,
  card_id INT NULL,
  student_id INT NULL,
  direction ENUM('in','out') NOT NULL,
  result ENUM('granted','denied') NOT NULL,
  reason VARCHAR(60) NOT NULL,
  timetable_id INT NULL,
  occurred_at DATETIME(3) NOT NULL,
  received_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_room_time (room_id, occurred_at),
  KEY ix_room_student (student_id, occurred_at),
  FOREIGN KEY (device_id) REFERENCES devices(id),
  FOREIGN KEY (room_id) REFERENCES rooms(id)
) ENGINE=InnoDB;

-- Classroom / subject attendance, separate from campus attendance (FR-ATT-004/005/013).
CREATE TABLE class_attendance (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  student_id INT NOT NULL,
  timetable_id INT NOT NULL,
  att_date DATE NOT NULL,
  status ENUM('present','late','absent','excused') NOT NULL,
  source ENUM('rfid','manual') NOT NULL,
  marked_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  marked_by INT NULL,
  notes VARCHAR(255) NULL,
  UNIQUE KEY uq_class_att (student_id, timetable_id, att_date),
  KEY ix_class_att (timetable_id, att_date),
  FOREIGN KEY (student_id) REFERENCES students(id),
  FOREIGN KEY (timetable_id) REFERENCES timetables(id),
  FOREIGN KEY (marked_by) REFERENCES users(id)
) ENGINE=InnoDB;

-- Lab access rights (SCM-011): a student, a whole class or a teacher.
CREATE TABLE lab_authorizations (
  id INT AUTO_INCREMENT PRIMARY KEY,
  room_id INT NOT NULL,
  student_id INT NULL,
  class_id INT NULL,
  user_id INT NULL,
  valid_from DATE NOT NULL,
  valid_to DATE NULL,
  note VARCHAR(255) NULL,
  granted_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_lab (room_id),
  FOREIGN KEY (room_id) REFERENCES rooms(id),
  FOREIGN KEY (student_id) REFERENCES students(id),
  FOREIGN KEY (class_id) REFERENCES classes(id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (granted_by) REFERENCES users(id)
) ENGINE=InnoDB;

-- Library borrowing (SCM-010). A real library system can write here or be bridged by the API.
CREATE TABLE library_loans (
  id INT AUTO_INCREMENT PRIMARY KEY,
  student_id INT NOT NULL,
  item_code VARCHAR(50) NOT NULL,
  title VARCHAR(200) NOT NULL,
  borrowed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  due_date DATE NOT NULL,
  returned_at DATETIME(3) NULL,
  created_by INT NULL,
  KEY ix_loans_student (student_id),
  KEY ix_loans_open (returned_at, due_date),
  FOREIGN KEY (student_id) REFERENCES students(id)
) ENGINE=InnoDB;

-- ---------- Transport (SCM-012) ----------
CREATE TABLE drivers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  full_name VARCHAR(150) NOT NULL,
  phone VARCHAR(40) NULL,
  license_no VARCHAR(50) NULL UNIQUE
) ENGINE=InnoDB;

CREATE TABLE bus_routes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(30) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL,
  stops TEXT NULL
) ENGINE=InnoDB;

CREATE TABLE buses (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(30) NOT NULL UNIQUE,
  plate_no VARCHAR(30) NULL,
  capacity INT NOT NULL DEFAULT 40,
  driver_id INT NULL,
  route_id INT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  FOREIGN KEY (driver_id) REFERENCES drivers(id),
  FOREIGN KEY (route_id) REFERENCES bus_routes(id)
) ENGINE=InnoDB;

ALTER TABLE devices ADD FOREIGN KEY (bus_id) REFERENCES buses(id);

CREATE TABLE student_transport (
  student_id INT PRIMARY KEY,
  bus_id INT NOT NULL,
  stop_name VARCHAR(100) NULL,
  FOREIGN KEY (student_id) REFERENCES students(id),
  FOREIGN KEY (bus_id) REFERENCES buses(id)
) ENGINE=InnoDB;

CREATE TABLE bus_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  event_id VARCHAR(64) NOT NULL UNIQUE,
  device_id INT NOT NULL,
  bus_id INT NOT NULL,
  credential_id VARCHAR(64) NOT NULL,
  card_id INT NULL,
  student_id INT NULL,
  event_type ENUM('board','alight') NOT NULL,
  result ENUM('granted','denied') NOT NULL,
  reason VARCHAR(60) NOT NULL,
  trip ENUM('morning','afternoon','other') NOT NULL,
  occurred_at DATETIME(3) NOT NULL,
  received_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_bus_time (bus_id, occurred_at),
  KEY ix_bus_student (student_id, occurred_at),
  FOREIGN KEY (device_id) REFERENCES devices(id),
  FOREIGN KEY (bus_id) REFERENCES buses(id)
) ENGINE=InnoDB;

-- ---------- Parent portal (SCM-013) ----------
ALTER TABLE student_guardians
  ADD COLUMN can_view_transport TINYINT(1) NOT NULL DEFAULT 1,
  ADD COLUMN receive_notifications TINYINT(1) NOT NULL DEFAULT 1;

ALTER TABLE notifications
  ADD COLUMN student_id INT NULL,
  ADD COLUMN category VARCHAR(40) NOT NULL DEFAULT 'general',
  ADD COLUMN delivery_status ENUM('stored','sent','failed') NOT NULL DEFAULT 'stored',
  ADD KEY ix_notif_user (user_id, created_at);

CREATE TABLE announcements (
  id INT AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(150) NOT NULL,
  body TEXT NOT NULL,
  audience ENUM('all','parents','staff') NOT NULL DEFAULT 'all',
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATE NULL,
  FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB;

-- ---------- MFA for privileged users (SRS 8.1) ----------
ALTER TABLE users
  ADD COLUMN mfa_secret VARCHAR(64) NULL,
  ADD COLUMN mfa_enabled TINYINT(1) NOT NULL DEFAULT 0;

-- ---------- AI (SCM-017) ----------
ALTER TABLE ai_models
  ADD COLUMN target VARCHAR(60) NOT NULL DEFAULT 'campus_entries_15min',
  ADD COLUMN created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ADD COLUMN approved_by INT NULL,
  ADD COLUMN deployed_at DATETIME(3) NULL;

CREATE TABLE ai_anomalies (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  model_id INT NULL,
  gate_id INT NULL,
  period_start DATETIME(3) NOT NULL,
  period_minutes INT NOT NULL,
  observed DOUBLE NOT NULL,
  expected DOUBLE NULL,
  score DOUBLE NOT NULL,
  details TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_anomaly (gate_id, period_start),
  KEY ix_anom_time (period_start)
) ENGINE=InnoDB;
