import { describe, expect, it, jest } from "@jest/globals";
import {
  PasswordResetCodeService,
  PasswordResetCodeServiceError,
  parsePasswordResetHmacKey,
} from "@modules/auth/infrastructure/password-reset-code-service.ts";
import type { SecretManagerService } from "@shared/infrastructure/services/secret-manager.ts";

const SECRET =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
type GetSecret = SecretManagerService["getSecret"];
const SECRET_RESPONSE = { secretValue: SECRET } as Awaited<
  ReturnType<GetSecret>
>;
const CONTEXT = {
  userId: "user-1",
  issuedAt: new Date("2026-01-02T03:04:05.000Z"),
};

describe("PasswordResetCodeService", () => {
  function createService(
    getSecret: GetSecret = jest
      .fn<GetSecret>()
      .mockResolvedValue(SECRET_RESPONSE)
  ): PasswordResetCodeService {
    return new PasswordResetCodeService({ getSecret }, () => 7);
  }

  it("generates eight digits and preserves leading zeroes", () => {
    const getSecret = jest.fn<GetSecret>();
    const service = createService(getSecret);

    expect(service.generate()).toBe("00000007");
    expect(getSecret).not.toHaveBeenCalled();
  });

  it("creates stable, context-bound HMAC digests and caches concurrent lookup", async () => {
    let resolveSecret:
      | ((value: Awaited<ReturnType<GetSecret>>) => void)
      | undefined;
    const getSecret = jest.fn<GetSecret>(
      () =>
        new Promise<Awaited<ReturnType<GetSecret>>>((resolve) => {
          resolveSecret = resolve;
        })
    );
    const service = createService(getSecret);
    const firstDigest = service.digest(CONTEXT, "12345678");
    const secondDigest = service.digest(
      { ...CONTEXT, userId: "user-2" },
      "12345678"
    );

    expect(getSecret).toHaveBeenCalledTimes(1);
    resolveSecret?.(SECRET_RESPONSE);
    const [digest, otherDigest] = await Promise.all([
      firstDigest,
      secondDigest,
    ]);

    expect(digest).toBe(
      "5e2783f2d4196174da6e80a445c39e788f03b9a48847ad9270c0ee9320079dcb"
    );
    expect(otherDigest).not.toBe(digest);
    expect(
      await service.digest(
        { ...CONTEXT, issuedAt: new Date("2026-01-02T03:04:06.000Z") },
        "12345678"
      )
    ).not.toBe(digest);
    expect(getSecret).toHaveBeenCalledTimes(1);
  });

  it("matches only valid codes and digest encodings", async () => {
    const service = createService();
    const digest = await service.digest(CONTEXT, "12345678");

    await expect(service.matches(CONTEXT, "12345678", digest)).resolves.toBe(
      true
    );
    await expect(service.matches(CONTEXT, "1234567", digest)).resolves.toBe(
      false
    );
    await expect(service.matches(CONTEXT, "1234567x", digest)).resolves.toBe(
      false
    );
    await expect(
      service.matches(CONTEXT, "12345678", "not-a-hex-digest")
    ).resolves.toBe(false);
  });

  it("fails safely for unavailable or invalid secrets and retries failed lookups", async () => {
    const getSecret = jest
      .fn<GetSecret>()
      .mockRejectedValueOnce(new Error("secret unavailable"))
      .mockResolvedValueOnce({ secretValue: "not-a-valid-key" } as never)
      .mockResolvedValueOnce(SECRET_RESPONSE);
    const service = createService(getSecret);

    await expect(service.digest(CONTEXT, "12345678")).rejects.toEqual(
      expect.objectContaining({ name: "PasswordResetCodeServiceError" })
    );
    await expect(service.digest(CONTEXT, "12345678")).rejects.toBeInstanceOf(
      PasswordResetCodeServiceError
    );
    await expect(service.digest(CONTEXT, "12345678")).resolves.toHaveLength(64);
    expect(getSecret).toHaveBeenCalledTimes(3);
  });

  it("rejects HMAC secrets that are not exactly 32 bytes of hexadecimal", () => {
    expect(() => parsePasswordResetHmacKey("abc")).toThrow(
      "PASSWORD_RESET_HMAC_KEY must be exactly 64 hexadecimal characters."
    );
    expect(() => parsePasswordResetHmacKey("g".repeat(64))).toThrow(
      "PASSWORD_RESET_HMAC_KEY must be exactly 64 hexadecimal characters."
    );
  });
});
