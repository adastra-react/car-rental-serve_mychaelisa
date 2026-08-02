import mongoose, { Schema } from 'mongoose';

export type ListingStatus = 'draft' | 'active' | 'inactive' | 'removed';
export type VehicleCondition = 'excellent' | 'good' | 'fair';
export type ParishCode =
  | 'KIN'
  | 'STA'
  | 'STT'
  | 'POR'
  | 'SMY'
  | 'SAN'
  | 'TRL'
  | 'SJM'
  | 'HAN'
  | 'WES'
  | 'SEL'
  | 'MAN'
  | 'CLA'
  | 'SCA';
const BLOCKED_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LISTING_PHOTOS = 8;

export interface IVehiclePhoto {
  url: string;
  public_id: string;
}

export interface IVehicle {
  ownerId: mongoose.Types.ObjectId;
  make: string;
  model: string;
  color: string;
  transmission: string;
  fuelType: string;
  seats: number;
  doors: number;
  mileage: number;
  hasDailyLimit: boolean;
  dailyMileageLimit?: number | null;
  condition: VehicleCondition;
  plate: string;
  chassis: string;
  engine: string;
  parishCode?: ParishCode | null;
  approvedPickupPointIds: string[];
  location: string;
  description?: string;
  dailyRate: number;
  weeklyRate: number;
  status: ListingStatus;
  photos: IVehiclePhoto[];
  blockedDates: string[];
  averageRating: number;
  reviewCount: number;
  createdAt: Date;
  updatedAt: Date;
}

const VehiclePhotoSchema = new Schema<IVehiclePhoto>(
  {
    url: { type: String, required: true },
    public_id: { type: String, required: true },
  },
  { _id: true },
);

const VehicleSchema = new Schema<IVehicle>(
  {
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    make: { type: String, required: true, trim: true },
    model: { type: String, required: true, trim: true },
    color: { type: String, required: true, trim: true },
    transmission: { type: String, required: true, trim: true },
    fuelType: { type: String, required: true, trim: true },
    seats: { type: Number, required: true, min: 1 },
    doors: { type: Number, required: true, min: 1 },
    mileage: { type: Number, required: true, min: 0 },
    hasDailyLimit: { type: Boolean, default: false },
    dailyMileageLimit: { type: Number, default: null, min: 0 },
    condition: {
      type: String,
      enum: ['excellent', 'good', 'fair'],
      required: true,
    },
    plate: { type: String, required: true, trim: true, uppercase: true },
    chassis: { type: String, required: true, trim: true, uppercase: true },
    engine: { type: String, required: true, trim: true, uppercase: true },
    parishCode: {
      type: String,
      enum: ['KIN', 'STA', 'STT', 'POR', 'SMY', 'SAN', 'TRL', 'SJM', 'HAN', 'WES', 'SEL', 'MAN', 'CLA', 'SCA'],
      default: null,
      index: true,
    },
    approvedPickupPointIds: {
      type: [String],
      default: [],
    },
    location: { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    dailyRate: { type: Number, required: true, min: 0 },
    weeklyRate: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      enum: ['draft', 'active', 'inactive', 'removed'],
      default: 'draft',
      index: true,
    },
    photos: {
      type: [VehiclePhotoSchema],
      default: [],
      validate: {
        validator: (photos: IVehiclePhoto[]) => photos.length <= MAX_LISTING_PHOTOS,
        message: `A vehicle listing can include at most ${MAX_LISTING_PHOTOS} photos`,
      },
    },
    blockedDates: {
      type: [String],
      default: [],
      validate: {
        validator: (blockedDates: string[]) =>
          blockedDates.every((blockedDate) => BLOCKED_DATE_PATTERN.test(blockedDate)),
        message: 'Blocked dates must use the YYYY-MM-DD format',
      },
    },
    averageRating: { type: Number, default: 0, min: 0, max: 5 },
    reviewCount: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true },
);

export const Vehicle = mongoose.model<IVehicle>('Vehicle', VehicleSchema);
export default Vehicle;
