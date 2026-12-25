import { AddendumPdfInput, buildAddendumDocDefinition } from './addendum-pdf.definition';
import { buildContractDocDefinition, ContractPdfInput } from './contract-pdf.definition';
import { buildJoyloveAdvanceDocDefinition } from './joylove-advance-pdf.definition';

const TAX_B = '079197022908';
const party = { name: 'X', address: '', representative: '', position: '', phone: '', email: '' };
const base = {
  addendumNo: 1,
  contractNo: '0001/HĐ-2026',
  contractName: 'Hợp đồng',
  items: [],
  totalAmount: 0,
  amount: 0,
  contractAmount: 0,
  previousAddenda: [],
  partyA: { ...party, taxCode: 'TAX-A' },
  partyB: { ...party, taxCode: TAX_B },
  signPlace: 'TP. Hồ Chí Minh',
  technicalRequirements: '',
  paymentSchedule: [{ percent: 50, timing: 'a' }, { percent: 50, timing: 'b' }],
  bankAccountNumber: '',
  bankName: '',
  bankAccountHolder: '',
  deliveryAddress: '',
};

/** Ghép chữ của docDefinition, mỗi đoạn một dòng (đoạn chữ lồng trong `text` không xuống dòng) */
function textOf(node: unknown, inline = false): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map((x) => textOf(x, inline)).join('');
  if (node && typeof node === 'object') {
    const n = node as Record<string, unknown>;
    const blocks = [n.stack, n.columns, n.ul, n.ol].map((x) => textOf(x)).join('');
    return textOf(n.text, true) + blocks + (inline ? '' : '\n');
  }
  return '';
}

describe('nhãn giấy tờ Bên A theo partyAType', () => {
  it.each([
    ['hợp đồng mặc định', (d: object) => buildContractDocDefinition(d as ContractPdfInput), 'Mã số thuế', 'Mã số thuế'],
    ['JOYLOVE', (d: object) => buildJoyloveAdvanceDocDefinition(d as ContractPdfInput), 'Mã số thuế / Số đăng ký', 'Mã số thuế / Số đăng ký'],
    ['phụ lục', (d: object) => buildAddendumDocDefinition(d as AddendumPdfInput), 'Mã số thuế', 'Mã số thuế / CCCD'],
  ])('%s', (_name, buildDoc, companyLabel, partyBLabel) => {
    for (const [partyAType, label] of [
      [undefined, `${companyLabel} / CCCD`], // hợp đồng cũ
      ['COMPANY', companyLabel],
      ['INDIVIDUAL', 'CCCD'],
    ]) {
      const lines = textOf(buildDoc({ ...base, partyAType }).content).split('\n').map((l) => l.trim());
      expect(lines).toContain(`${label}: TAX-A`);
      expect(lines).toContain(`${partyBLabel}: ${TAX_B}`); // Bên B không đổi
    }
  });
});
