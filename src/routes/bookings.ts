import express from 'express';
import { isValidObjectId } from 'mongoose';
import { authenticateJWT, AuthRequest } from '../middleware/auth';
import { requireRole } from '../middleware/roles';
import Booking, {
  BookingMessageKind,
  BookingMessageSenderRole,
  BookingStatus,
} from '../models/Booking';
import Review from '../models/Review';
import User from '../models/User';
import Vehicle, { ParishCode } from '../models/Vehicle';
import { getDefaultApprovedPickupPointIds, normalizeApprovedPickupPointIds } from '../config/pickupPoints';
import { createStoredNotification } from '../services/pushNotifications';
import { emitToUsers } from '../services/socketServer';

const router = express.Router();
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CONTACT_PATTERN =
  /(?:\+?\d[\d\s\-()]{6,}\d)|(?:[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})|(?:instagram|ig|whatsapp|telegram|snapchat|facebook)|(?:@[\w.]{3,})/i;
const BLOCKING_STATUSES: BookingStatus[] = ['Pending', 'Confirmed', 'Active'];
const OWNER_MUTABLE_STATUSES: BookingStatus[] = ['Confirmed', 'Cancelled'];
const CONTACT_FLAG_THRESHOLD = 3;
const REVIEW_TAGS = [
  'Clean vehicle',
  'Smooth pickup',
  'Great communication',
  'Accurate listing',
  'Would rent again',
];
const PARISH_CODES = ['KIN', 'STA', 'STT', 'POR', 'SMY', 'SAN', 'TRL', 'SJM', 'HAN', 'WES', 'SEL', 'MAN', 'CLA', 'SCA'] as const;
const PARISH_ALIASES: Record<ParishCode, string[]> = {
  KIN: ['kingston', 'half way tree', 'half-way tree', 'hwt'],
  STA: ['st andrew', 'st. andrew', 'new kingston', 'constant spring'],
  STT: ['st thomas', 'st. thomas'],
  POR: ['portland'],
  SMY: ['st mary', 'st. mary'],
  SAN: ['st ann', 'st. ann', 'ocho rios', 'ochi', 'island village'],
  TRL: ['trelawny'],
  SJM: [
    'st james',
    'st. james',
    'montego bay',
    'mobay',
    'mo bay',
    'mbj',
    'donald sangster airport',
    'sangster',
    'fairview shopping centre',
    'west village',
  ],
  HAN: ['hanover'],
  WES: ['westmoreland', 'negril'],
  SEL: ['st elizabeth', 'st. elizabeth'],
  MAN: ['manchester'],
  CLA: ['clarendon'],
  SCA: ['st catherine', 'st. catherine', 'portmore'],
};

type CreateBookingPayload = {
  vehicleId: string;
  startDate: string;
  endDate: string;
  totalDays: number;
  totalAmount: number;
  ownerPayout: number;
  pickupPointId: string;
  dropoffPointId: string;
  notes?: string;
};

type CreateBookingMessagePayload = {
  body?: string;
};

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
    return '2026-07-27';
  }

  return `${year}-${month}-${day}`;
}

function getTodayLongLabel() {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Jamaica',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date());
}

