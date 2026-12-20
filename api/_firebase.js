const admin = require("firebase-admin");

const DEFAULT_DB_URL =
  "https://pusu-iptv-default-rtdb.europe-west1.firebasedatabase.app";

function getFirebaseApp() {
  if (admin.apps.length > 0) {
    return admin.apps[0];
  }

  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!rawJson) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON environment variable is missing.");
  }

  let serviceAccount;
  try {
    serviceAccount = JSON.parse(rawJson);
  } catch {
    // Base64 kodlanmış JSON desteği (Vercel env kopyalamada satır sonu sorunlarını önler)
    serviceAccount = JSON.parse(Buffer.from(rawJson, "base64").toString("utf8"));
  }

  return admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: process.env.FIREBASE_DATABASE_URL || DEFAULT_DB_URL,
  });
}

function encodeEmailKey(email) {
  return String(email || "")
    .trim()
    .toLowerCase()
    .replace(/\./g, "_dot_")
    .replace(/@/g, "_at_")
    .replace(/[\$#\[\]\/]/g, "_");
}

function generateReferralCode(email) {
  const clean = String(email || "").trim().toLowerCase();
  if (!clean || !clean.includes("@")) return "";
  let h = 5381;
  for (const b of Buffer.from(clean, "utf8")) {
    h = (h * 33 + b) & 0x7fffffff;
  }
  return `PS${10000 + (h % 90000)}`;
}

function sanitizeKey(raw) {
  return String(raw || "")
    .trim()
    .replace(/[\.\$#\[\]\/]/g, "_");
}

function hubRef(subPath) {
  const adminHubUid = (process.env.ADMIN_HUB_UID || "").trim();
  if (!adminHubUid) {
    throw new Error("ADMIN_HUB_UID environment variable is missing.");
  }
  const app = getFirebaseApp();
  return app.database().ref(`users/${adminHubUid}/admin_hub/${subPath}`);
}

async function verifyCaller(req) {
  const authHeader = String(req.headers.authorization || "");
  if (!authHeader.startsWith("Bearer ")) {
    return null;
  }
  const idToken = authHeader.slice(7).trim();
  if (!idToken) return null;

  try {
    const app = getFirebaseApp();
    const decoded = await app.auth().verifyIdToken(idToken, true);
    if (
      !decoded.email ||
      decoded.email.toLowerCase() === "qr_relay@pusuiptv.app"
    ) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function setSecurityHeaders(res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

module.exports = {
  encodeEmailKey,
  generateReferralCode,
  sanitizeKey,
  hubRef,
  verifyCaller,
  setSecurityHeaders,
};
