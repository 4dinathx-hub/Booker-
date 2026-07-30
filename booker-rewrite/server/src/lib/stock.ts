import { prisma } from './prisma';

// The P0 gap fix: when an order is billed, walk every OrderItem's
// RecipeIngredient rows and deduct inventory accordingly, writing a
// StockAdjustment row for each deduction so it's auditable. Called from
// routes/orders.ts when an order transitions into BILLED status.
//
// Runs inside the same Prisma transaction as the order status update where
// possible, so a failed deduction rolls back the bill transition too —
// stock accuracy is treated as a hard requirement, not best-effort.
export async function deductStockForOrder(orderId: string, tx: typeof prisma = prisma) {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { items: { include: { menuItem: { include: { recipeItems: true } } } } },
  });

  for (const orderItem of order.items) {
    for (const ingredient of orderItem.menuItem.recipeItems) {
      const totalDeduction = Number(ingredient.quantityPerUnit) * orderItem.quantity;

      await tx.inventoryItem.update({
        where: { id: ingredient.inventoryItemId },
        data: { stock: { decrement: totalDeduction } },
      });

      await tx.stockAdjustment.create({
        data: {
          inventoryItemId: ingredient.inventoryItemId,
          changeQty: -totalDeduction,
          reason: 'SALE',
          refType: 'ORDER',
          refId: orderId,
          note: `Auto-deducted for ${orderItem.quantity}x order item`,
        },
      });
    }
  }
}
