import express from 'express';
import { isValidObjectId } from 'mongoose';
import multer from 'multer';
import { deleteStoredFile, getUploadStorage, storeUploadedFile } from '../config/cloudinary';
import { getDefaultApprovedPickupPointIds, normalizeApprovedPickupPointIds } from '../config/pickupPoints';
import { authenticateJWT, AuthRequest } from '../middleware/auth';
import { requireRole } from '../middleware/roles';
import Review from '../models/Review';
import Vehicle, { ListingStatus, ParishCode, VehicleCondition } from '../models/Vehicle';

const router = express.Router();
const LISTING_STATUSES = ['draft', 'active', 'inactive'] as const;
const ADMIN_MUTABLE_STATUSES = ['active', 'inactive', 'removed'] as const;
const MAX_LISTING_PHOTOS = 8;
const MAX_UPLOAD_FILE_SIZE_BYTES = 10 * 1024 * 1024;
const BLOCKED_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SUPPORTED_PHOTO_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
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

type VehiclePayload = {
  make: string;
  model: string;
  color: string;
  transmission: string;
  fuelType: string;
  seats: number;
  doors: number;
  mileage: number;
  hasDailyLimit: boolean;
  dailyMileageLimit: number | null;
  condition: VehicleCondition;
  plate: string;
  chassis: string;
  engine: string;
  parishCode: ParishCode;
  approvedPickupPointIds: string[];
  location: string;
  description: string;
  dailyRate: number;
  weeklyRate: number;
  status: ListingStatus;
  blockedDates: string[];
};

type BlockedDatesResult =
  | { blockedDates: string[]; error?: never }
  | { blockedDates?: never; error: string };

const uploadArray = (fieldName: string, maxCount: number) => (
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) => {
  multer({
    storage: getUploadStorage(),
    limits: {
      files: maxCount,
      fileSize: MAX_UPLOAD_FILE_SIZE_BYTES,
    },
    fileFilter: (_request, file, callback) => {
      if (!SUPPORTED_PHOTO_MIME_TYPES.has(file.mimetype)) {
        callback(new Error('Listing photos must be JPG, PNG, or WebP images'));
        return;
      }

      callback(null, true);
    },
  }).array(fieldName, maxCount)(req, res, (error) => {
    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        res.status(400).json({ message: 'Each listing photo must be 10 MB or smaller' });
        return;
      }

      if (error.code === 'LIMIT_FILE_COUNT') {
        res.status(400).json({ message: `You can upload up to ${maxCount} photos at a time` });
        return;
      }
    }

    if (error) {
      res.status(400).json({ message: error.message || 'Unable to upload listing photos' });
      return;
    }

    next();
  });
};

function parseBlockedDates(value: unknown): BlockedDatesResult {
  if (value == null || value === '') {
    return { blockedDates: [] };
  }

  const rawValues = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\n,]/)
      : null;

  if (!rawValues) {
    return { error: 'Blocked dates must be an array or a comma-separated string' };
  }

  const blockedDates = [...new Set(
    rawValues
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean),
  )].sort();

  const invalidDate = blockedDates.find((item) => !BLOCKED_DATE_PATTERN.test(item));
  if (invalidDate) {
    return { error: 'Blocked dates must use the YYYY-MM-DD format' };
  }

  return { blockedDates };
}