function parseIsoDate(value: string) {
  const parsed = new Date(`${value}T00:00:00`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function getBookingDates(startDate: string, endDate: string) {
  if (
    !ISO_DATE_PATTERN.test(startDate) ||
    !ISO_DATE_PATTERN.test(endDate) ||
    endDate <= startDate
  ) {
    return [];
  }

  const dates: string[] = [];
  const cursor = parseIsoDate(startDate);
  const end = parseIsoDate(endDate);

  if (!cursor || !end) {
    return [];
  }

  while (cursor < end) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setDate(cursor.getDate() + 1);
  }

  return dates;
}

function normalizeGeoLookup(value: string) {
  return value
    .toLowerCase()
    .replace(/[.,]/g, '')
    .replace(/[-/]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function inferParishCodeFromLocation(location: string) {
  const normalized = normalizeGeoLookup(location);
  const suffix = normalized
    .split(',')
    .map((segment) => segment.trim())
    .filter(Boolean)
    .slice(-2);
  const suffixText = suffix.join(' ');

  const suffixMatch = PARISH_CODES.find((code) =>
    PARISH_ALIASES[code].some((alias) =>
      suffixText.includes(normalizeGeoLookup(alias)),
    ),
  );

  if (suffixMatch) {
    return suffixMatch;
  }

  return (
    PARISH_CODES.find((code) =>
      PARISH_ALIASES[code].some((alias) =>
        normalized.includes(normalizeGeoLookup(alias)),
      ),
    ) ?? null
  );
}

function normalizeBookingVehicleParish(vehicle: {
  parishCode?: ParishCode | null;
  location: string;
}) {
  const inferredParishCode = inferParishCodeFromLocation(vehicle.location);

  if (vehicle.parishCode && inferredParishCode && vehicle.parishCode !== inferredParishCode) {
    return inferredParishCode;
  }

  return vehicle.parishCode ?? inferredParishCode;
}

function getVehicleApprovedPickupPointIds(vehicle: {
  parishCode?: ParishCode | null;
  location: string;
  approvedPickupPointIds?: string[] | null;
}) {
  const normalizedParishCode = normalizeBookingVehicleParish(vehicle);

  if (!normalizedParishCode) {
    return Array.isArray(vehicle.approvedPickupPointIds)
      ? vehicle.approvedPickupPointIds
      : [];
  }

  return normalizeApprovedPickupPointIds(
    normalizedParishCode,
    vehicle.approvedPickupPointIds ?? getDefaultApprovedPickupPointIds(normalizedParishCode),
  );
}

function deriveBookingStatus(
  status: BookingStatus,
  startDate: string,
  endDate: string,
): BookingStatus {
  const todayIso = getTodayIso();

  if (status === 'Confirmed') {
    if (todayIso >= endDate) {
      return 'Completed';
    }

    if (todayIso >= startDate) {
      return 'Active';
    }
  }

  if (status === 'Active' && todayIso >= endDate) {
    return 'Completed';
  }

  return status;
}

function serializeBookingMessage(message: any) {
  return {
    id: String(message?._id ?? `${message?.senderRole}-${message?.createdAt}`),
    senderRole: message?.senderRole,
    kind: message?.kind ?? 'standard',
    body: message?.body ?? '',
    createdAt:
      message?.createdAt instanceof Date
        ? message.createdAt.toISOString()
        : message?.createdAt,
  };
}

function serializeBooking(booking: any, reviewedByMe = false) {
  const vehicle =
    booking.vehicleId &&
    typeof booking.vehicleId === 'object' &&
    '_id' in booking.vehicleId
      ? booking.vehicleId
      : null;
  const owner =
    booking.ownerId && typeof booking.ownerId === 'object' && '_id' in booking.ownerId
      ? booking.ownerId
      : null;
  const renter =
    booking.renterId &&
    typeof booking.renterId === 'object' &&
    '_id' in booking.renterId
      ? booking.renterId
      : null;

  return {
    id: String(booking._id),
    vehicleId: String(vehicle?._id ?? booking.vehicleId),
    ownerId: String(owner?._id ?? booking.ownerId),
    renterId: String(renter?._id ?? booking.renterId),
    status: deriveBookingStatus(booking.status, booking.startDate, booking.endDate),
    startDate: booking.startDate,
    endDate: booking.endDate,
    totalDays: booking.totalDays,
    totalAmount: booking.totalAmount,
    ownerPayout: booking.ownerPayout,
    pickupPointId: booking.pickupPointId,
    dropoffPointId: booking.dropoffPointId,
    title:
      vehicle?.make && vehicle?.model
        ? `${vehicle.make} ${vehicle.model}`
        : booking.vehicleTitleSnapshot,
    location: vehicle?.location ?? booking.vehicleLocationSnapshot,
    ownerName: owner?.name || booking.ownerNameSnapshot,
    renterName: renter?.name || booking.renterNameSnapshot,
    notes: booking.notes ?? '',
    messages: Array.isArray(booking.messages)
      ? booking.messages.map(serializeBookingMessage)
      : [],
    moderation: {
      blockedContactAttempts: booking.moderation?.blockedContactAttempts ?? 0,
      lastBlockedContactAt:
        booking.moderation?.lastBlockedContactAt instanceof Date
          ? booking.moderation.lastBlockedContactAt.toISOString()
          : booking.moderation?.lastBlockedContactAt ?? undefined,
      flaggedForReview: Boolean(booking.moderation?.flaggedForReview),
      flaggedForReviewAt:
        booking.moderation?.flaggedForReviewAt instanceof Date
          ? booking.moderation.flaggedForReviewAt.toISOString()
          : booking.moderation?.flaggedForReviewAt ?? undefined,
    },
    reviewedByMe,
    createdAt: booking.createdAt,
    updatedAt: booking.updatedAt,
  };
}

function serializeReview(review: any) {
  return {
    id: String(review._id),
    bookingId: String(review.bookingId),
    vehicleId: String(review.vehicleId),
    reviewerId: String(review.reviewerId),
    revieweeId: String(review.revieweeId),
    rating: review.rating,
    comment: review.comment ?? '',
    tags: Array.isArray(review.tags) ? review.tags : [],
    createdAt:
      review.createdAt instanceof Date ? review.createdAt.toISOString() : review.createdAt,
  };
}

async function findConflictingBooking(
  vehicleId: string,
  startDate: string,
  endDate: string,
  excludeBookingId?: string,
) {
  const query: Record<string, unknown> = {
    vehicleId,
    status: { $in: BLOCKING_STATUSES },
    startDate: { $lt: endDate },
    endDate: { $gt: startDate },
  };

  if (excludeBookingId) {
    query._id = { $ne: excludeBookingId };
  }

  return Booking.findOne(query).lean();
}

function appendBookingMessage(
  booking: any,
  senderRole: BookingMessageSenderRole,
  kind: BookingMessageKind,
  body: string,
) {
  booking.messages.push({
    senderRole,
    kind,
    body,
    createdAt: new Date(),
  });
}

function registerBlockedContactAttempt(booking: any) {
  const nextAttemptCount = (booking.moderation?.blockedContactAttempts ?? 0) + 1;
  const wasFlagged = Boolean(booking.moderation?.flaggedForReview);
  const shouldFlag = nextAttemptCount >= CONTACT_FLAG_THRESHOLD;
  const now = new Date();

  booking.moderation = {
    blockedContactAttempts: nextAttemptCount,
    lastBlockedContactAt: now,
    flaggedForReview: shouldFlag,
    flaggedForReviewAt:
      shouldFlag && !wasFlagged
        ? now
        : booking.moderation?.flaggedForReviewAt ?? null,
  };

  const warningMessage = shouldFlag
    ? 'Phone numbers, emails, and social handles are not allowed in chat. This thread has been flagged for review.'
    : 'Phone numbers, emails, and social handles are not allowed in chat. Please keep communication inside the app.';

  appendBookingMessage(
    booking,
    'system',
    'blocked-contact',
    warningMessage,
  );

  return warningMessage;
}

router.get('/', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const bookings = await Booking.find({
      $or: [{ ownerId: req.userId }, { renterId: req.userId }],
    })
      .populate('vehicleId')
      .populate('ownerId', 'name')
      .populate('renterId', 'name')
      .sort({ createdAt: -1 });

    const myReviews = await Review.find({
      reviewerId: req.userId,
      bookingId: { $in: bookings.map((booking) => booking._id) },
    })
      .select('bookingId')
      .lean();
    const reviewedBookingIds = new Set(myReviews.map((review) => String(review.bookingId)));

    res.json({
      bookings: bookings.map((booking) =>
        serializeBooking(booking, reviewedBookingIds.has(String(booking._id))),
      ),
    });
  } catch (error) {
    next(error);
  }
});

router.get('/admin', authenticateJWT, requireRole(['Admin']), async (_req, res, next) => {
  try {
    const bookings = await Booking.find()
      .populate('vehicleId')
      .populate('ownerId', 'name')
      .populate('renterId', 'name')
      .sort({ createdAt: -1 });

    res.json({ bookings: bookings.map((booking) => serializeBooking(booking)) });
  } catch (error) {
    next(error);
  }
});

router.post('/', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const {
      vehicleId,
      startDate,
      endDate,
      totalDays,
      totalAmount,
      ownerPayout,
      pickupPointId,
      dropoffPointId,
      notes = '',
    } = req.body as CreateBookingPayload;

    if (!isValidObjectId(vehicleId)) {
      return res.status(400).json({ message: 'A valid vehicle is required' });
    }

    if (!ISO_DATE_PATTERN.test(startDate) || !ISO_DATE_PATTERN.test(endDate)) {
      return res
        .status(400)
        .json({ message: 'Booking dates must use the YYYY-MM-DD format' });
    }

    if (startDate < getTodayIso()) {
      return res.status(400).json({
        message: `Pickup date must be on or after ${getTodayLongLabel()}`,
      });
    }

    if (endDate <= startDate) {
      return res.status(400).json({ message: 'Drop-off must be after the pickup date' });
    }

    if (!pickupPointId?.trim() || !dropoffPointId?.trim()) {
      return res
        .status(400)
        .json({ message: 'Pickup and drop-off points are required' });
    }

    const vehicle = await Vehicle.findById(vehicleId);
    if (!vehicle || vehicle.status !== 'active') {
      return res
        .status(404)
        .json({ message: 'Vehicle is not currently available for booking' });
    }

    if (String(vehicle.ownerId) === req.userId) {
      return res
        .status(400)
        .json({ message: 'You cannot book your own vehicle listing' });
    }

    const approvedPickupPointIds = getVehicleApprovedPickupPointIds(vehicle);
    if (
      !approvedPickupPointIds.includes(pickupPointId.trim()) ||
      !approvedPickupPointIds.includes(dropoffPointId.trim())
    ) {
      return res.status(400).json({
        message: 'Choose pickup and drop-off points approved for this vehicle.',
      });
    }

    const renter = await User.findById(req.userId).select('name email');
    if (!renter) {
      return res.status(404).json({ message: 'Renter account not found' });
    }

    const owner = await User.findById(vehicle.ownerId).select('name email');

    const bookingDates = getBookingDates(startDate, endDate);
    if (!bookingDates.length) {
      return res.status(400).json({ message: 'Choose a valid trip duration' });
    }

    const blockedDate = bookingDates.find((date) => vehicle.blockedDates.includes(date));
    if (blockedDate) {
      return res
        .status(409)
        .json({ message: `This vehicle is unavailable on ${blockedDate}` });
    }

    const conflictingBooking = await findConflictingBooking(
      vehicleId,
      startDate,
      endDate,
    );
    if (conflictingBooking) {
      return res.status(409).json({
        message: 'This vehicle already has a booking overlapping those dates',
      });
    }

    const booking = await Booking.create({
      vehicleId: vehicle._id,
      ownerId: vehicle.ownerId,
      renterId: renter._id,
      status: 'Pending',
      startDate,
      endDate,
      totalDays: Number(totalDays) || bookingDates.length,
      totalAmount: Number(totalAmount) || 0,
      ownerPayout: Number(ownerPayout) || 0,
      pickupPointId: pickupPointId.trim(),
      dropoffPointId: dropoffPointId.trim(),
      vehicleTitleSnapshot: `${vehicle.make} ${vehicle.model}`,
      vehicleLocationSnapshot: vehicle.location,
      ownerNameSnapshot: owner?.name?.trim() || owner?.email || 'Vehicle owner',
      renterNameSnapshot: renter.name?.trim() || renter.email,
      notes: typeof notes === 'string' ? notes.trim() : '',
      messages: [
        {
          senderRole: 'system',
          kind: 'status',
          body: `Booking request created for ${startDate} to ${endDate}.`,
          createdAt: new Date(),
        },
        {
          senderRole: 'renter',
          kind: 'standard',
          body: 'Hi, I just completed checkout and sent this booking request.',
          createdAt: new Date(),
        },
      ],
    });

    await Promise.all([
      createStoredNotification({
        recipientId: String(vehicle.ownerId),
        bookingId: String(booking._id),
        title: 'New booking request',
        body: `${booking.vehicleTitleSnapshot} was requested for ${startDate} to ${endDate}.`,
        type: 'booking',
      }),
      createStoredNotification({
        recipientId: String(renter._id),
        bookingId: String(booking._id),
        title: 'Booking request sent',
        body: `Your request for ${booking.vehicleTitleSnapshot} is waiting on host approval.`,
        type: 'booking',
      }),
    ]);

    emitToUsers([String(vehicle.ownerId), String(renter._id)], 'bookings:changed', {
      bookingId: String(booking._id),
      event: 'created',
    });

    const populatedBooking = await Booking.findById(booking._id)
      .populate('vehicleId')
      .populate('ownerId', 'name')
      .populate('renterId', 'name');

    res.status(201).json({
      booking: populatedBooking ? serializeBooking(populatedBooking) : serializeBooking(booking),
    });
  } catch (error) {
    next(error);
  }
});

