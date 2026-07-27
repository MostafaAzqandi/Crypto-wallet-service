import { Request, Response, NextFunction } from "express";
import { ZodSchema, ZodError } from "zod";
import { AppError } from "../utils/AppError.js";

export const validate = (schema: ZodSchema) => {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.body);

    if (!result.success) {
      const message = formatZodError(result.error);
      return next(new AppError(message, 400));
    }

    // Replace req.body with the parsed/validated data - strips any extra
    // unexpected fields and gives downstream code the correctly-typed shape.
    req.body = result.data;
    next();
  };
};

function formatZodError(error: ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
    .join("; ");
}
