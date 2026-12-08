import { afterAll, afterEach, beforeAll, describe } from "@jest/globals";
import { registerConcurrencyCases } from "./concurrency.cases.ts";
import { registerFailuresCases } from "./failures.cases.ts";
import {
  type ForgotPasswordE2EContext,
  startForgotPasswordE2EContext,
} from "./harness.ts";
import { registerHttpCases } from "./http.cases.ts";
import { registerIssuanceCases } from "./issuance.cases.ts";
import { registerRatelimitCases } from "./rate-limit.cases.ts";
import { assertNoSensitiveLogs } from "./shared.ts";

let context: ForgotPasswordE2EContext | undefined;

function getContext(): ForgotPasswordE2EContext {
  if (!context) {
    throw new Error("Forgot-password E2E context is not initialized.");
  }
  return context;
}

describe("POST /api/auth/forgot-password with isolated PostgreSQL and Redis", () => {
  beforeAll(async () => {
    context = await startForgotPasswordE2EContext();
  }, 120_000);

  afterEach(async () => {
    const current = context;
    if (current) {
      await current.reset(() => assertNoSensitiveLogs(current));
    }
  }, 30_000);

  afterAll(async () => {
    await context?.stop();
  }, 60_000);

  registerHttpCases(getContext);
  registerIssuanceCases(getContext);
  registerRatelimitCases(getContext);
  registerFailuresCases(getContext);
  registerConcurrencyCases(getContext);
});
