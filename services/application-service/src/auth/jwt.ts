import jwt, { type SignOptions } from 'jsonwebtoken';
import { Role } from '../../generated/prisma/index.js';
import { UnauthorizedError } from '../errors.js';

export interface AccessTokenPayload {
  sub: string;
  role: Role;
}

export function signAccessToken(
  payload: AccessTokenPayload,
  secret: string,
  expiresIn: string,
): string {
  const options: SignOptions = {
    algorithm: 'HS256',
    expiresIn: expiresIn as SignOptions['expiresIn'],
  };
  return jwt.sign({ role: payload.role }, secret, {
    ...options,
    subject: payload.sub,
  });
}

export function verifyAccessToken(token: string, secret: string): AccessTokenPayload {
  try {
    const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
    if (
      typeof decoded !== 'object' ||
      decoded === null ||
      typeof decoded.sub !== 'string' ||
      typeof (decoded as { role?: unknown }).role !== 'string'
    ) {
      throw new UnauthorizedError('Invalid token claims');
    }

    const role = (decoded as { role: string }).role;
    if (role !== Role.CANDIDATE) {
      throw new UnauthorizedError('Invalid token role');
    }

    return {
      sub: decoded.sub,
      role,
    };
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      throw err;
    }
    throw new UnauthorizedError('Invalid or expired authentication token');
  }
}