function parseVehicleId(vehicleId: string | string[] | undefined) {
  if (typeof vehicleId !== 'string' || !isValidObjectId(vehicleId)) {
    return null;
  }

  return vehicleId;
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

function getNormalizedParishCode(vehicle: { parishCode?: ParishCode | null; location: string }) {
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
  const normalizedParishCode = getNormalizedParishCode(vehicle);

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

function serializeVehicle(vehicle: any) {
  const owner = vehicle.ownerId && typeof vehicle.ownerId === 'object' && '_id' in vehicle.ownerId
    ? vehicle.ownerId
    : null;

  return {
    id: String(vehicle._id),
    ownerId: String(owner?._id ?? vehicle.ownerId),
    ownerName: typeof owner?.name === 'string' ? owner.name : undefined,
    ownerEmail: typeof owner?.email === 'string' ? owner.email : undefined,
    ownerAverageRating: typeof owner?.averageRating === 'number' ? owner.averageRating : undefined,
    ownerReviewCount: typeof owner?.reviewCount === 'number' ? owner.reviewCount : undefined,
    make: vehicle.make,
    model: vehicle.model,
    color: vehicle.color,
    transmission: vehicle.transmission,
    fuelType: vehicle.fuelType,
    seats: vehicle.seats,
    doors: vehicle.doors,
    mileage: vehicle.mileage,
    hasDailyLimit: Boolean(vehicle.hasDailyLimit),
    dailyMileageLimit: vehicle.dailyMileageLimit ?? null,
    condition: vehicle.condition,
    plate: vehicle.plate,
    chassis: vehicle.chassis,
    engine: vehicle.engine,
    parishCode: getNormalizedParishCode(vehicle),
    approvedPickupPointIds: getVehicleApprovedPickupPointIds(vehicle),
    location: vehicle.location,
    description: vehicle.description ?? '',
    dailyRate: vehicle.dailyRate,
    weeklyRate: vehicle.weeklyRate,
    status: vehicle.status,
    blockedDates: vehicle.blockedDates ?? [],
    photos: vehicle.photos ?? [],
    averageRating: vehicle.averageRating ?? 0,
    reviewCount: vehicle.reviewCount ?? 0,
    createdAt: vehicle.createdAt,
    updatedAt: vehicle.updatedAt,
  };
}

function serializeReview(review: any) {
  const reviewer =
    review.reviewerId && typeof review.reviewerId === 'object' && '_id' in review.reviewerId
      ? review.reviewerId
      : null;

  return {
    id: String(review._id),
    bookingId: String(review.bookingId),
    vehicleId: String(review.vehicleId),
    reviewerId: String(reviewer?._id ?? review.reviewerId),
    reviewerName: typeof reviewer?.name === 'string' ? reviewer.name : undefined,
    revieweeId: String(review.revieweeId),
    rating: review.rating,
    comment: review.comment ?? '',
    tags: Array.isArray(review.tags) ? review.tags : [],
    createdAt:
      review.createdAt instanceof Date ? review.createdAt.toISOString() : review.createdAt,
  };
}

function buildVehiclePayload(body: any) {
  const dailyRate = Number(body.dailyRate);
  const weeklyRate = Number(body.weeklyRate);
  const mileage = Number(body.mileage);
  const seats = Number(body.seats);
  const doors = Number(body.doors);
  const hasDailyLimit = body.hasDailyLimit === true || body.hasDailyLimit === 'true';
  const dailyMileageLimit = body.dailyMileageLimit === '' || body.dailyMileageLimit == null
    ? null
    : Number(body.dailyMileageLimit);
  const status = typeof body.status === 'string' ? body.status.trim().toLowerCase() : 'draft';
  const parishCode = typeof body.parishCode === 'string' ? body.parishCode.trim().toUpperCase() : '';

  if (!body.make || !body.model || !body.plate || !body.chassis || !body.engine) {
    return { error: 'Make, model, plate, chassis, and engine are required' };
  }

  if (!body.color || !body.transmission || !body.fuelType || !body.location || !parishCode) {
    return { error: 'Color, transmission, fuel type, parish, and location are required' };
  }

  if (!Number.isFinite(dailyRate) || dailyRate < 0 || !Number.isFinite(weeklyRate) || weeklyRate < 0) {
    return { error: 'Daily and weekly rates must be valid numbers' };
  }

  if (!Number.isFinite(mileage) || mileage < 0) {
    return { error: 'Mileage must be a valid non-negative number' };
  }

  if (!Number.isInteger(seats) || seats < 1 || !Number.isInteger(doors) || doors < 1) {
    return { error: 'Seats and doors must be whole numbers greater than zero' };
  }

  if (hasDailyLimit && (!Number.isFinite(dailyMileageLimit) || Number(dailyMileageLimit) <= 0)) {
    return { error: 'A valid daily mileage limit is required when the limit is enabled' };
  }

  if (!['excellent', 'good', 'fair'].includes(String(body.condition))) {
    return { error: 'A valid vehicle condition is required' };
  }

  if (!PARISH_CODES.includes(parishCode as typeof PARISH_CODES[number])) {
    return { error: 'A valid parish code is required' };
  }

  if (!LISTING_STATUSES.includes(status as typeof LISTING_STATUSES[number])) {
    return { error: 'A valid listing status is required' };
  }

  const blockedDatesResult = parseBlockedDates(body.blockedDates);
  if ('error' in blockedDatesResult) {
    return { error: blockedDatesResult.error };
  }

  const approvedPickupPointIds = normalizeApprovedPickupPointIds(
    parishCode as ParishCode,
    body.approvedPickupPointIds,
  );

  return {
    payload: {
      make: String(body.make).trim(),
      model: String(body.model).trim(),
      color: String(body.color).trim(),
      transmission: String(body.transmission).trim(),
      fuelType: String(body.fuelType).trim(),
      seats,
      doors,
      mileage,
      hasDailyLimit,
      dailyMileageLimit: hasDailyLimit ? dailyMileageLimit : null,
      condition: String(body.condition).trim().toLowerCase() as VehicleCondition,
      plate: String(body.plate).trim().toUpperCase(),
      chassis: String(body.chassis).trim().toUpperCase(),
      engine: String(body.engine).trim().toUpperCase(),
      parishCode: parishCode as ParishCode,
      approvedPickupPointIds,
      location: String(body.location).trim(),
      description: String(body.description ?? '').trim(),
      dailyRate,
      weeklyRate,
      status: status as ListingStatus,
      blockedDates: blockedDatesResult.blockedDates,
    } satisfies VehiclePayload,
  };
}

router.get('/', async (_req, res, next) => {
  try {
    const vehicles = await Vehicle.find({ status: 'active' })
      .populate('ownerId', 'name averageRating reviewCount')
      .sort({ updatedAt: -1 });

    res.json({ vehicles: vehicles.map(serializeVehicle) });
  } catch (err) {
    next(err);
  }
});

router.get('/:vehicleId/reviews', async (req, res, next) => {
  try {
    const vehicleId = parseVehicleId(req.params.vehicleId);
    if (!vehicleId) return res.status(400).json({ message: 'Invalid vehicle listing id' });

    const reviews = await Review.find({ vehicleId })
      .populate('reviewerId', 'name')
      .sort({ createdAt: -1 });

    res.json({ reviews: reviews.map(serializeReview) });
  } catch (err) {
    next(err);
  }
});

router.get('/mine', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const vehicles = await Vehicle.find({ ownerId: req.userId }).sort({ updatedAt: -1 });
    res.json({ vehicles: vehicles.map(serializeVehicle) });
  } catch (err) {
    next(err);
  }
});

