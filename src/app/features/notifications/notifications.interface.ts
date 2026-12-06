/**
 * Notifications Feature Interfaces
 */

export type NotificationFilterTab = 'all' | 'unread' | 'reminder' | 'due';

export interface NotificationTabOption {
  key: NotificationFilterTab;
  labelHi: string;
  labelEn: string;
}
