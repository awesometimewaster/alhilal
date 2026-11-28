/**
 * Live Interactive Demo Server — Sistem All-in-One LKP Al Hilal Bandung
 * Zero-dependency (pure Node.js built-in modules) — siap jalan offline saat presentasi!
 *
 * Jalankan: node server.js  (atau klik ganda "02. Mulai Demo Live.bat")
 * Buka browser: http://localhost:3000
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const {
  computeSignature,
  createRegistration,
  handlePaymentWebhook,
  financeOverride,
  expireUnpaidRegistrations,
} = require("./registration-service");

const PORT = Number(process.env.PORT) || 3000;

const DEFAULT_MODULES = {
  "batch-komputer-1": [
    { id: "m1", title: "Modul 1: Pengantar Perkantoran Digital & Cloud Storage", duration: "90 menit" },
    { id: "m2", title: "Modul 2: Pengolahan Dokumen & Spreadsheet Otomatis", duration: "120 menit" },
    { id: "m3", title: "Modul 3: Presentasi Profesional & Simulasi Uji Kompetensi", duration: "120 menit" },
  ],
  "batch-desain-2": [
    { id: "m1", title: "Modul 1: Prinsip Desain Visual & Tipografi Modern", duration: "90 menit" },
    { id: "m2", title: "Modul 2: Produksi Aset Branding & Konten Media Sosial", duration: "150 menit" },
    { id: "m3", title: "Modul 3: Portofolio Proyek Klien & Review Instruktur", duration: "120 menit" },
  ],
  "batch-inggris-3": [
    { id: "m1", title: "Modul 1: Workplace Communication & Email Etiquette", duration: "90 menit" },
    { id: "m2", title: "Modul 2: Presentation & Meeting Speaking Practice", duration: "120 menit" },
    { id: "m3", title: "Modul 3: Mock Interview & Business Roleplay", duration: "90 menit" },
  ],
};

class LiveDemoDB {
  constructor() {
    this.reset();
  }

  reset() {
    this.seq = 0;
    this.batches = new Map([
      [
        "batch-komputer-1",
        {
          id: "batch-komputer-1",
          program_code: "PRG-KMP-01",
          program_name: "Operator Komputer & Perkantoran Digital",
          batch_name: "Batch Mei 2026 - Pagi",
          schedule_info: "Senin & Rabu, 09.00 - 11.30 WIB (Lab 1)",
          fee_amount: 1250000,
          max_quota: 50,
          locked_count: 0,
          enrolled_count: 0,
          status: "OPEN",
        },
      ],
      [
        "batch-desain-2",
        {
          id: "batch-desain-2",
          program_code: "PRG-DSG-02",
          program_name: "Desain Grafis & Konten Kreatif",
          batch_name: "Batch Mei 2026 - Akhir Pekan",
          schedule_info: "Sabtu, 09.00 - 14.00 WIB (Lab 2)",
          fee_amount: 1500000,
          max_quota: 50,
          locked_count: 0,
          enrolled_count: 0,
          status: "OPEN",
        },
      ],
      [
        "batch-inggris-3",
        {
          id: "batch-inggris-3",
          program_code: "PRG-ING-03",
          program_name: "Bahasa Inggris Bisnis & Percakapan",
          batch_name: "Batch Juni 2026 - Malam",
          schedule_info: "Selasa & Kamis, 19.00 - 21.00 WIB (Ruang 3)",
          fee_amount: 1100000,
          max_quota: 50,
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
    this.notifications = [];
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
        b.locked_count = Math.max(0, b.locked_count - 1);
        b.enrolled_count += 1;
        if (b.enrolled_count >= b.max_quota) b.status = "FULL";
      },
      releaseLockedSeat: async (id) => {
        const b = this.batches.get(id);
        b.locked_count = Math.max(0, b.locked_count - 1);
        if (b.enrolled_count < b.max_quota) b.status = "OPEN";
      },
      upsertParticipant: async (p) => {
        const existing = [...this.participants.values()].find((x) => x.nik_or_id === p.nik_or_id);
        if (existing) {
          Object.assign(existing, p);
          return existing;
        }
        const created = { id: `part-${this.participants.size + 1}`, ...p };
        this.participants.set(created.id, created);
        return created;
      },
      findParticipantById: async (id) => this.participants.get(id),
      insertRegistration: async (r) => {
        const created = { id: `reg-${this.registrations.size + 1}`, created_at: new Date().toISOString(), ...r };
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
        if (p) Object.assign(p, patch);
      },
      createLmsEnrollment: async (lms) => {
        const mods = (DEFAULT_MODULES[lms.batch_id] || []).map((m) => ({ ...m, done: false }));
        const created = {
          id: `LMS-${String(this.lmsEnrollments.size + 1).padStart(3, "0")}`,
          lms_status: "ACTIVE",
          progress_pct: 0,
          modules: mods,
          activated_at: new Date().toISOString(),
          ...lms,
        };
        this.lmsEnrollments.set(created.registration_id, created);
        return created;
      },
      writeAuditLog: async (entity_type, entity_id, old_status, new_status, actor, notes) => {
        this.auditLogs.unshift({
          id: this.auditLogs.length + 1,
          entity_type,
          entity_id,
          old_status: old_status || "NEW",
          new_status,
          actor,
          notes,
          at: new Date().toISOString(),
        });
      },
    };
    return await fn(tx);
  }

  getSnapshot() {
    const batches = [...this.batches.values()].map((b) => ({
      ...b,
      available_seats: Math.max(0, b.max_quota - (b.enrolled_count + b.locked_count)),
    }));
    const registrations = [...this.registrations.values()]
      .slice()
      .reverse()
      .map((r) => {
        const participant = this.participants.get(r.participant_id);
        const batch = this.batches.get(r.batch_id);
        const payment = [...this.payments.values()].find((p) => p.registration_id === r.id);
        const lms = this.lmsEnrollments.get(r.id) || null;
        return { ...r, participant, batch, payment, lms };
      });
    const lmsEnrollments = registrations.filter((r) => r.lms !== null);

    const totalPaidOrEnrolled = registrations.filter((r) => r.status === "ENROLLED").length;
    const autoEnrolled = this.auditLogs.filter((l) => l.actor === "SYSTEM_WEBHOOK" && l.new_status === "ENROLLED").length;

    return {
      batches,
      registrations,
      lmsEnrollments,
      notifications: this.notifications,
      auditLogs: this.auditLogs,
      stats: {
        totalRegistrations: registrations.length,
        pendingPayment: registrations.filter((r) => r.status === "PENDING_PAYMENT").length,
        enrolled: totalPaidOrEnrolled,
        manualReview: registrations.filter((r) => r.status === "MANUAL_REVIEW").length,
        expiredOrFailed: registrations.filter((r) => r.status === "EXPIRED" || r.status === "FAILED").length,
        lmsActive: lmsEnrollments.length,
        autoReconcileRate: totalPaidOrEnrolled > 0 ? Math.round((autoEnrolled / totalPaidOrEnrolled) * 100) : 100,
      },
    };
  }
}

const db = new LiveDemoDB();

const pushNotification = async (n) => {
  db.notifications.unshift({
    id: `WA-${db.notifications.length + 1}`,
    at: new Date().toISOString(),
    ...n,
  });
};

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error("Invalid JSON payload"));
      }
    });
  });
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

const handleRequest = async (req, res) => {
  const host = req.headers.host || "localhost";
  const url = new URL(req.url, `http://${host}`);
  const pathname = url.searchParams.get("__path") || url.pathname;

  try {
    // Serve Web App UI
    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const html = fs.readFileSync(path.join(__dirname, "index.html"), "utf-8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }

    // State Snapshot
    if (req.method === "GET" && pathname === "/api/state") {
      return sendJson(res, 200, db.getSnapshot());
    }

    // 1. Create Registration (Portal Self-Service + Soft-Lock Anti-Overbooking)
    if (req.method === "POST" && pathname === "/api/registrations") {
      const body = await readJsonBody(req);
      const result = await createRegistration(db, body);
      return sendJson(res, result.code, { ...result, snapshot: db.getSnapshot() });
    }

    // 2. Simulate Payment Gateway Webhook (Paid / Duplicate / Anomaly / Bad Signature)
    if (req.method === "POST" && pathname === "/api/simulate/webhook") {
      const { registration_code, mode = "PAID" } = await readJsonBody(req);
      const reg = [...db.registrations.values()].find((r) => r.registration_code === registration_code);
      if (!reg) return sendJson(res, 404, { ok: false, error: "Kode pendaftaran tidak ditemukan." });

      const pgTxId = `PG-${registration_code}`;
      const amount = mode === "ANOMALY" ? String(Math.max(100000, reg.amount_due - 250000)) : String(reg.amount_due);
      const statusCode = "200";
      const sig =
        mode === "BAD_SIG"
          ? "TAMPERED_INVALID_SIGNATURE_0000"
          : computeSignature(registration_code, statusCode, amount);

      const whBody = {
        registration_code,
        pg_transaction_id: pgTxId,
        status_code: statusCode,
        transaction_status: "SETTLEMENT",
        gross_amount: amount,
        signature_key: sig,
      };
      const result = await handlePaymentWebhook(db, whBody, pushNotification);
      return sendJson(res, result.code, { ...result, snapshot: db.getSnapshot() });
    }

    // 3. Finance Exception Override (APPROVE / REJECT)
    if (req.method === "POST" && pathname === "/api/finance/override") {
      const body = await readJsonBody(req);
      const result = await financeOverride(
        db,
        {
          registration_code: body.registration_code,
          decision: body.decision,
          finance_actor: body.finance_actor || "staf_admin_keuangan",
          notes: body.notes,
        },
        pushNotification
      );
      return sendJson(res, result.code, { ...result, snapshot: db.getSnapshot() });
    }

    // 4. Simulate Timer 24 Hours Auto-Expire (Event-Based Gateway Timeout)
    if (req.method === "POST" && pathname === "/api/simulate/expire") {
      const future25h = new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString();
      const result = await expireUnpaidRegistrations(db, future25h, pushNotification);
      return sendJson(res, 200, { ok: true, ...result, snapshot: db.getSnapshot() });
    }

    // 5. Interactive LMS Module Progress Toggle
    if (req.method === "POST" && pathname === "/api/lms/progress") {
      const { registration_id, module_id } = await readJsonBody(req);
      const lms = db.lmsEnrollments.get(registration_id);
      if (!lms) return sendJson(res, 404, { ok: false, error: "LMS enrollment tidak ditemukan." });
      const mod = lms.modules.find((m) => m.id === module_id);
      if (mod) mod.done = !mod.done;
      const doneCount = lms.modules.filter((m) => m.done).length;
      lms.progress_pct = Math.round((doneCount / lms.modules.length) * 100);
      lms.lms_status = lms.progress_pct === 100 ? "COMPLETED" : "ACTIVE";
      return sendJson(res, 200, { ok: true, lms, snapshot: db.getSnapshot() });
    }

    // 6. Reset Demo State
    if (req.method === "POST" && pathname === "/api/reset") {
      db.reset();
      return sendJson(res, 200, { ok: true, snapshot: db.getSnapshot() });
    }

    sendJson(res, 404, { ok: false, error: "Endpoint tidak ditemukan." });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message });
  }
};

if (require.main === module) {
  const server = http.createServer(handleRequest);
  server.listen(PORT, () => {
    console.log("=================================================================");
    console.log("  LIVE DEMO ALL-IN-ONE — LKP AL HILAL BANDUNG");
    console.log(`  Buka di browser: http://localhost:${PORT}`);
    console.log("  Tekan Ctrl+C untuk menghentikan server.");
    console.log("=================================================================");
  });
}

module.exports = handleRequest;
