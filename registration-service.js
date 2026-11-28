/**
 * Prototipe Layanan Backend — Pendaftaran & Webhook Validasi Pembayaran
 * LKP Al Hilal Bandung (To-Be Seamless Process)
 *
 * Fitur Teknis yang Diimplementasikan:
 * 1. Validasi data & Soft-Lock kuota anti-overbooking (SELECT ... FOR UPDATE)
 * 2. Verifikasi Signature SHA-512 & Idempotency check pada Payment Gateway Webhook
 * 3. Auto-Enrollment kelas & pengiriman notifikasi WhatsApp/Email + E-Card
 * 4. Exception Handling (MANUAL_REVIEW) + Manual Override Keuangan
 * 5. Scheduler Auto-Expire 24 Jam untuk melepas kuota kelas secara otomatis
 */

const crypto = require("crypto");

const PG_SERVER_KEY = process.env.PG_SERVER_KEY || "ALHILAL_SECRET_SANDBOX_KEY_2026";

/**
 * Menghasilkan / memverifikasi SHA-512 signature ala Midtrans/Xendit:
 * SHA512(order_id + status_code + gross_amount + SERVER_KEY)
 */
function computeSignature(registrationCode, statusCode, grossAmount, serverKey = PG_SERVER_KEY) {
  return crypto
    .createHash("sha512")
    .update(`${registrationCode}${statusCode}${grossAmount}${serverKey}`)
    .digest("hex");
}

/**
 * 1. SERVICE PENDAFTARAN (POST /api/registrations)
 * Menggunakan transaksi atomik & row-level locking pada `classes_batches`
 * agar dua pendaftar bersamaan tidak melebihi `max_quota`.
 */
async function createRegistration(db, payload) {
  const { nik_or_id, full_name, email, phone_wa, batch_id, payment_method = "QRIS" } = payload;

  // Step A: Validasi kelengkapan data (Gateway 1 di BPMN To-Be)
  if (!nik_or_id || !full_name || !phone_wa || !batch_id) {
    return { ok: false, code: 400, error: "Data formulir belum lengkap (NIK, Nama, WA, dan Kelas wajib diisi)." };
  }

  return await db.transaction(async (tx) => {
    // Step B: Lock baris kelas (SQL: SELECT * FROM classes_batches WHERE id = $1 FOR UPDATE)
    const batch = await tx.lockBatchForUpdate(batch_id);
    if (!batch || batch.status !== "OPEN") {
      return { ok: false, code: 409, error: "Kelas tidak ditemukan atau sudah ditutup." };
    }

    const availableSeats = batch.max_quota - (batch.enrolled_count + batch.locked_count);
    if (availableSeats <= 0) {
      return { ok: false, code: 409, error: "Kuota kelas sudah penuh. Silakan pilih jadwal batch lain." };
    }

    // Step C: Soft-Lock kuota sementara (24 jam)
    await tx.incrementLockedCount(batch_id, 1);

    // Step D: Upsert profil tunggal peserta (Single Source of Truth)
    const participant = await tx.upsertParticipant({ nik_or_id, full_name, email, phone_wa });

    // Step E: Buat record pendaftaran (PENDING_PAYMENT) & invoice VA/QRIS
    const regCode = `REG-2026-${String(tx.nextSequence()).padStart(4, "0")}`;
    const expiredAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const registration = await tx.insertRegistration({
      registration_code: regCode,
      participant_id: participant.id,
      batch_id: batch.id,
      amount_due: batch.fee_amount,
      status: "PENDING_PAYMENT",
      expired_at: expiredAt,
    });

    const pgTxId = `PG-${regCode}`;
    const vaOrPayUrl =
      payment_method === "QRIS"
        ? `https://pay.alhilal-bandung.id/qris/${pgTxId}`
        : `88012${regCode.replace(/\D/g, "")}`;

    const payment = await tx.insertPayment({
      registration_id: registration.id,
      pg_transaction_id: pgTxId,
      payment_method,
      va_or_pay_url: vaOrPayUrl,
      amount_paid: 0,
      pg_status: "PENDING",
    });

    await tx.writeAuditLog("REGISTRATION", registration.id, null, "PENDING_PAYMENT", "SYSTEM_API", "Soft-lock kuota & terbit invoice VA/QRIS");

    return {
      ok: true,
      code: 201,
      data: {
        registration_code: regCode,
        status: registration.status,
        amount_due: registration.amount_due,
        payment_method,
        va_or_pay_url: payment.va_or_pay_url,
        expired_at: expiredAt,
      },
    };
  });
}

