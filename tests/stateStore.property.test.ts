import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import schema from '../src/core/transcribe-state.schema.json';
import { serializeState, validateState } from '../src/core/stateStore';
import type { State } from '../src/core/types';

const schemaValid = addFormats(new Ajv2020({ strict: false })).compile(schema);

const iso = fc.date({ min: new Date('2020-01-01'), max: new Date('2030-01-01'), noInvalidDate: true }).map((d) => d.toISOString());
// The schema's numeric bounds and their neighbours, which random integers almost never hit.
const boundary = fc.constantFrom(-1, 0, 0.5, 1, 29, 30, 31, 59, 60, 61, 299, 300, 301, 839, 840, 841);
const anyJson = fc.oneof(fc.string(), fc.integer(), fc.double(), boundary, boundary, fc.boolean(), fc.constant(null), iso, fc.constant('2026-12-11'), fc.constant('Dec 11 2026'));

const fileRecord = fc.record(
  {
    sizeBytes: fc.nat(),
    lastModifiedMs: fc.integer(),
    startedAt: iso,
    durationSec: fc.double({ min: 0, max: 1e5, noNaN: true }),
    status: fc.constantFrom('pending', 'transcribed', 'skipped', 'error'),
    sessionId: fc.option(fc.string(), { nil: null }),
    transcribedAt: fc.option(iso, { nil: null }),
    outputFile: fc.option(fc.string(), { nil: null }),
    model: fc.option(fc.string(), { nil: null }),
    postProcessed: fc.boolean(),
    errorMessage: fc.option(fc.string(), { nil: null }),
  },
  { requiredKeys: ['sizeBytes', 'lastModifiedMs', 'durationSec', 'status'] },
);

const state = fc.record({
  schemaVersion: fc.constant(1 as const),
  updatedAt: iso,
  settings: fc.record({
    chunkDurationSec: fc.integer({ min: 60, max: 840 }),
    chunkOverlapSec: fc.integer({ min: 0, max: 120 }),
    sessionGapSec: fc.integer({ min: 1, max: 300 }),
    minFreeHours: fc.double({ min: 1, max: 100, noNaN: true }),
    postProcessingEnabled: fc.boolean(),
    glossary: fc.array(fc.string()),
  }),
  files: fc.dictionary(fc.string({ minLength: 1 }), fileRecord, { maxKeys: 4 }),
  sessions: fc.dictionary(
    fc.string({ minLength: 1 }),
    fc.record({ startedAt: iso, sourceFiles: fc.array(fc.string(), { minLength: 1 }), outputFile: fc.string(), transcribedAt: iso }),
    { maxKeys: 3 },
  ),
}) as fc.Arbitrary<State>;

/** Replaces, deletes or adds one field somewhere in the object tree. */
function mutate(obj: unknown, path: number[], op: 'set' | 'delete' | 'add', value: unknown): unknown {
  const copy = structuredClone(obj) as Record<string, unknown>;
  let node: any = copy;
  for (const step of path) {
    if (node === null || typeof node !== 'object') break;
    const keys = Object.keys(node);
    if (keys.length === 0) break;
    const k = keys[step % keys.length]!;
    if (node[k] === null || typeof node[k] !== 'object') {
      if (op === 'set') node[k] = value;
      else if (op === 'delete') delete node[k];
      else node[`extra_${k}`] = value;
      return copy;
    }
    node = node[k];
  }
  if (node && typeof node === 'object') node.extraField = value;
  return copy;
}

describe('state validation properties', () => {
  it('agrees with the JSON schema on valid states and on states with one field changed, removed or added', () => {
    fc.assert(
      fc.property(state, fc.array(fc.nat(), { maxLength: 5 }), fc.constantFrom('set', 'delete', 'add'), anyJson, (s, path, op, value) => {
        // The validator only ever sees JSON.parse output, so compare on the JSON round trip; it also turns the
        // array holes that `delete` leaves into nulls, as a file on disk would contain them.
        const mutated = JSON.parse(JSON.stringify(mutate(s, path, op as 'set' | 'delete' | 'add', value)));
        for (const candidate of [s, mutated]) {
          expect(validateState(candidate).ok).toBe(schemaValid(candidate));
        }
      }),
      { numRuns: 2000 },
    );
  });

  it('writes only states the JSON schema accepts', () => {
    fc.assert(
      fc.property(state, (s) => {
        expect(schemaValid(JSON.parse(serializeState(s)))).toBe(true);
      }),
    );
  });
});
