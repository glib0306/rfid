// A very small test runner: no framework dependency, works on Node 12.
import { strict as assert } from 'node:assert';
export { assert };

type Fn = () => unknown | Promise<unknown>;
const tests: { name: string; fn: Fn }[] = [];
export function test(name: string, fn: Fn) { tests.push({ name, fn }); }

export async function run(title: string) {
  console.log(`\n${title}`);
  let pass = 0;
  const failed: string[] = [];
  for (const t of tests) {
    const start = Date.now();
    try {
      await t.fn();
      pass++;
      console.log(`  ok    ${t.name} (${Date.now() - start} ms)`);
    } catch (e) {
      failed.push(t.name);
      console.log(`  FAIL  ${t.name}\n        ${String((e as Error).message || e).split('\n').join('\n        ')}`);
    }
  }
  console.log(`\n${pass} passed, ${failed.length} failed`);
  return failed.length;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls until fn returns a truthy value or the timeout passes. */
export async function eventually<T>(fn: () => Promise<T>, timeoutMs = 20_000, everyMs = 500): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(everyMs);
  }
  throw new Error(`Condition not met within ${timeoutMs} ms${last ? `: ${(last as Error).message}` : ''}`);
}
