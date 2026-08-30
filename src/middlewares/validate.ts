import type { Request, Response, NextFunction } from "express";
import type { ZodSchema, ZodError } from "zod";
import { AppError } from "../utils/AppError.js";

type ValidationSource = "body" | "params" | "query";

export const validate = (
  schema: ZodSchema,
  source: ValidationSource = "body",
) => {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req[source]);

    if (!result.success) {
      const message = formatZodError(result.error, source);
      return next(new AppError(message, 400));
    }

    if (source === "query") {
      // req.query has no setter in Express 5 — mutate its keys in place instead
      Object.assign(req.query, result.data);
    } else {
      req[source] = result.data;
    }

    next();
  };
};

function formatZodError(error: ZodError, source: ValidationSource): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || source}: ${issue.message}`)
    .join("; ");
}
