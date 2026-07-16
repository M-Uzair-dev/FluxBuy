import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';

@Injectable()
export class PaymentService {
  constructor(private readonly prisma: PrismaService) {}
  private readonly failureRate = 0.2; // Fails 20% of the times.
  private readonly delayMs = 1000; // min 1s of delay
  private readonly delayBuffer = 3000; // at max 3s of buffer in each delay

  async callPaymentProvider(expireDate: Date) {
    return new Promise((resolve) => {
      setTimeout(
        async () => {
          if (
            Math.random() < this.failureRate ||
            new Date(expireDate) < new Date()
          ) {
            resolve(false);
          } else resolve(true);
        },
        this.delayMs + Math.random() * this.delayBuffer,
      );
    });
  }

  async chargeCard(
    cardNumber: string,
    cvc: number,
    expireDate: Date,
    amount: number,
    orderId: string,
  ): Promise<'FAILED' | 'PAID' | 'PENDING'> {
    let record;
    try {
      record = await this.prisma.payment.create({
        data: {
          amount,
          idempotencyKey: orderId,
          orderId: orderId,
        },
      });
    } catch (e: any) {
      if (e.code === 'P2002') {
        const existingPayment = await this.prisma.payment.findUnique({
          where: { orderId: orderId },
        });
        if (existingPayment?.status == 'PAID') {
          return 'PAID';
        } else if (existingPayment?.status == 'PENDING') return 'PENDING';
        record = existingPayment;
      } else {
        throw new InternalServerErrorException(
          'Something went wrong while creating payment.',
        );
      }
    }

    const success = await this.callPaymentProvider(expireDate);

    if (success) {
      if (record) {
        await this.prisma.payment.update({
          where: {
            orderId,
          },
          data: {
            status: 'PAID',
          },
        });
        return 'PAID';
      } else {
        await this.prisma.payment.create({
          data: {
            amount,
            idempotencyKey: orderId,
            orderId: orderId,
            status: 'PAID',
          },
        });
        return 'PAID';
      }
    }
    await this.prisma.payment.update({
      where: {
        orderId,
      },
      data: {
        status: 'FAILED',
      },
    });
    return 'FAILED';
  }
}
