import express from 'express';
import { APPROVED_PICKUP_POINTS } from '../config/pickupPoints';

const router = express.Router();

router.get('/', (_req, res) => {
  res.json({ pickupPoints: APPROVED_PICKUP_POINTS });
});

export default router;
