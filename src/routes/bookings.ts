import express from 'express';
import { isValidObjectId } from 'mongoose';
import { authenticateJWT, AuthRequest } from '../middleware/auth';
import Booking, {
  BookingMessageKind,
  BookingMessageSenderRole,
  BookingStatus,
} from '../models/Booking';
import Notification from '../models/Notification';
import User from '../models/User';
import Vehicle from '../models/Vehicle';

const router = express.Router();
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CONTACT_PATTERN =
  /(?:\+?\d[\d\s\-()]{6,}\d)|(?:[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})|(?:instagram|ig|whatsapp|telegram|snapchat|facebook)|(?:@[\w.]{3,})/i;
const BLOCKING_STATUSES: BookingStatus[] = ['Pending', 'Confirmed', 'Active'];
const OWNER_MUTABLE_STATUSES: BookingStatus[] = ['Confirmed', 'Cancelled'];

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

function serializeBooking(booking: any) {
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
    createdAt: booking.createdAt,
    updatedAt: booking.updatedAt,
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

async function createNotification(params: {
  recipientId: string;
  bookingId?: string;
  title: string;
  body: string;
  type: 'booking' | 'chat' | 'payment' | 'claim' | 'payout';
}) {
  await Notification.create({
    recipientId: params.recipientId,
    bookingId: params.bookingId ?? null,
    title: params.title,
    body: params.body,
    type: params.type,
    unread: true,
  });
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

router.get('/', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const bookings = await Booking.find({
      $or: [{ ownerId: req.userId }, { renterId: req.userId }],
    })
      .populate('vehicleId')
      .populate('ownerId', 'name')
      .populate('renterId', 'name')
      .sort({ createdAt: -1 });

    res.json({ bookings: bookings.map(serializeBooking) });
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
      createNotification({
        recipientId: String(vehicle.ownerId),
        bookingId: String(booking._id),
        title: 'New booking request',
        body: `${booking.vehicleTitleSnapshot} was requested for ${startDate} to ${endDate}.`,
        type: 'booking',
      }),
      createNotification({
        recipientId: String(renter._id),
        bookingId: String(booking._id),
        title: 'Booking request sent',
        body: `Your request for ${booking.vehicleTitleSnapshot} is waiting on host approval.`,
        type: 'booking',
      }),
    ]);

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

    if (booking.status === 'Pending' && CONTACT_PATTERN.test(messageBody)) {
      appendBookingMessage(
        booking,
        'system',
        'blocked-contact',
        'Phone numbers, emails, and social handles are blocked until a booking is confirmed.',
      );
      await booking.save();

      const populatedBooking = await Booking.findById(booking._id)
        .populate('vehicleId')
        .populate('ownerId', 'name')
        .populate('renterId', 'name');

      return res.json({
        booking: populatedBooking ? serializeBooking(populatedBooking) : serializeBooking(booking),
        message:
          'Phone numbers, emails, and social handles are blocked until a booking is confirmed.',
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
    await createNotification({
      recipientId,
      bookingId: String(booking._id),
      title: 'New booking message',
      body: `${senderName} sent a message about ${booking.vehicleTitleSnapshot}.`,
      type: 'chat',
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

    await createNotification({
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

export default router;
