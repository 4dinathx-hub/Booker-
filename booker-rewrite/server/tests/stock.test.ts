import { describe, it, expect, vi } from 'vitest';
import { deductStockForOrder } from '../src/lib/stock';

// Builds a minimal fake Prisma client covering only what deductStockForOrder
// touches (order.findUniqueOrThrow, inventoryItem.update, stockAdjustment.create).
// This tests the deduction math and audit-trail shape without a live DB.
function fakeTx(order: any) {
  const inventoryUpdates: any[] = [];
  const stockAdjustments: any[] = [];

  return {
    order: { findUniqueOrThrow: vi.fn().mockResolvedValue(order) },
    inventoryItem: {
      update: vi.fn().mockImplementation(async (args: any) => {
        inventoryUpdates.push(args);
        return args;
      }),
    },
    stockAdjustment: {
      create: vi.fn().mockImplementation(async (args: any) => {
        stockAdjustments.push(args.data);
        return args.data;
      }),
    },
    _inventoryUpdates: inventoryUpdates,
    _stockAdjustments: stockAdjustments,
  };
}

describe('deductStockForOrder', () => {
  it('deducts quantityPerUnit * orderItem.quantity for each recipe ingredient', async () => {
    const order = {
      id: 'order-1',
      items: [
        {
          quantity: 3,
          menuItem: {
            recipeItems: [
              { inventoryItemId: 'inv-bun', quantityPerUnit: 2 },
              { inventoryItemId: 'inv-patty', quantityPerUnit: 1 },
            ],
          },
        },
      ],
    };
    const tx = fakeTx(order);

    await deductStockForOrder('order-1', tx as any);

    expect(tx._inventoryUpdates).toEqual([
      { where: { id: 'inv-bun' }, data: { stock: { decrement: 6 } } },
      { where: { id: 'inv-patty' }, data: { stock: { decrement: 3 } } },
    ]);
    expect(tx._stockAdjustments).toHaveLength(2);
    expect(tx._stockAdjustments[0]).toMatchObject({
      inventoryItemId: 'inv-bun',
      changeQty: -6,
      reason: 'SALE',
      refType: 'ORDER',
      refId: 'order-1',
    });
  });

  it('sums deductions across multiple order items sharing an ingredient', async () => {
    const sharedIngredient = { inventoryItemId: 'inv-cheese', quantityPerUnit: 0.5 };
    const order = {
      id: 'order-2',
      items: [
        { quantity: 2, menuItem: { recipeItems: [sharedIngredient] } },
        { quantity: 4, menuItem: { recipeItems: [sharedIngredient] } },
      ],
    };
    const tx = fakeTx(order);

    await deductStockForOrder('order-2', tx as any);

    // Two separate order items → two separate deduction calls (1 and 2 units),
    // not merged into one — each is its own auditable StockAdjustment row.
    expect(tx._inventoryUpdates).toEqual([
      { where: { id: 'inv-cheese' }, data: { stock: { decrement: 1 } } },
      { where: { id: 'inv-cheese' }, data: { stock: { decrement: 2 } } },
    ]);
  });

  it('does nothing for items with no recipe configured', async () => {
    const order = { id: 'order-3', items: [{ quantity: 1, menuItem: { recipeItems: [] } }] };
    const tx = fakeTx(order);

    await deductStockForOrder('order-3', tx as any);

    expect(tx._inventoryUpdates).toHaveLength(0);
    expect(tx._stockAdjustments).toHaveLength(0);
  });
});
