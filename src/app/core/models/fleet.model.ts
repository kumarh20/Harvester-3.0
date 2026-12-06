import { Season } from './season.model';

export type UserFleetRole = 'owner' | 'collaborator';

export type FleetMemberStatus = 'pending' | 'accepted' | 'declined';

export interface FleetMember {
  uid: string;
  name: string;
  phone: string;
  role: UserFleetRole;
  assignedHarvester?: string;
  status?: FleetMemberStatus;
  invitedAt?: string;
  declinedAt?: string;
  joinedAt: string;
}

export interface FleetGroup {
  id: string; // Typically ownerUid
  ownerUid: string;
  ownerName: string;
  ownerPhone: string;
  businessName: string;
  harvesters: string[];
  seasons?: Season[];
  defaultSeasonId?: string;
  defaultRatePerAcre?: number;
  members: FleetMember[];
  inviteCode?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FleetInvite {
  id?: string;
  code: string; // 6-digit OTP / PIN
  fleetId: string;
  ownerUid: string;
  ownerName: string;
  businessName: string;
  targetPhone: string;
  assignedHarvester?: string;
  createdAt: string;
  expiresAt: number;
  status: 'pending' | 'accepted' | 'expired';
}
