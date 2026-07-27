import express from 'express';
import { authenticateJWT, AuthRequest } from '../middleware/auth';
import Notification from '../models/Notification';

const router = express.Router();

function serializeNotification(notification: any) {
  return {
    id: String(notification._id),
    title: notification.title,
    body: notification.body,
    type: notification.type,
    unread: Boolean(notification.unread),
    bookingId: notification.bookingId ? String(notification.bookingId) : undefined,
    createdAt: notification.createdAt,
    updatedAt: notification.updatedAt,
  };
}

router.get('/', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const notifications = await Notification.find({ recipientId: req.userId }).sort({ createdAt: -1 });
    res.json({ notifications: notifications.map(serializeNotification) });
  } catch (error) {
    next(error);
  }
});

router.patch('/mark-all-read', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    await Notification.updateMany(
      { recipientId: req.userId, unread: true },
      { $set: { unread: false } },
    );

    const notifications = await Notification.find({ recipientId: req.userId }).sort({ createdAt: -1 });
    res.json({ notifications: notifications.map(serializeNotification) });
  } catch (error) {
    next(error);
  }
});

export default router;