router.post('/:bookingId/messages', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const { bookingId } = req.params;
    const { body } = req.body as CreateBookingMessagePayload;
    const messageBody = typeof body === 'string' ? body.trim() : '';

    if (!isValidObjectId(bookingId)) {
      return res.status(400).json({ message: 'A valid booking is required' });
    }

    if (!messageBody) {
      return res.status(400).json({ message: 'Message body is required' });
    }

    const booking = await Booking.findById(bookingId)
      .populate('vehicleId')
      .populate('ownerId', 'name')
      .populate('renterId', 'name');

    if (!booking) {
      return res.status(404).json({ message: 'Booking not found' });
    }

    const ownerId =
      booking.ownerId && typeof booking.ownerId === 'object' && '_id' in booking.ownerId
        ? String(booking.ownerId._id)
        : String(booking.ownerId);
    const renterId =
      booking.renterId && typeof booking.renterId === 'object' && '_id' in booking.renterId
        ? String(booking.renterId._id)
        : String(booking.renterId);
    const isOwner = ownerId === req.userId;
    const isRenter = renterId === req.userId;

    if (!isOwner && !isRenter) {
      return res.status(403).json({ message: 'You are not part of this booking thread' });
    }

    if (CONTACT_PATTERN.test(messageBody)) {
      const blockedAttemptMessage = registerBlockedContactAttempt(booking);
      await booking.save();

      emitToUsers([ownerId, renterId], 'bookings:changed', {
        bookingId: String(booking._id),
        event: 'message-blocked',
      });

      const populatedBooking = await Booking.findById(booking._id)
        .populate('vehicleId')
        .populate('ownerId', 'name')
        .populate('renterId', 'name');

      return res.json({
        booking: populatedBooking ? serializeBooking(populatedBooking) : serializeBooking(booking),
        message: blockedAttemptMessage,
      });
    }

    appendBookingMessage(
      booking,
      isOwner ? 'owner' : 'renter',
      'standard',
      messageBody,
    );
    await booking.save();

    const recipientId = isOwner ? renterId : ownerId;
    const senderName = isOwner
      ? booking.ownerNameSnapshot
      : booking.renterNameSnapshot;
    await createStoredNotification({
      recipientId,
      bookingId: String(booking._id),
      title: 'New booking message',
      body: `${senderName} sent a message about ${booking.vehicleTitleSnapshot}.`,
      type: 'chat',
    });

    emitToUsers([ownerId, renterId], 'bookings:changed', {
      bookingId: String(booking._id),
      event: 'message-created',
    });

    const populatedBooking = await Booking.findById(booking._id)
      .populate('vehicleId')
      .populate('ownerId', 'name')
      .populate('renterId', 'name');

    res.status(201).json({
      booking: populatedBooking ? serializeBooking(populatedBooking) : serializeBooking(booking),
    });
  } catch (error) {
    next(error);
  }
});

