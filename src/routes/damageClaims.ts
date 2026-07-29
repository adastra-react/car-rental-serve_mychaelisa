import express from 'express';
import { isValidObjectId, Types } from 'mongoose';
import multer from 'multer';
import { deleteStoredFile, getUploadStorage, storeUploadedFile } from '../config/cloudinary';
import { authenticateJWT, AuthRequest } from '../middleware/auth';
import { requireRole } from '../middleware/roles';
import Booking, { BookingStatus } from '../models/Booking';
import DamageClaim, { DamageClaimStatus } from '../models/DamageClaim';
import User from '../models/User';
import Vehicle from '../models/Vehicle';
import { createStoredNotification } from '../services/pushNotifications';
import { emitToUsers } from '../services/socketServer';

const router = express.Router();
const MAX_CLAIM_PHOTOS = 6;
const MAX_UPLOAD_FILE_SIZE_BYTES = 10 * 1024 * 1024;
const SUPPORTED_PHOTO_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const DISPUTE_WINDOW_HOURS = 72;

const uploadClaimPhotos = (
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) => {
  multer({
    storage: getUploadStorage(),
    limits: {
      files: MAX_CLAIM_PHOTOS,
      fileSize: MAX_UPLOAD_FILE_SIZE_BYTES,
    },
    fileFilter: (_request, file, callback) => {
      if (!SUPPORTED_PHOTO_MIME_TYPES.has(file.mimetype)) {
        callback(new Error('Damage evidence must be JPG, PNG, or WebP images'));
        return;
      }

      callback(null, true);
    },
  }).array('photos', MAX_CLAIM_PHOTOS)(req, res, (error) => {
    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        res.status(400).json({ message: 'Each damage photo must be 10 MB or smaller' });
        return;
      }

      if (error.code === 'LIMIT_FILE_COUNT') {
        res.status(400).json({ message: `You can upload up to ${MAX_CLAIM_PHOTOS} photos` });
        return;
      }
    }

    if (error) {
      res.status(400).json({ message: error.message || 'Unable to upload damage evidence' });
      return;
    }

    next();
  });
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
    return '2026-07-28';
  }

  return `${year}-${month}-${day}`;
}

function deriveBookingStatus(
  status: BookingStatus,
  startDate: string,
  endDate: string,
) {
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

function addDisputeWindow(baseDate: Date) {
  return new Date(baseDate.getTime() + DISPUTE_WINDOW_HOURS * 60 * 60 * 1000);
}

function hasVehicleDetails(
  vehicle: unknown,
): vehicle is { _id?: Types.ObjectId; make: string; model: string } {
  return Boolean(
    vehicle &&
      typeof vehicle === 'object' &&
      'make' in vehicle &&
      'model' in vehicle,
  );
}

function serializeDamageClaim(claim: any) {
  const booking =
    claim.bookingId && typeof claim.bookingId === 'object' && '_id' in claim.bookingId
      ? claim.bookingId
      : null;
  const vehicle =
    claim.vehicleId && typeof claim.vehicleId === 'object' && '_id' in claim.vehicleId
      ? claim.vehicleId
      : null;

  return {
    id: String(claim._id),
    bookingId: String(booking?._id ?? claim.bookingId),
    vehicleId: String(vehicle?._id ?? claim.vehicleId),
    ownerId: String(claim.ownerId?._id ?? claim.ownerId),
    renterId: String(claim.renterId?._id ?? claim.renterId),
    vehicleTitle:
      vehicle?.make && vehicle?.model
        ? `${vehicle.make} ${vehicle.model}`
        : booking?.vehicleTitleSnapshot ?? 'Vehicle',
    vehicleLocation:
      vehicle?.location ?? booking?.vehicleLocationSnapshot ?? '',
    bookingStatus: booking
      ? deriveBookingStatus(booking.status, booking.startDate, booking.endDate)
      : undefined,
    bookingStartDate: booking?.startDate,
    bookingEndDate: booking?.endDate,
    description: claim.description,
    claimedAmount: claim.claimedAmount,
    photos: Array.isArray(claim.photos) ? claim.photos : [],
    status: claim.status,
    disputeWindowEndsAt:
      claim.disputeWindowEndsAt instanceof Date
        ? claim.disputeWindowEndsAt.toISOString()
        : claim.disputeWindowEndsAt,
    disputeReason: claim.disputeReason ?? undefined,
    disputedAt:
      claim.disputedAt instanceof Date
        ? claim.disputedAt.toISOString()
        : claim.disputedAt ?? undefined,
    adminReviewNote: claim.adminReviewNote ?? undefined,
    reviewedBy: claim.reviewedBy ? String(claim.reviewedBy._id ?? claim.reviewedBy) : undefined,
    reviewedAt:
      claim.reviewedAt instanceof Date
        ? claim.reviewedAt.toISOString()
        : claim.reviewedAt ?? undefined,
    chargeStatus: claim.chargeStatus,
    chargeNote: claim.chargeNote ?? undefined,
    chargeTriggeredBy: claim.chargeTriggeredBy
      ? String(claim.chargeTriggeredBy._id ?? claim.chargeTriggeredBy)
      : undefined,
    chargeTriggeredAt:
      claim.chargeTriggeredAt instanceof Date
        ? claim.chargeTriggeredAt.toISOString()
        : claim.chargeTriggeredAt ?? undefined,
    createdAt:
      claim.createdAt instanceof Date ? claim.createdAt.toISOString() : claim.createdAt,
    updatedAt:
      claim.updatedAt instanceof Date ? claim.updatedAt.toISOString() : claim.updatedAt,
  };
}

async function notifyAdmins(
  title: string,
  body: string,
  bookingId: string,
) {
  const admins = await User.find({ role: 'Admin' }).select('_id').lean();
  if (!admins.length) {
    return [];
  }

  await Promise.all(
    admins.map((admin) =>
      createStoredNotification({
        recipientId: String(admin._id),
        bookingId,
        title,
        body,
        type: 'claim',
      }),
    ),
  );

  return admins.map((admin) => String(admin._id));
}

async function cleanupUploadedFiles(
  storedFiles: Array<{ public_id?: string; url?: string }>,
) {
  await Promise.all(
    storedFiles.map((file) => deleteStoredFile(file.public_id, file.url)),
  );
}

router.get('/', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const user = await User.findById(req.userId).select('role');
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const query =
      user.role === 'Admin'
        ? {}
        : user.role === 'Owner'
          ? { ownerId: req.userId }
          : { renterId: req.userId };

    const claims = await DamageClaim.find(query)
      .populate('bookingId')
      .populate('vehicleId')
      .sort({ createdAt: -1 });

    res.json({ claims: claims.map(serializeDamageClaim) });
  } catch (error) {
    next(error);
  }
});

