import { ValidationPipe } from '@nestjs/common';
import mongoose, { Connection, Model, Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User, UserDocument, UserSchema } from './schemas/user.schema';
import { UsersService } from './users.service';
import { OrdersService } from '../orders/orders.service';
import { Order, OrderSchema } from '../orders/schemas/order.schema';
import { FindUsersQueryDto } from './dto/find-users-query.dto';

/** Admin customer list filters, from the raw query string (real ValidationPipe) to an in-memory MongoDB. */
jest.setTimeout(60_000);

let mongod: MongoMemoryServer;
let conn: Connection;
let UserModel: Model<UserDocument>;
let service: UsersService;

const pipe = new ValidationPipe({
  whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true },
});
const parse = (query: Record<string, string>): Promise<FindUsersQueryDto> =>
  pipe.transform(query, { type: 'query', metatype: FindUsersQueryDto });

async function names(query: Record<string, string>) {
  const res = await service.findAll(await parse(query));
  expect(res.total).toBe(res.data.length);
  return res.data.map((u) => u.name).sort();
}

const ids: Record<string, Types.ObjectId> = {};
async function add(name: string, email: string, fields: Record<string, unknown> = {}) {
  const _id = new Types.ObjectId();
  ids[email] = _id;
  await UserModel.collection.insertOne({
    _id, name, email, provider: 'local', isDeleted: false, isBlocked: false, isGuest: false,
    createdAt: new Date('2026-05-10T05:00:00Z'), ...fields,
  } as never);
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: process.env.MONGOMS_VERSION ?? '5.0.19' } });
  conn = await mongoose.createConnection(mongod.getUri()).asPromise();
  UserModel = conn.model(User.name, UserSchema) as unknown as Model<UserDocument>;
  service = new UsersService(UserModel, {} as never, {} as never);

  await add('An', 'an@test.vn', { phone: '0912345678', marketingOptIn: true });
  await add('Bình', 'binh@gmail.com', { provider: 'google', isBlocked: true });
  await add('Chi', 'guest_0987654321@guest.luxe-glow.vn', { phone: '0987654321', isGuest: true });
  await add('Dũng', 'my.shopee_fan@test.vn', { createdAt: new Date('2026-06-01T00:00:00+07:00') });
  await add('Xóa', 'xoa@test.vn', { isDeleted: true });
  // Marketplace customers
  await add('Tên Thật', 'shopee_buyer1@guest.luxe-glow.vn', { isGuest: true });
  await add('****', 'guest_0900000001@guest.luxe-glow.vn', { isGuest: true });
  await add('N******n', 'shopee_buyer2@guest.luxe-glow.vn', { isGuest: true });

  await conn.collection('orders').insertMany([
    { userId: ids['an@test.vn'], status: 'DELIVERED', isDeleted: false, total: 200_000, discountAmount: 30_000, shippingDiscount: 22_000 },
    {
      userId: ids['an@test.vn'], status: 'DELIVERED', isDeleted: false, total: 110_000, vatAmount: 10_000, discountAmount: 5_000,
      returnRequest: { status: 'COMPLETED', refundAmount: 40_000 },
    },
    { userId: ids['an@test.vn'], status: 'DELIVERED', isDeleted: true, total: 999_000, discountAmount: 999_000 },
    { userId: ids['an@test.vn'], status: 'PENDING', isDeleted: false, total: 500_000, discountAmount: 50_000 },
    { userId: ids['binh@gmail.com'], status: 'PENDING', isDeleted: false },
    { userId: ids['my.shopee_fan@test.vn'], status: 'DELIVERED', isDeleted: true },
  ]);
});

afterAll(async () => {
  await conn?.close();
  await mongod?.stop();
});

const REAL = ['An', 'Bình', 'Chi', 'Dũng'];
const MASKED = ['****', 'N******n', 'Tên Thật'];

