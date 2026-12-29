import { createRemoteJWKSet, jwtVerify } from 'jose';

const GOOGLE_KEYS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

/** Verifies Firebase ID tokens. Resolves to { uid, isGuest }, rejects when invalid. */
export function createTokenVerifier({
  projectId,
  keys = createRemoteJWKSet(new URL(GOOGLE_KEYS_URL)),
}) {
  return async (token) => {
    const { payload } = await jwtVerify(token, keys, {
      issuer: `https://securetoken.google.com/${projectId}`,
      audience: projectId,
      algorithms: ['RS256'],
    });
    if (!payload.sub) throw new Error('Token has no subject');
    return {
      uid: payload.sub,
      isGuest: payload.firebase?.sign_in_provider === 'anonymous',
    };
  };
}
