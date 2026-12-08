import {
  emailKeys,
  removeKeys,
  seedRedisRelativeAdmissions,
  TEST_PASSWORD_RESET_HMAC_KEY,
} from "@helpers/test/redis-fixtures.ts";
import { describe, expect, it } from "@jest/globals";
import {
  codeFromHtml,
  deferred,
  type ForgotPasswordE2EContext,
  isSensitiveIn,
} from "./harness.ts";
import { expectAccepted, post, readEmailCounts, readReset } from "./shared.ts";

const eightDigitCodePattern = /^[0-9]{8}$/;
const resetRowQuery =
  'SELECT "id", "user_id" AS "userId", "code_digest" AS "codeDigest", "expires_at" AS "expiresAt", "failed_attempts" AS "failedAttempts", "last_issued_at" AS "lastIssuedAt", "created_at" AS "createdAt", "updated_at" AS "updatedAt" FROM "PasswordReset" WHERE "user_id" = $1';

async function inspectSecondIssuance(
  context: ForgotPasswordE2EContext,
  userId: string,
  codeA: string
) {
  const secondRowRead = await context.pool.query(resetRowQuery, [userId]);
  const secondRow = secondRowRead.rows[0];
  expect(secondRowRead.rowCount).toBe(1);
  expect(secondRow).toBeDefined();
  const confirmedSecondRow = secondRow as NonNullable<typeof secondRow>;
  expect(confirmedSecondRow.userId).toBe(userId);
  const secondPrismaRow = await readReset(context, userId);
  expect(secondPrismaRow).not.toBeNull();
  const confirmedPrismaRow = secondPrismaRow as NonNullable<
    typeof secondPrismaRow
  >;
  if (!confirmedPrismaRow.codeDigest) {
    throw new Error("Expected the reissued reset to have a code digest.");
  }
  const secondEmail = context.emails[1];
  if (!secondEmail) {
    throw new Error("Expected the transport to capture email B.");
  }
  const codeB = codeFromHtml(secondEmail.htmlBody);
  expect(codeB).toMatch(eightDigitCodePattern);
  expect(
    await context.codeService.matches(
      { userId, issuedAt: confirmedPrismaRow.lastIssuedAt },
      codeB,
      confirmedPrismaRow.codeDigest
    )
  ).toBe(true);
  expect(
    await context.codeService.matches(
      { userId, issuedAt: confirmedPrismaRow.lastIssuedAt },
      codeA,
      confirmedPrismaRow.codeDigest
    )
  ).toBe(false);
  expect(context.emails).toHaveLength(2);
  return { codeB, secondEmail, secondRow };
}

