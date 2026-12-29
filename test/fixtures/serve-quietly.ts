// Run by package.test.ts as a process of its own: has the surface answer,
// refuse and fail, and writes nothing itself unless one of them goes wrong.
import assert from 'node:assert/strict';
import { answerGraphqlRefusal, createGraphqlSurface } from '../../dist/index.js';
import { exchange, head, request } from '../support/client.ts';
import { REFUSALS, callerDecision, fakeRunner, ok, refused } from '../support/fakes.ts';
import { serve } from '../support/server.ts';

const fake = fakeRunner(({ document }) => {
  if (document === '{ throws }') throw new Error('x');
  return document === '{ internal }' ? refused('internal', [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }]) : document === '{ malformed }' ? {} : ok();
});
const surface = createGraphqlSurface({ runner: fake.runner });
let decision: unknown = callerDecision();
let answerRefusal = false;
const host = await serve((req, res) => (answerRefusal ? answerGraphqlRefusal(req, res, decision as never) : surface.handle(req, res, decision as never)));
const status = async (text: string) => (await exchange(host.port, text, { count: 1 })).answers[0]?.status;

for (const [document, expected] of [['{ a }', 200], ['{ throws }', 500], ['{ internal }', 500], ['{ malformed }', 500]] as const) assert.equal(await status(request({ query: document })), expected);
assert.equal(await status(request('nonsense')), 400);
assert.equal(await status(head({}, 'GET')), 405);
await exchange(host.port, head({ 'content-length': '10' }), { leaveWhen: () => host.calls.at(-1)?.req.headers['content-length'] === '10' });
for (answerRefusal of [false, true]) for ([decision] of REFUSALS) assert.ok((await status(request('{}')))! >= 400);
answerRefusal = false;
decision = {};
assert.equal(await status(request('{}')), 500);
assert.throws(() => createGraphqlSurface({} as never));
await host.close();
process.exitCode = 7;
