import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { AdminContractSignedCopyController, PublicContractSignedCopyController } from './contract-signed-copy.controller';
import { ContractSignedCopyService } from './contract-signed-copy.service';
import { JwtStaffGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';

/** Tầng HTTP: multipart, định tuyến, validate DTO. Service được mock. */
let app: INestApplication;
let url: string;
const pdfOut = { buffer: Buffer.from('%PDF-out'), filename: 'hợp-đồng.pdf' };
const service = {
  upload: jest.fn(async () => ({ ok: true })),
  submitByCustomer: jest.fn(async () => ({ ok: true })),
  acceptCustomerCopy: jest.fn(async () => ({ ok: true })),
  rejectCustomerCopy: jest.fn(async () => ({ ok: true })),
  remove: jest.fn(async () => ({ ok: true })),
  getSignedCopy: jest.fn(async () => pdfOut),
  getCustomerCopy: jest.fn(async () => pdfOut),
};

beforeAll(async () => {
  const ref = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }])],
    controllers: [AdminContractSignedCopyController, PublicContractSignedCopyController],
    providers: [{ provide: ContractSignedCopyService, useValue: service }],
  })
    .overrideGuard(JwtStaffGuard)
    .useValue({
      canActivate: (ctx: any) => {
        ctx.switchToHttp().getRequest().user = { sub: 'staff-1' };
        return true;
      },
    })
    .overrideGuard(RolesGuard)
    .useValue({ canActivate: () => true })
    .compile();
  app = ref.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.listen(0);
  url = await app.getUrl();
});
afterAll(async () => app?.close());
beforeEach(() => jest.clearAllMocks());

function form(type?: string) {
  const f = new FormData();
  if (type) f.append('file', new Blob(['%PDF-1.7'], { type }), 'da-ky.pdf');
  return f;
}
const json = (body: object) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

it.each([
  ['admin/contracts/c1/signed-copy', 'upload'],
  ['contracts/public/tok/signed-copy', 'submitByCustomer'],
] as const)('POST %s: nhận PDF, chặn thiếu file / sai định dạng', async (path, method) => {
  expect((await fetch(`${url}/${path}`, { method: 'POST', body: form() })).status).toBe(400);
  expect((await fetch(`${url}/${path}`, { method: 'POST', body: form('image/png') })).status).toBe(400);
  expect(service[method]).not.toHaveBeenCalled();

  const res = await fetch(`${url}/${path}`, {
    method: 'POST',
    body: form('application/pdf'),
    headers: { 'x-contract-access': 'jwt-1' },
  });
  expect(res.status).toBe(201);
  const file = expect.objectContaining({ originalname: 'da-ky.pdf', size: 8 });
  expect(service[method]).toHaveBeenCalledWith(...(method === 'upload' ? ['c1', file, 'staff-1'] : ['tok', 'jwt-1', file]));
});

it('xác nhận / từ chối cần sha256 / lý do', async () => {
  const base = `${url}/admin/contracts/c1/signed-copy/customer`;
  expect((await fetch(`${base}/accept`, json({}))).status).toBe(400);
  expect((await fetch(`${base}/reject`, json({ reason: '' }))).status).toBe(400);
  await fetch(`${base}/accept`, json({ sha256: 'abc' }));
  await fetch(`${base}/reject`, json({ reason: 'mờ' }));
  expect(service.acceptCustomerCopy).toHaveBeenCalledWith('c1', 'abc', 'staff-1');
  expect(service.rejectCustomerCopy).toHaveBeenCalledWith('c1', { reason: 'mờ' }, 'staff-1');
});

it('tải file và gỡ file', async () => {
  const base = `${url}/admin/contracts/c1/signed-copy`;
  for (const u of [base, `${base}/customer`]) {
    const res = await fetch(u);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(await res.text()).toBe('%PDF-out');
  }
  expect(service.getSignedCopy).toHaveBeenCalledTimes(1);
  expect(service.getCustomerCopy).toHaveBeenCalledTimes(1);
  expect((await fetch(base, { method: 'DELETE' })).status).toBe(200);
  expect(service.remove).toHaveBeenCalledWith('c1', 'staff-1');
});