/**
 * 2. WEBHOOK HANDLER PAYMENT GATEWAY (POST /api/webhooks/payment)
 * Validasi otomatis (Zero-Touch Happy Path) + routing anomali ke Keuangan.
 */
async function handlePaymentWebhook(db, webhookBody, notifyFn) {
  const { registration_code, pg_transaction_id, status_code, transaction_status, gross_amount, signature_key } = webhookBody;

  // Step A: Verifikasi Signature SHA-512 (Cegah Spoofing)
  const expectedSig = computeSignature(registration_code, status_code, gross_amount);
  if (signature_key !== expectedSig) {
    return { ok: false, code: 401, error: "Invalid webhook signature." };
  }

  return await db.transaction(async (tx) => {
    const registration = await tx.findRegistrationByCode(registration_code);
    if (!registration) {
      return { ok: false, code: 404, error: "Registration not found." };
    }

    // Step B: Idempotency Check (Cegah Double Enrollment jika webhook terkirim ulang)
    if (registration.status === "ENROLLED") {
      return { ok: true, code: 200, message: "Idempotent OK: Transaksi sudah diproses sebelumnya (ENROLLED)." };
    }

    const paidAmount = Number(gross_amount);
    const expectedAmount = Number(registration.amount_due);

    // Step C: Validasi status settlement & kesesuaian nominal (Gateway 2 di BPMN To-Be)
    if (transaction_status === "SETTLEMENT" && paidAmount === expectedAmount && registration.status === "PENDING_PAYMENT") {
      // HAPPY PATH (100% Otomatis)
      await tx.updatePayment(pg_transaction_id, {
        amount_paid: paidAmount,
        pg_status: "SETTLEMENT",
        paid_at: new Date().toISOString(),
        raw_webhook_payload: webhookBody,
      });

      await tx.finalizeBatchSeat(registration.batch_id); // locked_count - 1, enrolled_count + 1
      await tx.updateRegistrationStatus(registration.id, "ENROLLED", new Date().toISOString());

      // Step C2: Auto-Aktivasi Akun & Enroll Kelas LMS (All-in-One!)
      const participant = await tx.findParticipantById(registration.participant_id);
      const batch = await tx.findBatchById(registration.batch_id);
      const lmsAccount = await tx.createLmsEnrollment({
        registration_id: registration.id,
        participant_id: participant.id,
        batch_id: batch.id,
        lms_username: participant.email || participant.phone_wa,
        course_url: `https://lms.alhilal-bandung.id/classes/${batch.id}`,
      });

      await tx.writeAuditLog("REGISTRATION", registration.id, "PENDING_PAYMENT", "ENROLLED", "SYSTEM_WEBHOOK", `Pembayaran valid, kelas ditetapkan & akun LMS aktif (${lmsAccount.course_url})`);

      // Step D: Kirim kredensial LMS, jadwal & E-Card via WA / Email
      await notifyFn({
        channel: "WHATSAPP_AND_EMAIL",
        to: participant.phone_wa,
        message: `Halo ${participant.full_name}, pendaftaran ${registration_code} LUNAS! Akun LMS Anda aktif (${lmsAccount.lms_username}) di ${lmsAccount.course_url} untuk kelas ${batch.batch_name} (${batch.schedule_info}).`,
      });

      return { ok: true, code: 200, status: "ENROLLED", lms: lmsAccount, message: "Pembayaran valid, akun LMS aktif & E-Card terkirim." };
    }

    // EXCEPTION PATH -> Arahkan ke Lane Keuangan (MANUAL_REVIEW)
    await tx.updatePayment(pg_transaction_id, {
      amount_paid: paidAmount,
      pg_status: "ANOMALY",
      raw_webhook_payload: webhookBody,
    });
    const oldStatus = registration.status;
    await tx.updateRegistrationStatus(registration.id, "MANUAL_REVIEW");
    await tx.writeAuditLog(
      "REGISTRATION",
      registration.id,
      oldStatus,
      "MANUAL_REVIEW",
      "SYSTEM_WEBHOOK",
      `Anomali pembayaran: status=${transaction_status}, paid=${paidAmount}, due=${expectedAmount}`
    );

    return { ok: true, code: 202, status: "MANUAL_REVIEW", message: "Anomali terdeteksi — dieskalasi ke Dashboard Keuangan." };
  });
}

