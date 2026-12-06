import { Injectable, computed, inject } from '@angular/core';
import { UserPreferencesService } from '../../core/services/user-preferences.service';

export type Language = 'hi' | 'en';

@Injectable({
  providedIn: 'root'
})
export class LanguageService {
  private userPreferences = inject(UserPreferencesService);

  // Public readonly accessor synced from Firestore-backed UserPreferencesService
  public readonly language = computed<Language>(
    () => this.userPreferences.preferences().language
  );

  // Computed signal for checking if Hindi
  public readonly isHindi = computed(() => this.language() === 'hi');

  /**
   * Set language preference and persist to Firestore
   */
  setLanguage(lang: Language): void {
    void this.userPreferences.updatePreferences({ language: lang });
  }

  /**
   * Get current language
   */
  getCurrentLanguage(): Language {
    return this.language();
  }
}
