import { Response, NextFunction } from 'express';
import { AuthRequest } from './auth';
import User from '../models/User';

export const requireRole = (roles: string[]) => {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      if (!req.userId) return res.status(401).json({ message: 'Not authenticated' });
      const user = await User.findById(req.userId).select('role');
      if (!user) return res.status(404).json({ message: 'User not found' });
      if (!roles.includes(user.role)) return res.status(403).json({ message: 'Insufficient role' });
      next();
    } catch (err) {
      next(err);
    }
  };
};