router.get('/admin', authenticateJWT, requireRole(['Admin']), async (_req, res, next) => {
  try {
    const vehicles = await Vehicle.find()
      .populate('ownerId', 'name email')
      .sort({ updatedAt: -1 });
    res.json({ vehicles: vehicles.map(serializeVehicle) });
  } catch (err) {
    next(err);
  }
});

router.post('/', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const { payload, error } = buildVehiclePayload(req.body);
    if (error) return res.status(400).json({ message: error });

    const vehicle = await Vehicle.create({
      ownerId: req.userId,
      ...payload,
    });

    res.status(201).json({ vehicle: serializeVehicle(vehicle) });
  } catch (err) {
    next(err);
  }
});

router.put('/:vehicleId', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const vehicleId = parseVehicleId(req.params.vehicleId);
    if (!vehicleId) return res.status(400).json({ message: 'Invalid vehicle listing id' });

    const { payload, error } = buildVehiclePayload(req.body);
    if (error) return res.status(400).json({ message: error });

    const vehicle = await Vehicle.findOneAndUpdate(
      { _id: vehicleId, ownerId: req.userId },
      payload,
      { returnDocument: 'after', runValidators: true },
    );

    if (!vehicle) return res.status(404).json({ message: 'Vehicle listing not found' });
    res.json({ vehicle: serializeVehicle(vehicle) });
  } catch (err) {
    next(err);
  }
});

router.patch('/:vehicleId/status', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const vehicleId = parseVehicleId(req.params.vehicleId);
    if (!vehicleId) return res.status(400).json({ message: 'Invalid vehicle listing id' });

    const status = typeof req.body.status === 'string' ? req.body.status.trim().toLowerCase() : '';
    if (!LISTING_STATUSES.includes(status as typeof LISTING_STATUSES[number])) {
      return res.status(400).json({ message: 'A valid listing status is required' });
    }

    const vehicle = await Vehicle.findOneAndUpdate(
      { _id: vehicleId, ownerId: req.userId },
      { status },
      { returnDocument: 'after', runValidators: true },
    );

    if (!vehicle) return res.status(404).json({ message: 'Vehicle listing not found' });
    res.json({ vehicle: serializeVehicle(vehicle) });
  } catch (err) {
    next(err);
  }
});

