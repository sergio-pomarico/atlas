import AppError from "@shared/domain/errors/app.ts";
import { ErrorCode } from "@shared/domain/errors/code.ts";
import type { Result } from "@shared/domain/result.ts";
import type { RequestHandler } from "express";

export type IpRateLimitAdmission =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

export type AdmitIp = (
  ip: string
) => Promise<Result<IpRateLimitAdmission, Error>>;

export function rateLimitByIp(admit: AdmitIp): RequestHandler {
  return async (req, res, next) => {
    const result = await admit(req.ip ?? "unknown");

    if (!result.isSuccess) {
      next(
        new AppError(
          "Service temporarily unavailable",
          "Please try again later",
          ErrorCode.SERVICE_UNAVAILABLE,
          "error",
          503
        )
      );
      return;
    }

    const admission = result.getData();

    if (!admission.allowed) {
      res.setHeader("Retry-After", String(admission.retryAfterSeconds));
      next(
        new AppError(
          "Too many requests",
          "Please try again later",
          ErrorCode.TOO_MANY_REQUESTS,
          "error",
          429
        )
      );
      return;
    }

    next();
  };
}
