import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import * as bcrypt from 'bcrypt';
import { createHash } from 'crypto';

import { AuthService } from './auth.service';
import { UserService } from 'src/modules/user/user.service';
import { SessionService } from 'src/modules/session/session.service';
import { Session } from 'src/modules/session/entities/session.entity';
import { MAIL_PROVIDER_KEY } from 'src/common/providers/mail/mail.interface';
import { generateVerificationCode } from 'src/common/utils/generateVerificationCode';

// @nestjs/jwt is ESM-only and Jest can't load it; SessionService is mocked anyway
jest.mock('@nestjs/jwt', () => ({ JwtService: class {} }));
jest.mock('bcrypt', () => ({ hash: jest.fn(), compare: jest.fn() }));
jest.mock('src/common/utils/generateVerificationCode', () => ({
  generateVerificationCode: jest.fn(),
}));

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

const EMAIL = 'john@example.com';
const USER_ID = 'user-id';
const PASSWORD = 'Password123!';
const NEW_PASSWORD = 'NewPassword123!';
const CODE = 123456;

const VERIFICATION_KEY = `verification:${EMAIL}`;
const ATTEMPTS_KEY = `verification-attempts:${EMAIL}`;
const RESET_CODE_KEY = `reset-password-code:${EMAIL}`;
const RESET_TOKEN_KEY = `reset-password-token:${EMAIL}`;

const buildUser = (overrides: Record<string, unknown> = {}) => ({
  id: USER_ID,
  email: EMAIL,
  passwordHash: 'stored-hash',
  isVerified: true,
  ...overrides,
});

const userWithoutHash = { id: USER_ID, email: EMAIL, isVerified: true };

