const {
  encodeEmailKey,
  generateReferralCode,
  sanitizeKey,
  hubRef,
  verifyCaller,
  setSecurityHeaders,
} = require("./_firebase");

module.exports = async (req, res) => {
  setSecurityHeaders(res);

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  try {
    const caller = await verifyCaller(req);
    if (!caller) {
      return res.status(401).json({ error: "Oturum doğrulanamadı." });
    }

    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const email = caller.email.trim().toLowerCase();
    const emailKey = encodeEmailKey(email);
    const hwUid = sanitizeKey(body.hw_uid);
    const deviceId = sanitizeKey(body.device_id);
    const supportCode = String(body.support_code || "").trim();
    const platform = String(body.platform || "Windows PC").trim();

    if (!hwUid || hwUid.length < 6) {
      return res.status(400).json({ error: "Geçersiz cihaz kimliği." });
    }

    const nowMs = Date.now();

    // 0. Yönetici tarafından kısıtlanmış hesapta deneme açılmasını engelle
    const preVipSnap = await hubRef(`vip_emails/${emailKey}`).once("value");
    const preVip = preVipSnap.val() || {};
    if (preVip.admin_revoked === true) {
      return res.status(403).json({
        error: "Bu hesabın Premium erişimi yönetici tarafından kısıtlanmıştır.",
      });
    }

    // 1. Atomik e-posta deneme kilidi
    const emailTx = await hubRef(`vip_trials/${emailKey}`).transaction((cur) => {
      if (cur !== null) return;
      return {
        email,
        hw_uid: hwUid,
        device_id: deviceId,
        support_code: supportCode,
        used_at: nowMs,
      };
    });

    if (!emailTx.committed) {
      return res.status(409).json({
        error: "Bu e-posta hesabında 7 günlük ücretsiz deneme daha önce kullanılmıştır.",
      });
    }

    // 2. Atomik donanım deneme kilidi
    const hwTx = await hubRef(`vip_trials_devices/${hwUid}`).transaction((cur) => {
      if (cur !== null) return;
      return {
        email,
        hw_uid: hwUid,
        device_id: deviceId,
        used_at: nowMs,
      };
    });

    if (!hwTx.committed) {
      await hubRef(`vip_trials/${emailKey}`).remove();
      return res.status(409).json({
        error: "Bu cihazda 7 günlük ücretsiz deneme hakkı daha önce kullanılmıştır.",
      });
    }

    if (deviceId && deviceId !== hwUid) {
      const legacySnap = await hubRef(`vip_trials_devices/${deviceId}`).once("value");
      if (legacySnap.exists()) {
        await hubRef(`vip_trials/${emailKey}`).remove();
        await hubRef(`vip_trials_devices/${hwUid}`).remove();
        return res.status(409).json({
          error: "Bu cihazda 7 günlük ücretsiz deneme hakkı daha önce kullanılmıştır.",
        });
      }
      await hubRef(`vip_trials_devices/${deviceId}`).set({
        email,
        hw_uid: hwUid,
        device_id: deviceId,
        used_at: nowMs,
      });
    }

    const existingVipSnap = await hubRef(`vip_emails/${emailKey}`).once("value");
    const existingVip = existingVipSnap.val() || {};
    const existingExp = Number(existingVip.vip_expires_at || 0);
    const baseStart =
      existingVip.is_vip === true && existingExp > nowMs ? existingExp : nowMs;
    const expiresAt = baseStart + 7 * 86400000;
    const label = "7 Günlük Deneme Premium";

    await hubRef(`vip_emails/${emailKey}`).update({
      email,
      is_vip: true,
      admin_revoked: false,
      revoked_at: 0,
      vip_expires_at: expiresAt,
      vip_plan: label,
      vip_label: label,
      vip_source: `7 Günlük Deneme (${platform})`,
      vip_product_id: "pusu_premium_deneme_7gun",
      referral_code: generateReferralCode(email),
      updated_at: nowMs,
    });

    // Denemeyi başlatan cihazı aktif cihaz slotlarına kaydet
    await hubRef(`vip_emails/${emailKey}/active_devices/${hwUid}`).update({
      hw_uid: hwUid,
      device_id: deviceId,
      support_code: supportCode,
      platform,
      first_seen: nowMs,
      last_seen: nowMs,
    });

    const orderId = `vip_${nowMs}_${supportCode || "SRV"}`;
    await hubRef(`vip_orders/${orderId}`).set({
      id: orderId,
      support_code: supportCode,
      hw_uid: hwUid,
      device_id: deviceId,
      platform,
      email,
      product_id: "pusu_premium_deneme_7gun",
      plan_label: label,
      price: "Ücretsiz",
      duration_days: 7,
      expires_at: expiresAt,
      source: `7 Günlük Deneme (${platform})`,
      status: "auto_activated",
      timestamp: nowMs,
    });

    return res.status(200).json({
      ok: true,
      is_vip: true,
      vip_expires_at: expiresAt,
      vip_label: label,
      server_time_ms: nowMs,
    });
  } catch (err) {
    console.error("[activate-trial] error:", err);
    return res.status(500).json({ error: "Deneme aktifleştirilirken sunucu hatası oluştu." });
  }
};
