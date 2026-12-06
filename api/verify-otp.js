const admin = require('firebase-admin');

// Initialize Firebase Admin (guarded against re-initialization)
function getFirebaseAdmin() {
  if (!admin.apps.length) {
    const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!rawServiceAccount) {
      throw new Error('FIREBASE_SERVICE_ACCOUNT environment variable is not defined.');
    }
    const serviceAccount = typeof rawServiceAccount === 'string'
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

// Strict Origin-Checked CORS & Security Headers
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

  // Handle preflight OPTIONS request
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({
      success: false,
      message: 'Method not allowed. Only POST is accepted / केवल POST अनुरोध मान्य है।'
    });
  }

  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { phoneNumber, otp } = body;

    if (
      typeof phoneNumber !== 'string' ||
      typeof otp !== 'string' ||
      phoneNumber.length > 24 ||
      otp.trim().length > 10
    ) {
      return res.status(400).json({
        success: false,
        message: 'Phone number and OTP are both required / मोबाइल नंबर और ओटीपी दोनों आवश्यक हैं।'
      });
    }

    // Sanitize phone number (last 10 digits) and OTP (digits only)
    const cleanPhone = phoneNumber.replace(/\D/g, '').slice(-10);
    const cleanOtp = otp.replace(/\D/g, '');

    if (cleanPhone.length !== 10 || !/^[6-9]\d{9}$/.test(cleanPhone)) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid 10-digit Indian phone number / कृपया मान्य 10 अंकों का मोबाइल नंबर दर्ज करें।'
      });
    }

    if (cleanOtp.length !== 6) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid 6-digit OTP / कृपया 6 अंकों का ओटीपी दर्ज करें।'
      });
    }

    const rawPasscode = body.passcode;
    let cleanPasscode = null;
    if (rawPasscode !== undefined && rawPasscode !== null && String(rawPasscode).trim() !== '') {
      if (typeof rawPasscode !== 'string') {
        return res.status(400).json({
          success: false,
          message: 'Passcode must be a 6-digit number / पासकोड 6 अंकों की संख्या होना चाहिए।'
        });
      }
      const trimmedPasscode = rawPasscode.trim();
      if (!/^\d{6}$/.test(trimmedPasscode)) {
        return res.status(400).json({
          success: false,
          message: 'Passcode must be exactly 6 digits / पासकोड ठीक 6 अंकों का होना चाहिए।'
        });
      }
      cleanPasscode = trimmedPasscode;
    }

    // 1. Get Firebase Admin & Firestore
    const firebaseAdmin = getFirebaseAdmin();
    const db = firebaseAdmin.firestore();

    // 2. Fetch OTP record from Firestore 'otps' collection
    const docRef = db.collection('otps').doc(cleanPhone);
    const docSnap = await docRef.get();

    if (!docSnap.exists) {
      return res.status(400).json({
        success: false,
        message: 'No OTP request found for this number or already used. Please request a new OTP / इस नंबर के लिए कोई सक्रिय ओटीपी नहीं मिला। कृपया दोबारा ओटीपी भेजें।'
      });
    }

    const data = docSnap.data();
    const now = Date.now();

    // Determine expiration timestamp
    let expiresAtMs = 0;
    if (data.expiresAt && typeof data.expiresAt.toMillis === 'function') {
      expiresAtMs = data.expiresAt.toMillis();
    } else if (data.expiresAtMs) {
      expiresAtMs = Number(data.expiresAtMs);
    } else if (data.expiresAt) {
      expiresAtMs = new Date(data.expiresAt).getTime();
    }

    // 3. Check for expiration (5 minutes limit)
    if (now > expiresAtMs) {
      // Clean up expired OTP document
      await docRef.delete().catch(() => {});
      return res.status(400).json({
        success: false,
        message: 'OTP has expired. Please request a fresh OTP / ओटीपी की समय सीमा समाप्त हो गई है। कृपया नया ओटीपी प्राप्त करें।'
      });
    }

    // 4. Enforce brute-force lockout & verify OTP match
    const attempts = Number(data.failedAttempts || 0);
    if (attempts >= 5) {
      await docRef.delete().catch(() => {});
      return res.status(429).json({
        success: false,
        message: 'Too many failed OTP attempts. Please request a new OTP / कई बार गलत ओटीपी डालने के कारण सीमा समाप्त। कृपया नया ओटीपी भेजें।'
      });
    }

    if (String(data.otp).trim() !== cleanOtp) {
      const nextAttempts = attempts + 1;
      if (nextAttempts >= 5) {
        await docRef.delete().catch(() => {});
        return res.status(429).json({
          success: false,
          message: 'Too many failed OTP attempts. Please request a new OTP / कई बार गलत ओटीपी डालने के कारण सीमा समाप्त। कृपया नया ओटीपी भेजें।'
        });
      }
      await docRef.update({ failedAttempts: nextAttempts }).catch(() => {});
      return res.status(400).json({
        success: false,
        message: 'Invalid OTP. Please check the code received on WhatsApp / गलत ओटीपी है। कृपया व्हाट्सएप पर आया सही कोड दर्ज करें।'
      });
    }

    // 5. On success: Delete the OTP document immediately to prevent replay
    await docRef.delete();

    // 6. Check if user already exists (from Email/Password or previous registration)
    let targetUid = null;
    let existingUserData = null;

    // 6a. Try finding in Firebase Auth by standard email (${cleanPhone}@harvester.app)
    try {
      const authUserByEmail = await firebaseAdmin.auth().getUserByEmail(`${cleanPhone}@harvester.app`);
      if (authUserByEmail && authUserByEmail.uid) {
        targetUid = authUserByEmail.uid;
        console.log(`[verify-otp] Found existing Auth user by email: ${targetUid}`);
      }
    } catch (e) {
      // User not found by email, continue
    }

    // 6b. Try finding in Firebase Auth by phone (+91${cleanPhone})
    if (!targetUid) {
      try {
        const authUserByPhone = await firebaseAdmin.auth().getUserByPhoneNumber(`+91${cleanPhone}`);
        if (authUserByPhone && authUserByPhone.uid) {
          targetUid = authUserByPhone.uid;
          console.log(`[verify-otp] Found existing Auth user by phone: ${targetUid}`);
        }
      } catch (e) {
        // User not found by phone, continue
      }
    }

    // 6c. Try finding in Firestore 'users' collection where phone == cleanPhone
    if (!targetUid) {
      try {
        const userQuery = await db.collection('users').where('phone', '==', cleanPhone).limit(1).get();
        if (!userQuery.empty) {
          const matchedDoc = userQuery.docs[0];
          targetUid = matchedDoc.id;
          existingUserData = matchedDoc.data();
          console.log(`[verify-otp] Found existing Firestore user doc: ${targetUid}`);
        }
      } catch (e) {
        console.warn('[verify-otp] Firestore user lookup failed:', e.message);
      }
    }

    // 6d. Try direct check for doc ID `phone_${cleanPhone}`
    if (!targetUid) {
      try {
        const directDoc = await db.collection('users').doc(`phone_${cleanPhone}`).get();
        if (directDoc.exists) {
          targetUid = `phone_${cleanPhone}`;
          existingUserData = directDoc.data();
          console.log(`[verify-otp] Found existing direct phone doc: ${targetUid}`);
        }
      } catch (e) {
        // Ignore
      }
    }

    // 6e. Fallback for new user
    if (!targetUid) {
      targetUid = `phone_${cleanPhone}`;
      console.log(`[verify-otp] Creating new user UID: ${targetUid}`);
    }

    // 7. Check or create Firestore user profile document
    const rawFullName = typeof body.fullName === 'string'
      ? body.fullName.replace(/[<>]/g, '').trim().slice(0, 80)
      : '';
    const fullName = rawFullName || undefined;
    const userDocRef = db.collection('users').doc(targetUid);
    const existingDocSnap = await userDocRef.get();
    const resolvedName = fullName || existingDocSnap.data()?.name || existingUserData?.name || 'Operator';

    if (existingDocSnap.exists) {
      // Existing user: update last login and update name if supplied
      const updates = {
        lastLoginAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
        phone: cleanPhone
      };
      if (fullName && (!existingDocSnap.data()?.name || existingDocSnap.data()?.name === 'Operator')) {
        updates.name = fullName;
      }
      await userDocRef.set(updates, { merge: true });
    } else {
      // New user or linking doc: create initial profile
      await userDocRef.set({
        uid: targetUid,
        name: resolvedName,
        phone: cleanPhone,
        createdAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
        lastLoginAt: firebaseAdmin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    }

    // Sync minimal non-PII account directory entry
    await db.collection('account_directory').doc(cleanPhone).set({
      uid: targetUid,
      name: resolvedName,
      exists: true,
      updatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch(() => {});

    // 8. Ensure Firebase Auth user exists for this UID (and set 6-digit passcode if provided on signup)
    let existingAuthUser = null;
    try {
      existingAuthUser = await firebaseAdmin.auth().getUser(targetUid);
    } catch {
      existingAuthUser = null;
    }

    if (existingAuthUser) {
      if (cleanPasscode) {
        try {
          const updatePayload = { password: cleanPasscode };
          if (!existingAuthUser.email) {
            updatePayload.email = `${cleanPhone}@harvester.app`;
          }
          if (fullName && (!existingAuthUser.displayName || existingAuthUser.displayName === 'Operator')) {
            updatePayload.displayName = fullName;
          }
          await firebaseAdmin.auth().updateUser(targetUid, updatePayload);
        } catch (updateErr) {
          console.warn('[verify-otp] Auth user password update note:', updateErr.message);
        }
      }
    } else {
      try {
        await firebaseAdmin.auth().createUser({
          uid: targetUid,
          email: `${cleanPhone}@harvester.app`,
          displayName: fullName || (existingUserData?.name || 'Operator'),
          ...(cleanPasscode ? { password: cleanPasscode } : {})
        });
      } catch (createErr) {
        console.warn('[verify-otp] Auth user auto-create note:', createErr.message);
      }
    }

    // 9. Generate Firebase Custom Token
    const customClaims = {
      phoneNumber: `+91${cleanPhone}`
    };

    const customToken = await firebaseAdmin.auth().createCustomToken(targetUid, customClaims);

    console.log(`[verify-otp] Successfully verified OTP for +91${cleanPhone} -> target UID: ${targetUid}`);

    return res.status(200).json({
      success: true,
      token: customToken,
      uid: targetUid,
      message: 'OTP verified successfully / ओटीपी सफलतापूर्वक सत्यापित हो गया।'
    });

  } catch (error) {
    console.error('[verify-otp] Error verifying OTP:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while verifying OTP / सर्वर त्रुटि। कृपया पुनः प्रयास करें।',
      details: error.message
    });
  }
};
