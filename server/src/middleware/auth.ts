import type { RequestHandler } from 'express';
import { HttpError } from '../lib/errors.js';

export const ROLES = ['viewer', 'editor'] as const;
export type Role = (typeof ROLES)[number];

export interface AuthUser {
  id: string;
  roles: Role[];
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

const isRole = (r: string): r is Role => (ROLES as readonly string[]).includes(r);

/**
 * DEV-ONLY authentication. Identity comes from X-User-Id / X-User-Roles headers so the RBAC paths
 * can be exercised locally. In production this is replaced by an OIDC middleware that validates a
 * bearer JWT from the corporate IdP (Entra ID / Okta) and maps group claims to roles.
 * The rest of the app only depends on `req.user`, so the swap is isolated to this file.
 */
export function devAuth(): RequestHandler {
  return (req, _res, next) => {
    const id = (req.header('x-user-id') ?? 'demo.user').trim().slice(0, 128) || 'demo.user';
    const rolesHeader = req.header('x-user-roles');
    const roles = rolesHeader
      ? rolesHeader.split(',').map((r) => r.trim().toLowerCase()).filter(isRole)
      : (['viewer', 'editor'] as Role[]);
    req.user = { id, roles };
    next();
  };
}

export function requireRole(role: Role): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) return next(new HttpError(401, 'UNAUTHENTICATED', 'Authentication required'));
    if (!req.user.roles.includes(role)) {
      return next(new HttpError(403, 'FORBIDDEN', `This action requires the '${role}' role`));
    }
    next();
  };
}
