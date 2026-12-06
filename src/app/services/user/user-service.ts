import { Injectable, signal } from '@angular/core';
import { Firestore } from '@angular/fire/firestore';
import {
  doc,
  setDoc,
  getDoc,
  getDocs,
  collection,
  query,
  where,
  limit,
  serverTimestamp
} from 'firebase/firestore';
import { FleetRuntimeStore } from '../../core/services/fleet-runtime.store';

export interface UserProfileData {
  uid?: string;
  name: string;
  phone: string;
  businessName?: string;
  photoURL?: string;
}

@Injectable({ providedIn: 'root' })
export class UserService {
  // Reactive shared state for current user profile (in-memory only, sourced from Firestore)
  public userProfile = signal<UserProfileData | null>(null);

  constructor(
    private firestore: Firestore,
    private runtimeStore: FleetRuntimeStore
  ) {}

  private normalizePhone(raw?: string | null): string {
    if (!raw) return '';
    const digits = String(raw).replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-10) : '';
  }

  private async syncAccountDirectory(uid: string, name: string, phone: string): Promise<void> {
    const cleanPhone = this.normalizePhone(phone);
    if (!uid || cleanPhone.length !== 10) return;
    try {
      const dirRef = doc(this.firestore, `account_directory/${cleanPhone}`);
      await setDoc(
        dirRef,
        {
          uid,
          name: name || 'Operator',
          exists: true,
          updatedAt: serverTimestamp()
        },
        { merge: true }
      );
    } catch {
      // Non-blocking directory index sync
    }
  }

  private syncRuntimeProfile(profile: UserProfileData | null): void {
    if (!profile) return;
    if (profile.name) this.runtimeStore.userName.set(profile.name);
    if (profile.businessName) this.runtimeStore.businessName.set(profile.businessName);
    if (profile.phone) this.runtimeStore.userPhone.set(this.normalizePhone(profile.phone) || profile.phone);
  }

  async getUser(uid: string): Promise<any> {
    const ref = doc(this.firestore, `users/${uid}`);
    const snap = await getDoc(ref);
    return snap.exists() ? snap.data() : null;
  }

  /**
   * Load user profile directly from Firestore into in-memory signal, supporting cross-auth linking
   */
  async loadUserProfile(uid: string, fallbackPhone?: string): Promise<UserProfileData | null> {
    try {
      let data = await this.getUser(uid);

      // If document not found for this specific UID, look up by phone
      const cleanPhone = this.normalizePhone(
        fallbackPhone || (uid.startsWith('phone_') ? uid.replace('phone_', '') : '')
      );
      if (!data && cleanPhone.length === 10) {
        const phoneDocId = `phone_${cleanPhone}`;
        if (phoneDocId !== uid) {
          try {
            data = await this.getUser(phoneDocId);
          } catch {}
        }
        if (!data) {
          try {
            const userSnap = await this.getUserByPhone(cleanPhone);
            if (userSnap?.uid) {
              data = await this.getUser(userSnap.uid);
            }
          } catch {}
        }
      }

      if (data) {
        const profile: UserProfileData = {
          uid,
          name: data.name || 'Operator',
          phone: data.phone || cleanPhone || '',
          businessName: data.businessName || '',
          photoURL: data.photoURL || ''
        };

        this.userProfile.set(profile);
        this.syncRuntimeProfile(profile);

        // Ensure this user's primary doc is synchronized if needed
        try {
          const mainRef = doc(this.firestore, `users/${uid}`);
          await setDoc(mainRef, {
            uid,
            name: profile.name,
            phone: profile.phone,
            ...(profile.businessName ? { businessName: profile.businessName } : {}),
            ...(profile.photoURL ? { photoURL: profile.photoURL } : {})
          }, { merge: true });
        } catch {
          // Ignore sync write error
        }

        if (profile.phone) {
          await this.syncAccountDirectory(uid, profile.name, profile.phone);
        }

        return profile;
      }
    } catch (err) {
      console.warn('Could not load user profile from firestore:', err);
    }
    return null;
  }

  /** Check if a user with this phone already exists in Firestore. */
  async getUserByPhone(phone: string): Promise<{ uid: string } | null> {
    const usersRef = collection(this.firestore, 'users');
    const q = query(usersRef, where('phone', '==', phone), limit(1));
    const snap = await getDocs(q);
    if (snap.empty) return null;
    const data = snap.docs[0].data();
    return data?.["uid"] ? { uid: data["uid"] as string } : null;
  }

  async createUser(uid: string, name: string, phone: string, extra?: { businessName?: string; photoURL?: string }) {
    const cleanPhone = this.normalizePhone(phone) || phone;
    const ref = doc(this.firestore, `users/${uid}`);
    await setDoc(ref, {
      uid,
      name,
      phone: cleanPhone,
      ...(extra?.businessName ? { businessName: extra.businessName } : {}),
      ...(extra?.photoURL ? { photoURL: extra.photoURL } : {}),
      createdAt: serverTimestamp(),
      lastLoginAt: serverTimestamp()
    }, { merge: true });

    await this.syncAccountDirectory(uid, name, cleanPhone);

    const profile: UserProfileData = {
      uid,
      name,
      phone: cleanPhone,
      businessName: extra?.businessName || '',
      photoURL: extra?.photoURL || ''
    };
    this.userProfile.set(profile);
    this.syncRuntimeProfile(profile);
  }

  async updateLastLogin(uid: string) {
    const ref = doc(this.firestore, `users/${uid}`);
    return setDoc(ref, {
      lastLoginAt: serverTimestamp()
    }, { merge: true });
  }

  async updateUserProfile(uid: string, name: string, phone: string, extra?: { businessName?: string; photoURL?: string }) {
    const cleanPhone = this.normalizePhone(phone) || phone;
    const ref = doc(this.firestore, `users/${uid}`);
    const updateData: any = {
      name,
      phone: cleanPhone,
      updatedAt: serverTimestamp()
    };
    if (extra?.businessName !== undefined) {
      updateData.businessName = extra.businessName;
    }
    if (extra?.photoURL !== undefined) {
      updateData.photoURL = extra.photoURL;
    }

    await setDoc(ref, updateData, { merge: true });
    await this.syncAccountDirectory(uid, name, cleanPhone);

    const current = this.userProfile();
    const updatedProfile: UserProfileData = {
      ...current,
      uid,
      name,
      phone: cleanPhone,
      businessName: extra?.businessName !== undefined ? extra.businessName : current?.businessName,
      photoURL: extra?.photoURL !== undefined ? extra.photoURL : current?.photoURL
    };
    this.userProfile.set(updatedProfile);
    this.syncRuntimeProfile(updatedProfile);
  }

  clearProfile(): void {
    this.userProfile.set(null);
  }

  /**
   * Directly save a user profile photo (base64 data URL)
   */
  async updateUserPhoto(uid: string, photoBase64: string): Promise<void> {
    const ref = doc(this.firestore, `users/${uid}`);

    try {
      await setDoc(ref, {
        photoURL: photoBase64,
        updatedAt: serverTimestamp()
      }, { merge: true });
    } catch (err) {
      console.warn('Could not sync photo to firestore:', err);
    }

    const current = this.userProfile();
    this.userProfile.set({
      uid,
      name: current?.name || 'Operator',
      phone: current?.phone || '',
      businessName: current?.businessName,
      photoURL: photoBase64
    });
  }

  /**
   * Compress and convert an uploaded image to a compact Base64 JPEG
   */
  async compressImage(file: File, maxWidth = 256, maxHeight = 256): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e: any) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          let width = img.width;
          let height = img.height;

          if (width > height) {
            if (width > maxWidth) {
              height = Math.round((height * maxWidth) / width);
              width = maxWidth;
            }
          } else {
            if (height > maxHeight) {
              width = Math.round((width * maxHeight) / height);
              height = maxHeight;
            }
          }

          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(e.target.result as string);
            return;
          }
          ctx.drawImage(img, 0, 0, width, height);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
          resolve(dataUrl);
        };
        img.onerror = () => reject(new Error('Invalid image file'));
        img.src = e.target.result as string;
      };
      reader.onerror = () => reject(new Error('Failed to read file'));
      reader.readAsDataURL(file);
    });
  }
}
