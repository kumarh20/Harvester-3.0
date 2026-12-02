import { Injectable } from '@angular/core';
import { Auth } from '@angular/fire/auth';
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  type User
} from 'firebase/auth';

@Injectable({ providedIn: 'root' })
export class AuthService {

  constructor(private auth: Auth) {}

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
   * Cleans up all sensitive user business data, cached records, team mappings,
   * and session keys from localStorage and sessionStorage to prevent data leaks
   * on shared devices and eliminate single-device dependency.
   */
  clearSensitiveSessionData(): void {
    if (typeof localStorage === 'undefined') return;

    const sensitiveKeys = [
      'harvester_records_cache',
      'harvester_records',
      'harvester_reminders_cache',
      'harvester_phone_fleet_mappings',
      'harvester_fleet_invites',
      'harvester_app_notifications_list_v1',
      'harvester_list',
      'default_harvester',
      'user_name',
      'user_phone'
    ];

    sensitiveKeys.forEach(k => {
      try {
        localStorage.removeItem(k);
      } catch {}
    });

    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && (
          key.startsWith('user_') ||
          key.startsWith('harvester_fleet_') ||
          key.startsWith('harvester_role_') ||
          key.startsWith('fleet_join_ack_') ||
          key.startsWith('harvester_notif_') ||
          key.startsWith('daily_slot_')
        )) {
          keysToRemove.push(key);
        }
      }
      keysToRemove.forEach(k => localStorage.removeItem(k));
    } catch {}

    if (typeof sessionStorage !== 'undefined') {
      try {
        sessionStorage.clear();
      } catch {}
    }
  }

  async logout(): Promise<void> {
    this.clearSensitiveSessionData();
    return signOut(this.auth);
  }

  getCurrentUser(): User | null {
    return this.auth.currentUser;
  }
}
