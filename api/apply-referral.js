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
    const inviteeKey = encodeEmailKey(email);
    let code = String(body.code || "")
      .trim()
      .toUpperCase()
      .replace(/[\s\-_]+/g, "");
    if (/^\d{5}$/.test(code)) {
      code = `PS${code}`;
    }

    const hwUid = sanitizeKey(body.hw_uid);
    const deviceId = sanitizeKey(body.device_id);
    const supportCode = String(body.support_code || "").trim();

    if (code.length < 5) {
      return res.status(400).json({ error: "Lütfen geçerli bir davet kodu girin (Örn: PS48291)." });
    }
    if (code === generateReferralCode(email)) {
      return res.status(400).json({ error: "Kendi davet kodunuzu kullanamazsınız." });
    }

    const [usedSnap, hwSnap, devSnap] = await Promise.all([
      hubRef(`referral_usages/${inviteeKey}`).once("value"),
      hwUid ? hubRef(`referral_devices/${hwUid}`).once("value") : Promise.resolve(null),
      deviceId && deviceId !== hwUid
        ? hubRef(`referral_devices/${deviceId}`).once("value")
        : Promise.resolve(null),
    ]);

    if (usedSnap.exists()) {
      return res.status(409).json({
        error: "Bu e-posta hesabında daha önce bir davet kodu kullanılmıştır.",
      });
    }
    if ((hwSnap && hwSnap.exists()) || (devSnap && devSnap.exists())) {
      return res.status(409).json({
        error: "Bu cihazda daha önce arkadaş davet kampanyası kullanılmıştır.",
      });
    }

    const inviterQuery = await hubRef("vip_emails")
      .orderByChild("referral_code")
      .equalTo(code)
      .limitToFirst(1)
      .once("value");

    if (!inviterQuery.exists()) {
      return res.status(404).json({
        error: "Bu koda sahip aktif bir Premium üye bulunamadı.",
      });
    }

    const nowMs = Date.now();
    let inviterEmail = "";
    let inviterActive = false;

    inviterQuery.forEach((child) => {
      const val = child.val() || {};
      inviterEmail = String(val.email || "").trim().toLowerCase();
      const exp = Number(val.vip_expires_at || 0);
      inviterActive =
        val.is_vip === true &&
        val.admin_revoked !== true &&
        (exp === 0 || exp > nowMs);
    });

    if (!inviterEmail || inviterEmail === email) {
      return res.status(400).json({ error: "Geçersiz davet kodu." });
    }
    if (!inviterActive) {
      return res.status(400).json({
        error: "Davet eden kişinin Premium üyeliği aktif olmadığı için bu kod kullanılamaz.",
      });
    }

    await hubRef(`pending_referrals/${inviteeKey}`).set({
      invitee_email: email,
      inviter_email: inviterEmail,
      code,
      hw_uid: hwUid,
      device_id: deviceId,
      support_code: supportCode,
      saved_at: nowMs,
    });

    return res.status(200).json({
      ok: true,
      code,
      server_time_ms: nowMs,
    });
  } catch (err) {
    console.error("[apply-referral] error:", err);
    return res.status(500).json({ error: "Davet kodu doğrulanırken sunucu hatası oluştu." });
  }
};