router.patch('/:bookingId/status', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const { bookingId } = req.params;
    const requestedStatus =
      typeof req.body.status === 'string'
        ? (req.body.status.trim() as BookingStatus)
        : null;

    if (!isValidObjectId(bookingId)) {
      return res.status(400).json({ message: 'A valid booking is required' });
    }

    if (!requestedStatus || !OWNER_MUTABLE_STATUSES.includes(requestedStatus)) {
      return res.status(400).json({ message: 'Status must be Confirmed or Cancelled' });
    }

    const booking = await Booking.findById(bookingId).populate('vehicleId');
    if (!booking) {
      return res.status(404).json({ message: 'Booking not found' });
    }

    if (String(booking.ownerId) !== req.userId) {
      return res
        .status(403)
        .json({ message: 'Only the host can review this booking request' });
    }

    const resolvedVehicleId =
      booking.vehicleId && typeof booking.vehicleId === 'object' && '_id' in booking.vehicleId
        ? String(booking.vehicleId._id)
        : String(booking.vehicleId);
    const bookingDates = getBookingDates(booking.startDate, booking.endDate);

    if (requestedStatus === 'Confirmed') {
      const vehicle = await Vehicle.findById(resolvedVehicleId);
      if (!vehicle || vehicle.status !== 'active') {
        return res.status(404).json({
          message: 'Vehicle is not currently available for confirmation',
        });
      }

      const conflictingBlockedDate = bookingDates.find((date) =>
        vehicle.blockedDates.includes(date),
      );
      if (conflictingBlockedDate) {
        return res.status(409).json({
          message: `This vehicle is unavailable on ${conflictingBlockedDate}`,
        });
      }

      const conflictingBooking = await findConflictingBooking(
        resolvedVehicleId,
        booking.startDate,
        booking.endDate,
        String(booking._id),
      );

      if (conflictingBooking) {
        return res.status(409).json({
          message: 'Another booking now overlaps these dates',
        });
      }

      vehicle.blockedDates = Array.from(
        new Set([...vehicle.blockedDates, ...bookingDates]),
      ).sort();
      await vehicle.save();
    } else if (
      requestedStatus === 'Cancelled' &&
      (booking.status === 'Confirmed' || booking.status === 'Active')
    ) {
      const vehicle = await Vehicle.findById(resolvedVehicleId);
      if (vehicle) {
        const blockedDatesToClear = new Set(bookingDates);
        vehicle.blockedDates = vehicle.blockedDates.filter(
          (date) => !blockedDatesToClear.has(date),
        );
        await vehicle.save();
      }
    }

    booking.status = requestedStatus;
    appendBookingMessage(
      booking,
      'system',
      'status',
      requestedStatus === 'Confirmed'
        ? 'Host approved this booking request.'
        : 'Host declined this booking request.',
    );
    await booking.save();

    await createStoredNotification({
      recipientId: String(booking.renterId),
      bookingId: String(booking._id),
      title:
        requestedStatus === 'Confirmed'
          ? 'Booking confirmed'
          : 'Booking request declined',
      body:
        requestedStatus === 'Confirmed'
          ? `${booking.vehicleTitleSnapshot} is confirmed for ${booking.startDate} to ${booking.endDate}.`
          : `${booking.vehicleTitleSnapshot} was declined by the host.`,
      type: 'booking',
    });

    emitToUsers([String(booking.ownerId), String(booking.renterId)], 'bookings:changed', {
      bookingId: String(booking._id),
      event: requestedStatus === 'Confirmed' ? 'confirmed' : 'cancelled',
    });

    const populatedBooking = await Booking.findById(booking._id)
      .populate('vehicleId')
      .populate('ownerId', 'name')
      .populate('renterId', 'name');

    res.json({
      booking: populatedBooking ? serializeBooking(populatedBooking) : serializeBooking(booking),
    });
  } catch (error) {
    next(error);
  }
});

