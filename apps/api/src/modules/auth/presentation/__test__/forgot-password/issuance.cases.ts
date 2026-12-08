import { UserStatus } from "@atlas/entities/user.ts";
import { describe, expect, it } from "@jest/globals";
import type { PoolClient } from "pg";
import { codeFromHtml, type ForgotPasswordE2EContext } from "./harness.ts";
import { expectAccepted, post, readEmailCounts, readReset } from "./shared.ts";

const eightDigitCodePattern = /^[0-9]{8}$/;
const codeDigestPattern = /^[a-f0-9]{64}$/;

async function inspectUserLock(
  connection: PoolClient,
  userId: string
): Promise<"acquired" | "blocked" | "error"> {
  try {
    await connection.query(
      'SELECT "id" FROM "User" WHERE "id" = $1 FOR UPDATE NOWAIT',
      [userId]
    );
    return "acquired";
  } catch (cause) {
    return (cause as { code?: string }).code === "55P03" ? "blocked" : "error";
  }
}

export function registerIssuanceCases(
  getContext: () => ForgotPasswordE2EContext
): void {
  describe("issuance", () => {
    it("persists a real HMAC issuance and sends renderer-produced HTML after commit", async () => {
      const email = "phase5-active@example.test";
      const user = await getContext().createUser({ email });
      getContext().addPrivacyCanaries(
        'SELECT "user_id" FROM "PasswordReset"',
        'SELECT "id" FROM "User"',
        "FOR UPDATE NOWAIT"
      );
      const sessionsBefore =
        await getContext().postgres.prisma.session.findMany({
          where: { userId: user.id },
        });
      let observation:
        | {
            resetRowCount: number;
            resetMatchesExpected: boolean;
            userId: string;
            userLock: "acquired" | "blocked" | "error";
          }
        | undefined;
      getContext().transport.observe = async () => {
        const connection = await getContext().pool.connect();
        try {
          const rows = await connection.query(
            'SELECT "user_id" FROM "PasswordReset" WHERE "user_id" = $1',
            [user.id]
          );
          await connection.query("BEGIN");
          const userLock = await inspectUserLock(connection, user.id);
          await connection.query("ROLLBACK");
          observation = {
            resetRowCount: rows.rowCount ?? 0,
            resetMatchesExpected:
              rows.rows.length === 1 && rows.rows[0].user_id === user.id,
            userId: user.id,
            userLock,
          };
        } finally {
          connection.release();
        }
      };

      const response = await post(getContext(), email);
      await expectAccepted(response);

      const reset = await readReset(getContext(), user.id);
      expect(reset).not.toBeNull();
      if (!reset) {
        throw new Error("Expected a persisted password-reset issuance.");
      }
      if (!reset.codeDigest) {
        throw new Error(
          "Expected the persisted issuance to have a code digest."
        );
      }
      const firstEmail = getContext().emails[0];
      if (!firstEmail) {
        throw new Error("Expected the test transport to capture one email.");
      }
      const code = codeFromHtml(firstEmail.htmlBody);
      expect(code).toMatch(eightDigitCodePattern);
      expect(reset?.codeDigest).toMatch(codeDigestPattern);
      expect(reset.expiresAt.getTime() - reset.lastIssuedAt.getTime()).toBe(
        900_000
      );
      expect(reset.failedAttempts).toBe(0);
      expect(
        await getContext().codeService.matches(
          { userId: user.id, issuedAt: reset.lastIssuedAt },
          code,
          reset.codeDigest
        )
      ).toBe(true);
      expect(getContext().emails).toHaveLength(1);
      expect(firstEmail).toMatchObject({
        to: email,
        subject: "Restablece tu contraseña de Atlas",
      });
      expect(firstEmail.htmlBody).toContain(code);
      expect(firstEmail.htmlBody).toContain("15 minutos");
      expect(observation).toEqual({
        resetRowCount: 1,
        resetMatchesExpected: true,
        userId: user.id,
        userLock: "acquired",
      });
      const userAfter =
        await getContext().postgres.prisma.user.findUniqueOrThrow({
          where: { id: user.id },
        });
      expect(userAfter.password).toBe(user.password);
      expect(userAfter.status).toBe(user.status);
      expect(userAfter.failedLoginAttempts).toBe(user.failedLoginAttempts);
      expect(getContext().secretNames).toEqual([
        "PASSWORD_RESET_HMAC_KEY",
        "PASSWORD_RESET_HMAC_KEY",
      ]);
      expect(
        await getContext().postgres.prisma.session.findMany({
          where: { userId: user.id },
        })
      ).toEqual(sessionsBefore);
    });

    it.each([
      ["eligible blocked user", UserStatus.BLOCKED, true, 5, true],
      ["ineligible blocked user", UserStatus.BLOCKED, true, 4, false],
      ["inactive user", UserStatus.INACTIVE, true, 8, false],
      ["unverified user", UserStatus.ACTIVE, false, 8, false],
    ] as const)("applies persisted account eligibility for %s", async (_label, status, verified, failedLoginAttempts, eligible) => {
      const email = `phase5-${_label.replaceAll(" ", "-")}@example.test`;
      const user = await getContext().createUser({
        email,
        status,
        verified,
        failedLoginAttempts,
      });
      const userBefore =
        await getContext().postgres.prisma.user.findUniqueOrThrow({
          where: { id: user.id },
        });
      const sessionsBefore =
        await getContext().postgres.prisma.session.findMany({
          where: { userId: user.id },
        });

      const response = await post(getContext(), email);
      await expectAccepted(response);
      if (eligible) {
        expect(await readReset(getContext(), user.id)).not.toBeNull();
      } else {
        expect(await readReset(getContext(), user.id)).toBeNull();
      }
      expect(getContext().emails).toHaveLength(eligible ? 1 : 0);
      expect(await readEmailCounts(getContext(), email)).toEqual([1, 1]);
      expect(
        await getContext().postgres.prisma.user.findUniqueOrThrow({
          where: { id: user.id },
        })
      ).toEqual(userBefore);
      expect(
        await getContext().postgres.prisma.session.findMany({
          where: { userId: user.id },
        })
      ).toEqual(sessionsBefore);
    });

    it("uses the same generic response for an unknown account without a reset or email", async () => {
      const response = await post(getContext(), "unknown-phase5@example.test");
      await expectAccepted(response);
      expect(getContext().emails).toHaveLength(0);
      expect(getContext().passwordResetRepository.issue).toHaveBeenCalledTimes(
        1
      );
      expect(
        await readEmailCounts(getContext(), "unknown-phase5@example.test")
      ).toEqual([1, 1]);
    });
  });
}
