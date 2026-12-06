import { Injectable } from '@angular/core';
import { Auth } from '@angular/fire/auth';
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  type User
} from 'firebase/auth';
import { FleetRuntimeStore } from '../../core/services/fleet-runtime.store';

@Injectable({ providedIn: 'root' })
export class AuthService {

  constructor(
    private auth: Auth,
    private runtimeStore: FleetRuntimeStore
  ) {
    this.purgeLegacyBrowserStorage();
  }

  // Convert phone to email for standard Firebase Email/Password auth
  private phoneToEmail(phone: string): string {
    return `${phone}@harvester.app`;
  }

  async signup(phone: string, password: string): Promise<User> {
    const email = this.phoneToEmail(phone);
    const result = await createUserWithEmailAndPassword(
      this.auth,
      email,
      password
    );
    return result.user;
  }

  async login(phone: string, password: string): Promise<User> {
    const email = this.phoneToEmail(phone);
    const result = await signInWithEmailAndPassword(
      this.auth,
      email,
      password
    );
    return result.user;
  }

  /**
   * Purges any legacy business data, role flags, cached records, or PII left behind
   * in browser storage from earlier versions, and resets in-memory session state.
   */
  purgeLegacyBrowserStorage(): void {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.clear();
      }
    } catch {}

    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        window.sessionStorage.clear();
      }
    } catch {}
  }

  clearSensitiveSessionData(): void {
    this.runtimeStore.reset();
    this.purgeLegacyBrowserStorage();
  }

  async logout(): Promise<void> {
    this.clearSensitiveSessionData();
    return signOut(this.auth);
  }

  getCurrentUser(): User | null {
    return this.auth.currentUser;
  }
}
