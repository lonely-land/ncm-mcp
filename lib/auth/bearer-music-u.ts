import {
  OAuthError,
  OAuthErrorCode,
  bearerAuthChallengeResponse,
  verifyBearerToken,
  type AuthInfo,
  type VerifyBearerTokenOptions,
} from '@modelcontextprotocol/server'

import {
  TOKEN_TTL_SECONDS,
  bearerMusicUAuthEnabled,
  bearerMusicUScopes,
  mcpResourceUrl,
} from '@/lib/config'
import { jarToString } from '@/lib/ncm/cookies'
import { accessTokenVerifier as jweAccessTokenVerifier } from '@/lib/oauth/verifier'

/**
 * Extended bearer authentication: a bearer token that is not a compact JWE is treated
 * as a NetEase `MUSIC_U` cookie value, so a client can call the endpoint with
 * `Authorization: Bearer <MUSIC_U>` instead of running the OAuth flow.
 *
 * The JWE path always wins. A token that has the compact-JWE shape is handed to the
 * OAuth verifier and never retried as a cookie when that verification fails, so a
 * malformed access token can not accidentally turn into a NetEase session.
 */

const JWE_SEGMENTS = 5
const BASE64URL = /^[A-Za-z0-9_-]+$/

/**
 * A compact JWE is five dot-separated segments whose first is the protected header
 * (RFC 7516 §5.1). The encrypted-key segment is empty for `dir` tokens — the shape this
 * server issues — so it is allowed to be empty; the IV, ciphertext and tag are not.
 */
export function looksLikeCompactJwe(token: string): boolean {
  const parts = token.split('.')
  if (parts.length !== JWE_SEGMENTS) return false
  if (!BASE64URL.test(parts[0])) return false
  if (parts[2] === '' || parts[3] === '' || parts[4] === '') return false
  return parts.every((part) => part === '' || BASE64URL.test(part))
}

/**
 * NetEase's `MUSIC_U` value is an opaque token: long, and restricted to the base64url
 * / hex alphabet (padding is accepted because some clients copy it verbatim). The bound
 * rejects obvious mistakes early without pinning a length NetEase may change.
 */
export function isMusicUCookieValue(token: string): boolean {
  if (token.length < 32 || token.length > 1024) return false
  // base64url body, optionally followed by base64 padding — never padding in the middle.
  return /^[A-Za-z0-9_-]+={0,2}$/.test(token)
}

/**
 * The request runtime equivalent to a JWE access token's `AuthInfo`: the jar carries
 * only `MUSIC_U`, the uid stays unknown so `resolveOwnUid` resolves it lazily from the
 * upstream session on the first tool that needs it, and no upstream call happens while
 * authenticating. `expiresAt` is per-request because the cookie itself is the credential
 * and NetEase decides how long it lives.
 */
function musicUAuthInfo(token: string): AuthInfo {
  return {
    token,
    clientId: 'ncm-music-u',
    scopes: bearerMusicUScopes(),
    expiresAt: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
    resource: mcpResourceUrl(),
    extra: {
      jar: jarToString({ MUSIC_U: token }),
      authMode: 'music-u',
    },
  }
}

/**
 * Verifier for both credential kinds. The route's `expectedResource` and
 * `requiredScopes` checks run afterwards in `verifyBearerToken`, so both paths get the
 * same resource and scope enforcement.
 */
export const accessTokenVerifier = {
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (looksLikeCompactJwe(token)) {
      return jweAccessTokenVerifier.verifyAccessToken(token)
    }

    if (!bearerMusicUAuthEnabled() || !isMusicUCookieValue(token)) {
      // One generic message for every MUSIC_U failure: never echo the value, and never
      // say which character or length tripped the check.
      throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired access token')
    }

    return musicUAuthInfo(token)
  },
}

/**
 * Bearer gate with the same semantics and challenges as the SDK's `requireBearerAuth`,
 * plus one stricter rule: the `Authorization` header must be exactly `Bearer <token>`.
 * The SDK splits on whitespace and would silently ignore a tail such as
 * `Bearer <token> junk`; accepting that would leave ambiguity about which value was
 * authenticated.
 */
export function bearerAuthGate(options: VerifyBearerTokenOptions) {
  return async (request: Request): Promise<AuthInfo | Response> => {
    const header = (request.headers.get('authorization') ?? '').split(',')[0]?.trim()
    try {
      if (!header) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Missing Authorization header')
      }
      if (!/^Bearer [^\s]+$/i.test(header)) {
        throw new OAuthError(
          OAuthErrorCode.InvalidToken,
          "Invalid Authorization header format, expected 'Bearer TOKEN'",
        )
      }
      return await verifyBearerToken(header, options)
    } catch (error) {
      return bearerAuthChallengeResponse(error, options)
    }
  }
}
