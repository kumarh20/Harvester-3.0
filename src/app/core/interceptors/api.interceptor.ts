import { inject } from '@angular/core';
import {
  HttpInterceptorFn,
  HttpRequest,
  HttpHandlerFn,
  HttpEvent,
  HttpErrorResponse
} from '@angular/common/http';
import { from, Observable, throwError } from 'rxjs';
import { catchError, switchMap } from 'rxjs/operators';
import { AuthService } from '../../services/auth/auth-service';

const PUBLIC_OTP_ENDPOINTS = ['/api/send-otp', '/api/verify-otp'];

function isPublicOtpEndpoint(url: string): boolean {
  return PUBLIC_OTP_ENDPOINTS.some((path) => url.includes(path));
}

/**
 * Global HTTP Interceptor for API calls.
 * - Attaches fresh Firebase JWT (Authorization: Bearer <token>) to protected /api/* requests.
 * - On 401 Unauthorized, automatically refreshes the JWT via Firebase Refresh Token and retries once.
 */
export const apiInterceptor: HttpInterceptorFn = (
  req: HttpRequest<unknown>,
  next: HttpHandlerFn
): Observable<HttpEvent<unknown>> => {
  const authService = inject(AuthService);

  const withHeaders = (token: string | null): HttpRequest<unknown> => {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token && !req.headers.has('Authorization')) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    return req.clone({ setHeaders: headers });
  };

  const attachTokenPromise =
    req.url.includes('/api/') && !isPublicOtpEndpoint(req.url)
      ? authService.getValidJwtToken(false).catch(() => null)
      : Promise.resolve<string | null>(null);

  return from(attachTokenPromise).pipe(
    switchMap((token) =>
      next(withHeaders(token)).pipe(
        catchError((error: HttpErrorResponse) => {
          if (
            error.status === 401 &&
            req.url.includes('/api/') &&
            !isPublicOtpEndpoint(req.url) &&
            authService.getCurrentUser()
          ) {
            return from(authService.getValidJwtToken(true).catch(() => null)).pipe(
              switchMap((freshToken) => {
                if (freshToken) {
                  return next(
                    req.clone({
                      setHeaders: {
                        Accept: 'application/json',
                        Authorization: `Bearer ${freshToken}`
                      }
                    })
                  );
                }
                return throwError(() => error);
              })
            );
          }

          let errorMessage = 'An unexpected network error occurred. Please check your connection.';
          if (error.error instanceof ErrorEvent) {
            errorMessage = `Network Error: ${error.error.message}`;
          } else if (error.error?.message) {
            errorMessage = error.error.message;
          } else if (error.status === 0) {
            errorMessage = 'Server is unreachable. Please check your internet connection.';
          } else if (error.status === 401 || error.status === 403) {
            errorMessage = 'Authentication failed. Please verify your credentials.';
          } else if (error.status >= 500) {
            errorMessage = 'Server error occurred. Please try again in a moment.';
          }

          console.warn(`[HTTP ${req.method} ${req.url}] Error:`, errorMessage, error);
          return throwError(() => error);
        })
      )
    )
  );
};
