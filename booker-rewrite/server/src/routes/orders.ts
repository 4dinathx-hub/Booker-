import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../middleware/auth';
import { requirePermission } from '../middleware/rbac';
import { validate } from '../middleware/validate';
import {
  createOrderSchema, addOrderItemsSchema, updateOrderStatusSchema, payOrderSchema, refundOrderSchema,
} from '../schemas';
import { recordAudit } from '../lib/audit';
import { notifyRestaurant } from '../lib/realtime';
import { deductStockForOrder } from '../lib/stock';

const router = Router();
router.use(requireAuth);

// Computes line totals + per-line tax using the menu item's TaxClass (falls
// back to the branch's flat gstRate if no TaxClass is assigned — keeps
// existing restaurants working without forcing them to configure tax
// classes on day one).
async function priceItems(restaurantId: string, items: { menuItemId: string; quantity: number; modifierChoices?: any[]; notes?: string }[]) {
  const menuItems = await prisma.menuItem.findMany({
    where: { id: { in: items.map((i) => i.menuItemId) } },
    include: { taxClass: true },
  });
  const branch = await prisma.restaurant.findUniqueOrThrow({ where: { id: restaurantId } });
  const byId = new Map(menuItems.map((m) => [m.id, m]));

  let subtotal = 0;   // sum of raw line amounts (price * qty), pre-any-tax-adjustment
  let totalTax = 0;   // informational tax breakdown (embedded for inclusive, added for exclusive)
  let payableTotal = 0; // what the customer actually owes for these lines
  const lineItems = items.map((input) => {
    const menuItem = byId.get(input.menuItemId);
    if (!menuItem) throw new Error(`Menu item ${input.menuItemId} not found`);
    const modifierTotal = (input.modifierChoices ?? []).reduce((sum, m) => sum + (m.priceDelta ?? 0), 0);
    const priceEach = menuItem.price + modifierTotal;
    const lineTotal = priceEach * input.quantity;

    const cgst = menuItem.taxClass ? Number(menuItem.taxClass.cgstRate) : branch.gstRate / 2;
    const sgst = menuItem.taxClass ? Number(menuItem.taxClass.sgstRate) : branch.gstRate / 2;
    const rate = (cgst + sgst) / 100;
    const taxInclusive = menuItem.taxClass ? menuItem.taxClass.isTaxInclusive : true;
    // Inclusive: tax is already inside lineTotal, so the line is payable as-is.
    // Exclusive: tax is added on top of lineTotal to get what's payable.
    const lineTax = taxInclusive ? lineTotal - lineTotal / (1 + rate) : lineTotal * rate;
    const linePayable = taxInclusive ? lineTotal : lineTotal + lineTax;

    subtotal += lineTotal;
    totalTax += lineTax;
    payableTotal += linePayable;
    return { menuItemId: input.menuItemId, quantity: input.quantity, priceEach, taxAmount: lineTax, modifierChoices: input.modifierChoices ?? null, notes: (input as any).notes ?? null };
  });

  return { lineItems, subtotal, totalTax, payableTotal };
}

async function applyCoupon(restaurantId: string, code: string | undefined, subtotal: number) {
  if (!code) return { coupon: null, discount: 0 };
  const coupon = await prisma.coupon.findFirst({ where: { restaurantId, code, isActive: true } });
  if (!coupon) throw new Error('Invalid or inactive coupon code');
  if (coupon.expiresAt && coupon.expiresAt < new Date()) throw new Error('Coupon has expired');
  const discount = coupon.discountType === 'PERCENT' ? (subtotal * Number(coupon.discountValue)) / 100 : Number(coupon.discountValue);
  return { coupon, discount: Math.min(discount, subtotal) };
}

router.get('/', requirePermission('orders:read'), async (req, res) => {
  const { status } = req.query as { status?: string };
  const orders = await prisma.order.findMany({
    where: { restaurantId: req.auth!.restaurantId!, ...(status ? { status: status as any } : {}) },
    orderBy: { createdAt: 'desc' },
    include: { items: { include: { menuItem: true } }, table: true, payments: true },
    take: 200,
  });
  res.json(orders);
});

router.get('/:id', requirePermission('orders:read'), async (req, res) => {
  const order = await prisma.order.findFirst({
    where: { id: req.params.id, restaurantId: req.auth!.restaurantId! },
    include: { items: { include: { menuItem: true } }, table: true, payments: true, couponRedemption: { include: { coupon: true } } },
  });
  if (!order) return res.status(404).json({ error: 'Order not found' });
  res.json(order);
});

router.post('/', requirePermission('orders:write'), validate(createOrderSchema), async (req, res) => {
  const { tableId, type, channel, items, customerId, couponCode } = req.body;
  const restaurantId = req.auth!.restaurantId!;

  try {
    const { lineItems, subtotal, totalTax, payableTotal } = await priceItems(restaurantId, items);
    const { coupon, discount } = await applyCoupon(restaurantId, couponCode, payableTotal);
    const total = Math.round(payableTotal - discount);

    const order = await prisma.$transaction(async (tx) => {
      const created = await tx.order.create({
        data: {
          restaurantId, tableId, type, channel, total,
          discountAmount: discount, taxAmount: totalTax,
          createdById: req.auth!.actorType === 'EMPLOYEE' ? req.auth!.sub : null,
          items: { create: lineItems },
        },
        include: { items: true },
      });
      if (coupon) {
        await tx.couponRedemption.create({ data: { couponId: coupon.id, orderId: created.id, discountApplied: discount } });
        await tx.coupon.update({ where: { id: coupon.id }, data: { timesUsed: { increment: 1 } } });
      }
      if (tableId) await tx.table.update({ where: { id: tableId }, data: { state: 'OCCUPIED' } });
      return created;
    });

    notifyRestaurant(restaurantId, 'orders');
    notifyRestaurant(restaurantId, 'kitchen');
    res.status(201).json(order);
  } catch (err: any) {
    res.status(400).json({ error: err.message ?? 'Failed to create order' });
  }
});

