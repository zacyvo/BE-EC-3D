import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { createHash } from 'crypto';
import { AddressInfo } from 'net';
import { Model, Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { HttpExceptionFilter } from '../common/http-exception.filter';
import { ResponseInterceptor } from '../common/response.interceptor';
import {
  Order,
  OrderDocument,
  OrderStatus,
  PaymentConfirmationSource,
  PaymentMethod,
  PaymentStatus,
  PaymentVerificationStatus,
} from '../orders/schemas/order.schema';
import { OrderVersion, OrderVersionDocument } from '../orders/schemas/order-version.schema';
import { paymentReferenceFor } from './bank-transfer.service';
import { PAYMENT_WEBHOOK_API_KEY_HASH_ENV } from './payment-webhook.guard';
import { PaymentsModule } from './payments.module';
import { PaymentEvent, PaymentEventDocument, PaymentEventResult } from './schemas/payment-event.schema';

/** POST /api/v1/webhooks/payment over real HTTP: the real PaymentsModule with the same global
 * pipe / filter / interceptor as main.ts, on an in-memory MongoDB. */
jest.setTimeout(60_000);

const API_KEY = 'lgpay_test-key-0123456789';
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

let mongod: MongoMemoryServer;
let app: INestApplication;
let url: string;
let OrderModel: Model<OrderDocument>;
let VersionModel: Model<OrderVersionDocument>;
let EventModel: Model<PaymentEventDocument>;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: process.env.MONGOMS_VERSION ?? '5.0.19' } });
  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      MongooseModule.forRoot(mongod.getUri()),
      ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }]),
      PaymentsModule,
    ],
  }).compile();
  app = module.createNestApplication();
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());
  await app.listen(0, '127.0.0.1');
  url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1/webhooks/payment`;

  OrderModel = app.get(getModelToken(Order.name));
  VersionModel = app.get(getModelToken(OrderVersion.name));
  EventModel = app.get(getModelToken(PaymentEvent.name));
  await Promise.all([OrderModel.init(), EventModel.init()]);
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

afterAll(async () => {
  delete process.env[PAYMENT_WEBHOOK_API_KEY_HASH_ENV];
  await app?.close();
  await mongod?.stop();
});

beforeEach(async () => {
  process.env[PAYMENT_WEBHOOK_API_KEY_HASH_ENV] = sha256(API_KEY);
  await Promise.all([OrderModel.deleteMany({}), VersionModel.deleteMany({}), EventModel.deleteMany({})]);
});

async function makeOrder(extra: Partial<Order> = {}, method = PaymentMethod.BANK_TRANSFER): Promise<OrderDocument> {
  const _id = new Types.ObjectId();
  const total = 490000;
  return OrderModel.create({
    _id,
    userId: new Types.ObjectId(),
    items: [],
    shippingInfo: { recipientName: 'Người nhận', phone: '0912345689', street: '1 Lê Lợi', ward: 'Bến Thành', city: 'TP.HCM' },
    subtotal: total,
    total,
    paymentMethod: method,
    ...(method === PaymentMethod.BANK_TRANSFER
      ? {
          payment: {
            status: PaymentStatus.PENDING_PAYMENT,
            reference: paymentReferenceFor(_id.toString()),
            amount: total,
            currency: 'VND',
            bankAccount: { bankBin: '970436', bankName: 'Vietcombank', accountNumber: '0011001932418', accountName: 'LUXE GLOW' },
            verificationStatus: PaymentVerificationStatus.NOT_REPORTED,
            history: [],
          },
        }
      : {}),
    ...extra,
  });
}

async function call(body: unknown, headers: Record<string, string> = { 'X-Api-Key': API_KEY }) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

describe('POST /webhooks/payment', () => {
  it('marks the order PAID and moves it to PROCESSING, with history, version and event', async () => {
    const order = await makeOrder();
    const reference = order.payment!.reference;

    const res = await call({ orderId: reference });
    expect(res).toEqual({
      status: 200,
      body: {
        success: true,
        data: { orderId: reference, result: 'SUCCESS', paymentStatus: 'PAID', orderStatus: 'PROCESSING', amount: 490000 },
      },
    });

    const saved = (await OrderModel.findById(order._id))!;
    expect(saved.status).toBe(OrderStatus.PROCESSING);
    expect(saved.paidAmount).toBe(490000);
    expect(saved.payment).toMatchObject({
      status: PaymentStatus.PAID,
      confirmationSource: PaymentConfirmationSource.WEBHOOK,
      confirmedBy: 'webhook:payment',
    });
    expect(saved.payment!.history.at(-1)).toMatchObject({ action: 'CONFIRMED', byType: 'system', source: 'WEBHOOK' });
    expect((await VersionModel.findOne({ orderId: order._id }))!.changeNote).toContain('(Webhook)');
    expect(await EventModel.findOne({ orderId: order._id })).toMatchObject({ source: 'WEBHOOK', result: PaymentEventResult.SUCCESS });
  });

  it('accepts a lowercased code (some banks rewrite the description)', async () => {
    const order = await makeOrder();
    const res = await call({ orderId: ` ${order.payment!.reference.toLowerCase()} ` });
    expect(res.body.data).toMatchObject({ orderId: order.payment!.reference, result: 'SUCCESS' });
  });

  it('answers 200 ALREADY_PAID to a retry and changes nothing', async () => {
    const order = await makeOrder();
    await call({ orderId: order.payment!.reference });
    const before = (await OrderModel.findById(order._id))!;

    const res = await call({ orderId: order.payment!.reference });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ result: 'ALREADY_PAID', paymentStatus: 'PAID' });
    expect((await OrderModel.findById(order._id))!.toObject()).toEqual(before.toObject());
  });

  it('confirms once when the same call arrives several times at once', async () => {
    const order = await makeOrder();
    const results = await Promise.all(Array.from({ length: 5 }, () => call({ orderId: order.payment!.reference })));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(results.filter((r) => r.body.data.result === 'SUCCESS')).toHaveLength(1);
    expect((await OrderModel.findById(order._id))!.payment!.history).toHaveLength(1);
  });

  it('rejects a missing or wrong API key — and the hash itself — without touching the order', async () => {
    const order = await makeOrder();
    const body = { orderId: order.payment!.reference };
    expect((await call(body, {})).status).toBe(401);
    expect((await call(body, { 'X-Api-Key': 'wrong' })).status).toBe(401);
    expect((await call(body, { 'X-Api-Key': sha256(API_KEY) })).status).toBe(401);
    expect((await OrderModel.findById(order._id))!.payment!.status).toBe(PaymentStatus.PENDING_PAYMENT);
    expect(await EventModel.countDocuments()).toBe(0);
  });

  it('refuses everything when the hash is not configured or the raw key was pasted instead', async () => {
    const order = await makeOrder();
    for (const value of ['', API_KEY]) {
      process.env[PAYMENT_WEBHOOK_API_KEY_HASH_ENV] = value;
      expect((await call({ orderId: order.payment!.reference })).status).toBe(503);
    }
    expect((await OrderModel.findById(order._id))!.payment!.status).toBe(PaymentStatus.PENDING_PAYMENT);
  });

  it('rejects codes that are not an order transfer reference', async () => {
    // Includes an order adjustment's extra payment ("…T1"): it must not be read as the order itself.
    const reference = (await makeOrder()).payment!.reference;
    for (const orderId of [undefined, '', 'LG123', `${reference}T1`, `CT ${reference}`, { $ne: null }, [reference, reference]]) {
      expect((await call({ orderId })).status).toBe(400);
    }
    expect((await call({ orderId: reference, total: 490000 })).status).toBe(400);
    expect(await OrderModel.countDocuments({ 'payment.status': PaymentStatus.PAID })).toBe(0);
  });

  it.each([490000, '490000', '490,000', '490.000', '+490,000VND', '+ 490.000 đ'])('confirms when the amount %p equals the total', async (amount) => {
    const order = await makeOrder();
    expect(await call({ orderId: order.payment!.reference, amount })).toMatchObject({ status: 200, body: { data: { result: 'SUCCESS' } } });
  });

  it.each([10000, 489999, 490001, '4,900,000'])('leaves the order unpaid when the amount is %p, and records why', async (amount) => {
    const order = await makeOrder();
    expect(await call({ orderId: order.payment!.reference, amount })).toMatchObject({
      status: 422,
      body: { errorCode: 'AMOUNT_MISMATCH' },
    });
    const saved = (await OrderModel.findById(order._id))!;
    expect([saved.status, saved.payment!.status, saved.paidAmount]).toEqual([OrderStatus.PENDING, PaymentStatus.PENDING_PAYMENT, 0]);
    expect((await EventModel.findOne({ orderId: order._id }))!.errorReason).toMatch(/cần 490\.000đ nhưng nhận được/);
  });

  it.each([null, '', 'abc', 0, -490000, '-490,000VND', '490,00', '490,000.50', 490000.5, true, [490000], {}])(
    'refuses an unreadable or outgoing amount (%p) instead of skipping the check',
    async (amount) => {
      const order = await makeOrder();
      expect((await call({ orderId: order.payment!.reference, amount })).status).toBe(400);
      expect((await OrderModel.findById(order._id))!.payment!.status).toBe(PaymentStatus.PENDING_PAYMENT);
    },
  );

  it('reports unknown, COD and cancelled orders as errors and records the attempt', async () => {
    const unknown = await call({ orderId: 'LGDEADBEEF' });
    expect(unknown).toMatchObject({ status: 404, body: { success: false, errorCode: 'NOT_FOUND' } });

    const cod = await makeOrder({}, PaymentMethod.COD);
    expect(await call({ orderId: paymentReferenceFor(cod._id.toString()) })).toMatchObject({
      status: 422,
      body: { errorCode: 'NOT_BANK_TRANSFER' },
    });

    const cancelled = await makeOrder({ status: OrderStatus.CANCELLED });
    expect(await call({ orderId: cancelled.payment!.reference })).toMatchObject({
      status: 422,
      body: { errorCode: 'INELIGIBLE' },
    });
    expect((await OrderModel.findById(cancelled._id))!.status).toBe(OrderStatus.CANCELLED);
    expect(await EventModel.countDocuments({ source: PaymentConfirmationSource.WEBHOOK })).toBe(3);
  });
});
