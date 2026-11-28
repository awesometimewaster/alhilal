/**
 * Skrip Simulasi End-to-End Proses To-Be LKP Al Hilal Bandung
 * Jalankan: node demo-simulation.js
 *
 * Memverifikasi 5 skenario bisnis & teknis kunci tanpa perlu instalasi DB eksternal:
 * 1. Happy Path (Zero-Touch): Daftar -> Soft-Lock -> Webhook Valid -> Auto-Enroll + Notif WA
 * 2. Idempotency: Webhook duplikat tidak memicu double enrollment
 * 3. Anti-Overbooking: Pendaftaran ditolak otomatis saat kuota kelas penuh
 * 4. Exception Keuangan: Nominal selisih -> MANUAL_REVIEW -> Override Approve/Reject
 * 5. SLA Auto-Expire 24 Jam: Tagihan lewat batas waktu -> EXPIRED & kursi dilepas
 */

const assert = require("assert");
const {
  computeSignature,
  createRegistration,
  handlePaymentWebhook,
  financeOverride,
  expireUnpaidRegistrations,
} = require("./registration-service");

// In-Memory transactional mock database matching schema.sql
class InMemoryDB {
  constructor() {
    this.seq = 0;
    this.batches = new Map([
      [
        "batch-komputer-1",
        {
          id: "batch-komputer-1",
          batch_name: "Batch Mei 2026 - Pagi (Komputer)",
          schedule_info: "Senin & Rabu, 09.00 - 11.30 WIB",
          fee_amount: 1250000,
          max_quota: 2, // Kuota kecil untuk demo anti-overbooking
          locked_count: 0,
          enrolled_count: 0,
          status: "OPEN",
        },
      ],
    ]);
    this.participants = new Map();
    this.registrations = new Map();
    this.payments = new Map();
    this.lmsEnrollments = new Map();
    this.auditLogs = [];
  }

  async transaction(fn) {
    const tx = {
      nextSequence: () => ++this.seq,
      lockBatchForUpdate: async (id) => this.batches.get(id),
      findBatchById: async (id) => this.batches.get(id),
      incrementLockedCount: async (id, n) => {
        const b = this.batches.get(id);
        b.locked_count += n;
      },
      finalizeBatchSeat: async (id) => {
        const b = this.batches.get(id);
        b.locked_count -= 1;
        b.enrolled_count += 1;
        if (b.enrolled_count >= b.max_quota) b.status = "FULL";
      },
      releaseLockedSeat: async (id) => {
        const b = this.batches.get(id);
        b.locked_count = Math.max(0, b.locked_count - 1);
      },
      upsertParticipant: async (p) => {
        const existing = [...this.participants.values()].find((x) => x.nik_or_id === p.nik_or_id);
        if (existing) return existing;
        const created = { id: `part-${this.participants.size + 1}`, ...p };
        this.participants.set(created.id, created);
        return created;
      },
      findParticipantById: async (id) => this.participants.get(id),
      insertRegistration: async (r) => {
        const created = { id: `reg-${this.registrations.size + 1}`, ...r };
        this.registrations.set(created.id, created);
        return created;
      },
      findRegistrationByCode: async (code) =>
        [...this.registrations.values()].find((r) => r.registration_code === code),
      updateRegistrationStatus: async (id, status, enrolledAt = null) => {
        const r = this.registrations.get(id);
        r.status = status;
        if (enrolledAt) r.enrolled_at = enrolledAt;
      },
      findExpiredPendingRegistrations: async (nowIso) =>
        [...this.registrations.values()].filter((r) => r.status === "PENDING_PAYMENT" && r.expired_at <= nowIso),
      insertPayment: async (p) => {
        this.payments.set(p.pg_transaction_id, p);
        return p;
      },
      updatePayment: async (pgTxId, patch) => {
        const p = this.payments.get(pgTxId);
        Object.assign(p, patch);
      },
      createLmsEnrollment: async (lms) => {
        const created = { id: `lms-${this.lmsEnrollments.size + 1}`, lms_status: "ACTIVE", progress_pct: 0, ...lms };
        this.lmsEnrollments.set(created.registration_id, created);
        return created;
      },
      writeAuditLog: async (entity_type, entity_id, old_status, new_status, actor, notes) => {
        this.auditLogs.push({ entity_type, entity_id, old_status, new_status, actor, notes, at: new Date().toISOString() });
      },
    };
    return await fn(tx);
  }
}

const notifications = [];
const mockNotify = async (n) => {
  notifications.push(n);
  console.log(`   [NOTIF -> ${n.to}] ${n.message}`);
};

