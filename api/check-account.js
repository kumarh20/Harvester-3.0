const admin = require('firebase-admin');

// Initialize Firebase Admin (guarded against re-initialization)
function getFirebaseAdmin() {
  if (!admin.apps.length) {
    const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!rawServiceAccount) {
      throw new Error('FIREBASE_SERVICE_ACCOUNT environment variable is not defined.');
    }
    const serviceAccount =
      typeof rawServiceAccount === 'string'
        ? JSON.parse(rawServiceAccount)
        : rawServiceAccount;

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });
  }
  return admin;
}

const ALLOWED_EXACT_ORIGINS = new Set([
  'https://harvester-tracker-f6cab.web.app',
  'https://harvester-tracker-f6cab.firebaseapp.com',
  'https://kumarh20.github.io',
  'https://harvester-whatsapp-otp-backend.vercel.app',
  'http://localhost:3000',
  'http://localhost:4200',
  'http://localhost',
  'capacitor://localhost',
  'https://localhost'
]);

function isAllowedOrigin(origin) {
  if (!origin || typeof origin !== 'string') return false;
  if (ALLOWED_EXACT_ORIGINS.has(origin)) return true;
  return (
    /^https:\/\/[a-z0-9-]+\.run\.app$/i.test(origin) ||
    /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin) ||
    /^http:\/\/localhost(:[0-9]+)?$/i.test(origin) ||
    /^http:\/\/127\.0\.0\.1(:[0-9]+)?$/i.test(origin)
  );
}

function setCorsHeaders(req, res) {
  const origin = req.headers?.origin;
  res.setHeader('Vary', 'Origin');
  if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
}

module.exports = async function handler(req, res) {
  setCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({
      success: false,
      message: 'Method not allowed. Use POST.'
    });
  }

  try {
    const firebaseAdmin = getFirebaseAdmin();
    const db = firebaseAdmin.firestore();

    // Require valid Firebase ID token to prevent unauthenticated phone enumeration
    const authHeader = req.headers?.authorization || req.headers?.Authorization;
    if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        exists: false,
        message: 'Authentication required to verify account.'
      });
    }

    const idToken = authHeader.slice(7).trim();
    if (!idToken) {
      return res.status(401).json({
        success: false,
        exists: false,
        message: 'Authentication token missing.'
      });
    }

    try {
      await firebaseAdmin.auth().verifyIdToken(idToken);
    } catch {
      return res.status(401).json({
        success: false,
        exists: false,
        message: 'Invalid or expired authentication token.'
      });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawPhone = body.phoneNumber || body.phone;

    if (typeof rawPhone !== 'string' || rawPhone.length > 24) {
      return res.status(400).json({
        success: false,
        exists: false,
        message: 'Please provide a valid 10-digit Indian mobile number.'
      });
    }

    const cleanPhone = rawPhone.replace(/\D/g, '').slice(-10);

    if (cleanPhone.length !== 10 || !/^[6-9]\d{9}$/.test(cleanPhone)) {
      return res.status(400).json({
        success: false,
        exists: false,
        message: 'Please provide a valid 10-digit Indian mobile number.'
      });
    }

    let matchedUid = null;
    let matchedData = null;

    // 1. Direct phone-based user doc in Firestore (users/phone_<10-digits>)
    try {
      const directSnap = await db.collection('users').doc(`phone_${cleanPhone}`).get();
      if (directSnap.exists) {
        const data = directSnap.data() || {};
        if (data.uid || data.createdAt || data.lastLoginAt || (data.name && data.phone)) {
          matchedUid = data.uid || directSnap.id;
          matchedData = data;
        }
      }
    } catch (e) {
      console.warn('[check-account] Direct doc check warning:', e?.message || e);
    }

    // 2. Query Firestore users collection by phone variants
    if (!matchedUid) {
      const phoneVariants = [cleanPhone, `+91${cleanPhone}`, `91${cleanPhone}`];
      for (const variant of phoneVariants) {
        try {
          const snap = await db
            .collection('users')
            .where('phone', '==', variant)
            .limit(1)
            .get();
          if (!snap.empty) {
            const docSnap = snap.docs[0];
            const data = docSnap.data() || {};
            if (data.uid || data.createdAt || data.lastLoginAt || (data.name && data.phone)) {
              matchedUid = data.uid || docSnap.id;
              matchedData = data;
              break;
            }
          }
        } catch (e) {
          console.warn('[check-account] Query check warning:', e?.message || e);
        }
      }
    }

    // 3. Check Firebase Auth by email alias (${cleanPhone}@harvester.app)
    if (!matchedUid) {
      try {
        const authUser = await firebaseAdmin.auth().getUserByEmail(`${cleanPhone}@harvester.app`);
        if (authUser && authUser.uid) {
          matchedUid = authUser.uid;
          const userSnap = await db.collection('users').doc(authUser.uid).get().catch(() => null);
          matchedData = (userSnap && userSnap.exists ? userSnap.data() : null) || {
            uid: authUser.uid,
            name: authUser.displayName || '',
            phone: cleanPhone
          };
        }
      } catch (e) {
        // User not found by email alias
      }
    }

    // 4. Check Firebase Auth by E.164 phoneNumber (+91${cleanPhone})
    if (!matchedUid) {
      try {
        const authUser = await firebaseAdmin.auth().getUserByPhoneNumber(`+91${cleanPhone}`);
        if (authUser && authUser.uid) {
          matchedUid = authUser.uid;
          const userSnap = await db.collection('users').doc(authUser.uid).get().catch(() => null);
          matchedData = (userSnap && userSnap.exists ? userSnap.data() : null) || {
            uid: authUser.uid,
            name: authUser.displayName || '',
            phone: cleanPhone
          };
        }
      } catch (e) {
        // User not found by E.164 phone
      }
    }

    if (matchedUid) {
      return res.status(200).json({
        success: true,
        exists: true,
        uid: matchedUid,
        name: matchedData?.name || '',
        phone: cleanPhone,
        businessName: matchedData?.businessName || ''
      });
    }

    return res.status(200).json({
      success: true,
      exists: false
    });
  } catch (error) {
    console.error('[check-account] Unexpected error:', error);
    return res.status(500).json({
      success: false,
      exists: false,
      message: 'Failed to check account status.',
      details: error?.message || String(error)
    });
  }
};
