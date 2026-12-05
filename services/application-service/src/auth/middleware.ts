import type { NextFunction, Request, Response } from 'express';
import type { PrismaClient, Role } from '../../generated/prisma/index.js';
import { ForbiddenError, UnauthorizedError } from '../errors.js';
import { verifyAccessToken } from './jwt.js';

export interface AuthenticatedPrincipal {
  userId: string;
  role: Role;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthenticatedPrincipal;
    }
  }
}

export function createAuthMiddleware(jwtSecret: string, prisma: PrismaClient) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const header = req.header('authorization');
      if (!header || !header.startsWith('Bearer ')) {
        throw new UnauthorizedError('Missing or malformed Authorization header');
      }

      const token = header.slice('Bearer '.length).trim();
      if (!token) {
        throw new UnauthorizedError('Missing bearer token');
      }

      const claims = verifyAccessToken(token, jwtSecret);
      const user = await prisma.user.findUnique({
        where: { id: claims.sub },
        select: { id: true, role: true, isActive: true },
      });

      if (!user) {
        throw new UnauthorizedError('User account no longer exists');
      }
      if (!user.isActive) {
        throw new ForbiddenError('Account is inactive');
      }

      req.auth = {
        userId: user.id,
        role: user.role,
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireRole(...allowedRoles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.auth) {
      next(new UnauthorizedError());
      return;
    }
    if (!allowedRoles.includes(req.auth.role)) {
      next(new ForbiddenError('Insufficient role permissions'));
      return;
    }
    next();
  };
}
