// What the package exports and takes, against spec/api.d.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type * as contract from '../spec/api.d.ts';
import type * as built from '../dist/index.d.ts';
import * as atRunTime from '../dist/index.js';
import { fakeRunner } from './support/fakes.ts';

/** `true` only when each can be given for the other: `npm run typecheck` is what tests these. */
type BothWays<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** `true` only for types the compiler holds identical, `readonly` and `?` included. */
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const matches: [
  BothWays<typeof contract, typeof built>,
  BothWays<contract.GraphqlSurfaceOptions, built.GraphqlSurfaceOptions>,
  BothWays<contract.GraphqlHostDecision, built.GraphqlHostDecision>,
  BothWays<contract.GraphqlSurface, built.GraphqlSurface>,
  Same<typeof contract, typeof built>,
  Same<contract.GraphqlSurfaceOptions, built.GraphqlSurfaceOptions>,
  Same<contract.GraphqlHostDecision, built.GraphqlHostDecision>,
  Same<contract.GraphqlSurface, built.GraphqlSurface>,
] = [true, true, true, true, true, true, true, true];
void matches;

const pathOf = (file: string) => fileURLToPath(new URL(file, import.meta.url));

describe('the package', () => {
  it('exports exactly what the contract declares, and two functions at run time', () => {
    const files = ['../spec/api.d.ts', '../dist/index.d.ts'].map(pathOf);
    const program = ts.createProgram(files, { module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2023, noEmit: true });
    const checker = program.getTypeChecker();
    const [declared, exported] = files.map((file) => checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(file)!)!).map(({ name }) => name).sort());
    assert.deepEqual(exported, declared);
    assert.equal(declared!.length, 5);
    assert.deepEqual(Object.keys(atRunTime).sort(), ['answerGraphqlRefusal', 'createGraphqlSurface']);
  });

  it('writes nothing to stdout or stderr, whatever happens', () => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [pathOf('fixtures/serve-quietly.ts')], { encoding: 'utf8', timeout: 60_000 });
    assert.deepEqual({ status, stdout, stderr }, { status: 7, stdout: '', stderr: '' });
  });
});

describe('the options', () => {
  const { createGraphqlSurface } = atRunTime;
  const { runner } = fakeRunner();

  /** What the message names, a line for each. */
  const namedIn = (options: unknown): string[] => {
    try {
      createGraphqlSurface(options as never);
    } catch (error) {
      assert.ok(error instanceof TypeError);
      assert.doesNotMatch(error.message, /secret/);
      return error.message.split('\n').slice(1).map((line) => /^- (\w+|"(?:[^"\\]|\\.)*") /.exec(line)?.[1] ?? line);
    }
    return [];
  };

  it('are refused in one TypeError that names each on its own line, and no value', () => {
    for (const nothing of [undefined, null, {}, 'secret', 1]) assert.deepEqual(namedIn(nothing), ['runner']);
    for (const bad of [null, {}, 'secret', { execute: 'secret' }]) assert.deepEqual(namedIn({ runner: bad }), ['runner']);
    for (const maxRequestBodySize of [0, -1, 1.5, '4242secret', null, NaN, Infinity, 10n]) assert.deepEqual(namedIn({ runner, maxRequestBodySize }), ['maxRequestBodySize']);
    assert.deepEqual(namedIn({ runner, mode: 'secret', logger: undefined }), ['"mode"', '"logger"']);
    assert.deepEqual(namedIn({ maxRequestBodySize: 'secret', tokenCheck: 'secret', 'a\nb': 'secret', [Symbol('s')]: 1 }), ['runner', 'maxRequestBodySize', '"tokenCheck"', '"a\\nb"', '"Symbol(s)"']);
  });

  it('are taken when they are as the contract says', () => {
    for (const maxRequestBodySize of [undefined, 1, 1048576]) assert.deepEqual(namedIn({ runner, maxRequestBodySize }), []);
  });
});
