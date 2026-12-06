import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import type { PrismaClient } from '../generated/prisma/index.js';
import { ForbiddenError, UnauthorizedError } from './errors.js';

export interface CandidatePrincipal {
  userId: string;
  role: string;
}

export interface HubPrincipal {
  hubId: string;
  hubCode: string;
  hubName: string;
  apiKeyPrefix: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: CandidatePrincipal;
      isAdmin?: boolean;
      hub?: HubPrincipal;
    }
  }
}

export function generateHubApiKey(pepper: string): {
  apiKey: string;
  apiKeyPrefix: string;
  apiKeyHash: string;
} {
  const prefixHex = randomBytes(4).toString('hex');
  const secretHex = randomBytes(24).toString('hex');
  const apiKeyPrefix = `phub_${prefixHex}`;
  const apiKey = `${apiKeyPrefix}_${secretHex}`;
  const salt = randomBytes(16).toString('hex');
  const digest = createHmac('sha256', pepper).update(`${salt}:${apiKey}`).digest('hex');
  return {
    apiKey,
    apiKeyPrefix,
    apiKeyHash: `${salt}:${digest}`,
  };
}

export function verifyHubApiKeySecret(
  rawKey: string,
  storedHash: string,
  pepper: string,
): boolean {
  const sepIdx = storedHash.indexOf(':');
  if (sepIdx <= 0) {
    return false;
  }
  const salt = storedHash.slice(0, sepIdx);
  const expectedHex = storedHash.slice(sepIdx + 1);
  if (!salt || !expectedHex) {
    return false;
  }
  const actualHex = createHmac('sha256', pepper).update(`${salt}:${rawKey}`).digest('hex');
  const actualBuf = Buffer.from(actualHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length === 0 || actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function parseHubApiKeyPrefix(rawKey: string): string | null {
  const match = /^(phub_[0-9a-f]{8})_[0-9a-f]{48}$/i.exec(rawKey.trim());
  return match ? match[1].toLowerCase() : null;
}

function extractHubAuthorizationKey(req: Request): { present: boolean; rawKey: string | null } {
  const authHeader = req.header('authorization');
  if (authHeader !== undefined) {
    const match = /^Hub\s+(.+)$/i.exec(authHeader.trim());
    if (!match) {
      return { present: true, rawKey: null };
    }
    return { present: true, rawKey: match[1].trim() };
  }
  const xHubKey = req.header('x-hub-key');
  if (xHubKey !== undefined) {
    return { present: true, rawKey: xHubKey.trim() || null };
  }
  return { present: false, rawKey: null };
}

async function resolveAuthenticatedHub(
  req: Request,
  prisma: PrismaClient,
  pepper: string,
): Promise<HubPrincipal> {
  const extracted = extractHubAuthorizationKey(req);
  if (!extracted.present) {
    throw new UnauthorizedError('Missing Authorization: Hub <key> header');
  }
  if (!extracted.rawKey) {
    throw new UnauthorizedError('Invalid scanning hub authorization header format');
  }
  const prefix = parseHubApiKeyPrefix(extracted.rawKey);
  if (!prefix) {
    throw new UnauthorizedError('Invalid scanning hub API key');
  }

  const hub = await prisma.scanningHub.findUnique({
    where: { apiKeyPrefix: prefix },
    select: {
      id: true,
      hubCode: true,
      hubName: true,
      isActive: true,
      revokedAt: true,
      apiKeyPrefix: true,
      apiKeyHash: true,
    },
  });

  if (!hub || !hub.apiKeyHash || !verifyHubApiKeySecret(extracted.rawKey, hub.apiKeyHash, pepper)) {
    throw new UnauthorizedError('Invalid scanning hub API key');
  }

  if (!hub.isActive || hub.revokedAt !== null) {
    throw new ForbiddenError('Scanning hub credentials are revoked or inactive');
  }

  return {
    hubId: hub.id,
    hubCode: hub.hubCode,
    hubName: hub.hubName,
    apiKeyPrefix: hub.apiKeyPrefix ?? prefix,
  };
}

export function verifyAdminSecret(
  headerValue: string | undefined,
  expectedSecret: string,
): boolean {
  if (!headerValue || !expectedSecret) {
    return false;
  }
  const actualBuf = Buffer.from(headerValue, 'utf8');
  const expectedBuf = Buffer.from(expectedSecret, 'utf8');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

export interface AdminGuardOptions {
  jwtSecret?: string;
  prisma?: PrismaClient;
  hubKeyPepper?: string;
}

export function requireAdminSecret(expectedSecret: string, options: AdminGuardOptions = {}) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const adminHeader = req.header('x-admin-secret');
      if (adminHeader !== undefined) {
        if (!verifyAdminSecret(adminHeader, expectedSecret)) {
          throw new UnauthorizedError('Valid x-admin-secret header is required');
        }
        req.isAdmin = true;
        next();
        return;
      }

      // Role separation: if a valid Hub key or Candidate JWT attempts an admin/operator endpoint, return 403
      const authHeader = req.header('authorization');
      if (authHeader && /^Hub\s+/i.test(authHeader.trim())) {
        if (options.prisma && options.hubKeyPepper) {
          await resolveAuthenticatedHub(req, options.prisma, options.hubKeyPepper);
          throw new ForbiddenError(
            'Scanning hub credentials are not permitted to perform operator or admin operations',
          );
        }
        throw new ForbiddenError(
          'Scanning hub credentials are not permitted to perform operator or admin operations',
        );
      }

      if (authHeader && authHeader.startsWith('Bearer ') && options.jwtSecret) {
        const token = authHeader.slice('Bearer '.length).trim();
        const principal = verifyCandidateJwt(token, options.jwtSecret);
        if (principal.role.toUpperCase() === 'ADMIN') {
          req.auth = principal;
          req.isAdmin = true;
          next();
          return;
        }
        throw new ForbiddenError('Candidate credentials cannot perform admin operations');
      }

      throw new UnauthorizedError('Valid x-admin-secret header is required');
    } catch (err) {
      next(err);
    }
  };
}

