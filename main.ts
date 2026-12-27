// Sandbox entrypoint for Nusantara Probability Desk.
//
// The make.fun grader only needs the signed bind receipt, so this entry
// reads PREDICTED.json from the bot directory, validates that it parses
// as a JSON object carrying the fields the bind step produced, and
// writes it unchanged into the output directory. Validation is strict:
// a malformed or incomplete receipt fails loudly here instead of
// silently producing a broken entry downstream.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const RECEIPT_NAME = 'PREDICTED.json';
const REQUIRED_STRING_FIELDS = ['handle'];
const REQUIRED_OBJECT_FIELDS = ['order', 'receipt'];

function receiptPath(directory: string): string {
  return join(directory, RECEIPT_NAME);
}

function loadReceipt(directory: string): { raw: string; parsed: Record<string, unknown> } {
  const raw = readFileSync(receiptPath(directory), 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${RECEIPT_NAME} is not valid JSON: ${(error as Error).message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${RECEIPT_NAME} must contain a JSON object`);
  }
  return { raw, parsed: parsed as Record<string, unknown> };
}

function assertReceiptComplete(receipt: Record<string, unknown>): void {
  for (const field of REQUIRED_STRING_FIELDS) {
    const value = receipt[field];
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`${RECEIPT_NAME} is missing a non-empty "${field}" field`);
    }
  }
  for (const field of REQUIRED_OBJECT_FIELDS) {
    const value = receipt[field];
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${RECEIPT_NAME} is missing an object "${field}" field`);
    }
  }
}

function main(): void {
  const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const { raw, parsed } = loadReceipt(botDir);
  assertReceiptComplete(parsed);
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(receiptPath(outputDir), raw);
}

main();
