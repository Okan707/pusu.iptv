const crypto = require("crypto");
const {
  encodeEmailKey,
  generateReferralCode,
  sanitizeKey,
  hubRef,
  verifyCaller,
  setSecurityHeaders,
} = require("./_firebase");

const ALLOWED_PLANS = {
  pusu_premium_deneme_7gun: { days: 7, title: "7 Günlük Deneme + Aylık Premium" },
  pusu_premium_aylik: { days: 30, title: "1 Aylık Premium" },
  pusu_vip_aylik: { days: 30, title: "1 Aylık Premium" },
  pusu_premium_3aylik: { days: 90, title: "3 Aylık Premium" },
  pusu_vip_3aylik: { days: 90, title: "3 Aylık Premium" },
  pusu_premium_6aylik: { days: 180, title: "6 Aylık Premium" },
  pusu_vip_6aylik: { days: 180, title: "6 Aylık Premium" },
  pusu_premium_yilik: { days: 365, title: "1 Yıllık Premium" },
  pusu_premium_yillik: { days: 365, title: "1 Yıllık Premium" },
  pusu_vip_yillik: { days: 365, title: "1 Yıllık Premium" },
};

const MAX_EXPIRY_FUTURE_MS = 400 * 86400000; // Maksimum 400 gün ileriye izin ver

function decodeStoreKit2JwsPayload(jws) {
  try {
    if (typeof jws !== "string") return null;
    const parts = jws.split(".");
    if (parts.length !== 3) return null;
    const payloadJson = Buffer.from(parts[1], "base64url").toString("utf8");
    const payload = JSON.parse(payloadJson);
    if (!payload || typeof payload !== "object") return null;
    return payload;
  } catch {
    return null;
  }
}

