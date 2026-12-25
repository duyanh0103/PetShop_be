-- AlterEnum
ALTER TYPE "OrderStatus" ADD VALUE 'PREPARING';

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "flavorsConfirmedAt" TIMESTAMP(3),
ADD COLUMN     "mixNote" TEXT;

-- CreateTable
CREATE TABLE "OrderItemFlavor" (
    "id" TEXT NOT NULL,
    "orderItemId" TEXT NOT NULL,
    "productId" TEXT,
    "flavorName" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,

    CONSTRAINT "OrderItemFlavor_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OrderItemFlavor_productId_idx" ON "OrderItemFlavor"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderItemFlavor_orderItemId_productId_key" ON "OrderItemFlavor"("orderItemId", "productId");

-- AddForeignKey
ALTER TABLE "OrderItemFlavor" ADD CONSTRAINT "OrderItemFlavor_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "OrderItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItemFlavor" ADD CONSTRAINT "OrderItemFlavor_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;
