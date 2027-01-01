/**
 * Lists everything the pages may load. A new outside service (fonts, images,
 * sign-in) must be added here or browsers will block it.
 */
export function securityHeaders({ authDomain }) {
  const localHelper = 'http://127.0.0.1:8765'; // src/companions.js
  const csp = Object.entries({
    'default-src': ["'self'"],
    'script-src': ["'self'", 'https://www.youtube.com', 'https://apis.google.com'],
    'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
    'font-src': ["'self'", 'https://fonts.gstatic.com'],
    'img-src': ["'self'", 'data:', 'https://*.ytimg.com'],
    'media-src': ["'self'", 'blob:', localHelper],
    'connect-src': ["'self'", 'https://*.googleapis.com', 'https://apis.google.com', localHelper],
    'frame-src': ['https://www.youtube.com', `https://${authDomain}`],
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'none'"],
  })
    .map(([name, sources]) => `${name} ${sources.join(' ')}`)
    .join('; ');

  return (_req, res, next) => {
    res.set({
      'Content-Security-Policy': csp,
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      // The YouTube player refuses to play when it gets no referrer
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), geolocation=(), microphone=(self)',
    });
    next();
  };
}
