import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { SignupUserDto } from './dto/signup/signup-user.dto';

import { UserService } from 'src/modules/user/user.service';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';

import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { generateVerificationCode } from 'src/common/utils/generateVerificationCode';
import { createHash } from 'crypto';
import {
  type IMailProvider,
  MAIL_PROVIDER_KEY,
} from 'src/common/providers/mail/mail.interface';

import { User } from 'src/modules/user/entities/user.entity';
import { VerifyUserDto } from './dto/verify-email/verify-user.dto';
import { ResendVerificationCodeDto } from './dto/resend-code/resend-verification-code.dto';
import { SessionService } from 'src/modules/session/session.service';
import { LoginUserDto } from './dto/login/login-user.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { Session } from '../session/entities/session.entity';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { VerifyResetCodeDto } from './dto/verify-reset-code.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';

const MAX_VERIFICATION_ATTEMPTS = 5;
const VERIFICATION_CODE_TTL = 600_000;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  const number = 1 ;

  constructor(
    @Inject(CACHE_MANAGER) private cacheManager: Cache,
    @Inject(MAIL_PROVIDER_KEY) private mailProvider: IMailProvider,
    private readonly userService: UserService,

    private readonly sessionService: SessionService,
    private readonly configService: ConfigService,

    private readonly dataSource: DataSource,
  ) {}

  private attemptsKey(email: string): string {
    return `verification-attempts:${email}`;
  }

  private async saveVerificationCode(
    email: string,
    ttl: number = VERIFICATION_CODE_TTL,
  ): Promise<number> {
    await this.cacheManager.del(this.attemptsKey(email));

    const verificationCode = generateVerificationCode();
    const hashedCode = createHash('sha256')
      .update(String(verificationCode))
      .digest('hex'); // ???

    await this.cacheManager.set(`verification:${email}`, hashedCode, ttl);

    return verificationCode;
  }

  private async saveResetPasswordCode(
    email: string,
    ttl: number = VERIFICATION_CODE_TTL,
  ): Promise<number> {
    
    const code = generateVerificationCode();
    const hashCode = createHash('sha256').update(String(code)).digest('hex'); // ???

    await this.cacheManager.set(`reset-password-code:${email}`, hashCode, ttl);

    return code;
  }

  private async sendVerificationCodeToEmail(email: string): Promise<void> {
    const verificationCode = await this.saveVerificationCode(email);

    const subject = 'Verification code';
    const html = `<div>
            <h1>Socail Media App. Glad to see you :)</h1>
            <p>Your verification code: <b>${verificationCode}</b></p>
          </div>`;

    await this.mailProvider.send(email, subject, html);
  }

  private async sendResetCodeToEmail(email: string): Promise<void> {
    const code = await this.saveResetPasswordCode(email);

    const subject = 'Reset password verification code';
    const html = `<div>
     <h1>Socail Media App. Glad to see you :)</h1>
     <p>You sent the request to reset password. It is your verification code: <b>${code}</b></p>
    </div>`;

    await this.mailProvider.send(email, subject, html);
  }

  async signupUser(signupUserDto: SignupUserDto): Promise<User | null> {
    const { email, password } = signupUserDto;

    const userExists = await this.userService.findByEmail(email);

    if (userExists) {
      if (userExists.isVerified) {
        throw new ConflictException('Invalid credentials');
      } else {
        const saltRounds = Number(
          this.configService.get<number>('SALT_ROUNDS') ?? 12,
        );
        const newPasswordHash = await bcrypt.hash(password, saltRounds);

        await this.userService.updateUserPasswordHash(
          userExists.id,
          newPasswordHash,
        );
        const updatedUser = await this.userService.findByEmail(email);

        try {
          await this.sendVerificationCodeToEmail(email);
        } catch (error: unknown) {
          if (error instanceof Error) {
            this.logger.warn(
              `[signupUser.service] Name: ${error.name} Message: ${error.message} Email: ${email}`,
            );
          } else {
            this.logger.warn(
              `[signupUser.service] received non-Error throwable Email: ${email}`,
            );
          }
        }

        return updatedUser;
      }
    }

    const newUser = await this.userService.createUser(email, password);

    try {
      await this.sendVerificationCodeToEmail(email);
    } catch (error: unknown) {
      if (error instanceof Error) {
        this.logger.warn(
          `[signupUser.service] Name: ${error.name} Message: ${error.message} Email: ${email}`,
        );
      } else {
        this.logger.warn(
          `[signupUser.service] received non-Error throwable Email: ${email}`,
        );
      }
    }

    return newUser;
  }

  async loginUser(loginUserDto: LoginUserDto) {
    const { email, password } = loginUserDto;

    const userExists =
      await this.userService.findUserWithPasswordByEmail(email);

    if (!userExists || !userExists.isVerified) {
      throw new UnauthorizedException('Invalid email or password');
    }
    const { passwordHash, ...user } = userExists;

    const passwordIsCorrect = await bcrypt.compare(password, passwordHash);

    if (!passwordIsCorrect) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const session = await this.sessionService.createSession(user.id);

    return { user: user, token: session.token };
  }

  async verifyUser(verifyUserDto: VerifyUserDto) {
    const { email, code, password } = verifyUserDto;

    const verificationCodeHash = await this.cacheManager.get(
      `verification:${email}`,
    );
    if (!verificationCodeHash) {
      throw new ConflictException('Code has expired');
    }

    const user = await this.userService.findUserWithPasswordByEmail(email);
    if (!user) {
      this.logger.error(
        `[authService.verifyUserEmail] User not found by email ${email}`,
      );
      throw new NotFoundException('User not found');
    }

    const passwordIsCorrect = await bcrypt.compare(password, user.passwordHash);
    if (!passwordIsCorrect) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const inputCodeHash = createHash('sha256').update(code).digest('hex');

    if (verificationCodeHash !== inputCodeHash) {
      const attempts =
        ((await this.cacheManager.get<number>(this.attemptsKey(email))) ?? 0) +
        1;

      if (attempts >= MAX_VERIFICATION_ATTEMPTS) {
        await this.cacheManager.del(`verification:${email}`);
        await this.cacheManager.del(this.attemptsKey(email));
        throw new ConflictException('Too many attempts. Request a new code');
      }

      await this.cacheManager.set(
        this.attemptsKey(email),
        attempts,
        VERIFICATION_CODE_TTL,
      );
      throw new ConflictException('Code is invalid');
    }

    try {
      await this.userService.updateUserVerifyByEmail(email, true);

      await this.cacheManager.del(`verification:${email}`);
      await this.cacheManager.del(this.attemptsKey(email));
    } catch (error) {
      this.logger.error(
        `[authService.verifyUser] Failed to update the user ${email}`,
        error,
      );
      throw new InternalServerErrorException('Failed to updated the user');
    }

    const session = await this.sessionService.createSession(user?.id);

    return { user, token: session.token };
  }

  async resendVerificationCode(resendCodeDto: ResendVerificationCodeDto) {
    // todo: add exception when user already verified

    const { email } = resendCodeDto;

    const userExists = await this.userService.findByEmail(email);
    if (!userExists) {
      throw new ConflictException('Invalid credentials');
    }

    try {
      await this.sendVerificationCodeToEmail(email);
    } catch (error: unknown) {
      if (error instanceof Error) {
        this.logger.warn(
          `[authService.resendEmailCode] Name: ${error.name} Message: ${error.message} Email: ${email}`,
        );
      } else {
        this.logger.warn(
          `[authService.resendEmailCode] received non-Error throwable Email: ${email}`,
        );
      }
    }
  }

  async changePassword(
    changePasswordDto: ChangePasswordDto,
    userId: string,
  ): Promise<{ session: Session; user: Omit<User, 'passwordHash'> }> {
    const { password, newPassword } = changePasswordDto;

    if (password === newPassword) {
      throw new BadRequestException('New password must be different');
    }

    const userWithPassword =
      await this.userService.findUserWithPasswordById(userId);
    if (!userWithPassword) {
      throw new UnauthorizedException('Invalid credentials');
    }
    const { passwordHash, ...user } = userWithPassword;

    const passwordsHaveMatch = await bcrypt.compare(password, passwordHash);
    if (!passwordsHaveMatch) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const { savedSession, deletedTokens } = await this.dataSource.transaction(
      async (manager) => {
        await this.userService.updateUserPasswordHashInTransaction(
          manager,
          userId,
          newPassword,
        );

        const deletedTokens =
          await this.sessionService.deleteAllSessionsInTransaction(
            manager,
            userId,
          );

        const session = await this.sessionService.createSessionInTransaction(
          manager,
          userId,
        );

        const savedSession = await manager.save(Session, session);

        return { savedSession, deletedTokens };
      },
    );

    try {
      await this.sessionService.deleteAllSessionsFromCache(deletedTokens);
    } catch (error) {
      this.logger.error('AuthService [changePassword] cache error:', error);
    }

    return { session: savedSession, user };
  }

  async forgotPassword(forgotPasswordDto: ForgotPasswordDto): Promise<void> {
    const { email } = forgotPasswordDto;

    const userExists = await this.userService.findByEmail(email);
    if (userExists && userExists.isVerified) {
      await this.sendResetCodeToEmail(email);
    }
  }

  async verifyResetCode(verifyResetCodeDto: VerifyResetCodeDto) {
    const { email, code } = verifyResetCodeDto;

    const savedHashCode = await this.cacheManager.get(
      `reset-password-code:${email}`,
    );
    if (!savedHashCode) {
      throw new NotFoundException('Code expired or not exists');
    }
    await this.cacheManager.del(`reset-password-code:${email}`);

    const hashCode = createHash('sha256').update(String(code)).digest('hex');
    if (hashCode !== savedHashCode) {
      throw new BadRequestException('Codes do not match');
    }

    const resetToken = crypto.randomBytes(32).toString('hex');

    const ttl = 300_000; // 5 mins
    await this.cacheManager.set(
      `reset-password-token:${email}`,
      resetToken,
      ttl,
    );

    return { resetToken };
  }

  async resetPassword(
    resetPasswordDto: ResetPasswordDto,
    resetToken: string | null,
  ) {
    const { email, newPassword } = resetPasswordDto;

    const savedResetToken = await this.cacheManager.get(
      `reset-password-token:${email}`,
    );

    if (!savedResetToken || !resetToken || resetToken !== savedResetToken) {
      throw new BadRequestException('You need to do email verification');
    }

    const userWithPassword =
      await this.userService.findUserWithPasswordByEmail(email);
    if (!userWithPassword) {
      throw new BadRequestException('Invalid credentials');
    }

    const { passwordHash, ...user } = userWithPassword;
    const userId = user.id;

    const passwordsAreMatch = await bcrypt.compare(newPassword, passwordHash);
    if (passwordsAreMatch) {
      throw new BadRequestException('Password cannot be the same');
    }

    const { savedSession, deletedTokens } = await this.dataSource.transaction(
      async (manager) => {
        await this.userService.updateUserPasswordHashInTransaction(
          manager,
          userId,
          newPassword,
        );

        const deletedTokens =
          await this.sessionService.deleteAllSessionsInTransaction(
            manager,
            userId,
          );

        const session = await this.sessionService.createSessionInTransaction(
          manager,
          userId,
        );

        const savedSession = await manager.save(Session, session);

        return { savedSession, deletedTokens };
      },
    );

    const results = await Promise.allSettled([
      this.cacheManager.del(`reset-password-token:${email}`),
      this.sessionService.deleteAllSessionsFromCache(deletedTokens),
    ]);

    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.error(
          'AuthService [resetPassword] cache error:',
          result.reason,
        );
      }
    }

    return { token: savedSession.token, user };
  }

  async logout(token: string) {
    return this.sessionService.deleteSessionByToken(token);
  }
}
