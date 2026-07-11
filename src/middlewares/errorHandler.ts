import { Request, Response, NextFunction } from 'express';
import { AppError } from '../utils/AppError.js';

export const globalErrorHandler = (
  err: any,
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  // Fallback defaults if the error isn't an explicit AppError instance
  const statusCode = err.statusCode || 500;
  const message = err.message || 'Internal Server Error';

  // 1. Development Environment Error Logging (Highly verbose)
  if (process.env.NODE_ENV === 'development') {
    console.error('❌ ERROR TRACE:', err);
    res.status(statusCode).json({
      status: 'fail',
      message: message,
      stack: err.stack,
      error: err
    });
    return;
  }

  // 2. Production Environment Response Layout (Secure and obfuscated)
  if (err.isOperational) {
    // Expected client/business logic error (e.g., "Wallet already exists")
    res.status(statusCode).json({
      status: 'fail',
      message: message
    });
  } else {
    // Critical systemic error or programming bug (don't leak database traces to users)
    console.error('🔥 CRITICAL SYSTEM FAILURE:', err);
    res.status(500).json({
      status: 'error',
      message: 'A critical backend event occurred. System administrators have been notified.'
    });
  }
};