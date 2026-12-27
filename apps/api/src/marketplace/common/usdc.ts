import { HttpError } from '@/marketplace/http/errors';

const USDC_DECIMALS = 7;

/** Exact decimal USDC → base units (7 decimals). Throws on anything that is not a plain decimal. */
export function parseUsdc(text: string): bigint {
  const trimmed = String(text).trim();
  const match = /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(trimmed);
  if (!match) throw new HttpError(400, `Invalid USDC amount '${text}' (up to 7 decimals)`);
  const units = BigInt(match[1]!) * 10n ** BigInt(USDC_DECIMALS) + BigInt((match[2] ?? '').padEnd(USDC_DECIMALS, '0'));
  return units;
}

export function formatUsdc(units: bigint | string): string {
  const value = BigInt(units);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / 10n ** BigInt(USDC_DECIMALS);
  const fraction = (abs % 10n ** BigInt(USDC_DECIMALS)).toString().padStart(USDC_DECIMALS, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}
