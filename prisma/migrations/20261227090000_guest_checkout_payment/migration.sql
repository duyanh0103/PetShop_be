-- AlterEnum
ALTER TYPE "PaymentMethod" ADD VALUE 'BANK_TRANSFER';

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('UNPAID', 'PAID', 'REFUNDED');

-- AlterTable
ALTER TABLE "Order" ALTER COLUMN "userId" DROP NOT NULL,
ADD COLUMN     "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'UNPAID',
ADD COLUMN     "paidAt" TIMESTAMP(3),
ADD COLUMN     "paymentSource" TEXT,
ADD COLUMN     "cancelReason" TEXT,
ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "clientIp" TEXT;

-- Completed orders were paid on delivery (COD).
UPDATE "Order" SET "paymentStatus" = 'PAID', "paidAt" = "updatedAt", "paymentSource" = 'COD' WHERE "status" = 'COMPLETED';

-- CreateIndex
CREATE INDEX "Order_shippingPhone_status_idx" ON "Order"("shippingPhone", "status");
