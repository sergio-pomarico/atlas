-- CHECK constraints are maintained in SQL because Prisma does not represent them.
ALTER TABLE "PasswordReset"
ADD CONSTRAINT "PasswordReset_failed_attempts_range"
CHECK (
  "failed_attempts" >= 0
  AND "failed_attempts" <= 5
);

ALTER TABLE "PasswordReset"
ADD CONSTRAINT "PasswordReset_expires_after_issue"
CHECK ("expires_at" > "last_issued_at");