router.post('/', authenticateJWT, uploadClaimPhotos, async (req: AuthRequest, res, next) => {
  const storedFiles: Array<{ public_id?: string; url?: string }> = [];

  try {
    const bookingId =
      typeof req.body.bookingId === 'string' ? req.body.bookingId.trim() : '';
    const description =
      typeof req.body.description === 'string' ? req.body.description.trim() : '';
    const claimedAmount = Number(req.body.claimedAmount);

    if (!isValidObjectId(bookingId)) {
      return res.status(400).json({ message: 'A valid booking is required' });
    }

    if (!description) {
      return res.status(400).json({ message: 'Describe the damage before submitting a claim' });
    }

    if (!Number.isFinite(claimedAmount) || claimedAmount <= 0) {
      return res.status(400).json({ message: 'Claim amount must be greater than zero' });
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ message: 'Booking not found' });
    }

    if (String(booking.ownerId) !== req.userId) {
      return res.status(403).json({ message: 'Only the host can submit a damage claim' });
    }

    const resolvedBookingStatus = deriveBookingStatus(
      booking.status,
      booking.startDate,
      booking.endDate,
    );
    if (resolvedBookingStatus !== 'Completed') {
      return res.status(400).json({
        message: 'Damage claims can only be submitted after the trip is completed',
      });
    }

    const existingClaim = await DamageClaim.findOne({ bookingId: booking._id }).lean();
    if (existingClaim) {
      return res.status(409).json({
        message: 'A damage claim already exists for this booking',
      });
    }

    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) {
      return res.status(400).json({ message: 'Add at least one damage photo' });
    }

    const uploadedPhotos = [];
    for (const file of files) {
      const storedFile = await storeUploadedFile(file, req);
      storedFiles.push(storedFile);
      uploadedPhotos.push({
        url: storedFile.url,
        public_id: storedFile.public_id,
      });
    }

    const claim = await DamageClaim.create({
      bookingId: booking._id,
      vehicleId: booking.vehicleId,
      ownerId: booking.ownerId,
      renterId: booking.renterId,
      description,
      claimedAmount,
      photos: uploadedPhotos,
      status: 'Submitted',
      disputeWindowEndsAt: addDisputeWindow(new Date()),
      chargeStatus: 'NotTriggered',
    });

    const claimNotificationBody = `${booking.vehicleTitleSnapshot} has a new post-trip damage claim for JMD ${claimedAmount.toLocaleString()}.`;

    const adminIds = await notifyAdmins(
      'New damage claim submitted',
      claimNotificationBody,
      String(booking._id),
    );

    await Promise.all([
      createStoredNotification({
        recipientId: String(booking.renterId),
        bookingId: String(booking._id),
        title: 'Damage claim submitted',
        body: `The host reported damage for ${booking.vehicleTitleSnapshot}. Review and dispute it in the app if needed.`,
        type: 'claim',
      }),
      createStoredNotification({
        recipientId: String(booking.ownerId),
        bookingId: String(booking._id),
        title: 'Damage claim received',
        body: `Your damage report for ${booking.vehicleTitleSnapshot} was submitted for renter review.`,
        type: 'claim',
      }),
    ]);

    emitToUsers(
      [String(booking.ownerId), String(booking.renterId), ...adminIds],
      'claims:changed',
      {
        bookingId: String(booking._id),
        claimId: String(claim._id),
        event: 'submitted',
      },
    );

    const populatedClaim = await DamageClaim.findById(claim._id)
      .populate('bookingId')
      .populate('vehicleId');

    res.status(201).json({
      claim: populatedClaim ? serializeDamageClaim(populatedClaim) : serializeDamageClaim(claim),
    });
  } catch (error) {
    await cleanupUploadedFiles(storedFiles);
    next(error);
  }
});