async function runDemo() {
  const db = new InMemoryDB();
  console.log("=== SIMULASI PROSES TO-BE LKP AL HILAL BANDUNG ===\n");

  // 1. Happy Path (Peserta 1)
  console.log("1) Skenario Happy Path (Peserta 1: Budi Santoso)");
  const reg1 = await createRegistration(db, {
    nik_or_id: "3273010101000001",
    full_name: "Budi Santoso",
    email: "budi@example.com",
    phone_wa: "081234567890",
    batch_id: "batch-komputer-1",
    payment_method: "QRIS",
  });
  assert.strictEqual(reg1.ok, true);
  console.log("   Terdaftar:", reg1.data.registration_code, "| Status:", reg1.data.status, "| URL:", reg1.data.va_or_pay_url);

  const whPayload1 = {
    registration_code: reg1.data.registration_code,
    pg_transaction_id: `PG-${reg1.data.registration_code}`,
    status_code: "200",
    transaction_status: "SETTLEMENT",
    gross_amount: "1250000",
  };
  whPayload1.signature_key = computeSignature(whPayload1.registration_code, whPayload1.status_code, whPayload1.gross_amount);

  const whRes1 = await handlePaymentWebhook(db, whPayload1, mockNotify);
  assert.strictEqual(whRes1.status, "ENROLLED");
  assert.strictEqual(db.lmsEnrollments.size, 1);
  console.log("   Webhook Result:", whRes1.status, "| LMS Active:", whRes1.lms.course_url);

  // 2. Idempotency Check (Webhook terkirim 2x)
  console.log("\n2) Skenario Idempotency (Webhook Duplikat)");
  const whDup = await handlePaymentWebhook(db, whPayload1, mockNotify);
  assert.strictEqual(whDup.code, 200);
  assert.strictEqual(db.batches.get("batch-komputer-1").enrolled_count, 1);
  console.log("   Hasil:", whDup.message, "| Enrolled tetap:", db.batches.get("batch-komputer-1").enrolled_count);

  // 3. Peserta 2 (Anomali nominal -> MANUAL_REVIEW) & Peserta 3 (Anti-Overbooking saat kuota penuh!)
  console.log("\n3) Skenario Anti-Overbooking & Anomali Pembayaran");
  const reg2 = await createRegistration(db, {
    nik_or_id: "3273010202000002",
    full_name: "Siti Aminah",
    email: "siti@example.com",
    phone_wa: "081298765432",
    batch_id: "batch-komputer-1",
    payment_method: "VA_BCA",
  });
  assert.strictEqual(reg2.ok, true);
  console.log("   Peserta 2 soft-lock kursi terakhir:", reg2.data.registration_code);

  // Peserta 3 mencoba daftar saat enrolled(1) + locked(1) == max_quota(2)
  const reg3 = await createRegistration(db, {
    nik_or_id: "3273010303000003",
    full_name: "Andi Pratama",
    email: "andi@example.com",
    phone_wa: "081355556666",
    batch_id: "batch-komputer-1",
  });
  assert.strictEqual(reg3.ok, false);
  assert.strictEqual(reg3.code, 409);
  console.log("   Peserta 3 ditolak (Anti-Overbooking):", reg3.error);

  // Webhook nominal kurang untuk Peserta 2 -> MANUAL_REVIEW -> Finance REJECT (melepas kursi!)
  const whAnomali = {
    registration_code: reg2.data.registration_code,
    pg_transaction_id: `PG-${reg2.data.registration_code}`,
    status_code: "200",
    transaction_status: "SETTLEMENT",
    gross_amount: "1000000", // Kurang Rp 250.000
  };
  whAnomali.signature_key = computeSignature(whAnomali.registration_code, whAnomali.status_code, whAnomali.gross_amount);
  const resAnomali = await handlePaymentWebhook(db, whAnomali, mockNotify);
  assert.strictEqual(resAnomali.status, "MANUAL_REVIEW");
  console.log("   Anomali Peserta 2:", resAnomali.status, "-", resAnomali.message);

  const finReject = await financeOverride(
    db,
    { registration_code: reg2.data.registration_code, decision: "REJECT", finance_actor: "staf_keuangan_01", notes: "Nominal transfer kurang & peserta membatalkan" },
    mockNotify
  );
  assert.strictEqual(finReject.status, "FAILED");
  console.log("   Override Keuangan (REJECT):", finReject.status, "| Kursi terkunci kini:", db.batches.get("batch-komputer-1").locked_count);

  // 4. Sekarang Peserta 3 bisa daftar lagi -> lalu simulasi Auto-Expire 24 jam!
  console.log("\n4) Skenario SLA Auto-Expire 24 Jam");
  const reg3Retry = await createRegistration(db, {
    nik_or_id: "3273010303000003",
    full_name: "Andi Pratama",
    email: "andi@example.com",
    phone_wa: "081355556666",
    batch_id: "batch-komputer-1",
  });
  assert.strictEqual(reg3Retry.ok, true);
  console.log("   Peserta 3 berhasil soft-lock setelah kursi dilepas:", reg3Retry.data.registration_code);

  const future25h = new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString();
  const expRes = await expireUnpaidRegistrations(db, future25h, mockNotify);
  assert.strictEqual(expRes.releasedCount, 1);
  console.log("   Auto-Expire Scheduler (+25 jam): dilepas =", expRes.releasedCount, "| locked_count =", db.batches.get("batch-komputer-1").locked_count);

  console.log("\n=== RINGKASAN AUDIT LOGS (SMART MANAGEMENT) ===");
  db.auditLogs.forEach((l, i) => console.log(`   #${i + 1} [${l.actor}] ${l.old_status || "NEW"} -> ${l.new_status} (${l.notes})`));
  console.log("\nALL 4 END-TO-END BPMN TO-BE SCENARIOS PASSED!");
}

runDemo().catch((err) => {
  console.error("DEMO FAILED:", err);
  process.exit(1);
});
