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

// Resmi Apple Root CA - G3 SHA-256 parmak izi (https://www.apple.com/certificateauthority/AppleRootCA-G3.cer)
const APPLE_ROOT_CA_G3_FINGERPRINT256 =
  "63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79";

function normalizePlanKey(rawId) {
  const id = String(rawId || "").trim();
  if (id === "pusu_premium_yillik" || id === "pusu_vip_yillik") return "pusu_premium_yilik";
  if (id === "pusu_vip_aylik") return "pusu_premium_aylik";
  if (id === "pusu_vip_3aylik") return "pusu_premium_3aylik";
  if (id === "pusu_vip_6aylik") return "pusu_premium_6aylik";
  return id;
}

/**
 * Apple StoreKit 2 JWS (SignedTransactionInfo) kriptografik doğrulaması:
 * 1. Header alg === "ES256" ve x5c sertifika zinciri kontrolü
 * 2. Zincirdeki her sertifikanın bir üst sertifika tarafından imzalandığının doğrulanması
 * 3. Kök sertifikanın resmi Apple Root CA - G3 SHA-256 parmak iziyle birebir eşleşmesi
 * 4. Yaprak sertifikanın açık anahtarıyla ES256 (IEEE P1363) JWS imzasının doğrulanması
 */
function verifyStoreKit2JwsCryptographically(jws, nowMs) {
  if (typeof jws !== "string") {
    return { ok: false, error: "JWS verisi eksik." };
  }
  const parts = jws.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { ok: false, error: "Geçersiz JWS formatı." };
  }

  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return { ok: false, error: "JWS JSON çözümlenemedi." };
  }

  if (!header || header.alg !== "ES256" || !Array.isArray(header.x5c) || header.x5c.length < 2 || header.x5c.length > 5) {
    return { ok: false, error: "Geçersiz Apple JWS başlığı veya sertifika zinciri." };
  }

  let certs;
  try {
    certs = header.x5c.map((b64) => new crypto.X509Certificate(Buffer.from(String(b64), "base64")));
  } catch {
    return { ok: false, error: "Apple x5c sertifikaları ayrıştırılamadı." };
  }

  // Kök sertifika sabit Apple Root CA - G3 parmak iziyle eşleşmeli
  const rootCert = certs[certs.length - 1];
  if (String(rootCert.fingerprint256 || "").toUpperCase() !== APPLE_ROOT_CA_G3_FINGERPRINT256) {
    return { ok: false, error: "Kök sertifika Apple Root CA - G3 ile eşleşmiyor." };
  }

  // Sertifika zinciri imza ve geçerlilik tarihi doğrulaması
  const checkTimeMs = Number(payload?.signedDate || nowMs);
  for (let i = 0; i < certs.length; i++) {
    const validFromMs = Date.parse(certs[i].validFrom);
    const validToMs = Date.parse(certs[i].validTo);
    if (Number.isFinite(validFromMs) && Number.isFinite(validToMs)) {
      if (checkTimeMs < validFromMs || checkTimeMs > validToMs) {
        return { ok: false, error: "Apple imzalama sertifikasının geçerlilik süresi dolmuş." };
      }
    }
    if (i < certs.length - 1) {
      let chainOk = false;
      try {
        chainOk = certs[i].verify(certs[i + 1].publicKey);
      } catch {
        chainOk = false;
      }
      if (!chainOk) {
        return { ok: false, error: "Apple sertifika zinciri doğrulaması başarısız." };
      }
    }
  }

  // Yaprak sertifika ile ES256 JWS imza doğrulaması
  let sigOk = false;
  try {
    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "ascii");
    const sigBytes = Buffer.from(parts[2], "base64url");
    sigOk = crypto.verify(
      "sha256",
      signingInput,
      { key: certs[0].publicKey, dsaEncoding: "ieee-p1363" },
      sigBytes
    );
  } catch {
    sigOk = false;
  }

  if (!sigOk) {
    return { ok: false, error: "Apple StoreKit 2 kriptografik imza doğrulaması başarısız." };
  }

  if (!payload || typeof payload !== "object") {
    return { ok: false, error: "JWS yükü geçersiz." };
  }
  if (payload.bundleId !== "com.pusu.iptv") {
    return { ok: false, error: "Makbuz bu uygulamaya (com.pusu.iptv) ait değil." };
  }
  if (payload.revocationDate != null && Number(payload.revocationDate) > 0) {
    return { ok: false, error: "Bu Apple aboneliği iade edilmiş veya iptal edilmiştir." };
  }

  return { ok: true, payload };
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

    // 2. Apple StoreKit 2 JWS kriptografik doğrulaması (ES256 + x5c + Apple Root CA - G3)
    const isIosRequest =
      platform.toLowerCase().includes("ios") ||
      sourceLabel.toLowerCase().includes("app store");
    let verifiedAbsoluteExp = null;
    let verifiedPurchaseStatus = "server_verified";
    let appleEnvironment = "";
    let authoritativeTxId = purchaseId;

    if (verificationData && verificationData.split(".").length === 3) {
      const jwsCheck = verifyStoreKit2JwsCryptographically(verificationData, nowMs);
      if (!jwsCheck.ok) {
        return res.status(403).json({
          error: jwsCheck.error || "Apple StoreKit 2 imza doğrulaması başarısız.",
        });
      }
      const jwsPayload = jwsCheck.payload;
      const jwsProductId = String(jwsPayload.productId || "").trim();
      if (!jwsProductId || !ALLOWED_PLANS[jwsProductId]) {
        return res.status(400).json({ error: "Makbuzdaki abonelik paketi geçersiz." });
      }
      if (normalizePlanKey(jwsProductId) !== normalizePlanKey(productId)) {
        return res.status(400).json({ error: "Makbuzdaki ürün ile istenen paket uyuşmuyor." });
      }
      const jwsExp = Number(jwsPayload.expiresDate || 0);
      if (jwsExp > 0) {
        if (jwsExp <= nowMs) {
          return res.status(400).json({ error: "Bu Apple aboneliğinin süresi dolmuştur." });
        }
        if (jwsExp <= nowMs + MAX_EXPIRY_FUTURE_MS) {
          verifiedAbsoluteExp = jwsExp;
        }
      }
      if (jwsPayload.transactionId) {
        authoritativeTxId = String(jwsPayload.transactionId);
      }
      appleEnvironment = String(jwsPayload.environment || "");
      verifiedPurchaseStatus = "apple_jws_verified";
    } else if (isIosRequest && isUserInitiated) {
      return res.status(403).json({
        error: "Apple StoreKit 2 imzalı makbuz verisi eksik veya geçersiz.",
      });
    }

    if (verifiedAbsoluteExp == null && body.absolute_expires_at_ms != null) {
      const reqExp = Number(body.absolute_expires_at_ms);
      if (Number.isFinite(reqExp) && reqExp > nowMs && reqExp <= nowMs + MAX_EXPIRY_FUTURE_MS) {
        verifiedAbsoluteExp = Math.floor(reqExp);
      }
    }

    // 3. Sunucu-taraflı tekrar kullanım (replay / gün katlama) koruması
    const dedupSource = authoritativeTxId || (verificationData.length >= 24 ? verificationData : "");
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
      purchase_id: authoritativeTxId,
      plan_label: planConfig.title,
      price,
      duration_days: planConfig.days,
      expires_at: expiresAt,
      source: sourceLabel,
      ...(appleEnvironment ? { apple_environment: appleEnvironment } : {}),
      status: verifiedPurchaseStatus,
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
