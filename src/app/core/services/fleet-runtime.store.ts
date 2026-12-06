import { Injectable, signal } from '@angular/core';
import type { FleetGroup, UserFleetRole } from '../models/fleet.model';

/**
 * In-memory runtime store holding active user/fleet context sourced from Firestore.
 * Avoids storing roles, fleet memberships, assigned machines, or user PII in
 * browser localStorage/sessionStorage so client storage tampering cannot affect
 * role checks or leak sensitive data.
 */
@Injectable({
  providedIn: 'root'
})
export class FleetRuntimeStore {
  readonly role = signal<UserFleetRole>('owner');
  readonly activeFleet = signal<FleetGroup | null>(null);
  readonly ownerUid = signal<string | null>(null);
  readonly assignedHarvester = signal<string>('');
  readonly userName = signal<string>('Operator');
  readonly businessName = signal<string>('');
  readonly userPhone = signal<string>('');
  readonly dismissedDueToken = signal<string | null>(null);
  readonly resolved = signal<boolean>(false);

  getActiveFleetId(currentUid?: string | null): string | null {
    const fleet = this.activeFleet();
    if (fleet?.id || fleet?.ownerUid) {
      return fleet.id || fleet.ownerUid;
    }
    if (this.role() === 'collaborator') {
      return this.ownerUid() || null;
    }
    return currentUid || null;
  }

  reset(): void {
    this.role.set('owner');
    this.activeFleet.set(null);
    this.ownerUid.set(null);
    this.assignedHarvester.set('');
    this.userName.set('Operator');
    this.businessName.set('');
    this.userPhone.set('');
    this.dismissedDueToken.set(null);
    this.resolved.set(false);
  }
}
