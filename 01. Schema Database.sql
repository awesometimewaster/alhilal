-- ============================================================================
-- SKEMA DATABASE TERPUSAT (SINGLE SOURCE OF TRUTH)
-- Proses Pendaftaran & Validasi Pembayaran Digital — LKP Al Hilal Bandung
-- Target DBMS: PostgreSQL 15+
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Master Program Pelatihan
CREATE TABLE programs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code            VARCHAR(32) NOT NULL UNIQUE,
    name            VARCHAR(150) NOT NULL,
    description     TEXT,
    fee_amount      NUMERIC(12, 2) NOT NULL CHECK (fee_amount >= 0),
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Master Kelas / Batch (Mendukung Row-Level Locking Anti-Overbooking)
CREATE TABLE classes_batches (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    program_id      UUID NOT NULL REFERENCES programs(id) ON DELETE RESTRICT,
    batch_name      VARCHAR(100) NOT NULL,
    schedule_info   VARCHAR(200) NOT NULL,
    max_quota       INTEGER NOT NULL CHECK (max_quota > 0),
    locked_count    INTEGER NOT NULL DEFAULT 0 CHECK (locked_count >= 0),
    enrolled_count  INTEGER NOT NULL DEFAULT 0 CHECK (enrolled_count >= 0),
    status          VARCHAR(20) NOT NULL DEFAULT 'OPEN'
                    CHECK (status IN ('OPEN', 'FULL', 'CLOSED')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_quota_capacity CHECK (locked_count + enrolled_count <= max_quota)
);

CREATE INDEX idx_batches_program_status ON classes_batches(program_id, status);

-- 3. Profil Tunggal Peserta (Menghilangkan Duplikasi & Silo Data)
CREATE TABLE participants (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    nik_or_id       VARCHAR(32) NOT NULL UNIQUE,
    full_name       VARCHAR(150) NOT NULL,
    email           VARCHAR(150) NOT NULL,
    phone_wa        VARCHAR(25) NOT NULL,
    address         TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Transaksi Pendaftaran & State Machine Status
CREATE TABLE registrations (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    registration_code   VARCHAR(40) NOT NULL UNIQUE,
    participant_id      UUID NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
    batch_id            UUID NOT NULL REFERENCES classes_batches(id) ON DELETE RESTRICT,
    amount_due          NUMERIC(12, 2) NOT NULL CHECK (amount_due >= 0),
    status              VARCHAR(25) NOT NULL DEFAULT 'PENDING_PAYMENT'
                        CHECK (status IN (
                            'PENDING_PAYMENT',
                            'ENROLLED',
                            'EXPIRED',
                            'MANUAL_REVIEW',
                            'FAILED'
                        )),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expired_at          TIMESTAMPTZ NOT NULL,
    enrolled_at         TIMESTAMPTZ
);

CREATE INDEX idx_registrations_status_expired ON registrations(status, expired_at);

-- 5. Transaksi Pembayaran & Idempotency Log Payment Gateway
CREATE TABLE payments (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    registration_id      UUID NOT NULL REFERENCES registrations(id) ON DELETE RESTRICT,
    pg_transaction_id    VARCHAR(100) NOT NULL UNIQUE, -- Kunci Idempotency
    payment_method       VARCHAR(40) NOT NULL,         -- QRIS, VA_BCA, VA_BRI, dll.
    va_or_pay_url        TEXT,
    amount_paid          NUMERIC(12, 2) NOT NULL DEFAULT 0,
    pg_status            VARCHAR(30) NOT NULL DEFAULT 'PENDING'
                         CHECK (pg_status IN ('PENDING', 'SETTLEMENT', 'EXPIRED', 'FAILED', 'ANOMALY')),
    paid_at              TIMESTAMPTZ,
    raw_webhook_payload  JSONB,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Modul LMS Terintegrasi (Auto-Enrollment & Akses Kelas Menggantikan Grup WA)
CREATE TABLE lms_enrollments (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    registration_id     UUID NOT NULL UNIQUE REFERENCES registrations(id) ON DELETE RESTRICT,
    participant_id      UUID NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
    batch_id            UUID NOT NULL REFERENCES classes_batches(id) ON DELETE RESTRICT,
    lms_username        VARCHAR(120) NOT NULL,
    course_url          TEXT NOT NULL,
    lms_status          VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'
                        CHECK (lms_status IN ('ACTIVE', 'COMPLETED', 'SUSPENDED')),
    progress_pct        NUMERIC(5, 2) NOT NULL DEFAULT 0.00 CHECK (progress_pct BETWEEN 0 AND 100),
    activated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_lms_participant ON lms_enrollments(participant_id, lms_status);

-- 7. Audit Trail (Tata Kelola & Akuntabilitas Smart Management)
CREATE TABLE audit_logs (
    id              BIGSERIAL PRIMARY KEY,
    entity_type     VARCHAR(40) NOT NULL,
    entity_id       UUID NOT NULL,
    old_status      VARCHAR(30),
    new_status      VARCHAR(30) NOT NULL,
    actor           VARCHAR(80) NOT NULL, -- 'SYSTEM_WEBHOOK', 'SCHEDULER_SLA', 'FINANCE_USER', dll.
    notes           TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_audit_entity ON audit_logs(entity_type, entity_id);

-- ============================================================================
-- SAMPLE SEED DATA — LKP AL HILAL BANDUNG
-- ============================================================================
INSERT INTO programs (code, name, description, fee_amount) VALUES
('PRG-KMP-01', 'Operator Komputer & Perkantoran Digital', 'Pelatihan Ms. Office, Google Workspace, dan Administrasi Digital', 1250000.00),
('PRG-DSG-02', 'Desain Grafis & Konten Kreatif', 'Pelatihan Canva Pro, Adobe Illustrator, dan Strategi Konten Sosial Media', 1500000.00),
('PRG-ING-03', 'Bahasa Inggris Bisnis & Percakapan', 'Pelatihan komunikasi profesional untuk dunia kerja', 1100000.00);

INSERT INTO classes_batches (program_id, batch_name, schedule_info, max_quota)
SELECT id, 'Batch Mei 2026 - Pagi', 'Senin & Rabu, 09.00 - 11.30 WIB (Lab 1)', 50
FROM programs WHERE code = 'PRG-KMP-01';

INSERT INTO classes_batches (program_id, batch_name, schedule_info, max_quota)
SELECT id, 'Batch Mei 2026 - Akhir Pekan', 'Sabtu, 09.00 - 14.00 WIB (Lab 2)', 50
FROM programs WHERE code = 'PRG-DSG-02';
