import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../../services/application-service/src/auth/password.js';
import { signAccessToken, verifyAccessToken } from '../../services/application-service/src/auth/jwt.js';
import { BadRequestError, UnauthorizedError } from '../../services/application-service/src/errors.js';
import {
  parseValidDateOfBirth,
  updateProfileSchema,
  validateBody,
  validateDistrictPreferences,
} from '../../services/application-service/src/validation.js';
import { Role } from '../../services/application-service/generated/prisma/index.js';

describe('Phase 2 authentication & validation unit tests', () => {
  it('hashes passwords with Argon2id and verifies correctly', async () => {
    const hash = await hashPassword('StrongPass#2026');
    expect(hash).toMatch(/^\$argon2id\$/);
    expect(hash).not.toContain('StrongPass#2026');
    await expect(verifyPassword(hash, 'StrongPass#2026')).resolves.toBe(true);
    await expect(verifyPassword(hash, 'WrongPassword')).resolves.toBe(false);
  });

  it('signs and verifies JWT tokens and rejects tampered or invalid tokens', () => {
    const secret = 'unit-test-secret-key-at-least-32-chars';
    const token = signAccessToken({ sub: 'user-uuid-1', role: Role.CANDIDATE }, secret, '1h');
    const claims = verifyAccessToken(token, secret);

    expect(claims.sub).toBe('user-uuid-1');
    expect(claims.role).toBe(Role.CANDIDATE);

    expect(() => verifyAccessToken('not-a-jwt', secret)).toThrow(UnauthorizedError);
    expect(() => verifyAccessToken(token, 'wrong-secret-key')).toThrow(UnauthorizedError);
  });

  it('rejects forbidden account fields on profile updates', () => {
    expect(() =>
      validateBody(updateProfileSchema, {
        fullName: 'Aarav Sharma',
        dateOfBirth: '2000-05-15',
        role: 'ADMIN',
      }),
    ).toThrow(BadRequestError);

    expect(() => parseValidDateOfBirth('2026-02-31')).toThrow(BadRequestError);
    expect(() => parseValidDateOfBirth('2025-01-01')).toThrow(BadRequestError);
  });

  it('rejects duplicate districts, duplicate ranks, and incomplete ranks on submission', () => {
    expect(() =>
      validateDistrictPreferences(
        [
          { district: 'Jaipur', preferenceRank: 1 },
          { district: 'jaipur', preferenceRank: 2 },
        ],
        { requireAllThree: false },
      ),
    ).toThrow(BadRequestError);

    expect(() =>
      validateDistrictPreferences(
        [
          { district: 'Jaipur', preferenceRank: 1 },
          { district: 'Udaipur', preferenceRank: 1 },
        ],
        { requireAllThree: false },
      ),
    ).toThrow(BadRequestError);

    expect(() =>
      validateDistrictPreferences(
        [
          { district: 'Jaipur', preferenceRank: 1 },
          { district: 'Udaipur', preferenceRank: 2 },
        ],
        { requireAllThree: true },
      ),
    ).toThrow(BadRequestError);

    const valid = validateDistrictPreferences(
      [
        { district: 'Kota', preferenceRank: 3 },
        { district: 'Jaipur', preferenceRank: 1 },
        { district: 'Udaipur', preferenceRank: 2 },
      ],
      { requireAllThree: true },
    );
    expect(valid.map((p) => p.preferenceRank)).toEqual([1, 2, 3]);
  });
});
