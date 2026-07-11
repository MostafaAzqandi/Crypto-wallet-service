export class AppError extends Error {
  public readonly statusCode: number;
  public readonly isOperational: boolean;

  constructor(message: string, statusCode: number) {
    super(message);
    
    this.statusCode = statusCode;
    this.isOperational = true; // Marks that this was a handled application logic failure

    // Capture the clean stack trace, omitting this constructor from the readout
    Error.captureStackTrace(this, this.constructor);
  }
}