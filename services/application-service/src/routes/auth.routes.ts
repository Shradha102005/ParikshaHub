import { Router, type NextFunction, type Request, type Response } from 'express';
import { Role, type PrismaClient } from '../../generated/prisma/index.js';
import { hashPassword, verifyPassword } from '../auth/password.js';
import { signAccessToken } from '../auth/jwt.js';
import { createAuthMiddleware, requireRole } from '../auth/middleware.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  isPrismaUniqueViolation,
} from '../errors.js';
import { loginSchema, registerSchema, validateBody } from '../validation.js';

export interface AuthRouterDeps {
  prisma: PrismaClient;
  jwtSecret: string;
  jwtExpiresIn: string;
}

export function createAuthRouter(deps: AuthRouterDeps): Router {
  const router = Router();
  const authenticate = createAuthMiddleware(deps.jwtSecret, deps.prisma);

  router.post('/register', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = validateBody(registerSchema, req.body);

      const existingByEmail = await deps.prisma.user.findUnique({
        where: { email: input.email },
        select: { id: true },
      });
      if (existingByEmail) {
        throw new ConflictError('An account with this email already exists');
      }

      if (input.mobile) {
        const existingByMobile = await deps.prisma.user.findUnique({
          where: { mobile: input.mobile },
          select: { id: true },
        });
        if (existingByMobile) {
          throw new ConflictError('An account with this mobile number already exists');
        }
      }

      const passwordHash = await hashPassword(input.password);

      const created = await deps.prisma
        .$transaction(async (tx) => {
          const user = await tx.user.create({
            data: {
              email: input.email,
              mobile: input.mobile ?? null,
              passwordHash,
              role: Role.CANDIDATE,
              isActive: true,
            },
            select: {
              id: true,
              email: true,
              mobile: true,
              role: true,
              isActive: true,
              createdAt: true,
              updatedAt: true,
            },
          });

          const profile = await tx.candidateProfile.create({
            data: {
              userId: user.id,
              fullName: input.fullName ?? null,
            },
          });

          return { user, profile };
        })
        .catch((err) => {
          if (isPrismaUniqueViolation(err)) {
            throw new ConflictError('Email or mobile number is already registered');
          }
          throw err;
        });

      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  router.post('/login', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = validateBody(loginSchema, req.body);

      const user = await deps.prisma.user.findUnique({
        where: { email: input.email },
      });

      if (!user) {
        throw new UnauthorizedError('Invalid email or password');
      }

      const validPassword = await verifyPassword(user.passwordHash, input.password);
      if (!validPassword) {
        throw new UnauthorizedError('Invalid email or password');
      }

      if (!user.isActive) {
        throw new ForbiddenError('Account is inactive');
      }

      const accessToken = signAccessToken(
        { sub: user.id, role: user.role },
        deps.jwtSecret,
        deps.jwtExpiresIn,
      );

      res.status(200).json({
        accessToken,
        tokenType: 'Bearer',
        expiresIn: deps.jwtExpiresIn,
        user: {
          id: user.id,
          email: user.email,
          mobile: user.mobile,
          role: user.role,
          isActive: user.isActive,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get(
    '/me',
    authenticate,
    requireRole(Role.CANDIDATE),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const user = await deps.prisma.user.findUnique({
          where: { id: req.auth!.userId },
          select: {
            id: true,
            email: true,
            mobile: true,
            role: true,
            isActive: true,
            createdAt: true,
            updatedAt: true,
            profile: {
              include: {
                state: { select: { id: true, country: true, name: true, code: true } },
                district: { select: { id: true, stateId: true, name: true, code: true } },
              },
            },
          },
        });

        if (!user) {
          throw new NotFoundError('Account not found');
        }

        res.status(200).json({
          user: {
            id: user.id,
            email: user.email,
            mobile: user.mobile,
            role: user.role,
            isActive: user.isActive,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
          },
          profile: user.profile,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