router.patch('/:claimId/dispute', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const { claimId } = req.params;
    const disputeReason =
      typeof req.body.disputeReason === 'string' ? req.body.disputeReason.trim() : '';

    if (!isValidObjectId(claimId)) {
      return res.status(400).json({ message: 'A valid damage claim is required' });
    }

    if (!disputeReason) {
      return res.status(400).json({ message: 'Add a dispute reason before submitting' });
    }

    const claim = await DamageClaim.findById(claimId).populate('bookingId').populate('vehicleId');
    if (!claim) {
      return res.status(404).json({ message: 'Damage claim not found' });
    }

    if (String(claim.renterId) !== req.userId) {
      return res.status(403).json({ message: 'Only the renter can dispute this claim' });
    }

    if (claim.status === 'Approved' || claim.status === 'Rejected') {
      return res.status(400).json({ message: 'This damage claim has already been reviewed' });
    }

    if (claim.disputeWindowEndsAt.getTime() < Date.now()) {
      return res.status(400).json({ message: 'The dispute window has already closed' });
    }

    claim.status = 'Disputed';
    claim.disputeReason = disputeReason;
    claim.disputedAt = new Date();
    await claim.save();

    const bookingId = String(claim.bookingId?._id ?? claim.bookingId);
    const vehicleTitle = hasVehicleDetails(claim.vehicleId)
      ? `${claim.vehicleId.make} ${claim.vehicleId.model}`
      : 'this booking';
    const ownerId = String(claim.ownerId);
    const renterId = String(claim.renterId);

    const adminIds = await notifyAdmins(
      'Damage claim disputed',
      `The renter disputed the damage claim for ${vehicleTitle}.`,
      bookingId,
    );

    await Promise.all([
      createStoredNotification({
        recipientId: ownerId,
        bookingId,
        title: 'Damage claim disputed',
        body: `The renter disputed your damage claim for ${vehicleTitle}.`,
        type: 'claim',
      }),
      createStoredNotification({
        recipientId: renterId,
        bookingId,
        title: 'Damage dispute sent',
        body: `Your dispute for ${vehicleTitle} was submitted for admin review.`,
        type: 'claim',
      }),
    ]);

    emitToUsers([ownerId, renterId, ...adminIds], 'claims:changed', {
      bookingId,
      claimId: String(claim._id),
      event: 'disputed',
    });

    res.json({ claim: serializeDamageClaim(claim) });
  } catch (error) {
    next(error);
  }
});

