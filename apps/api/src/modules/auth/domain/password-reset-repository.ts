import type AuthenticationError from "@modules/auth/domain/error/index.ts";
import type { Result } from "@shared/domain/result.ts";

export type IssueOutcome =
  | { kind: "not-issued" }
  | {
      kind: "issued";
      code: string;
    };

export interface PasswordResetRepository {
  issue(email: string): Promise<Result<IssueOutcome, AuthenticationError>>;
}
