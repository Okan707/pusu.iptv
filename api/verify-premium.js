const {
  encodeEmailKey,
  sanitizeKey,
  hubRef,
  verifyCaller,
  setSecurityHeaders,
} = require("./_firebase");

const STALE_DEVICE_MS = 30 * 86400000; // 30 gün pasif hayalet cihaz
const HEARTBEAT_INTERVAL_MS = 6 * 3600000; // 6 saatte bir last_seen güncelle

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

    const body =
      req.method === "POST"
        ? typeof req.body === "string"
          ? JSON.parse(req.body || "{}")
          : req.body || {}
        : {};

    const email = caller.email.trim().toLowerCase();
    const emailKey = encodeEmailKey(email);
    const hwUid = sanitizeKey(body.hw_uid || req.query?.hw_uid || "");
    const deviceId = sanitizeKey(body.device_id || req.query?.device_id || "");
    const supportCode = String(body.support_code || "").trim();
    const model = String(body.model || "").trim();
    const platform = String(body.platform || "").trim();
    const nowMs = Date.now();

    const [vipSnap, autoSnap] = await Promise.all([
      hubRef(`vip_emails/${emailKey}`).once("value"),
      hubRef("vip_automation").once("value"),
    ]);

    const entry = vipSnap.val();
    const vipAutomation = autoSnap.val() || {};
    const maxDevicesRaw = Number(vipAutomation.max_devices || 4);
    const maxDevices =
      Number.isFinite(maxDevicesRaw) && maxDevicesRaw >= 1 && maxDevicesRaw <= 20
        ? Math.floor(maxDevicesRaw)
        : 4;

    let isVip = false;
    let expiresAt = 0;
    let label = "";
    let deviceLimitExceeded = false;
    let registeredDeviceCount = 0;
    const adminRevoked = Boolean(entry && entry.admin_revoked === true);
    const adminRevokedAtMs = adminRevoked ? Number(entry.revoked_at || 0) : 0;

    if (entry && entry.is_vip === true && !adminRevoked) {
      const exp = Number(entry.vip_expires_at || 0);
      if (exp > 0 && exp <= nowMs) {
        if (vipAutomation.auto_expire_cleanup !== false) {
          await hubRef(`vip_emails/${emailKey}`).remove().catch(() => {});
        }
      } else {
        const rawDevices =
          entry.active_devices && typeof entry.active_devices === "object"
            ? entry.active_devices
            : {};
        const activeDevices = {};
        for (const [k, v] of Object.entries(rawDevices)) {
          const cleanK = String(k || "").trim();
          if (cleanK && v != null) activeDevices[cleanK] = v;
        }
        registeredDeviceCount = Object.keys(activeDevices).length;

        const devKey = hwUid || deviceId;
        if (!devKey) {
          // Eski GET istemcileri için geriye dönük uyumluluk: cihaz kimliği yoksa salt-okunur durum dön
          isVip = true;
          expiresAt = exp;
          label = String(entry.vip_plan || entry.vip_label || "Premium Üyelik");
        } else if (activeDevices[devKey]) {
          isVip = true;
          expiresAt = exp;
          label = String(entry.vip_plan || entry.vip_label || "Premium Üyelik");
          const existing = activeDevices[devKey];
          const lastSeen = Number(
            (existing && typeof existing === "object" ? existing.last_seen : 0) || 0
          );
          if (nowMs - lastSeen > HEARTBEAT_INTERVAL_MS) {
            await hubRef(`vip_emails/${emailKey}/active_devices/${devKey}`)
              .update({
                hw_uid: hwUid || devKey,
                device_id: deviceId || devKey,
                support_code: supportCode,
                model,
                platform,
                last_seen: nowMs,
              })
              .catch(() => {});
          }
        } else if (registeredDeviceCount < maxDevices) {
          isVip = true;
          expiresAt = exp;
          label = String(entry.vip_plan || entry.vip_label || "Premium Üyelik");
          registeredDeviceCount += 1;
          await hubRef(`vip_emails/${emailKey}/active_devices/${devKey}`)
            .set({
              hw_uid: hwUid || devKey,
              device_id: deviceId || devKey,
              support_code: supportCode,
              model,
              platform,
              first_seen: nowMs,
              last_seen: nowMs,
            })
            .catch(() => {});
        } else {
          // Sınır dolu: 30 gündür pasif en eski hayalet cihazı temizle
          let oldestStaleKey = null;
          let oldestStaleTs = nowMs;
          for (const [k, v] of Object.entries(activeDevices)) {
            const ls =
              v && typeof v === "object"
                ? Number(v.last_seen || v.first_seen || 0)
                : 0;
            if (ls > 0 && nowMs - ls > STALE_DEVICE_MS && ls < oldestStaleTs) {
              oldestStaleTs = ls;
              oldestStaleKey = k;
            }
          }

          if (oldestStaleKey) {
            await hubRef(`vip_emails/${emailKey}/active_devices/${oldestStaleKey}`)
              .remove()
              .catch(() => {});
            await hubRef(`vip_emails/${emailKey}/active_devices/${devKey}`)
              .set({
                hw_uid: hwUid || devKey,
                device_id: deviceId || devKey,
                support_code: supportCode,
                model,
                platform,
                first_seen: nowMs,
                last_seen: nowMs,
              })
              .catch(() => {});
            isVip = true;
            expiresAt = exp;
            label = String(entry.vip_plan || entry.vip_label || "Premium Üyelik");
          } else {
            isVip = false;
            expiresAt = 0;
            label = "";
            deviceLimitExceeded = true;
          }
        }
      }
    }

    return res.status(200).json({
      ok: true,
      email,
      is_vip: isVip,
      vip_expires_at: expiresAt,
      vip_label: label,
      admin_revoked: adminRevoked,
      admin_revoked_at_ms: adminRevokedAtMs,
      device_limit_exceeded: deviceLimitExceeded,
      registered_device_count: registeredDeviceCount,
      max_devices: maxDevices,
      server_time_ms: nowMs,
    });
  } catch (err) {
    console.error("[verify-premium] error:", err);
    return res.status(500).json({ error: "Sunucu doğrulama hatası." });
  }
};