async function processReferralRewardAtomic({
  inviteeEmail,
  inviteeKey,
  hwUid,
  deviceId,
  supportCode,
  purchasedPlanLabel,
  purchasedProductId,
  nowMs,
}) {
  try {
    const [autoSnap, pendingSnap] = await Promise.all([
      hubRef("vip_automation").once("value"),
      hubRef(`pending_referrals/${inviteeKey}`).once("value"),
    ]);

    const vipAutomation = autoSnap.val() || {};
    if (vipAutomation.referral_enabled === false) return;

    const pending = pendingSnap.val();
    if (!pending || typeof pending !== "object") return;

    const inviterEmail = String(pending.inviter_email || "").trim().toLowerCase();
    const code = String(pending.code || "").trim().toUpperCase();
    if (!inviterEmail || !code || inviterEmail === inviteeEmail) return;

    // 1. Atomik e-posta kullanım kilidi
    const usageTx = await hubRef(`referral_usages/${inviteeKey}`).transaction((cur) => {
      if (cur !== null) return;
      return {
        inviter_email: inviterEmail,
        inviter_code: code,
        invitee_email: inviteeEmail,
        hw_uid: hwUid,
        device_id: deviceId,
        timestamp: nowMs,
      };
    });
    if (!usageTx.committed) {
      await hubRef(`pending_referrals/${inviteeKey}`).remove().catch(() => {});
      return;
    }

    // 2. Atomik cihaz kilidi (hw_uid + legacy device_id)
    if (hwUid) {
      const hwTx = await hubRef(`referral_devices/${hwUid}`).transaction((cur) => {
        if (cur !== null) return;
        return { invitee_email: inviteeEmail, hw_uid: hwUid, timestamp: nowMs };
      });
      if (!hwTx.committed) {
        await hubRef(`referral_usages/${inviteeKey}`).remove().catch(() => {});
        await hubRef(`pending_referrals/${inviteeKey}`).remove().catch(() => {});
        return;
      }
    }
    if (deviceId && deviceId !== hwUid) {
      const devSnap = await hubRef(`referral_devices/${deviceId}`).once("value");
      if (devSnap.exists()) {
        await hubRef(`referral_usages/${inviteeKey}`).remove().catch(() => {});
        if (hwUid) await hubRef(`referral_devices/${hwUid}`).remove().catch(() => {});
        await hubRef(`pending_referrals/${inviteeKey}`).remove().catch(() => {});
        return;
      }
      await hubRef(`referral_devices/${deviceId}`).set({
        invitee_email: inviteeEmail,
        hw_uid: hwUid,
        device_id: deviceId,
        timestamp: nowMs,
      });
    }

    // 3. Davet edenin aktif ve iptal edilmemiş VIP olduğunu doğrula
    const inviterKey = encodeEmailKey(inviterEmail);
    const inviterSnap = await hubRef(`vip_emails/${inviterKey}`).once("value");
    const invData = inviterSnap.val();
    if (!invData || invData.is_vip !== true || invData.admin_revoked === true) {
      return;
    }
    const currentExp = Number(invData.vip_expires_at || 0);
    if (currentExp > 0 && currentExp <= nowMs) return;

    const bonusDaysRaw = Number(vipAutomation.referral_reward_days || 90);
    const bonusDays =
      Number.isFinite(bonusDaysRaw) && bonusDaysRaw >= 1 && bonusDaysRaw <= 365
        ? Math.floor(bonusDaysRaw)
        : 90;
    const newExp =
      currentExp === 0 ? 0 : Math.max(currentExp, nowMs) + bonusDays * 86400000;
    const prevBonusCount = Number(invData.referral_bonus_count || 0);

    await hubRef(`vip_emails/${inviterKey}`).update({
      vip_expires_at: newExp,
      referral_code: generateReferralCode(inviterEmail),
      referral_bonus_count: prevBonusCount + 1,
      last_referral_at: nowMs,
      updated_at: nowMs,
    });

    const logId = `ref_${nowMs}_${supportCode || "SRV"}`;
    const logRecord = {
      id: logId,
      inviter_email: inviterEmail,
      inviter_code: code,
      invitee_email: inviteeEmail,
      invitee_device: supportCode,
      hw_uid: hwUid,
      device_id: deviceId,
      plan_label: purchasedPlanLabel,
      product_id: purchasedProductId,
      bonus_days: bonusDays,
      new_expires_at: newExp,
      timestamp: nowMs,
    };

    await Promise.all([
      hubRef(`referral_usages/${inviteeKey}`).set(logRecord),
      hubRef(`referral_logs/${logId}`).set(logRecord),
      hubRef(`pending_referrals/${inviteeKey}`).remove(),
    ]);
  } catch (err) {
    console.error("[verify-purchase] referral reward error:", err);
  }
}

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

    const body =
      typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};

    const email = caller.email.trim().toLowerCase();
    const emailKey = encodeEmailKey(email);
    const productId = String(body.product_id || "").trim();
    const planConfig = ALLOWED_PLANS[productId];
    if (!planConfig) {
      return res.status(400).json({ error: "Geçersiz abonelik paketi." });
    }

    const hwUid = sanitizeKey(body.hw_uid);
    const deviceId = sanitizeKey(body.device_id);
    const supportCode = String(body.support_code || "").trim();
    const model = String(body.model || "").trim();
    const platform = String(body.platform || "").trim();
    const sourceLabel = String(body.source_label || "Mağaza Abonelik").trim();
    const price = String(body.price || "").trim();
    const isUserInitiated = body.is_user_initiated === true;
    const isNewPaidPurchase = body.is_new_paid_purchase === true;
    const purchaseId = String(body.purchase_id || "").trim();
    const verificationData = String(body.verification_data || "").trim();
    const nowMs = Date.now();

    // 1. Mevcut VIP durumunu kontrol et (yönetici iptali kilidi)
    const existingSnap = await hubRef(`vip_emails/${emailKey}`).once("value");
    const existing = existingSnap.val() || {};
    if (!isUserInitiated && existing.admin_revoked === true) {
      return res.status(403).json({
        error: "Bu hesaptaki Premium üyelik yönetici tarafından sonlandırılmıştır.",
        admin_revoked: true,
      });
    }

    // 2. StoreKit 2 JWS içeriği varsa ürün/paket/bitiş tutarlılığını doğrula
    let verifiedAbsoluteExp = null;
    if (verificationData && verificationData.split(".").length === 3) {
      const jwsPayload = decodeStoreKit2JwsPayload(verificationData);
      if (jwsPayload) {
        if (jwsPayload.bundleId && jwsPayload.bundleId !== "com.pusu.iptv") {
          return res.status(400).json({ error: "Geçersiz uygulama paketi makbuzu." });
        }
        const jwsExp = Number(jwsPayload.expiresDate || 0);
        if (jwsExp > nowMs && jwsExp <= nowMs + MAX_EXPIRY_FUTURE_MS) {
          verifiedAbsoluteExp = jwsExp;
        }
      }
    }

    if (verifiedAbsoluteExp == null && body.absolute_expires_at_ms != null) {
      const reqExp = Number(body.absolute_expires_at_ms);
      if (Number.isFinite(reqExp) && reqExp > nowMs && reqExp <= nowMs + MAX_EXPIRY_FUTURE_MS) {
        verifiedAbsoluteExp = Math.floor(reqExp);
      }
    }

    // 3. Sunucu-taraflı tekrar kullanım (replay / gün katlama) koruması
    const dedupSource = purchaseId || (verificationData.length >= 24 ? verificationData : "");
    if (dedupSource) {
      const purchaseHash = crypto
        .createHash("sha256")
        .update(`${platform}|${productId}|${dedupSource}`)
        .digest("hex")
        .slice(0, 40);

      const dedupTx = await hubRef(`processed_purchases/${purchaseHash}`).transaction((cur) => {
        if (cur !== null) return;
        return {
          email,
          product_id: productId,
          purchase_id: purchaseId,
          platform,
          hw_uid: hwUid,
          processed_at: nowMs,
        };
      });

      if (!dedupTx.committed) {
        const prev = dedupTx.snapshot.val() || {};
        // Aynı e-posta ise idempotent olarak mevcut durumu dön (gün katlama!)
        if (prev.email === email && existing.is_vip === true) {
          return res.status(200).json({
            ok: true,
            already_processed: true,
            is_vip: true,
            vip_expires_at: Number(existing.vip_expires_at || 0),
            vip_label: String(existing.vip_label || existing.vip_plan || planConfig.title),
            server_time_ms: nowMs,
          });
        }
        return res.status(409).json({
          error: "Bu satın alma işlemi daha önce başka bir hesapta kullanılmıştır.",
        });
      }
    }

    // 4. Bitiş tarihini sunucu kuralıyla hesapla (ömür boyu 0 asla düşürülmez)
    const existingExp = Number(existing.vip_expires_at || 0);
    const hasActiveExisting = existing.is_vip === true && existingExp > nowMs;
    let expiresAt;
    if (existing.is_vip === true && existingExp === 0) {
      expiresAt = 0;
    } else if (verifiedAbsoluteExp != null) {
      expiresAt = hasActiveExisting
        ? Math.max(existingExp, verifiedAbsoluteExp)
        : verifiedAbsoluteExp;
    } else {
      const baseStart = hasActiveExisting ? existingExp : nowMs;
      expiresAt = baseStart + planConfig.days * 86400000;
    }

    const label = `${planConfig.title} (${sourceLabel})`;
    const myRefCode = generateReferralCode(email);

    await hubRef(`vip_emails/${emailKey}`).update({
      email,
      is_vip: true,
      ...(isUserInitiated ? { admin_revoked: false, revoked_at: 0 } : {}),
      vip_expires_at: expiresAt,
      vip_plan: label,
      vip_label: label,
      vip_source: sourceLabel,
      vip_product_id: productId,
      referral_code: myRefCode,
      updated_at: nowMs,
    });

    const devKey = hwUid || deviceId;
    if (devKey) {
      await hubRef(`vip_emails/${emailKey}/active_devices/${devKey}`).update({
        hw_uid: hwUid || devKey,
        device_id: deviceId || devKey,
        support_code: supportCode,
        model,
        platform,
        last_seen: nowMs,
      });
    }

    const orderId = `vip_${nowMs}_${supportCode || "SRV"}`;
    await hubRef(`vip_orders/${orderId}`).set({
      id: orderId,
      support_code: supportCode,
      hw_uid: hwUid,
      device_id: deviceId,
      model,
      platform,
      email,
      product_id: productId,
      purchase_id: purchaseId,
      plan_label: planConfig.title,
      price,
      duration_days: planConfig.days,
      expires_at: expiresAt,
      source: sourceLabel,
      status: "server_verified",
      timestamp: nowMs,
    });

    if (isNewPaidPurchase && productId !== "pusu_premium_deneme_7gun") {
      await processReferralRewardAtomic({
        inviteeEmail: email,
        inviteeKey: emailKey,
        hwUid,
        deviceId,
        supportCode,
        purchasedPlanLabel: planConfig.title,
        purchasedProductId: productId,
        nowMs,
      });
    }

    return res.status(200).json({
      ok: true,
      is_vip: true,
      vip_expires_at: expiresAt,
      vip_label: label,
      server_time_ms: nowMs,
    });
  } catch (err) {
    console.error("[verify-purchase] error:", err);
    return res.status(500).json({ error: "Satın alma doğrulanırken sunucu hatası oluştu." });
  }
};
