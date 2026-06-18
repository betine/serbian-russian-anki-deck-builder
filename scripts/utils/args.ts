export function requireValue(arg: string, value: string | undefined): string {
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${arg}`);
  }
  return value;
}

export function parsePositiveInt(value: string, arg: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${arg} must be a positive integer`);
  }
  return parsed;
}

export function parseNonNegativeInt(value: string, arg: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${arg} must be a non-negative integer`);
  }
  return parsed;
}

export function parsePositiveNumber(value: string, arg: string): number {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${arg} must be a positive number`);
  }
  return parsed;
}

export function parsePositiveInteger(value: string, arg: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${arg} must be a positive integer`);
  }
  return parsed;
}

export function parseNonNegativeInteger(value: string, arg: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${arg} must be a non-negative integer`);
  }
  return parsed;
}
