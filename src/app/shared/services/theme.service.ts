import { Injectable, computed, effect, inject } from '@angular/core';
import { UserPreferencesService } from '../../core/services/user-preferences.service';

export type ThemeMode = 'light' | 'dark';

@Injectable({
  providedIn: 'root'
})
export class ThemeService {
  private userPreferences = inject(UserPreferencesService);
  private initialized = false;

  // Public readonly accessors synced from Firestore-backed UserPreferencesService
  public readonly currentTheme = computed<ThemeMode>(
    () => this.userPreferences.preferences().theme
  );
  public readonly isDarkMode = computed<boolean>(() => this.currentTheme() === 'dark');

  constructor() {
    effect(() => {
      const isDark = this.currentTheme() === 'dark';
      this.applyTheme(isDark, this.initialized);
      this.initialized = true;
    });
  }

  /**
   * Toggle between Daylight (Light) and Dark Mode with smooth animation
   */
  public toggleTheme(): void {
    this.setDarkMode(!this.isDarkMode());
  }

  /**
   * Set theme explicitly and persist to Firestore preferences
   */
  public setDarkMode(isDark: boolean): void {
    const theme: ThemeMode = isDark ? 'dark' : 'light';
    if (this.currentTheme() === theme) return;
    this.applyTheme(isDark, true);
    void this.userPreferences.updatePreferences({ theme });
  }

  /**
   * Apply theme attribute to document and trigger smooth transition animation
   */
  private applyTheme(isDark: boolean, animate = true): void {
    if (typeof document === 'undefined') return;

    const root = document.documentElement;

    if (animate && typeof window !== 'undefined') {
      root.classList.add('theme-transitioning');
      window.setTimeout(() => {
        root.classList.remove('theme-transitioning');
      }, 500);
    }

    if (isDark) {
      root.setAttribute('data-theme', 'dark');
      root.classList.add('dark');
      root.classList.remove('light');
    } else {
      root.removeAttribute('data-theme');
      root.classList.remove('dark');
      root.classList.add('light');
    }
  }
}
