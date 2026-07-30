import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../middleware/auth';
import { requirePermission } from '../middleware/rbac';
import { validate } from '../middleware/validate';
import { createReservationSchema, updateReservationSchema } from '../schemas';
import { notifyRestaurant } from '../lib/realtime';

const router = Router();
router.use(requireAuth);

router.get('/', requirePermission('tables:read'), async (req, res) => {
  const reservations = await prisma.reservation.findMany({
    where: { restaurantId: req.auth!.restaurantId! },
    orderBy: { reservedFor: 'asc' },
    include: { table: true, customer: true },
  });
  res.json(reservations);
});

router.post('/', requirePermission('tables:write'), validate(createReservationSchema), async (req, res) => {
  const reservation = await prisma.reservation.create({ data: { ...req.body, restaurantId: req.auth!.restaurantId! } });
  if (reservation.tableId) await prisma.table.update({ where: { id: reservation.tableId }, data: { state: 'RESERVED' } });
  notifyRestaurant(req.auth!.restaurantId!, 'reservations');
  res.status(201).json(reservation);
});

router.patch('/:id', requirePermission('tables:write'), validate(updateReservationSchema), async (req, res) => {
  const updated = await prisma.reservation.update({ where: { id: req.params.id }, data: req.body });
  if (updated.status === 'SEATED' && updated.tableId) await prisma.table.update({ where: { id: updated.tableId }, data: { state: 'OCCUPIED' } });
  if ((updated.status === 'CANCELLED' || updated.status === 'NO_SHOW') && updated.tableId) await prisma.table.update({ where: { id: updated.tableId }, data: { state: 'FREE' } });
  notifyRestaurant(req.auth!.restaurantId!, 'reservations');
  res.json(updated);
});

export default router;
