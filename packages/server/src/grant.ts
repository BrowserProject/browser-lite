/**
 * What `authorize` of `createRelay` and `createProfileStore` may return instead of true: the
 * permission of a token, as `authorizeToken` reads it.
 */
export interface Grant {
  /**
   * When the permission ends, in ms since the epoch. A relay connection is closed after it
   * (`expiryGraceMs` of the policy) and the client has to authorize again. Default: never.
   */
  expires?: number;
  /** Who the token was made for. */
  subject?: string;
}

/** The grant of a result of `authorize`, null when it refuses, expired or is malformed. */
export function grantOf(result: unknown): Grant | null {
  if (result === true) return {};
  if (typeof result !== 'object' || result === null) return null;
  const grant = result as Grant;
  return grant.expires === undefined || grant.expires > Date.now() ? grant : null;
}
