import express from 'express';
import { isValidObjectId } from 'mongoose';
import Booking, { BookingStatus } from '../models/Booking';
import PayoutRequest, { PayoutRequestStatus } from '../models/PayoutRequest';
import User from '../models/User';
import { authenticateJWT, AuthRequest } from '../middleware/auth';
import { requireRole } from '../middleware/roles';
import { createStoredNotification } from '../services/pushNotifications';
import { emitToUsers } from '../services/socketServer';

const router = express.Router();
const CLAIMED_STATUSES: PayoutRequestStatus[] = ['Pending', 'Processed'];

function getTodayIso() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Jamaica',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());

  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  const day = parts.find((part) => part.type === 'day')?.value;

  if (!year || !month || !day) {
    return '2026-07-29';
  }

  return `${year}-${month}-${day}`;
}

function serializePayout(payout: any) {
  const owner =
    payout.ownerId && typeof payout.ownerId === 'object' && '_id' in payout.ownerId
      ? payout.ownerId
      : null;

  return {
    id: String(payout._id),
    ownerId: String(owner?._id ?? payout.ownerId),
    ownerName: typeof owner?.name === 'string' ? owner.name : undefined,
    ownerEmail: typeof owner?.email === 'string' ? owner.email : undefined,
    amount: payout.amount,
    status: payout.status,
    referenceNote: payout.referenceNote ?? undefined,
    requestedAt:
      payout.requestedAt instanceof Date ? payout.requestedAt.toISOString() : payout.requestedAt,
    processedAt:
      payout.processedAt instanceof Date ? payout.processedAt.toISOString() : payout.processedAt ?? undefined,
  };
}

async function computeOwnerBalance(ownerId: string) {
  const todayIso = getTodayIso();
  const completedBookings = await Booking.find({
    ownerId,
    $or: [
      { status: 'Completed' as BookingStatus },
      { status: { $in: ['Confirmed', 'Active'] as BookingStatus[] }, endDate: { $lte: todayIso } },
    ],
  })
    .select('ownerPayout')
    .lean();
  const lifetimeEarned = completedBookings.reduce((sum, booking) => sum + booking.ownerPayout, 0);

  const payoutRequests = await PayoutRequest.find({ ownerId }).select('amount status').lean();
  const lifetimePaidOut = payoutRequests
    .filter((request) => request.status === 'Processed')
    .reduce((sum, request) => sum + request.amount, 0);
  const alreadyClaimed = payoutRequests
    .filter((request) => CLAIMED_STATUSES.includes(request.status))
    .reduce((sum, request) => sum + request.amount, 0);

  return {
    availableBalance: Math.max(lifetimeEarned - alreadyClaimed, 0),
    lifetimeEarned,
    lifetimePaidOut,
  };
}

async function notifyAdmins(title: string, body: string) {
  const admins = await User.find({ role: 'Admin' }).select('_id').lean();
  if (!admins.length) {
    return [];
  }

  await Promise.all(
    admins.map((admin) =>
      createStoredNotification({
        recipientId: String(admin._id),
        title,
        body,
        type: 'payout',
      }),
    ),
  );

  return admins.map((admin) => String(admin._id));
}

router.get('/', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const payouts = await PayoutRequest.find({ ownerId: req.userId }).sort({ createdAt: -1 });
    const balance = await computeOwnerBalance(String(req.userId));

    res.json({
      payouts: payouts.map(serializePayout),
      ...balance,
    });
  } catch (error) {
    next(error);
  }
});

router.get('/admin', authenticateJWT, requireRole(['Admin']), async (_req, res, next) => {
  try {
    const payouts = await PayoutRequest.find()
      .populate('ownerId', 'name email')
      .sort({ createdAt: -1 });

    res.json({ payouts: payouts.map(serializePayout) });
  } catch (error) {
    next(error);
  }
});

router.post('/', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const amount = Number(req.body.amount);

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ message: 'Payout amount must be greater than zero' });
    }

    const { availableBalance } = await computeOwnerBalance(String(req.userId));
    if (amount > availableBalance) {
      return res.status(400).json({ message: 'Requested amount exceeds your available balance' });
    }

    const payout = await PayoutRequest.create({
      ownerId: req.userId,
      amount,
      status: 'Pending',
      requestedAt: new Date(),
    });

    const adminIds = await notifyAdmins(
      'New payout request',
      `An owner requested a payout of JMD ${amount.toLocaleString()}.`,
    );

    await createStoredNotification({
      recipientId: String(req.userId),
      title: 'Payout request submitted',
      body: `Your request for JMD ${amount.toLocaleString()} is awaiting admin review.`,
      type: 'payout',
    });

    emitToUsers([String(req.userId), ...adminIds], 'payouts:changed', {
      payoutId: String(payout._id),
      event: 'created',
    });

    res.status(201).json({ payout: serializePayout(payout) });
  } catch (error) {
    next(error);
  }
});

router.patch(
  '/:payoutId/process',
  authenticateJWT,
  requireRole(['Admin']),
  async (req: AuthRequest, res, next) => {
    try {
      const { payoutId } = req.params;
      const referenceNote =
        typeof req.body.referenceNote === 'string' ? req.body.referenceNote.trim() : '';

      if (!isValidObjectId(payoutId)) {
        return res.status(400).json({ message: 'A valid payout request is required' });
      }

      const payout = await PayoutRequest.findById(payoutId);
      if (!payout) {
        return res.status(404).json({ message: 'Payout request not found' });
      }

      if (payout.status === 'Processed') {
        return res.status(400).json({ message: 'This payout request has already been processed' });
      }

      payout.status = 'Processed';
      payout.referenceNote = referenceNote || null;
      payout.processedAt = new Date();
      payout.processedBy = req.userId as any;
      await payout.save();

      await createStoredNotification({
        recipientId: String(payout.ownerId),
        title: 'Payout processed',
        body: `Your payout of JMD ${payout.amount.toLocaleString()} has been processed${
          referenceNote ? ` (ref: ${referenceNote})` : ''
        }.`,
        type: 'payout',
      });

      emitToUsers([String(payout.ownerId)], 'payouts:changed', {
        payoutId: String(payout._id),
        event: 'processed',
      });

      const populatedPayout = await PayoutRequest.findById(payout._id).populate(
        'ownerId',
        'name email',
      );

      res.json({
        payout: populatedPayout ? serializePayout(populatedPayout) : serializePayout(payout),
      });
    } catch (error) {
      next(error);
    }
  },
);

export default router;