export function registerConcurrencyCases(
  getContext: () => ForgotPasswordE2EContext
): void {
  describe("concurrency", () => {
    it("demonstrates Lua admission before repository with an interleaved request", async () => {
      const email = "phase5-lua-barrier@example.test";
      const user = await getContext().createUser({ email });
      const admitted = deferred();
      const release = deferred();
      getContext().setLuaAdmissionRelease(() => release.resolve());
      getContext().afterEmailAdmission = async () => {
        admitted.resolve();
        await release.promise;
      };
      const requestA = post(getContext(), email);
      try {
        await admitted.promise;
        const responseB = await post(getContext(), email);
        await expectAccepted(responseB);
        expect(
          getContext().passwordResetRepository.issue
        ).not.toHaveBeenCalled();
        expect(getContext().emails).toHaveLength(0);
      } finally {
        getContext().afterEmailAdmission = undefined;
        release.resolve();
        getContext().setLuaAdmissionRelease(undefined);
      }
      await expectAccepted(await requestA);
      expect(await readReset(getContext(), user.id)).not.toBeNull();
      expect(getContext().emails).toHaveLength(1);
      const firstEmail = getContext().emails[0];
      expect(
        isSensitiveIn(getContext().logs, [
          email,
          firstEmail?.htmlBody ?? "",
          firstEmail ? codeFromHtml(firstEmail.htmlBody) : "",
          TEST_PASSWORD_RESET_HMAC_KEY,
        ])
      ).toBe(false);
    });

    it.each([
      "resolve",
      "reject",
    ] as const)("preserves a newer reissue while prior email is pending and later %s", async (completion) => {
      const email = `phase5-reissue-${completion}@example.test`;
      const user = await getContext().createUser({ email });
      const captured = deferred();
      const priorSend = deferred();
      getContext().transport.mode = "deferred";
      getContext().transport.gate = priorSend;
      getContext().transport.onCapture = () => captured.resolve();

      let requestASettled = false;
      const requestA = post(getContext(), email).then((result) => {
        requestASettled = true;
        return result;
      });
      try {
        await captured.promise;
        const firstRowRead = await getContext().pool.query(
          'SELECT "id", "user_id" AS "userId", "code_digest" AS "codeDigest", "expires_at" AS "expiresAt", "failed_attempts" AS "failedAttempts", "last_issued_at" AS "lastIssuedAt", "created_at" AS "createdAt", "updated_at" AS "updatedAt" FROM "PasswordReset" WHERE "user_id" = $1',
          [user.id]
        );
        const firstRow = firstRowRead.rows[0];
        expect(firstRowRead.rowCount).toBe(1);
        if (!firstRow) {
          throw new Error(
            "Expected the independent PostgreSQL read to return A."
          );
        }
        expect(firstRow.userId).toBe(user.id);
        const firstEmail = getContext().emails[0];
        if (!firstEmail) {
          throw new Error("Expected the transport to capture email A.");
        }
        const codeA = codeFromHtml(firstEmail.htmlBody);
        getContext().addPrivacyCanaries(firstRow.codeDigest);
        expect(requestASettled).toBe(false);

        const [clock] = await getContext().postgres.prisma.$queryRaw<
          { historicIssuedAt: Date }[]
        >`SELECT clock_timestamp() - interval '120 seconds' AS "historicIssuedAt"`;
        if (!clock) {
          throw new Error("PostgreSQL did not return the requested clock.");
        }
        const historicIssuedAt = clock.historicIssuedAt;
        const historicDigest = await getContext().codeService.digest(
          { userId: user.id, issuedAt: historicIssuedAt },
          codeA
        );
        getContext().addPrivacyCanaries(historicDigest);
        await getContext().postgres.prisma.passwordReset.update({
          where: { userId: user.id },
          data: {
            codeDigest: historicDigest,
            lastIssuedAt: historicIssuedAt,
            expiresAt: new Date(historicIssuedAt.getTime() + 900_000),
          },
        });
        const keys = emailKeys(email);
        getContext().keys.add(keys[0]);
        getContext().keys.add(keys[1]);
        await removeKeys(getContext().redis.redisService, keys);
        await seedRedisRelativeAdmissions(
          getContext().redis.redisService,
          keys[1],
          [120_000],
          3_600_000
        );

        getContext().transport.mode = "accept";
        getContext().transport.gate = undefined;
        getContext().transport.onCapture = undefined;
        const responseB = await post(getContext(), email);
        await expectAccepted(responseB);
        expect(requestASettled).toBe(false);
        const { codeB, secondEmail, secondRow } = await inspectSecondIssuance(
          getContext(),
          user.id,
          codeA
        );

        if (completion === "reject") {
          getContext().addPrivacyCanaries("late private transport rejection");
          priorSend.reject(new Error("late private transport rejection"));
        } else {
          priorSend.resolve();
        }
        await expectAccepted(await requestA);
        const drainedRowRead = await getContext().pool.query(
          'SELECT "id", "user_id" AS "userId", "code_digest" AS "codeDigest", "expires_at" AS "expiresAt", "failed_attempts" AS "failedAttempts", "last_issued_at" AS "lastIssuedAt", "created_at" AS "createdAt", "updated_at" AS "updatedAt" FROM "PasswordReset" WHERE "user_id" = $1',
          [user.id]
        );
        expect(drainedRowRead.rows[0]).toEqual(secondRow);
        expect(await readEmailCounts(getContext(), email)).toEqual([1, 2]);
        expect(getContext().logs.length).toBe(completion === "reject" ? 1 : 0);
        expect(
          getContext().logs.every(
            ([event]) =>
              completion !== "reject" || event === "password_reset_mail_failed"
          )
        ).toBe(true);
        expect(
          isSensitiveIn(getContext().logs, [
            email,
            codeA,
            codeB,
            firstEmail.htmlBody,
            secondEmail.htmlBody,
            TEST_PASSWORD_RESET_HMAC_KEY,
          ])
        ).toBe(false);
      } finally {
        priorSend.resolve();
        getContext().transport.gate = undefined;
        getContext().transport.onCapture = undefined;
        getContext().transport.mode = "accept";
        await Promise.allSettled([requestA]);
      }
    });
  });
}
