import mongoose, { Schema } from 'mongoose';

export type NotificationType = 'booking' | 'chat' | 'payment' | 'claim' | 'payout' | 'review' | 'account';

export interface INotification {
  recipientId: mongoose.Types.ObjectId;
  title: string;
  body: string;
  type: NotificationType;
  unread: boolean;
  bookingId?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const NotificationSchema = new Schema<INotification>(
  {
    recipientId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    title: { type: String, required: true, trim: true },
    body: { type: String, required: true, trim: true },
    type: {
      type: String,
      enum: ['booking', 'chat', 'payment', 'claim', 'payout', 'review', 'account'],
      required: true,
      index: true,
    },
    unread: { type: Boolean, default: true, index: true },
    bookingId: { type: Schema.Types.ObjectId, ref: 'Booking', default: null },
  },
  { timestamps: true },
);

NotificationSchema.index({ recipientId: 1, createdAt: -1 });

export const Notification = mongoose.model<INotification>('Notification', NotificationSchema);
export default Notification;
