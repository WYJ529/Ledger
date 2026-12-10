import { setImmediate } from 'node:timers/promises';
import { Server } from 'socket.io';
import { createApp } from '../../src/app';
import { attachSplitSessionLive } from '../../src/splitSessionLive';
import { connectDatabase, disconnectDatabase } from '../../src/userStore';
import { required } from '../helpers/testUtils';

jest.mock('dotenv/config', () => ({}));
jest.mock('../../src/userStore', () => ({
  connectDatabase: jest.fn(), disconnectDatabase: jest.fn(), mongoUserStore: {}, mongoSessionStore: {},
}));
jest.mock('../../src/app', () => ({ createApp: jest.fn() }));
jest.mock('socket.io', () => ({ Server: jest.fn() }));
jest.mock('../../src/splitSessionLive', () => ({ attachSplitSessionLive: jest.fn() }));

const originalEnv = process.env;
const originalExitCode = process.exitCode;
beforeEach(() => {
  process.env = { ...originalEnv, MONGODB_URI: 'mongodb://localhost/test' };
  delete process.env.PORT;
  delete process.env.HOST;
});
afterEach(() => {
  process.env = originalEnv;
  process.exitCode = originalExitCode;
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

async function runServerCommand() {
  jest.isolateModules(() => { jest.requireActual<typeof import('../../src/index')>('../../src/index'); });
  await setImmediate();
}

describe('Server startup, configuration, and shutdown', () => {
  test('validates proxy hop configuration before serving requests', () => {
    const appModule = jest.requireActual<typeof import('../../src/app')>('../../src/app');
    process.env.TRUST_PROXY_HOPS = '1';
    expect(appModule.createApp().get('trust proxy')).toBe(1);
    process.env.TRUST_PROXY_HOPS = '2';
    expect(() => appModule.createApp()).toThrow('TRUST_PROXY_HOPS');
  });

  test.each([new Error('unavailable'), 'unavailable'])('reports connection failure %#', async error => {
    jest.mocked(connectDatabase).mockRejectedValueOnce(error);
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await runServerCommand();
    expect(log).toHaveBeenCalledWith('Failed to start server:', 'unavailable');
    expect(process.exitCode).toBe(1);
    expect(createApp).not.toHaveBeenCalled();
  });

  test.each([['', 3000], ['65535', 65535]])('reads PORT=%p', (port, expected) => {
    process.env.PORT = String(port);
    process.env.HOST = ' 127.0.0.1 ';
    process.env.MONGODB_URI = ' mongodb://localhost/test ';
    jest.isolateModules(() => {
      expect(jest.requireActual<typeof import('../../src/config/env')>('../../src/config/env').env).toEqual({
        port: expected, host: '127.0.0.1', mongodbUri: 'mongodb://localhost/test',
      });
    });
  });

  test.each(['text', '0', '65536', undefined])('rejects invalid configuration %#', port => {
    if (port === undefined) delete process.env.MONGODB_URI;
    else process.env.PORT = port;
    expect(() => jest.isolateModules(() => { jest.requireActual<typeof import('../../src/config/env')>('../../src/config/env'); }))
      .toThrow(port === undefined ? 'MONGODB_URI is required' : 'Invalid PORT');
  });

  test.each(['SIGTERM', 'SIGINT'] as const)('shuts down once on %s and reports cleanup errors', async signal => {
    const exitBefore = process.exitCode;
    const cleanup: string[] = [];
    const listener = {};
    const listen = jest.fn((_port, _host, ready) => { ready(); return listener; });
    jest.mocked(createApp).mockReturnValue({ listen } as unknown as ReturnType<typeof createApp>);
    const close = jest.fn(() => { cleanup.push('sockets'); return Promise.resolve(); });
    jest.mocked(Server).mockReturnValue({ close } as unknown as Server);
    jest.mocked(attachSplitSessionLive).mockReturnValue({ deliverGroupChange: jest.fn(), close: () => { cleanup.push('live'); } });
    const failure = new Error('database disconnect failed');
    jest.mocked(disconnectDatabase).mockImplementationOnce(() => {
      cleanup.push('database');
      return signal === 'SIGINT' ? Promise.reject(failure) : Promise.resolve();
    });
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const log = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
    const handlers = jest.spyOn(process, 'once').mockReturnValue(process);
    await runServerCommand();
    expect(connectDatabase).toHaveBeenCalledWith('mongodb://localhost/test');
    expect(listen).toHaveBeenCalledWith(3000, '0.0.0.0', expect.any(Function));
    expect(log).toHaveBeenCalledWith('Server listening on port 3000\n');
    expect(Server).toHaveBeenCalledWith(listener, { transports: ['websocket'], serveClient: false });
    const handler = required(handlers.mock.calls.find(([event]) => event === signal))[1];
    handler();
    required(handlers.mock.calls.find(([event]) => event === (signal === 'SIGINT' ? 'SIGTERM' : 'SIGINT')))[1]();
    await setImmediate();
    expect(cleanup).toEqual(['live', 'sockets', 'database']);
    if (signal === 'SIGINT') {
      expect(errors).toHaveBeenCalledWith('Failed to shut down server:', failure);
      expect(process.exitCode).toBe(1);
    } else expect(process.exitCode).toBe(exitBefore);
  });
});
