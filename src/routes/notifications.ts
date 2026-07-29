import express from 'express';
import { authenticateJWT, AuthRequest } from '../middleware/auth';
import User from '../models/User';
import { sendPushToUser } from '../services/pushNotifications';
import Notification from '../models/Notification';

const router = express.Router();

const LEGACY_TEST_NOTIFICATION_FILTER = {
  $or: [
    { title: 'Push notification test' },
    { body: 'Push alerts are active for booking events and chat messages.' },
    { body: 'No push-enabled device token found for this user.' },
  ],
};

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

async function clearLegacyTestNotifications(recipientId: string) {
  await Notification.deleteMany({
    recipientId,
    ...LEGACY_TEST_NOTIFICATION_FILTER,
  });
}

router.get('/', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    await clearLegacyTestNotifications(String(req.userId));
    const notifications = await Notification.find({ recipientId: req.userId }).sort({ createdAt: -1 });
    res.json({ notifications: notifications.map(serializeNotification) });
  } catch (error) {
    next(error);
  }
});

router.patch('/mark-all-read', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    await clearLegacyTestNotifications(String(req.userId));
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

router.post('/push-token', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const token = typeof req.body.token === 'string' ? req.body.token.trim() : '';

    if (!token) {
      return res.status(400).json({ message: 'Push token is required' });
    }

    await User.updateMany(
      { _id: { $ne: req.userId }, pushTokens: token },
      { $pull: { pushTokens: token } },
    );

    await User.findByIdAndUpdate(req.userId, {
      $addToSet: { pushTokens: token },
    });

    res.status(201).json({ ok: true });
  } catch (error) {
    next(error);
  }
});

router.delete('/push-token', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const token = typeof req.body.token === 'string' ? req.body.token.trim() : '';

    if (!token) {
      return res.status(400).json({ message: 'Push token is required' });
    }

    await User.findByIdAndUpdate(req.userId, {
      $pull: { pushTokens: token },
    });

    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

router.patch('/preferences', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const updates = {
      'notificationPreferences.bookingUpdates':
        req.body.bookingUpdates !== false,
      'notificationPreferences.chatMessages':
        req.body.chatMessages !== false,
      'notificationPreferences.paymentAndClaims':
        req.body.paymentAndClaims !== false,
    };

    const user = await User.findByIdAndUpdate(req.userId, updates, {
      returnDocument: 'after',
    }).select('notificationPreferences');

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    res.json({
      notificationPreferences: {
        bookingUpdates: user.notificationPreferences?.bookingUpdates ?? true,
        chatMessages: user.notificationPreferences?.chatMessages ?? true,
        paymentAndClaims: user.notificationPreferences?.paymentAndClaims ?? true,
      },
    });
  } catch (error) {
    next(error);
  }
});

router.post('/test', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    await clearLegacyTestNotifications(String(req.userId));

    const user = await User.findById(req.userId).select('name');

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const pushResult = await sendPushToUser({
      recipientId: String(req.userId),
      title: 'Push notification test',
      body: `${user.name || 'Your account'} can now receive booking updates with sound.`,
      type: 'booking',
    });

    if (!pushResult.ok) {
      return res.status(409).json({ message: pushResult.reason });
    }

    res.status(201).json({
      ok: true,
      message: 'Test push sent to this device.',
    });
  } catch (error) {
    next(error);
  }
});

export default router;