router.patch(
  '/:claimId/review',
  authenticateJWT,
  requireRole(['Admin']),
  async (req: AuthRequest, res, next) => {
    try {
      const { claimId } = req.params;
      const requestedStatus =
        typeof req.body.status === 'string'
          ? (req.body.status.trim() as DamageClaimStatus)
          : null;
      const adminReviewNote =
        typeof req.body.adminReviewNote === 'string'
          ? req.body.adminReviewNote.trim()
          : '';

      if (!isValidObjectId(claimId)) {
        return res.status(400).json({ message: 'A valid damage claim is required' });
      }

      if (requestedStatus !== 'Approved' && requestedStatus !== 'Rejected') {
        return res.status(400).json({ message: 'Status must be Approved or Rejected' });
      }

      const claim = await DamageClaim.findById(claimId).populate('bookingId').populate('vehicleId');
      if (!claim) {
        return res.status(404).json({ message: 'Damage claim not found' });
      }

      claim.status = requestedStatus;
      claim.adminReviewNote = adminReviewNote || null;
      claim.reviewedBy = new Types.ObjectId(req.userId);
      claim.reviewedAt = new Date();
      await claim.save();

      const bookingId = String(claim.bookingId?._id ?? claim.bookingId);
      const vehicleTitle = hasVehicleDetails(claim.vehicleId)
        ? `${claim.vehicleId.make} ${claim.vehicleId.model}`
        : 'this booking';
      const ownerId = String(claim.ownerId);
      const renterId = String(claim.renterId);

      await Promise.all([
        createStoredNotification({
          recipientId: ownerId,
          bookingId,
          title:
            requestedStatus === 'Approved'
              ? 'Damage claim approved'
              : 'Damage claim rejected',
          body:
            requestedStatus === 'Approved'
              ? `Admin approved your damage claim for ${vehicleTitle}.`
              : `Admin rejected your damage claim for ${vehicleTitle}.`,
          type: 'claim',
        }),
        createStoredNotification({
          recipientId: renterId,
          bookingId,
          title:
            requestedStatus === 'Approved'
              ? 'Damage claim approved'
              : 'Damage claim rejected',
          body:
            requestedStatus === 'Approved'
              ? `Admin approved the host damage claim for ${vehicleTitle}.`
              : `Admin rejected the host damage claim for ${vehicleTitle}.`,
          type: 'claim',
        }),
      ]);

      emitToUsers([ownerId, renterId], 'claims:changed', {
        bookingId,
        claimId: String(claim._id),
        event: requestedStatus === 'Approved' ? 'approved' : 'rejected',
      });

      res.json({ claim: serializeDamageClaim(claim) });
    } catch (error) {
      next(error);
    }
  },
);

router.patch(
  '/:claimId/charge',
  authenticateJWT,
  requireRole(['Admin']),
  async (req: AuthRequest, res, next) => {
    try {
      const { claimId } = req.params;
      const chargeNote =
        typeof req.body.chargeNote === 'string' ? req.body.chargeNote.trim() : '';

      if (!isValidObjectId(claimId)) {
        return res.status(400).json({ message: 'A valid damage claim is required' });
      }

      const claim = await DamageClaim.findById(claimId).populate('bookingId').populate('vehicleId');
      if (!claim) {
        return res.status(404).json({ message: 'Damage claim not found' });
      }

      if (claim.status !== 'Approved') {
        return res.status(400).json({ message: 'Only approved claims can trigger a charge' });
      }

      if (claim.chargeStatus === 'Triggered') {
        return res.status(400).json({ message: 'A charge has already been triggered for this claim' });
      }

      claim.chargeStatus = 'Triggered';
      claim.chargeTriggeredBy = new Types.ObjectId(req.userId);
      claim.chargeTriggeredAt = new Date();
      claim.chargeNote = chargeNote || null;
      await claim.save();

      const bookingId = String(claim.bookingId?._id ?? claim.bookingId);
      const vehicleTitle = hasVehicleDetails(claim.vehicleId)
        ? `${claim.vehicleId.make} ${claim.vehicleId.model}`
        : 'this booking';
      const ownerId = String(claim.ownerId);
      const renterId = String(claim.renterId);

      await Promise.all([
        createStoredNotification({
          recipientId: renterId,
          bookingId,
          title: 'Damage charge triggered',
          body: `Admin recorded a card-on-file damage charge for ${vehicleTitle}.`,
          type: 'claim',
        }),
        createStoredNotification({
          recipientId: ownerId,
          bookingId,
          title: 'Damage payout action recorded',
          body: `Admin recorded the renter charge action for ${vehicleTitle}.`,
          type: 'claim',
        }),
      ]);

      emitToUsers([ownerId, renterId], 'claims:changed', {
        bookingId,
        claimId: String(claim._id),
        event: 'charge-triggered',
      });

      res.json({ claim: serializeDamageClaim(claim) });
    } catch (error) {
      next(error);
    }
  },
);

export default router;
