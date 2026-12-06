import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { Auth } from '@angular/fire/auth';
import { waitForAuthReady } from '../utils/firebase-auth.utils';

/**
 * Use on /auth route: waits for persisted JWT/Refresh Token restoration first;
 * if user is already logged in, redirects cleanly to dashboard.
 */
export const guestGuard: CanActivateFn = async () => {
  const auth = inject(Auth);
  const router = inject(Router);

  const user = await waitForAuthReady(auth);
  if (user) {
    return router.createUrlTree(['/dashboard']);
  }

  return true;
};