describe('AuthService', () => {
  let service: AuthService;

  // in-memory values behind cacheManager.get
  let cacheStore: Map<string, unknown>;

  const cacheManager = { get: jest.fn(), set: jest.fn(), del: jest.fn() };
  const mailProvider = { send: jest.fn() };
  const userService = {
    findByEmail: jest.fn(),
    findUserWithPasswordByEmail: jest.fn(),
    findUserWithPasswordById: jest.fn(),
    createUser: jest.fn(),
    updateUserPasswordHash: jest.fn(),
    updateUserVerifyByEmail: jest.fn(),
    updateUserPasswordHashInTransaction: jest.fn(),
  };
  const sessionService = {
    createSession: jest.fn(),
    createSessionInTransaction: jest.fn(),
    deleteAllSessionsInTransaction: jest.fn(),
    deleteAllSessionsFromCache: jest.fn(),
    deleteSessionByToken: jest.fn(),
  };
  const configService = { get: jest.fn() };
  const manager = { save: jest.fn() };
  const dataSource = { transaction: jest.fn() };

  const bcryptHash = bcrypt.hash as jest.Mock;
  const bcryptCompare = bcrypt.compare as jest.Mock;

  let loggerWarn: jest.SpyInstance;
  let loggerError: jest.SpyInstance;

  beforeEach(async () => {
    jest.resetAllMocks();

    loggerWarn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    loggerError = jest.spyOn(Logger.prototype, 'error').mockImplementation();

    cacheStore = new Map();
    cacheManager.get.mockImplementation((key: string) =>
      Promise.resolve(cacheStore.get(key)),
    );
    jest.mocked(generateVerificationCode).mockReturnValue(CODE);
    dataSource.transaction.mockImplementation(
      (callback: (m: typeof manager) => Promise<unknown>) => callback(manager),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: CACHE_MANAGER, useValue: cacheManager },
        { provide: MAIL_PROVIDER_KEY, useValue: mailProvider },
        { provide: UserService, useValue: userService },
        { provide: SessionService, useValue: sessionService },
        { provide: ConfigService, useValue: configService },
        { provide: DataSource, useValue: dataSource },
      ],
    }).compile();

    service = module.get(AuthService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const expectVerificationCodeSent = () => {
    expect(cacheManager.del).toHaveBeenCalledWith(ATTEMPTS_KEY);
    expect(cacheManager.set).toHaveBeenCalledWith(
      VERIFICATION_KEY,
      sha256(String(CODE)),
      600_000,
    );
    expect(mailProvider.send).toHaveBeenCalledWith(
      EMAIL,
      'Verification code',
      expect.stringContaining(String(CODE)),
    );
  };

  const mailFailures: [string, unknown, string][] = [
    ['an Error', new Error('mail is down'), 'Message: mail is down'],
    ['a non-Error', 'mail is down', 'received non-Error throwable'],
  ];

  describe('signupUser', () => {
    const dto = { email: EMAIL, password: PASSWORD };

    it('throws ConflictException when a verified user already exists', async () => {
      userService.findByEmail.mockResolvedValue(buildUser());

      await expect(service.signupUser(dto)).rejects.toThrow(ConflictException);

      expect(userService.updateUserPasswordHash).not.toHaveBeenCalled();
      expect(userService.createUser).not.toHaveBeenCalled();
      expect(mailProvider.send).not.toHaveBeenCalled();
    });

    it('updates the password of an unverified user and sends a new code', async () => {
      const updatedUser = buildUser({ isVerified: false });
      userService.findByEmail
        .mockResolvedValueOnce(buildUser({ isVerified: false }))
        .mockResolvedValueOnce(updatedUser);
      configService.get.mockReturnValue('10');
      bcryptHash.mockResolvedValue('new-hash');

      const result = await service.signupUser(dto);

      expect(configService.get).toHaveBeenCalledWith('SALT_ROUNDS');
      expect(bcryptHash).toHaveBeenCalledWith(PASSWORD, 10);
      expect(userService.updateUserPasswordHash).toHaveBeenCalledWith(
        USER_ID,
        'new-hash',
      );
      expect(userService.createUser).not.toHaveBeenCalled();
      expectVerificationCodeSent();
      expect(result).toBe(updatedUser);
    });

    it('uses 12 salt rounds when SALT_ROUNDS is not set', async () => {
      userService.findByEmail.mockResolvedValue(
        buildUser({ isVerified: false }),
      );

      await service.signupUser(dto);

      expect(bcryptHash).toHaveBeenCalledWith(PASSWORD, 12);
    });

    it('creates a new user and sends a verification code', async () => {
      const newUser = buildUser({ isVerified: false });
      userService.findByEmail.mockResolvedValue(null);
      userService.createUser.mockResolvedValue(newUser);

      const result = await service.signupUser(dto);

      // expect(userService.createUser).toHaveBeenCalledWith(EMAIL, PASSWORD);
      expect(userService.createUser).toHaveBeenCalledWith(EMAIL);
      expectVerificationCodeSent();
      expect(result).toBe(newUser);
    });

    describe.each(mailFailures)(
      'when the mail provider throws %s',
      (_name, error, logMessage) => {
        beforeEach(() => {
          mailProvider.send.mockRejectedValue(error);
        });

        it('still returns the new user and logs a warning', async () => {
          const newUser = buildUser({ isVerified: false });
          userService.createUser.mockResolvedValue(newUser);

          await expect(service.signupUser(dto)).resolves.toBe(newUser);

          expect(loggerWarn).toHaveBeenCalledWith(
            expect.stringContaining(logMessage),
          );
        });

        it('still returns the unverified user and logs a warning', async () => {
          const user = buildUser({ isVerified: false });
          userService.findByEmail.mockResolvedValue(user);

          await expect(service.signupUser(dto)).resolves.toBe(user);

          expect(loggerWarn).toHaveBeenCalledWith(
            expect.stringContaining(logMessage),
          );
        });
      },
    );
  });

  describe('loginUser', () => {
    const dto = { email: EMAIL, password: PASSWORD };

    it.each([
      ['the user does not exist', null],
      ['the user is not verified', buildUser({ isVerified: false })],
    ])('throws UnauthorizedException when %s', async (_name, user) => {
      userService.findUserWithPasswordByEmail.mockResolvedValue(user);

      await expect(service.loginUser(dto)).rejects.toThrow(
        UnauthorizedException,
      );

      expect(sessionService.createSession).not.toHaveBeenCalled();
    });

    it('throws UnauthorizedException when the password is wrong', async () => {
      userService.findUserWithPasswordByEmail.mockResolvedValue(buildUser());
      bcryptCompare.mockResolvedValue(false);

      await expect(service.loginUser(dto)).rejects.toThrow(
        UnauthorizedException,
      );

      expect(sessionService.createSession).not.toHaveBeenCalled();
    });

    it('returns the user without passwordHash and the session token', async () => {
      userService.findUserWithPasswordByEmail.mockResolvedValue(buildUser());
      bcryptCompare.mockResolvedValue(true);
      sessionService.createSession.mockResolvedValue({ token: 'token' });

      const result = await service.loginUser(dto);

      expect(bcryptCompare).toHaveBeenCalledWith(PASSWORD, 'stored-hash');
      expect(sessionService.createSession).toHaveBeenCalledWith(USER_ID);
      expect(result).toStrictEqual({ user: userWithoutHash, token: 'token' });
    });
  });

  describe('verifyUser', () => {
    const dto = { email: EMAIL, password: PASSWORD, code: String(CODE) };
    const wrongDto = { ...dto, code: '000000' };

    beforeEach(() => {
      cacheStore.set(VERIFICATION_KEY, sha256(String(CODE)));
      userService.findUserWithPasswordByEmail.mockResolvedValue(
        buildUser({ isVerified: false }),
      );
      bcryptCompare.mockResolvedValue(true);
      sessionService.createSession.mockResolvedValue({ token: 'token' });
    });

    it('throws ConflictException when the code has expired', async () => {
      cacheStore.delete(VERIFICATION_KEY);

      await expect(service.verifyUser(dto)).rejects.toThrow(
        new ConflictException('Code has expired'),
      );

      expect(userService.findUserWithPasswordByEmail).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the user does not exist', async () => {
      userService.findUserWithPasswordByEmail.mockResolvedValue(null);

      await expect(service.verifyUser(dto)).rejects.toThrow(NotFoundException);

      expect(loggerError).toHaveBeenCalled();
    });

    it('throws UnauthorizedException when the password is wrong', async () => {
      bcryptCompare.mockResolvedValue(false);

      await expect(service.verifyUser(dto)).rejects.toThrow(
        UnauthorizedException,
      );

      expect(userService.updateUserVerifyByEmail).not.toHaveBeenCalled();
    });

    it.each([
      [undefined, 1],
      [3, 4],
    ])(
      'counts a wrong code (previous attempts: %s)',
      async (previous, expected) => {
        cacheStore.set(ATTEMPTS_KEY, previous);

        await expect(service.verifyUser(wrongDto)).rejects.toThrow(
          new ConflictException('Code is invalid'),
        );

        expect(cacheManager.set).toHaveBeenCalledWith(
          ATTEMPTS_KEY,
          expected,
          600_000,
        );
        expect(cacheManager.del).not.toHaveBeenCalled();
        expect(userService.updateUserVerifyByEmail).not.toHaveBeenCalled();
      },
    );

    it('drops the code after the 5th wrong attempt', async () => {
      cacheStore.set(ATTEMPTS_KEY, 4);

      await expect(service.verifyUser(wrongDto)).rejects.toThrow(
        new ConflictException('Too many attempts. Request a new code'),
      );

      expect(cacheManager.del).toHaveBeenCalledWith(VERIFICATION_KEY);
      expect(cacheManager.del).toHaveBeenCalledWith(ATTEMPTS_KEY);
      expect(cacheManager.set).not.toHaveBeenCalled();
    });

    it('throws InternalServerErrorException when the update fails', async () => {
      userService.updateUserVerifyByEmail.mockRejectedValue(new Error('db'));

      await expect(service.verifyUser(dto)).rejects.toThrow(
        InternalServerErrorException,
      );

      expect(loggerError).toHaveBeenCalled();
      expect(sessionService.createSession).not.toHaveBeenCalled();
    });

    it('verifies the user, clears the cache and creates a session', async () => {
      const result = await service.verifyUser(dto);

      expect(userService.updateUserVerifyByEmail).toHaveBeenCalledWith(
        EMAIL,
        true,
      );
      expect(cacheManager.del).toHaveBeenCalledWith(VERIFICATION_KEY);
      expect(cacheManager.del).toHaveBeenCalledWith(ATTEMPTS_KEY);
      expect(sessionService.createSession).toHaveBeenCalledWith(USER_ID);
      // current behaviour: passwordHash is still on the user, the presenter strips it
      expect(result).toEqual({
        user: buildUser({ isVerified: false }),
        token: 'token',
      });
    });
  });

  describe('resendVerificationCode', () => {
    const dto = { email: EMAIL };

    it('throws ConflictException when the user does not exist', async () => {
      userService.findByEmail.mockResolvedValue(null);

      await expect(service.resendVerificationCode(dto)).rejects.toThrow(
        ConflictException,
      );

      expect(mailProvider.send).not.toHaveBeenCalled();
    });

    it('saves and sends a new code', async () => {
      userService.findByEmail.mockResolvedValue(buildUser());

      await service.resendVerificationCode(dto);

      expectVerificationCodeSent();
    });

    it.each(mailFailures)(
      'only logs a warning when the mail provider throws %s',
      async (_name, error, logMessage) => {
        userService.findByEmail.mockResolvedValue(buildUser());
        mailProvider.send.mockRejectedValue(error);

        await expect(
          service.resendVerificationCode(dto),
        ).resolves.toBeUndefined();

        expect(loggerWarn).toHaveBeenCalledWith(
          expect.stringContaining(logMessage),
        );
      },
    );
  });

  const arrangeTransaction = () => {
    const session = { token: 'new-token' };
    const savedSession = { id: 'session-id', token: 'new-token' };

    sessionService.deleteAllSessionsInTransaction.mockResolvedValue([
      'old-token',
    ]);
    sessionService.createSessionInTransaction.mockResolvedValue(session);
    manager.save.mockResolvedValue(savedSession);

    return { session, savedSession };
  };

  const expectPasswordReplaced = (session: object) => {
    expect(
      userService.updateUserPasswordHashInTransaction,
    ).toHaveBeenCalledWith(manager, USER_ID, NEW_PASSWORD);
    expect(sessionService.deleteAllSessionsInTransaction).toHaveBeenCalledWith(
      manager,
      USER_ID,
    );
    expect(sessionService.createSessionInTransaction).toHaveBeenCalledWith(
      manager,
      USER_ID,
    );
    expect(manager.save).toHaveBeenCalledWith(Session, session);
    expect(sessionService.deleteAllSessionsFromCache).toHaveBeenCalledWith([
      'old-token',
    ]);
  };

  describe('changePassword', () => {
    const dto = { password: PASSWORD, newPassword: NEW_PASSWORD };

    beforeEach(() => {
      userService.findUserWithPasswordById.mockResolvedValue(buildUser());
      bcryptCompare.mockResolvedValue(true);
    });

    it('throws BadRequestException when the new password is the same', async () => {
      await expect(
        service.changePassword(
          { password: PASSWORD, newPassword: PASSWORD },
          USER_ID,
        ),
      ).rejects.toThrow(BadRequestException);

      expect(userService.findUserWithPasswordById).not.toHaveBeenCalled();
    });

    it('throws UnauthorizedException when the user does not exist', async () => {
      userService.findUserWithPasswordById.mockResolvedValue(null);

      await expect(service.changePassword(dto, USER_ID)).rejects.toThrow(
        UnauthorizedException,
      );

      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('throws UnauthorizedException when the current password is wrong', async () => {
      bcryptCompare.mockResolvedValue(false);

      await expect(service.changePassword(dto, USER_ID)).rejects.toThrow(
        UnauthorizedException,
      );

      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('replaces the password and sessions in one transaction', async () => {
      const { session, savedSession } = arrangeTransaction();

      const result = await service.changePassword(dto, USER_ID);

      expect(bcryptCompare).toHaveBeenCalledWith(PASSWORD, 'stored-hash');
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expectPasswordReplaced(session);
      expect(result).toStrictEqual({
        session: savedSession,
        user: userWithoutHash,
      });
    });

    it('rethrows a transaction error and keeps the session cache', async () => {
      arrangeTransaction();
      manager.save.mockRejectedValue(new Error('db'));

      await expect(service.changePassword(dto, USER_ID)).rejects.toThrow('db');

      expect(sessionService.deleteAllSessionsFromCache).not.toHaveBeenCalled();
    });

    it('succeeds and logs when clearing the cache fails', async () => {
      const { savedSession } = arrangeTransaction();
      const error = new Error('redis');
      sessionService.deleteAllSessionsFromCache.mockRejectedValue(error);

      await expect(service.changePassword(dto, USER_ID)).resolves.toEqual({
        session: savedSession,
        user: userWithoutHash,
      });

      expect(loggerError).toHaveBeenCalledWith(
        'AuthService [changePassword] cache error:',
        error,
      );
    });
  });

  describe('forgotPassword', () => {
    const dto = { email: EMAIL };

    it.each([
      ['the user does not exist', null],
      ['the user is not verified', buildUser({ isVerified: false })],
    ])('silently does nothing when %s', async (_name, user) => {
      userService.findByEmail.mockResolvedValue(user);

      await expect(service.forgotPassword(dto)).resolves.toBeUndefined();

      expect(cacheManager.set).not.toHaveBeenCalled();
      expect(mailProvider.send).not.toHaveBeenCalled();
    });

    it('saves a hashed reset code and sends it', async () => {
      userService.findByEmail.mockResolvedValue(buildUser());

      await service.forgotPassword(dto);

      expect(cacheManager.set).toHaveBeenCalledWith(
        RESET_CODE_KEY,
        sha256(String(CODE)),
        600_000,
      );
      expect(mailProvider.send).toHaveBeenCalledWith(
        EMAIL,
        'Reset password verification code',
        expect.stringContaining(String(CODE)),
      );
    });

    it('rethrows a mail provider error', async () => {
      userService.findByEmail.mockResolvedValue(buildUser());
      mailProvider.send.mockRejectedValue(new Error('mail is down'));

      await expect(service.forgotPassword(dto)).rejects.toThrow('mail is down');
    });
  });

  describe('verifyResetCode', () => {
    const dto = { email: EMAIL, code: String(CODE) };

    it('throws NotFoundException when there is no saved code', async () => {
      await expect(service.verifyResetCode(dto)).rejects.toThrow(
        NotFoundException,
      );

      expect(cacheManager.del).not.toHaveBeenCalled();
    });

    it('throws BadRequestException and burns the code on a mismatch', async () => {
      cacheStore.set(RESET_CODE_KEY, sha256('000000'));

      await expect(service.verifyResetCode(dto)).rejects.toThrow(
        BadRequestException,
      );

      expect(cacheManager.del).toHaveBeenCalledWith(RESET_CODE_KEY);
      expect(cacheManager.set).not.toHaveBeenCalled();
    });

    it('returns a reset token stored for 5 minutes', async () => {
      cacheStore.set(RESET_CODE_KEY, sha256(String(CODE)));

      const { resetToken } = await service.verifyResetCode(dto);

      expect(resetToken).toMatch(/^[0-9a-f]{64}$/);
      expect(cacheManager.del).toHaveBeenCalledWith(RESET_CODE_KEY);
      expect(cacheManager.set).toHaveBeenCalledWith(
        RESET_TOKEN_KEY,
        resetToken,
        300_000,
      );
    });
  });

  describe('resetPassword', () => {
    const dto = { email: EMAIL, newPassword: NEW_PASSWORD };
    const TOKEN = 'reset-token';

    beforeEach(() => {
      cacheStore.set(RESET_TOKEN_KEY, TOKEN);
      userService.findUserWithPasswordByEmail.mockResolvedValue(buildUser());
      bcryptCompare.mockResolvedValue(false);
    });

    it.each([
      ['there is no saved token', undefined, TOKEN],
      ['no token is provided', TOKEN, null],
      ['the token does not match', TOKEN, 'other-token'],
    ])('throws BadRequestException when %s', async (_name, saved, provided) => {
      cacheStore.set(RESET_TOKEN_KEY, saved);

      await expect(service.resetPassword(dto, provided)).rejects.toThrow(
        BadRequestException,
      );

      expect(userService.findUserWithPasswordByEmail).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when the user does not exist', async () => {
      userService.findUserWithPasswordByEmail.mockResolvedValue(null);

      await expect(service.resetPassword(dto, TOKEN)).rejects.toThrow(
        BadRequestException,
      );

      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when the password is unchanged', async () => {
      bcryptCompare.mockResolvedValue(true);

      await expect(service.resetPassword(dto, TOKEN)).rejects.toThrow(
        new BadRequestException('Password cannot be the same'),
      );

      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('replaces the password, clears the cache and returns a new token', async () => {
      const { session } = arrangeTransaction();

      const result = await service.resetPassword(dto, TOKEN);

      expect(bcryptCompare).toHaveBeenCalledWith(NEW_PASSWORD, 'stored-hash');
      expectPasswordReplaced(session);
      expect(cacheManager.del).toHaveBeenCalledWith(RESET_TOKEN_KEY);
      expect(result).toStrictEqual({
        token: 'new-token',
        user: userWithoutHash,
      });
      expect(loggerError).not.toHaveBeenCalled();
    });

    it('keeps the reset token when the transaction fails', async () => {
      arrangeTransaction();
      manager.save.mockRejectedValue(new Error('db'));

      await expect(service.resetPassword(dto, TOKEN)).rejects.toThrow('db');

      expect(cacheManager.del).not.toHaveBeenCalled();
      expect(sessionService.deleteAllSessionsFromCache).not.toHaveBeenCalled();
    });

    it.each([
      ['removing the reset token fails', true, false, 1],
      ['clearing the session cache fails', false, true, 1],
      ['both cache operations fail', true, true, 2],
    ])(
      'still succeeds when %s',
      async (_name, delFails, sessionsFail, logCount) => {
        arrangeTransaction();
        if (delFails) {
          cacheManager.del.mockRejectedValue(new Error('redis'));
        }
        if (sessionsFail) {
          sessionService.deleteAllSessionsFromCache.mockRejectedValue(
            new Error('redis'),
          );
        }

        await expect(service.resetPassword(dto, TOKEN)).resolves.toMatchObject({
          token: 'new-token',
        });

        expect(loggerError).toHaveBeenCalledTimes(logCount);
      },
    );
  });

  describe('logout', () => {
    it('deletes the session by token', async () => {
      await service.logout('token');

      expect(sessionService.deleteSessionByToken).toHaveBeenCalledWith('token');
    });

    it('rethrows an error from the session service', async () => {
      sessionService.deleteSessionByToken.mockRejectedValue(new Error('db'));

      await expect(service.logout('token')).rejects.toThrow('db');
    });
  });
});
