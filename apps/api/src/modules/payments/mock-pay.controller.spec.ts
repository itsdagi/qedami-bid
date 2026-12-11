import { MockPayController, mockPayControllers } from './mock-pay.controller';

/**
 * The mock wallet moves no real money, so the only thing protecting a live site is
 * that the route does not exist there at all. That promise is this test's subject.
 */
describe('mockPayControllers', () => {
  it('registers nothing in production', () => {
    expect(mockPayControllers('production')).toEqual([]);
  });

  it('registers the page in development and in tests', () => {
    expect(mockPayControllers('development')).toEqual([MockPayController]);
    expect(mockPayControllers('test')).toEqual([MockPayController]);
  });

  it('registers the page when NODE_ENV is not set, as a bare `node dist/main.js` run', () => {
    // Not production unless it says so: a missing NODE_ENV is a developer's machine.
    expect(mockPayControllers(undefined)).toEqual([MockPayController]);
  });
});
