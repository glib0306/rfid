-- SmartCampus RFID: core schema (SRS section 7).
-- Works on MySQL 8.x and MariaDB 10.4+.

-- ---------- Users, roles, permissions (RBAC, SRS 8.2) ----------
CREATE TABLE roles (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(50) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL
) ENGINE=InnoDB;

CREATE TABLE permissions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(80) NOT NULL UNIQUE,
  description VARCHAR(255) NULL
) ENGINE=InnoDB;

CREATE TABLE role_permissions (
  role_id INT NOT NULL,
  permission_id INT NOT NULL,
  PRIMARY KEY (role_id, permission_id),
  FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE,
  FOREIGN KEY (permission_id) REFERENCES permissions(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(80) NOT NULL UNIQUE,
  password_hash VARCHAR(100) NOT NULL,
  full_name VARCHAR(150) NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  failed_logins INT NOT NULL DEFAULT 0,
  locked_until DATETIME(3) NULL,
  token_version INT NOT NULL DEFAULT 0,
  last_login_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB;

CREATE TABLE user_roles (
  user_id INT NOT NULL,
  role_id INT NOT NULL,
  PRIMARY KEY (user_id, role_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ---------- Academic ----------
CREATE TABLE academic_years (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(50) NOT NULL UNIQUE,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  is_current TINYINT(1) NOT NULL DEFAULT 0
) ENGINE=InnoDB;

CREATE TABLE classes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  academic_year_id INT NOT NULL,
  grade VARCHAR(20) NOT NULL,
  section VARCHAR(20) NOT NULL,
  name VARCHAR(80) NOT NULL,
  class_teacher_id INT NULL,
  UNIQUE KEY uq_class (academic_year_id, grade, section),
  FOREIGN KEY (academic_year_id) REFERENCES academic_years(id),
  FOREIGN KEY (class_teacher_id) REFERENCES users(id)
) ENGINE=InnoDB;

-- ---------- Students and guardians ----------
CREATE TABLE students (
  id INT AUTO_INCREMENT PRIMARY KEY,
  admission_no VARCHAR(30) NOT NULL UNIQUE,
  first_name VARCHAR(80) NOT NULL,
  last_name VARCHAR(80) NOT NULL,
  date_of_birth DATE NULL,
  gender VARCHAR(20) NULL,
  photo_url VARCHAR(255) NULL,
  status ENUM('active','suspended','transferred','graduated','withdrawn') NOT NULL DEFAULT 'active',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY ix_students_name (last_name, first_name),
  KEY ix_students_status (status)
) ENGINE=InnoDB;

CREATE TABLE student_enrollments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  student_id INT NOT NULL,
  class_id INT NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NULL,
  is_current TINYINT(1) NULL DEFAULT 1,
  -- is_current is 1 or NULL so a student can have only one current enrollment.
  UNIQUE KEY uq_current_enrollment (student_id, is_current),
  FOREIGN KEY (student_id) REFERENCES students(id),
  FOREIGN KEY (class_id) REFERENCES classes(id)
) ENGINE=InnoDB;

-- Student history (FR-STU-010): status changes, transfers, edits.
CREATE TABLE student_history (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  student_id INT NOT NULL,
  change_type VARCHAR(40) NOT NULL,
  details TEXT NULL,
  changed_by INT NULL,
  changed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_hist_student (student_id, changed_at),
  FOREIGN KEY (student_id) REFERENCES students(id)
) ENGINE=InnoDB;

CREATE TABLE guardians (
  id INT AUTO_INCREMENT PRIMARY KEY,
  full_name VARCHAR(150) NOT NULL,
  phone VARCHAR(40) NULL,
  email VARCHAR(150) NULL,
  user_id INT NULL UNIQUE,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE student_guardians (
  student_id INT NOT NULL,
  guardian_id INT NOT NULL,
  relationship VARCHAR(40) NOT NULL,
  is_emergency_contact TINYINT(1) NOT NULL DEFAULT 0,
  can_view_attendance TINYINT(1) NOT NULL DEFAULT 1,
  can_view_movements TINYINT(1) NOT NULL DEFAULT 1,
  PRIMARY KEY (student_id, guardian_id),
  FOREIGN KEY (student_id) REFERENCES students(id),
  FOREIGN KEY (guardian_id) REFERENCES guardians(id)
) ENGINE=InnoDB;

-- ---------- RFID cards (SCM-003) ----------
-- credential_id is the identifier the reader returns after mutual authentication
-- with the secure card application (e.g. DESFire EV2/EV3). The raw UID is only kept
-- as a hash for inventory lookups and is never used for authorization (HRS-RFID-005).
CREATE TABLE rfid_cards (
  id INT AUTO_INCREMENT PRIMARY KEY,
  credential_id VARCHAR(64) NOT NULL UNIQUE,
  uid_hash CHAR(64) NULL,
  card_type VARCHAR(40) NOT NULL DEFAULT 'DESFire EV3',
  status ENUM('inventory','active','blocked','lost','revoked') NOT NULL DEFAULT 'inventory',
  expires_at DATE NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY ix_cards_status (status)
) ENGINE=InnoDB;

CREATE TABLE card_assignments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  card_id INT NOT NULL,
  student_id INT NOT NULL,
  assigned_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  assigned_by INT NULL,
  ended_at DATETIME(3) NULL,
  end_reason VARCHAR(80) NULL,
  -- 1 while active, NULL once ended. The unique keys stop a card from being
  -- assigned twice and a student from holding two active cards (FR-RFID-010).
  is_active TINYINT(1) NULL DEFAULT 1,
  UNIQUE KEY uq_active_card (card_id, is_active),
  UNIQUE KEY uq_active_student (student_id, is_active),
  FOREIGN KEY (card_id) REFERENCES rfid_cards(id),
  FOREIGN KEY (student_id) REFERENCES students(id),
  FOREIGN KEY (assigned_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE card_status_history (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  card_id INT NOT NULL,
  old_status VARCHAR(20) NULL,
  new_status VARCHAR(20) NOT NULL,
  reason VARCHAR(255) NULL,
  changed_by INT NULL,
  changed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_card_hist (card_id, changed_at),
  FOREIGN KEY (card_id) REFERENCES rfid_cards(id)
) ENGINE=InnoDB;

-- ---------- Physical layout ----------
CREATE TABLE buildings (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(30) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL
) ENGINE=InnoDB;

CREATE TABLE zones (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(30) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL,
  building_id INT NULL,
  capacity INT NULL,
  FOREIGN KEY (building_id) REFERENCES buildings(id)
) ENGINE=InnoDB;

CREATE TABLE gates (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(30) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL,
  zone_id INT NOT NULL,
  -- Access schedule (FR-ACC-005). NULL means always open.
  open_time TIME NULL,
  close_time TIME NULL,
  anti_passback ENUM('off','soft','hard') NOT NULL DEFAULT 'soft',
  -- Passages per minute per lane that the lane can handle; used for congestion.
  lane_capacity_per_min INT NOT NULL DEFAULT 20,
  is_enabled TINYINT(1) NOT NULL DEFAULT 1,
  FOREIGN KEY (zone_id) REFERENCES zones(id)
) ENGINE=InnoDB;

CREATE TABLE devices (
  id INT AUTO_INCREMENT PRIMARY KEY,
  device_code VARCHAR(50) NOT NULL UNIQUE,
  device_type ENUM('controller','reader','counter','camera','gateway') NOT NULL,
  gate_id INT NULL,
  lane INT NULL,
  direction ENUM('in','out','both') NULL,
  -- HMAC secret for device request signing. Store a per-device random value in production.
  secret VARCHAR(128) NOT NULL,
  status ENUM('online','offline','unknown','disabled') NOT NULL DEFAULT 'unknown',
  last_seen_at DATETIME(3) NULL,
  firmware VARCHAR(50) NULL,
  ip_address VARCHAR(45) NULL,
  FOREIGN KEY (gate_id) REFERENCES gates(id)
) ENGINE=InnoDB;

-- ---------- Events ----------
-- An access event is an authorization decision. It does not prove anyone walked through.
CREATE TABLE access_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  event_id VARCHAR(64) NOT NULL UNIQUE,
  schema_version INT NOT NULL DEFAULT 1,
  device_id INT NOT NULL,
  gate_id INT NOT NULL,
  lane INT NULL,
  direction ENUM('in','out') NOT NULL,
  credential_id VARCHAR(64) NOT NULL,
  card_id INT NULL,
  student_id INT NULL,
  result ENUM('granted','denied') NOT NULL,
  reason VARCHAR(60) NOT NULL,
  decided_offline TINYINT(1) NOT NULL DEFAULT 0,
  is_override TINYINT(1) NOT NULL DEFAULT 0,
  override_by INT NULL,
  passage_event_id BIGINT NULL,
  occurred_at DATETIME(3) NOT NULL,
  received_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_access_time (occurred_at),
  KEY ix_access_student (student_id, occurred_at),
  KEY ix_access_match (gate_id, lane, direction, result, passage_event_id, occurred_at),
  FOREIGN KEY (device_id) REFERENCES devices(id),
  FOREIGN KEY (gate_id) REFERENCES gates(id),
  FOREIGN KEY (student_id) REFERENCES students(id)
) ENGINE=InnoDB;

-- A passage event is a physical crossing reported by a counting sensor.
CREATE TABLE passage_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  event_id VARCHAR(64) NOT NULL UNIQUE,
  schema_version INT NOT NULL DEFAULT 1,
  device_id INT NOT NULL,
  gate_id INT NOT NULL,
  lane INT NULL,
  direction ENUM('in','out') NOT NULL,
  person_count INT NOT NULL DEFAULT 1,
  -- How many of person_count have been matched to a granted access event.
  matched_count INT NOT NULL DEFAULT 0,
  -- Set once the match window has closed and any unmatched passage has been alerted.
  reconciled TINYINT(1) NOT NULL DEFAULT 0,
  access_event_id BIGINT NULL,
  occurred_at DATETIME(3) NOT NULL,
  received_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_passage_time (occurred_at),
  KEY ix_passage_match (gate_id, lane, direction, matched_count, occurred_at),
  KEY ix_passage_reconcile (reconciled, occurred_at),
  FOREIGN KEY (device_id) REFERENCES devices(id),
  FOREIGN KEY (gate_id) REFERENCES gates(id)
) ENGINE=InnoDB;

-- Last confirmed location state per student, used for anti-passback and on-campus counts.
CREATE TABLE student_presence (
  student_id INT PRIMARY KEY,
  state ENUM('in','out') NOT NULL,
  gate_id INT NULL,
  confirmed_at DATETIME(3) NOT NULL,
  access_event_id BIGINT NULL,
  FOREIGN KEY (student_id) REFERENCES students(id)
) ENGINE=InnoDB;

CREATE TABLE occupancy_snapshots (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  zone_id INT NOT NULL,
  counter_occupancy INT NOT NULL,
  rfid_occupancy INT NOT NULL,
  source VARCHAR(40) NOT NULL,
  confidence ENUM('high','medium','low') NOT NULL,
  taken_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_occ (zone_id, taken_at),
  FOREIGN KEY (zone_id) REFERENCES zones(id)
) ENGINE=InnoDB;

-- ---------- Attendance ----------
CREATE TABLE attendance (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  student_id INT NOT NULL,
  att_date DATE NOT NULL,
  status ENUM('present','late','absent','excused') NOT NULL,
  first_in DATETIME(3) NULL,
  last_out DATETIME(3) NULL,
  early_departure TINYINT(1) NOT NULL DEFAULT 0,
  source ENUM('rfid','manual','system') NOT NULL DEFAULT 'rfid',
  notes VARCHAR(255) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_att (student_id, att_date),
  KEY ix_att_date (att_date, status),
  FOREIGN KEY (student_id) REFERENCES students(id)
) ENGINE=InnoDB;

CREATE TABLE attendance_corrections (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  attendance_id BIGINT NOT NULL,
  old_status VARCHAR(20) NULL,
  new_status VARCHAR(20) NOT NULL,
  reason VARCHAR(255) NOT NULL,
  corrected_by INT NOT NULL,
  corrected_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  FOREIGN KEY (attendance_id) REFERENCES attendance(id),
  FOREIGN KEY (corrected_by) REFERENCES users(id)
) ENGINE=InnoDB;

-- ---------- Security, alerts, emergency ----------
CREATE TABLE alerts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  alert_type VARCHAR(50) NOT NULL,
  severity ENUM('info','warning','critical') NOT NULL,
  message VARCHAR(255) NOT NULL,
  gate_id INT NULL,
  device_id INT NULL,
  student_id INT NULL,
  details TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  acknowledged_by INT NULL,
  acknowledged_at DATETIME(3) NULL,
  KEY ix_alerts_open (acknowledged_at, created_at),
  KEY ix_alerts_type (alert_type, created_at)
) ENGINE=InnoDB;

CREATE TABLE incidents (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(150) NOT NULL,
  description TEXT NULL,
  severity ENUM('low','medium','high') NOT NULL DEFAULT 'medium',
  status ENUM('open','investigating','closed') NOT NULL DEFAULT 'open',
  alert_id BIGINT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  closed_at DATETIME(3) NULL,
  FOREIGN KEY (alert_id) REFERENCES alerts(id),
  FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE emergency_events (
  id INT AUTO_INCREMENT PRIMARY KEY,
  emergency_type VARCHAR(50) NOT NULL,
  description VARCHAR(255) NULL,
  declared_by INT NOT NULL,
  declared_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  closed_by INT NULL,
  closed_at DATETIME(3) NULL,
  FOREIGN KEY (declared_by) REFERENCES users(id)
) ENGINE=InnoDB;

-- Headcount at assembly points. Only a person confirming a student counts here;
-- an RFID event never marks a student as safe.
CREATE TABLE emergency_headcounts (
  emergency_id INT NOT NULL,
  student_id INT NOT NULL,
  status ENUM('accounted','missing','absent_today') NOT NULL,
  assembly_point VARCHAR(80) NULL,
  recorded_by INT NOT NULL,
  recorded_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (emergency_id, student_id),
  FOREIGN KEY (emergency_id) REFERENCES emergency_events(id),
  FOREIGN KEY (student_id) REFERENCES students(id)
) ENGINE=InnoDB;

-- ---------- Audit (SRS 13) ----------
CREATE TABLE audit_logs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NULL,
  device_id INT NULL,
  action VARCHAR(80) NOT NULL,
  entity VARCHAR(50) NULL,
  entity_id VARCHAR(64) NULL,
  details TEXT NULL,
  ip_address VARCHAR(45) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_audit_time (created_at),
  KEY ix_audit_entity (entity, entity_id)
) ENGINE=InnoDB;

-- ---------- Configuration and housekeeping ----------
CREATE TABLE settings (
  setting_key VARCHAR(80) PRIMARY KEY,
  setting_value VARCHAR(255) NOT NULL,
  description VARCHAR(255) NULL
) ENGINE=InnoDB;

CREATE TABLE notifications (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NULL,
  guardian_id INT NULL,
  channel ENUM('portal','sms','email') NOT NULL DEFAULT 'portal',
  title VARCHAR(150) NOT NULL,
  body VARCHAR(500) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  read_at DATETIME(3) NULL,
  KEY ix_notif_guardian (guardian_id, created_at)
) ENGINE=InnoDB;

CREATE TABLE device_sync_checkpoints (
  device_id INT PRIMARY KEY,
  last_event_at DATETIME(3) NULL,
  last_sync_at DATETIME(3) NOT NULL,
  events_received BIGINT NOT NULL DEFAULT 0,
  duplicates_ignored BIGINT NOT NULL DEFAULT 0,
  FOREIGN KEY (device_id) REFERENCES devices(id)
) ENGINE=InnoDB;

CREATE TABLE ai_models (
  id INT AUTO_INCREMENT PRIMARY KEY,
  model_code VARCHAR(60) NOT NULL,
  version VARCHAR(30) NOT NULL,
  algorithm VARCHAR(60) NOT NULL,
  training_dataset_ref VARCHAR(255) NULL,
  trained_at DATETIME(3) NULL,
  evaluation TEXT NULL,
  artifact_path VARCHAR(255) NULL,
  approval_status ENUM('draft','approved','rejected') NOT NULL DEFAULT 'draft',
  deployment_status ENUM('inactive','active','rolled_back') NOT NULL DEFAULT 'inactive',
  previous_model_id INT NULL,
  UNIQUE KEY uq_model (model_code, version)
) ENGINE=InnoDB;

CREATE TABLE ai_predictions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  model_id INT NOT NULL,
  target VARCHAR(60) NOT NULL,
  gate_id INT NULL,
  predicted_for DATETIME(3) NOT NULL,
  predicted_value DOUBLE NOT NULL,
  lower_bound DOUBLE NULL,
  upper_bound DOUBLE NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_pred (target, predicted_for),
  FOREIGN KEY (model_id) REFERENCES ai_models(id)
) ENGINE=InnoDB;

CREATE TABLE backup_history (
  id INT AUTO_INCREMENT PRIMARY KEY,
  started_at DATETIME(3) NOT NULL,
  finished_at DATETIME(3) NULL,
  status ENUM('running','success','failed') NOT NULL,
  file_path VARCHAR(255) NULL,
  size_bytes BIGINT NULL,
  initiated_by INT NULL,
  notes VARCHAR(255) NULL
) ENGINE=InnoDB;
