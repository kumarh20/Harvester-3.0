import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { Auth } from '@angular/fire/auth';
import { of } from 'rxjs';
import { catchError, map, take, timeout } from 'rxjs/operators';
import { observeAuthState } from '../utils/firebase-auth.utils';

export const authGuard: CanActivateFn = () => {
  const auth = inject(Auth);
  const router = inject(Router);

  return observeAuthState(auth).pipe(
    take(1),
    timeout({
      first: 4000,
      with: () => of(auth.currentUser)
    }),
    catchError(() => of(auth.currentUser)),
    map(user => {
      if (user) {
        return true;
      }

      router.navigate(['/auth']);
      return false;
    })
  );
};
