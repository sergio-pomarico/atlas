import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import type { SecretManagerService } from "@shared/infrastructure/services/secret-manager.ts";
import { inject, injectable, unmanaged } from "inversify";

const CODE_LENGTH = 8;
const CODE_MAX_EXCLUSIVE = 10 ** CODE_LENGTH;
const CODE_PATTERN = new RegExp(`^\\d{${CODE_LENGTH}}$`);
const DIGEST_PATTERN = /^[a-f0-9]{64}$/i;
const HMAC_KEY_PATTERN = /^[a-f0-9]{64}$/i;

export function parsePasswordResetHmacKey(secret: string): Buffer {
  if (!HMAC_KEY_PATTERN.test(secret)) {
    throw new Error(
      "PASSWORD_RESET_HMAC_KEY must be exactly 64 hexadecimal characters."
    );
  }
  return Buffer.from(secret, "hex");
}

export interface PasswordResetCodeContext {
  userId: string;
  issuedAt: Date;
}

export class PasswordResetCodeServiceError extends Error {
  constructor() {
    super("Password reset code service is unavailable.");
    this.name = "PasswordResetCodeServiceError";
  }
}

@injectable()
export class PasswordResetCodeService {
  private readonly randomInteger: (max: number) => number;
  private readonly secretManager: Pick<SecretManagerService, "getSecret">;
  private hmacKey: Buffer | undefined;
  private hmacKeyPromise: Promise<Buffer> | undefined;

  constructor(
    @inject("SecretManagerService")
    secretManager: Pick<SecretManagerService, "getSecret">,
    @unmanaged() randomInteger: (max: number) => number = randomInt
  ) {
    this.secretManager = secretManager;
    this.randomInteger = randomInteger;
  }

  generate(): string {
    return this.randomInteger(CODE_MAX_EXCLUSIVE)
      .toString()
      .padStart(CODE_LENGTH, "0");
  }

  async digest(
    context: PasswordResetCodeContext,
    code: string
  ): Promise<string> {
    return createHmac("sha256", await this.getHmacKey())
      .update(
        JSON.stringify([
          "atlas/password-reset/v1",
          context.userId,
          context.issuedAt.toISOString(),
          code,
        ])
      )
      .digest("hex");
  }

  async matches(
    context: PasswordResetCodeContext,
    code: string,
    storedDigest: string
  ): Promise<boolean> {
    if (!(CODE_PATTERN.test(code) && DIGEST_PATTERN.test(storedDigest))) {
      return false;
    }

    const expectedDigest = Buffer.from(await this.digest(context, code), "hex");
    const persistedDigest = Buffer.from(storedDigest, "hex");
    return timingSafeEqual(expectedDigest, persistedDigest);
  }

  private async getHmacKey(): Promise<Buffer> {
    if (this.hmacKey) {
      return this.hmacKey;
    }

    if (!this.hmacKeyPromise) {
      this.hmacKeyPromise = this.secretManager
        .getSecret("PASSWORD_RESET_HMAC_KEY")
        .then(({ secretValue }) => {
          const hmacKey = parsePasswordResetHmacKey(secretValue);
          this.hmacKey = hmacKey;
          return hmacKey;
        })
        .catch(() => {
          this.hmacKeyPromise = undefined;
          throw new PasswordResetCodeServiceError();
        });
    }

    return await this.hmacKeyPromise;
  }
}
