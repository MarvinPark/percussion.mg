import ExcelJS from "exceljs";
export const SALES_IMPORT_TEMPLATE_HEADERS = [
  "구분",
  "판매일",
  "제품명",
  "모델명",
  "SKU",
  "수량",
  "소비자가",
  "결제수단",
  "거래처",
  "고객명",
  "연락처",
  "주소",
  "배송비",
  "비고",
] as const;

export const SALES_IMPORT_REQUIRED_HEADERS = new Set<string>([
  "판매일",
  "SKU",
  "수량",
  "소비자가",
  "결제수단",
]);

const COLUMN_WIDTHS = [10, 12, 28, 12, 14, 6, 10, 12, 14, 10, 14, 24, 8, 20];

export async function createSalesImportTemplateBuffer(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("매출일괄등록");

  SALES_IMPORT_TEMPLATE_HEADERS.forEach((header, index) => {
    const cell = sheet.getCell(1, index + 1);
    cell.value = header;
    cell.font = {
      bold: true,
      color: {
        argb: SALES_IMPORT_REQUIRED_HEADERS.has(header) ? "FFFF0000" : "FF000000",
      },
    };
    cell.alignment = { vertical: "middle", horizontal: "center" };
    sheet.getColumn(index + 1).width = COLUMN_WIDTHS[index] ?? 12;
  });

  sheet.views = [{ state: "frozen", ySplit: 1 }];

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

export function normalizeImportPaymentLabel(value: string) {
  return value
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export function matchPaymentMethodIdByName(
  label: string,
  paymentMethods: Array<{ id: string; name: string }>,
) {
  const normalized = normalizeImportPaymentLabel(label);
  if (!normalized) return "";

  const exact = paymentMethods.find(
    (method) =>
      normalizeImportPaymentLabel(method.name) === normalized,
  );
  if (exact) return exact.id;

  const partial = paymentMethods.find((method) => {
    const name = normalizeImportPaymentLabel(method.name);
    return name.includes(normalized) || normalized.includes(name);
  });
  return partial?.id ?? "";
}