async function computeAverageRating(matchField: 'vehicleId' | 'revieweeId', targetId: string) {
  const reviews = await Review.find({ [matchField]: targetId }).select('rating').lean();
  const reviewCount = reviews.length;
  const averageRating = reviewCount
    ? reviews.reduce((sum, review) => sum + review.rating, 0) / reviewCount
    : 0;

  return { averageRating, reviewCount };
}

router.post('/:bookingId/review', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const { bookingId } = req.params;
    const rating = Number(req.body.rating);
    const comment = typeof req.body.comment === 'string' ? req.body.comment.trim() : '';
    const requestedTags = Array.isArray(req.body.tags) ? req.body.tags : [];
    const tags = requestedTags.filter(
      (tag: unknown): tag is string => typeof tag === 'string' && REVIEW_TAGS.includes(tag),
    );

    if (!isValidObjectId(bookingId)) {
      return res.status(400).json({ message: 'A valid booking is required' });
    }

    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ message: 'Rating must be a whole number from 1 to 5' });
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ message: 'Booking not found' });
    }

    const ownerId = String(booking.ownerId);
    const renterId = String(booking.renterId);
    const isOwner = ownerId === req.userId;
    const isRenter = renterId === req.userId;

    if (!isOwner && !isRenter) {
      return res.status(403).json({ message: 'You are not part of this booking' });
    }

    const resolvedStatus = deriveBookingStatus(booking.status, booking.startDate, booking.endDate);
    if (resolvedStatus !== 'Completed') {
      return res.status(400).json({
        message: 'Reviews can only be submitted after the trip is completed',
      });
    }

    const existingReview = await Review.findOne({ bookingId, reviewerId: req.userId }).lean();
    if (existingReview) {
      return res.status(409).json({ message: 'You already reviewed this booking' });
    }

    const revieweeId = isOwner ? renterId : ownerId;

    const review = await Review.create({
      bookingId: booking._id,
      vehicleId: booking.vehicleId,
      reviewerId: req.userId,
      revieweeId,
      rating,
      comment,
      tags,
    });

    const [vehicleRating, revieweeRating] = await Promise.all([
      computeAverageRating('vehicleId', String(booking.vehicleId)),
      computeAverageRating('revieweeId', revieweeId),
    ]);
    await Promise.all([
      Vehicle.findByIdAndUpdate(booking.vehicleId, vehicleRating),
      User.findByIdAndUpdate(revieweeId, revieweeRating),
    ]);

    await createStoredNotification({
      recipientId: revieweeId,
      bookingId: String(booking._id),
      title: 'New review received',
      body: `${isOwner ? booking.ownerNameSnapshot : booking.renterNameSnapshot} left a ${rating}-star review for ${booking.vehicleTitleSnapshot}.`,
      type: 'review',
    });

    emitToUsers([ownerId, renterId], 'reviews:changed', {
      bookingId: String(booking._id),
      vehicleId: String(booking.vehicleId),
      event: 'created',
    });

    res.status(201).json({ review: serializeReview(review) });
  } catch (error) {
    next(error);
  }
});

export default router;
