// Display names for each `bankKey` — only these three exist. A presentation choice, not data.
export const BANK_NAMES: Record<string, string> = {
  bacGt: 'BAC Guatemala',
  bacCr: 'BAC Costa Rica',
  bancoIndustrialGt: 'Banco Industrial',
};

export const bankName = (bankKey: string) => BANK_NAMES[bankKey] ?? bankKey;