/**
 * 3. OVERRIDE MANUAL KEUANGAN (POST /api/finance/override)
 * Mewakili Gateway 3 ("Dana masuk?") pada Lane Keuangan di BPMN To-Be.
 */
async function financeOverride(db, { registration_code, decision, finance_actor, notes }, notifyFn) {
  return await db.transaction(async (tx) => {
    const registration = await tx.findRegistrationByCode(registration_code);
    if (!registration || registration.status !== "MANUAL_REVIEW") {
      return { ok: false, code: 400, error: "Transaksi tidak berada dalam status MANUAL_REVIEW." };
    }

    const participant = await tx.findParticipantById(registration.participant_id);
    const batch = await tx.findBatchById(registration.batch_id);

    if (decision === "APPROVE") {
      await tx.finalizeBatchSeat(registration.batch_id);
      await tx.updateRegistrationStatus(registration.id, "ENROLLED", new Date().toISOString());
      const lmsAccount = await tx.createLmsEnrollment({
        registration_id: registration.id,
        participant_id: participant.id,
        batch_id: batch.id,
        lms_username: participant.email || participant.phone_wa,
        course_url: `https://lms.alhilal-bandung.id/classes/${batch.id}`,
      });
      await tx.writeAuditLog("REGISTRATION", registration.id, "MANUAL_REVIEW", "ENROLLED", finance_actor, notes || "Override lunas oleh Keuangan + auto-aktivasi LMS");

      await notifyFn({
        channel: "WHATSAPP_AND_EMAIL",
        to: participant.phone_wa,
        message: `Halo ${participant.full_name}, pembayaran ${registration_code} telah diverifikasi. Akses LMS Anda aktif di ${lmsAccount.course_url} (${batch.batch_name}).`,
      });
      return { ok: true, code: 200, status: "ENROLLED", lms: lmsAccount };
    }

    // decision === 'REJECT' -> End Event "Batal" (Mencegah infinite loop!)
    await tx.releaseLockedSeat(registration.batch_id);
    await tx.updateRegistrationStatus(registration.id, "FAILED");
    await tx.writeAuditLog("REGISTRATION", registration.id, "MANUAL_REVIEW", "FAILED", finance_actor, notes || "Dana tidak diterima; transaksi dibatalkan");

    await notifyFn({
      channel: "WHATSAPP_AND_EMAIL",
      to: participant.phone_wa,
      message: `Halo ${participant.full_name}, pendaftaran ${registration_code} dibatalkan karena dana tidak terverifikasi. Silakan daftar ulang.`,
    });
    return { ok: true, code: 200, status: "FAILED" };
  });
}

/**
 * 4. SCHEDULER AUTO-EXPIRE (Cron setiap 15 menit)
 * Membatalkan pendaftaran PENDING_PAYMENT > 24 jam dan melepas kuota kelas.
 */
async function expireUnpaidRegistrations(db, nowIso = new Date().toISOString(), notifyFn) {
  return await db.transaction(async (tx) => {
    const expiredList = await tx.findExpiredPendingRegistrations(nowIso);
    let releasedCount = 0;

    for (const reg of expiredList) {
      await tx.releaseLockedSeat(reg.batch_id);
      await tx.updateRegistrationStatus(reg.id, "EXPIRED");
      await tx.writeAuditLog("REGISTRATION", reg.id, "PENDING_PAYMENT", "EXPIRED", "SCHEDULER_SLA", "Batas waktu bayar 24 jam terlampaui");

      const participant = await tx.findParticipantById(reg.participant_id);
      await notifyFn({
        channel: "WHATSAPP",
        to: participant.phone_wa,
        message: `Halo ${participant.full_name}, tagihan ${reg.registration_code} telah kedaluwarsa (24 jam). Kursi kelas dilepas kembali.`,
      });
      releasedCount++;
    }
    return { releasedCount };
  });
}

module.exports = {
  computeSignature,
  createRegistration,
  handlePaymentWebhook,
  financeOverride,
  expireUnpaidRegistrations,
};
