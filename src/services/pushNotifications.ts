import https from 'https';
import User, { IUser } from '../models/User';
import { emitToUser } from './socketServer';

type AppNotificationType = 'booking' | 'chat' | 'payment' | 'claim' | 'payout' | 'review' | 'account';

type CreateStoredNotificationParams = {
  recipientId: string;
  bookingId?: string;
  title: string;
  body: string;
  type: AppNotificationType;
};

function shouldSendPush(user: IUser | null, type: AppNotificationType) {
  if (!user) {
    return false;
  }

  const preferences = user.notificationPreferences ?? {
    bookingUpdates: true,
    chatMessages: true,
    paymentAndClaims: true,
  };

  if (type === 'booking') {
    return preferences.bookingUpdates;
  }

  if (type === 'chat') {
    return preferences.chatMessages;
  }

  return preferences.paymentAndClaims;
}

function getValidPushTokens(user: IUser | null) {
  const tokens = user?.pushTokens ?? [];
  return tokens.filter((token) =>
    /^Expo(nent)?PushToken\[[A-Za-z0-9\-_]+\]$/.test(token),
  );
}

function postExpoPushMessages(messages: Array<Record<string, unknown>>) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const payload = JSON.stringify(messages);
    const request = https.request(
      'https://exp.host/--/api/v2/push/send',
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Accept-Encoding': 'gzip, deflate',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        response.on('end', () => {
          const responseText = Buffer.concat(chunks).toString('utf8');
          const parsedBody = responseText
            ? (JSON.parse(responseText) as Record<string, unknown>)
            : {};

          if (response.statusCode && response.statusCode >= 200 && response.statusCode < 300) {
            resolve(parsedBody);
            return;
          }

          reject(
            new Error(
              `Expo push request failed with status ${
                response.statusCode ?? 'unknown'
              }${responseText ? `: ${responseText}` : ''}`,
            ),
          );
        });
      },
    );

    request.on('error', reject);
    request.write(payload);
    request.end();
  });
}

export async function createStoredNotification({
  recipientId,
  bookingId,
  title,
  body,
  type,
}: CreateStoredNotificationParams) {
  const notification = await (await import('../models/Notification')).default.create({
    recipientId,
    bookingId: bookingId ?? null,
    title,
    body,
    type,
    unread: true,
  });

  const user = await User.findById(recipientId).select('pushTokens notificationPreferences');
  const pushTokens = getValidPushTokens(user);

  if (pushTokens.length && shouldSendPush(user, type)) {
    const messages = pushTokens.map((token) => ({
      to: token,
      sound: 'default',
      priority: 'high',
      badge: 1,
      channelId: 'default',
      interruptionLevel: 'active',
      title,
      body,
      data: {
        bookingId,
        type,
        notificationId: String(notification._id),
      },
    }));

    postExpoPushMessages(messages).catch((error) => {
      console.error('Failed to send Expo push notification:', error);
    });
  }

  emitToUser(recipientId, 'notifications:changed', {
    bookingId,
    notificationId: String(notification._id),
    type,
  });

  return notification;
}

export async function sendPushToUser({
  recipientId,
  title,
  body,
  type,
  bookingId,
}: CreateStoredNotificationParams) {
  const user = await User.findById(recipientId).select('pushTokens notificationPreferences');
  const pushTokens = getValidPushTokens(user);

  if (!pushTokens.length || !shouldSendPush(user, type)) {
    return { ok: false, reason: 'No push-enabled device token found for this user.' };
  }

  const messages = pushTokens.map((token) => ({
    to: token,
    sound: 'default',
    priority: 'high',
    badge: 1,
    channelId: 'default',
    interruptionLevel: 'active',
    title,
    body,
    data: {
      bookingId,
      type,
      test: true,
    },
  }));

  const result = await postExpoPushMessages(messages);
  return { ok: true, result };
}