router.patch(
  '/:vehicleId/admin-status',
  authenticateJWT,
  requireRole(['Admin']),
  async (req: AuthRequest, res, next) => {
    try {
      const vehicleId = parseVehicleId(req.params.vehicleId);
      if (!vehicleId) return res.status(400).json({ message: 'Invalid vehicle listing id' });

      const status = typeof req.body.status === 'string' ? req.body.status.trim().toLowerCase() : '';
      if (!ADMIN_MUTABLE_STATUSES.includes(status as typeof ADMIN_MUTABLE_STATUSES[number])) {
        return res.status(400).json({ message: 'Status must be active, inactive, or removed' });
      }

      const vehicle = await Vehicle.findByIdAndUpdate(
        vehicleId,
        { status },
        { returnDocument: 'after', runValidators: true },
      ).populate('ownerId', 'name email');

      if (!vehicle) return res.status(404).json({ message: 'Vehicle listing not found' });
      res.json({ vehicle: serializeVehicle(vehicle) });
    } catch (err) {
      next(err);
    }
  },
);

router.patch('/:vehicleId/availability', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const vehicleId = parseVehicleId(req.params.vehicleId);
    if (!vehicleId) return res.status(400).json({ message: 'Invalid vehicle listing id' });

    const blockedDatesResult = parseBlockedDates(req.body.blockedDates);
    if ('error' in blockedDatesResult) {
      return res.status(400).json({ message: blockedDatesResult.error });
    }

    const vehicle = await Vehicle.findOneAndUpdate(
      { _id: vehicleId, ownerId: req.userId },
      { blockedDates: blockedDatesResult.blockedDates },
      { returnDocument: 'after', runValidators: true },
    );

    if (!vehicle) return res.status(404).json({ message: 'Vehicle listing not found' });
    res.json({ vehicle: serializeVehicle(vehicle) });
  } catch (err) {
    next(err);
  }
});

router.post('/:vehicleId/photos', authenticateJWT, uploadArray('photos', 8), async (req: AuthRequest, res, next) => {
  try {
    const vehicleId = parseVehicleId(req.params.vehicleId);
    if (!vehicleId) return res.status(400).json({ message: 'Invalid vehicle listing id' });

    const vehicle = await Vehicle.findOne({ _id: vehicleId, ownerId: req.userId });
    if (!vehicle) return res.status(404).json({ message: 'Vehicle listing not found' });

    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) return res.status(400).json({ message: 'No files uploaded' });
    if (vehicle.photos.length + files.length > MAX_LISTING_PHOTOS) {
      return res.status(400).json({
        message: `A vehicle listing can include at most ${MAX_LISTING_PHOTOS} photos`,
      });
    }

    const uploadedPhotos = [];
    for (const file of files) {
      const { url, public_id } = await storeUploadedFile(file, req);
      if (url && public_id) {
        uploadedPhotos.push({ url, public_id });
      }
    }

    if (!uploadedPhotos.length) {
      return res.status(500).json({ message: 'Upload succeeded but response missing data' });
    }

    vehicle.photos.push(...uploadedPhotos);
    await vehicle.save();

    res.json({ vehicle: serializeVehicle(vehicle) });
  } catch (err) {
    next(err);
  }
});

router.delete('/:vehicleId/photos/:photoId', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const vehicleId = parseVehicleId(req.params.vehicleId);
    if (!vehicleId) return res.status(400).json({ message: 'Invalid vehicle listing id' });

    const vehicle = await Vehicle.findOne({ _id: vehicleId, ownerId: req.userId });
    if (!vehicle) return res.status(404).json({ message: 'Vehicle listing not found' });

    const photoIndex = vehicle.photos.findIndex(
      (photo: any) => String(photo._id) === req.params.photoId,
    );
    const photo = photoIndex >= 0 ? vehicle.photos[photoIndex] : null;
    if (!photo) return res.status(404).json({ message: 'Vehicle photo not found' });

    await deleteStoredFile(photo.public_id, photo.url).catch((error) => {
      console.error('Failed to delete listing photo asset:', error);
    });

    vehicle.photos.splice(photoIndex, 1);
    await vehicle.save();

    res.json({ vehicle: serializeVehicle(vehicle) });
  } catch (err) {
    next(err);
  }
});

export default router;