router.post('/:id/items', requirePermission('orders:write'), validate(addOrderItemsSchema), async (req, res) => {
  const restaurantId = req.auth!.restaurantId!;
  const order = await prisma.order.findFirst({ where: { id: req.params.id, restaurantId } });
  if (!order) return res.status(404).json({ error: 'Order not found' });

  const { lineItems, totalTax, payableTotal } = await priceItems(restaurantId, req.body.items);
  const updated = await prisma.order.update({
    where: { id: order.id },
    data: {
      items: { create: lineItems },
      total: { increment: Math.round(payableTotal) },
      taxAmount: { increment: totalTax },
    },
    include: { items: true },
  });
  notifyRestaurant(restaurantId, 'orders');
  notifyRestaurant(restaurantId, 'kitchen');
  res.json(updated);
});

// Kitchen + front-of-house status transitions (NEW -> PREPARING -> READY -> SERVED -> BILLED, or HELD/CANCELLED/VOIDED)
router.patch('/:id/status', requirePermission('orders:write'), validate(updateOrderStatusSchema), async (req, res) => {
  const restaurantId = req.auth!.restaurantId!;
  const order = await prisma.order.findFirst({ where: { id: req.params.id, restaurantId } });
  if (!order) return res.status(404).json({ error: 'Order not found' });

  const { status, reason } = req.body;

  if (status === 'VOIDED') return res.status(400).json({ error: 'Use POST /:id/void for voiding a settled order' });

  const data: any = { status };
  if (status === 'SERVED') data.servedAt = new Date();
  if (status === 'CANCELLED' && reason) data.refundReason = reason;

  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.order.update({ where: { id: order.id }, data });
    if (status === 'BILLED') {
      await deductStockForOrder(order.id, tx as any);
      if (order.tableId) await tx.table.update({ where: { id: order.tableId }, data: { state: 'FREE' } });
    }
    return result;
  });

  notifyRestaurant(restaurantId, 'orders');
  notifyRestaurant(restaurantId, 'kitchen');
  res.json(updated);
});

// Records payment(s) against an order and marks it BILLED (with stock deduction).
router.post('/:id/pay', requirePermission('orders:write'), validate(payOrderSchema), async (req, res) => {
  const restaurantId = req.auth!.restaurantId!;
  const order = await prisma.order.findFirst({ where: { id: req.params.id, restaurantId }, include: { payments: true } });
  if (!order) return res.status(404).json({ error: 'Order not found' });

  const paidSoFar = order.payments.reduce((s, p) => s + p.amount, 0);
  const newPayments = req.body.payments as { method: any; amount: number }[];
  const newTotal = paidSoFar + newPayments.reduce((s, p) => s + p.amount, 0);
  const fullyPaid = newTotal >= order.total;

  const updated = await prisma.$transaction(async (tx) => {
    await tx.payment.createMany({ data: newPayments.map((p) => ({ orderId: order.id, method: p.method, amount: p.amount })) });
    const result = await tx.order.update({ where: { id: order.id }, data: { status: fullyPaid ? 'BILLED' : 'PARTIALLY_PAID' } });
    if (fullyPaid) {
      await deductStockForOrder(order.id, tx as any);
      if (order.tableId) await tx.table.update({ where: { id: order.tableId }, data: { state: 'FREE' } });
    }
    return result;
  });

  notifyRestaurant(restaurantId, 'orders');
  res.json(updated);
});

router.post('/:id/void', requirePermission('orders:void'), async (req, res) => {
  const restaurantId = req.auth!.restaurantId!;
  const order = await prisma.order.findFirst({ where: { id: req.params.id, restaurantId } });
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.status !== 'BILLED') return res.status(400).json({ error: 'Only a billed order can be voided; use status update to cancel an unbilled one' });

  const updated = await prisma.order.update({
    where: { id: order.id },
    data: { status: 'VOIDED', voidedByName: req.auth!.name, voidedAt: new Date() },
  });
  await recordAudit({ restaurantId, actor: req.auth!, action: 'ORDER_VOIDED', entityType: 'Order', entityId: order.id, before: { status: order.status }, after: { status: 'VOIDED' } });
  notifyRestaurant(restaurantId, 'orders');
  res.json(updated);
});

router.post('/:id/refund', requirePermission('orders:refund'), validate(refundOrderSchema), async (req, res) => {
  const restaurantId = req.auth!.restaurantId!;
  const order = await prisma.order.findFirst({ where: { id: req.params.id, restaurantId } });
  if (!order) return res.status(404).json({ error: 'Order not found' });

  const { amount, reason } = req.body;
  const updated = await prisma.order.update({
    where: { id: order.id },
    data: { refundedAmount: { increment: amount }, refundReason: reason, status: amount >= order.total ? 'REFUNDED' : order.status },
  });
  await recordAudit({ restaurantId, actor: req.auth!, action: 'ORDER_REFUNDED', entityType: 'Order', entityId: order.id, after: { amount, reason } });
  notifyRestaurant(restaurantId, 'orders');
  res.json(updated);
});

export default router;
