const {
  encodeEmailKey,
  hubRef,
  verifyCaller,
  setSecurityHeaders,
} = require("./_firebase");

module.exports = async (req, res) => {
  setSecurityHeaders(res);

  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  try {
    const caller = await verifyCaller(req);
    if (!caller) {
      return res.status(401).json({ error: "Oturum doğrulanamadı." });
    }

    const email = caller.email.trim().toLowerCase();
    const emailKey = encodeEmailKey(email);
    const nowMs = Date.now();

    const snap = await hubRef(`vip_emails/${emailKey}`).once("value");
    const entry = snap.val();

    let isVip = false;
    let expiresAt = 0;
    let label = "";
    const adminRevoked = Boolean(entry && entry.admin_revoked === true);

    if (entry && entry.is_vip === true && !adminRevoked) {
      const exp = Number(entry.vip_expires_at || 0);
      if (exp === 0 || exp > nowMs) {
        isVip = true;
        expiresAt = exp;
        label = String(entry.vip_plan || entry.vip_label || "Premium Üyelik");
      }
    }

    return res.status(200).json({
      ok: true,
      email,
      is_vip: isVip,
      vip_expires_at: expiresAt,
      vip_label: label,
      admin_revoked: adminRevoked,
      server_time_ms: nowMs,
    });
  } catch (err) {
    console.error("[verify-premium] error:", err);
    return res.status(500).json({ error: "Sunucu doğrulama hatası." });
  }
};
