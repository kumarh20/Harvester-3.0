import { Injectable, computed, inject } from '@angular/core';
import { UserPreferencesService } from './user-preferences.service';

export type DefaultRecordFilterSetting = 'today' | 'week' | 'month' | 'all';

@Injectable({
  providedIn: 'root'
})
export class UiPreferencesService {
  private userPreferences = inject(UserPreferencesService);

  /**
   * Whether to display text labels under icons in the bottom navigation bar.
   */
  readonly showNavLabels = computed<boolean>(() => this.userPreferences.preferences().showNavLabels);

  /**
   * Default date filter for the Records page.
   */
  readonly defaultRecordFilter = computed<DefaultRecordFilterSetting>(
    () => this.userPreferences.preferences().defaultRecordFilter
  );

  setShowNavLabels(show: boolean): void {
    void this.userPreferences.updatePreferences({ showNavLabels: show });
  }

  toggleNavLabels(): boolean {
    const next = !this.showNavLabels();
    this.setShowNavLabels(next);
    return next;
  }

  setDefaultRecordFilter(filter: DefaultRecordFilterSetting): void {
    void this.userPreferences.updatePreferences({ defaultRecordFilter: filter });
  }
}
