import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { validate } from '../middleware/validate';
import { rateLimit } from '../middleware/rateLimit';
import { guestOrderSchema, submitFeedbackSchema } from '../schemas';
import { notifyRestaurant } from '../lib/realtime';

// No requireAuth here by design — this is the public /order/:restaurantId/:tableId
// surface a diner reaches by scanning a table QR code. Every route is scoped
// to a specific, guessable-but-harmless restaurantId+tableId pair and rate
// limited; it never returns anything beyond that table's own menu/order.
const router = Router({ mergeParams: true });
router.use(rateLimit(30, 60_000)); // 30 requests/min per IP per route group

// View-only digital menu — no table context, no ordering. For a QR code
// that just needs to show the menu (flyers, Instagram bio link, a QR at
// the entrance) rather than a specific table's order-here flow.
router.get('/:restaurantId/menu', async (req, res) => {
  const { restaurantId } = req.params;
  const restaurant = await prisma.restaurant.findUnique({ where: { id: restaurantId }, select: { id: true, name: true, city: true } });
  if (!restaurant) return res.status(404).json({ error: 'Restaurant not found' });

  const categories = await prisma.menuCategory.findMany({
    where: { restaurantId, items: { some: { isAvailable: true } } },
    orderBy: { sortOrder: 'asc' },
    include: { items: { where: { isAvailable: true } } },
  });
  res.json({ restaurant, categories });
});

router.get('/:restaurantId/:tableId/menu', async (req, res) => {
  const { restaurantId, tableId } = req.params;
  const table = await prisma.table.findFirst({ where: { id: tableId, restaurantId } });
  if (!table) return res.status(404).json({ error: 'Table not found' });

  const categories = await prisma.menuCategory.findMany({
    where: { restaurantId, items: { some: { isAvailable: true } } },
    orderBy: { sortOrder: 'asc' },
    include: { items: { where: { isAvailable: true }, include: { modifierGroups: { include: { modifierGroup: { include: { modifiers: true } } } } } } },
  });
  res.json({ table, categories });
});

router.post('/:restaurantId/:tableId/order', validate(guestOrderSchema), async (req, res) => {
  const { restaurantId, tableId } = req.params;
  const table = await prisma.table.findFirst({ where: { id: tableId, restaurantId } });
  if (!table) return res.status(404).json({ error: 'Table not found' });

  const menuItems = await prisma.menuItem.findMany({ where: { id: { in: req.body.items.map((i: any) => i.menuItemId) }, restaurantId, isAvailable: true } });
  const byId = new Map(menuItems.map((m) => [m.id, m]));
  const lineItems = req.body.items.map((input: any) => {
    const item = byId.get(input.menuItemId);
    if (!item) throw new Error('Item unavailable');
    return { menuItemId: item.id, quantity: input.quantity, priceEach: item.price, notes: input.notes };
  });
  const total = lineItems.reduce((s: number, i: any) => s + i.priceEach * i.quantity, 0);

  const order = await prisma.order.create({
    data: { restaurantId, tableId, type: 'DINE_IN', channel: 'WEBSITE', total, items: { create: lineItems } },
  });
  await prisma.table.update({ where: { id: tableId }, data: { state: 'OCCUPIED' } });
  notifyRestaurant(restaurantId, 'orders');
  notifyRestaurant(restaurantId, 'kitchen');
  res.status(201).json({ orderId: order.id });
});

router.get('/:restaurantId/:tableId/order/:orderId/status', async (req, res) => {
  const order = await prisma.order.findFirst({
    where: { id: req.params.orderId, restaurantId: req.params.restaurantId, tableId: req.params.tableId },
    select: { status: true, total: true },
  });
  if (!order) return res.status(404).json({ error: 'Order not found' });
  res.json(order);
});

router.post('/:restaurantId/:tableId/service-request', async (req, res) => {
  const { restaurantId, tableId } = req.params;
  const { type } = req.body as { type: 'CALL_WAITER' | 'REQUEST_BILL' };
  const table = await prisma.table.findFirst({ where: { id: tableId, restaurantId } });
  if (!table) return res.status(404).json({ error: 'Table not found' });

  const request = await prisma.serviceRequest.create({ data: { restaurantId, tableId, type } });
  notifyRestaurant(restaurantId, 'service');
  res.status(201).json(request);
});

router.post('/:restaurantId/:tableId/feedback', validate(submitFeedbackSchema), async (req, res) => {
  const { restaurantId, tableId } = req.params;
  const table = await prisma.table.findFirst({ where: { id: tableId, restaurantId } });
  if (!table) return res.status(404).json({ error: 'Table not found' });

  const { rating, comment, phone } = req.body;
  const customer = phone ? await prisma.customer.findFirst({ where: { restaurantId, phone } }) : null;

  const feedback = await prisma.feedback.create({
    data: { restaurantId, rating, comment, customerId: customer?.id },
  });
  res.status(201).json({ id: feedback.id });
});

export default router;
