import mongoose, { Schema } from 'mongoose';

export interface IReview {
  bookingId: mongoose.Types.ObjectId;
  vehicleId: mongoose.Types.ObjectId;
  reviewerId: mongoose.Types.ObjectId;
  revieweeId: mongoose.Types.ObjectId;
  rating: number;
  comment: string;
  tags: string[];
  createdAt: Date;
  updatedAt: Date;
}

const ReviewSchema = new Schema<IReview>(
  {
    bookingId: { type: Schema.Types.ObjectId, ref: 'Booking', required: true, index: true },
    vehicleId: { type: Schema.Types.ObjectId, ref: 'Vehicle', required: true, index: true },
    reviewerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    revieweeId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    rating: { type: Number, required: true, min: 1, max: 5 },
    comment: { type: String, default: '', trim: true },
    tags: { type: [String], default: [] },
  },
  { timestamps: true },
);

ReviewSchema.index({ bookingId: 1, reviewerId: 1 }, { unique: true });
ReviewSchema.index({ vehicleId: 1, createdAt: -1 });
ReviewSchema.index({ revieweeId: 1, createdAt: -1 });

export const Review = mongoose.model<IReview>('Review', ReviewSchema);
export default Review;