export function requireHubAuth(prisma: PrismaClient, pepper: string) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const hub = await resolveAuthenticatedHub(req, prisma, pepper);
      req.hub = hub;
      req.isAdmin = false;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireHubOrAdmin(
  prisma: PrismaClient,
  pepper: string,
  adminSecret: string,
) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const adminHeader = req.header('x-admin-secret');
      if (adminHeader !== undefined) {
        if (!verifyAdminSecret(adminHeader, adminSecret)) {
          throw new UnauthorizedError('Invalid x-admin-secret header');
        }
        req.isAdmin = true;
        next();
        return;
      }
      const hub = await resolveAuthenticatedHub(req, prisma, pepper);
      req.hub = hub;
      req.isAdmin = false;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function verifyCandidateJwt(token: string, jwtSecret: string): CandidatePrincipal {
  try {
    const decoded = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
    if (
      typeof decoded !== 'object' ||
      decoded === null ||
      typeof decoded.sub !== 'string' ||
      typeof (decoded as { role?: unknown }).role !== 'string'
    ) {
      throw new UnauthorizedError('Invalid token claims');
    }
    return {
      userId: decoded.sub,
      role: (decoded as { role: string }).role,
    };
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      throw err;
    }
    throw new UnauthorizedError('Invalid or expired authentication token');
  }
}

export function requireCandidateAuth(jwtSecret: string) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      const header = req.header('authorization');
      if (!header || !header.startsWith('Bearer ')) {
        throw new UnauthorizedError('Missing or malformed Authorization header');
      }
      const token = header.slice('Bearer '.length).trim();
      if (!token) {
        throw new UnauthorizedError('Missing bearer token');
      }
      req.auth = verifyCandidateJwt(token, jwtSecret);
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireCandidateOrAdmin(jwtSecret: string, adminSecret: string) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      const adminHeader = req.header('x-admin-secret');
      if (adminHeader) {
        if (!verifyAdminSecret(adminHeader, adminSecret)) {
          throw new UnauthorizedError('Invalid x-admin-secret header');
        }
        req.isAdmin = true;
        next();
        return;
      }

      const header = req.header('authorization');
      if (!header || !header.startsWith('Bearer ')) {
        throw new UnauthorizedError('Missing Authorization or x-admin-secret header');
      }
      const token = header.slice('Bearer '.length).trim();
      if (!token) {
        throw new UnauthorizedError('Missing bearer token');
      }
      req.auth = verifyCandidateJwt(token, jwtSecret);
      req.isAdmin = false;
      next();
    } catch (err) {
      next(err);
    }
  };
}
