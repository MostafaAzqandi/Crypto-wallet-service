import { Request, Response, NextFunction } from 'express';

// Wraps an asynchronous express controller and pipes unhandled promise rejections directly to next()
export const catchAsync = (fn: Function) => {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res, next).catch(next);
  };
};