describe('admin customer list filters', () => {
  it('masked: EXCLUDE drops shopee_ emails and masked names, ONLY keeps just those, absent keeps all', async () => {
    expect(await names({ masked: 'EXCLUDE' })).toEqual(REAL);
    expect(await names({ masked: 'ONLY' })).toEqual(MASKED);
    expect(await names({})).toEqual([...REAL, ...MASKED].sort());
    expect(await names({ masked: 'ALL' })).toEqual([...REAL, ...MASKED].sort());
  });

  it('search: name, email, phone (any spelling); special characters are literal', async () => {
    expect(await names({ search: 'bìn' })).toEqual(['Bình']);
    expect(await names({ search: 'GMAIL' })).toEqual(['Bình']);
    expect(await names({ search: '+84 912 345 678' })).toEqual(['An']);
    expect(await names({ search: '0912.345' })).toEqual(['An']);
    expect(await names({ search: '****' })).toEqual(['****', 'N******n']);
    expect(await names({ search: '(' })).toEqual([]);
    expect(await names({ search: 'shopee_', masked: 'EXCLUDE' })).toEqual(['Dũng']);
  });

  it('account type, provider, status', async () => {
    expect(await names({ accountType: 'REGISTERED' })).toEqual(['An', 'Bình', 'Dũng']);
    expect(await names({ accountType: 'GUEST', masked: 'EXCLUDE' })).toEqual(['Chi']);
    expect(await names({ provider: 'google' })).toEqual(['Bình']);
    expect(await names({ status: 'ACTIVE', masked: 'EXCLUDE' })).toEqual(['An', 'Chi', 'Dũng']);
    expect(await names({ status: 'BLOCKED' })).toEqual(['Bình']);
    expect(await names({ status: 'DELETED' })).toEqual(['Xóa']);
  });

  it('phone and marketing opt-in', async () => {
    expect(await names({ hasPhone: 'YES' })).toEqual(['An', 'Chi']);
    expect(await names({ hasPhone: 'NO', masked: 'EXCLUDE' })).toEqual(['Bình', 'Dũng']);
    expect(await names({ marketingOptIn: 'YES' })).toEqual(['An']);
    expect(await names({ marketingOptIn: 'NO', masked: 'EXCLUDE' })).toEqual(['Bình', 'Chi', 'Dũng']);
  });

  it('orders: any / delivered / none, deleted orders ignored', async () => {
    expect(await names({ orders: 'HAS_ORDER' })).toEqual(['An', 'Bình']);
    expect(await names({ orders: 'DELIVERED' })).toEqual(['An']);
    expect(await names({ orders: 'NONE', masked: 'EXCLUDE' })).toEqual(['Chi', 'Dũng']);
  });

  it('creation day range is inclusive, Vietnam time', async () => {
    expect(await names({ createdFrom: '2026-06-01' })).toEqual(['Dũng']);
    expect(await names({ createdTo: '2026-05-31', masked: 'EXCLUDE' })).toEqual(['An', 'Bình', 'Chi']);
    expect(await names({ createdFrom: '2026-05-10', createdTo: '2026-05-10', masked: 'EXCLUDE' })).toEqual(['An', 'Bình', 'Chi']);
  });

  it('paginates the filtered set', async () => {
    const res = await service.findAll(await parse({ page: '2', limit: '3', masked: 'EXCLUDE' }));
    expect(res).toMatchObject({ total: 4, page: 2, limit: 3 });
    expect(res.data).toHaveLength(1);
    expect(await parse({})).toMatchObject({ page: 1, limit: 20 });
  });

  it('adds what each customer paid and saved on delivered orders, as in the customer detail', async () => {
    const { data } = await service.findAll(await parse({ masked: 'EXCLUDE' }));
    const row = (email: string) => data.find((u) => u.email === email);
    // 200k + (110k − 10k VAT − 40k refunded); 30k + 22k shipping + 5k
    expect(row('an@test.vn')).toMatchObject({ totalSpent: 260_000, totalDiscount: 57_000 });
    expect(row('binh@gmail.com')).toMatchObject({ totalSpent: 0, totalDiscount: 0 });
    expect(row('an@test.vn')).not.toHaveProperty('password');

    const orders = Object.create(OrdersService.prototype) as OrdersService;
    Object.assign(orders, { orderModel: conn.model(Order.name, OrderSchema) });
    expect(await orders.getUserStats(ids['an@test.vn'].toString())).toEqual({
      totalOrders: 3, deliveredOrders: 2, totalSpent: 260_000, totalDiscount: 57_000,
    });
    // "Tổng đơn" links to the order list filtered by this user — both must show the same number
    // (deleted orders excluded), with or without a search term.
    const userId = ids['an@test.vn'].toString();
    for (const search of [undefined, 'an@test.vn']) {
      const list = await orders.findAllAdmin({ page: 1, limit: 15, userId, search });
      expect(list.total).toBe(3);
      expect(list.data).toHaveLength(3);
    }
    expect(await orders.findAllAdmin({ page: 1, limit: 15, userId, search: 'binh@gmail.com' })).toMatchObject({ total: 0 });
  });

  it('rejects unknown values and impossible dates', async () => {
    for (const bad of [{ masked: 'x' }, { status: 'x' }, { provider: 'x' }, { createdFrom: '2026-02-31' }, { limit: '0' }, { limit: '1000' }]) {
      await expect(parse(bad as never)).rejects.toThrow();
    }
  });
});
