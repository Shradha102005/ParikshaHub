import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { ForbiddenError, UnauthorizedError } from './errors.js';

export interface CandidatePrincipal {
  userId: string;
  role: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: CandidatePrincipal;
      isAdmin?: boolean;
    }
  }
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

export function requireAdminSecret(expectedSecret: string) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const adminHeader = req.header('x-admin-secret');
    if (adminHeader !== undefined) {
      if (!verifyAdminSecret(adminHeader, expectedSecret)) {
        next(new UnauthorizedError('Valid x-admin-secret header is required'));
        return;
      }
      req.isAdmin = true;
      next();
      return;
    }

    const auth = req.header('authorization');
    if (auth && (auth.startsWith('Bearer ') || /^Hub\s+/i.test(auth.trim()))) {
      next(new ForbiddenError('Candidate or scanning hub credentials cannot perform admin operations'));
      return;
    }

    next(new UnauthorizedError('Valid x-admin-secret header is required'));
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
        throw new UnauthorizedError('Missing Authorization Bearer token or x-admin-secret');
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
