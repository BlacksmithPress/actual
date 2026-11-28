import { chmodSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { loadRemoteConfig } from './remote-config';

function secretFile(content: string, mode = 0o600) {
  const dir = mkdtempSync(join(tmpdir(), 'actual-mcp-remote-'));
  const file = join(dir, 'secret');
  writeFileSync(file, `${content}\n`);
  chmodSync(file, mode);
  return file;
}

const CLIENT_SECRET = 'registered-client-secret-0123456789abcdef';
const KEY = 'signing-key-0123456789abcdef0123456789abcdef';

const env = (extra: Record<string, string | undefined> = {}) => ({
  ACTUAL_SERVER_URL: 'https://actual-staging.owl-becrux.ts.net',
  ACTUAL_SYNC_ID: 'sync-1',
  ACTUAL_PASSWORD_FILE: secretFile('hunter2-secret'),
  ACTUAL_MCP_PUBLIC_URL: 'https://mcp-staging.example.test',
  ACTUAL_MCP_SIGNING_KEY_FILE: secretFile(KEY),
  ACTUAL_MCP_CLIENT_ID: 'claude-staging',
  ACTUAL_MCP_CLIENT_SECRET_FILE: secretFile(CLIENT_SECRET),
  ACTUAL_MCP_IDP_ISSUER: 'https://accounts.google.com',
  ACTUAL_MCP_IDP_AUTHORIZATION_URL:
    'https://accounts.google.com/o/oauth2/v2/auth',
  ACTUAL_MCP_IDP_TOKEN_URL: 'https://oauth2.googleapis.com/token',
  ACTUAL_MCP_IDP_CLIENT_ID: 'idp-client.apps.example.test',
  ACTUAL_MCP_IDP_CLIENT_SECRET_FILE: secretFile('idp-client-secret'),
  ACTUAL_MCP_ALLOWED_ACCOUNT: 'agent@example.test',
  ...extra,
});

describe('hosted entry configuration', () => {
  it('The call time bound applies to the hosted entry too', () => {
    expect(loadRemoteConfig(env(), []).toolTimeoutMs).toBe(30_000);
    expect(
      loadRemoteConfig(env({ ACTUAL_MCP_TOOL_TIMEOUT_SECONDS: '5' }), [])
        .toolTimeoutMs,
    ).toBe(5_000);
    expect(() =>
      loadRemoteConfig(env({ ACTUAL_MCP_TOOL_TIMEOUT_SECONDS: '60' }), []),
    ).toThrow(/ACTUAL_MCP_TOOL_TIMEOUT_SECONDS/);
  });

  it('The prefix ceiling is configurable with a default', () => {
    expect(loadRemoteConfig(env(), []).rate.perPrefix).toBe(600);
    expect(
      loadRemoteConfig(env({ ACTUAL_MCP_RATE_PER_PREFIX: '900' }), []).rate
        .perPrefix,
    ).toBe(900);
    expect(() =>
      loadRemoteConfig(env({ ACTUAL_MCP_RATE_PER_PREFIX: '0' }), []),
    ).toThrow(/ACTUAL_MCP_RATE_PER_PREFIX/);
  });

  it('The write limits are settings with hosted names', () => {
    expect(loadRemoteConfig(env(), []).limits.maxCells).toBe(500);
    const config = loadRemoteConfig(env({ ACTUAL_MCP_MAX_CELLS: '300' }), []);
    expect(config.limits.maxCells).toBe(300);
    expect(() =>
      loadRemoteConfig(env({ ACTUAL_MCP_MAX_CELLS_CEILING: '5000' }), []),
    ).toThrow(/ACTUAL_MCP_MAX_CELLS_CEILING.*ACTUAL_MCP_AUDIT_TAIL_BYTES/);
  });

  it('Arguments are refused; writes need no flag', () => {
    expect(() => loadRemoteConfig(env(), ['--writes'])).toThrow(/Usage/);
    expect(() => loadRemoteConfig(env(), ['--anything'])).toThrow(/Usage/);
  });

  it('A second budget is a second instance', () => {
    const a = loadRemoteConfig(env());
    const b = loadRemoteConfig(env({ ACTUAL_DATA_DIR: '/tmp/x/other' }));
    expect(a.dataDir).toMatch(/actual-mcp\/staging-remote$/);
    expect(b.dataDir).toBe('/tmp/x/other-remote');
    expect(a.writes).toBe(true);
    expect(a.auditLog).toMatch(/actual-mcp\/staging-remote\.audit\.jsonl$/);
    expect(b.auditLog).toBe('/tmp/x/other-remote.audit.jsonl');
  });

  it('Secrets are read from files', () => {
    const config = loadRemoteConfig(
      env({
        ACTUAL_ENCRYPTION_PASSWORD_FILE: secretFile('enc-key'),
      }),
    );
    expect(config.password).toBe('hunter2-secret');
    expect(config.encryptionPassword).toBe('enc-key');
    expect(config.secrets).toEqual([
      'hunter2-secret',
      'enc-key',
      KEY,
      CLIENT_SECRET,
      'idp-client-secret',
    ]);
  });

  it('A secret in the environment is not used', () => {
    expect(() =>
      loadRemoteConfig({
        ACTUAL_SERVER_URL: 'https://actual-staging.owl-becrux.ts.net',
        ACTUAL_SYNC_ID: 'sync-1',
        ACTUAL_PASSWORD: 'in-the-environment',
      }),
    ).toThrow(/ACTUAL_PASSWORD_FILE is required/);
  });

  it('A loose secret file', () => {
    for (const name of [
      'ACTUAL_PASSWORD_FILE',
      'ACTUAL_ENCRYPTION_PASSWORD_FILE',
      'ACTUAL_MCP_SIGNING_KEY_FILE',
      'ACTUAL_MCP_CLIENT_SECRET_FILE',
      'ACTUAL_MCP_IDP_CLIENT_SECRET_FILE',
    ]) {
      const loose = secretFile('very-secret-value', 0o644);
      let message = '';
      try {
        loadRemoteConfig(env({ [name]: loose }));
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/missing or readable by others/);
      expect(message).not.toContain('very-secret-value');
      expect(message).not.toContain(loose);
    }
  });

  it('A missing secret file', () => {
    expect(() =>
      loadRemoteConfig(env({ ACTUAL_PASSWORD_FILE: '/nonexistent/secret' })),
    ).toThrow(/missing or readable by others/);
  });
});

describe('the OAuth settings', () => {
  it('A missing signing key file', () => {
    // The key is required: without it the entry must not start, never fall
    // back to serving unauthenticated.
    expect(() =>
      loadRemoteConfig(env({ ACTUAL_MCP_SIGNING_KEY_FILE: undefined })),
    ).toThrow(/ACTUAL_MCP_SIGNING_KEY_FILE is required/);
    expect(() =>
      loadRemoteConfig(
        env({ ACTUAL_MCP_SIGNING_KEY_FILE: '/nonexistent/signing-key' }),
      ),
    ).toThrow(/missing or readable by others/);
  });

  it('A signing key that is too short or not a file', () => {
    expect(() =>
      loadRemoteConfig(
        env({ ACTUAL_MCP_SIGNING_KEY_FILE: secretFile('too-short') }),
      ),
    ).toThrow(/signing key.*at least 32/i);
    // A directory is not a key file.
    expect(() =>
      loadRemoteConfig(env({ ACTUAL_MCP_SIGNING_KEY_FILE: tmpdir() })),
    ).toThrow(/missing or readable by others/);
  });

  it('A short client secret', () => {
    expect(() =>
      loadRemoteConfig(
        env({ ACTUAL_MCP_CLIENT_SECRET_FILE: secretFile('short-secret') }),
      ),
    ).toThrow(/client secret.*at least 32/i);
    expect(() =>
      loadRemoteConfig(
        env({ ACTUAL_MCP_CLIENT_SECRET_FILE: secretFile('x'.repeat(32)) }),
      ),
    ).not.toThrow();
  });

  it('A loopback redirect URI', () => {
    for (const uri of [
      'https://localhost/cb',
      'https://127.0.0.1:8080/cb',
      'https://[::1]/cb',
      'https://LOCALHOST/cb',
    ]) {
      expect(() =>
        loadRemoteConfig(env({ ACTUAL_MCP_REDIRECT_URIS: uri })),
      ).toThrow(/loopback/);
    }
  });

  it('Every OAuth setting is required', () => {
    for (const name of [
      'ACTUAL_MCP_PUBLIC_URL',
      'ACTUAL_MCP_CLIENT_ID',
      'ACTUAL_MCP_CLIENT_SECRET_FILE',
      'ACTUAL_MCP_IDP_ISSUER',
      'ACTUAL_MCP_IDP_AUTHORIZATION_URL',
      'ACTUAL_MCP_IDP_TOKEN_URL',
      'ACTUAL_MCP_IDP_CLIENT_ID',
      'ACTUAL_MCP_IDP_CLIENT_SECRET_FILE',
      'ACTUAL_MCP_ALLOWED_ACCOUNT',
    ]) {
      expect(() => loadRemoteConfig(env({ [name]: undefined }))).toThrow(
        new RegExp(`${name} is required`),
      );
    }
  });

  it('The provider is configuration', () => {
    const google = loadRemoteConfig(env()).oauth.idp;
    const other = loadRemoteConfig(
      env({
        ACTUAL_MCP_IDP_ISSUER: 'https://idp.other.test',
        ACTUAL_MCP_IDP_AUTHORIZATION_URL: 'https://idp.other.test/authorize',
        ACTUAL_MCP_IDP_TOKEN_URL: 'https://idp.other.test/token',
      }),
    ).oauth.idp;
    expect(google.issuer).toBe('https://accounts.google.com');
    expect(other.tokenUrl).toBe('https://idp.other.test/token');
    // Upstream endpoints must be https.
    expect(() =>
      loadRemoteConfig(
        env({ ACTUAL_MCP_IDP_TOKEN_URL: 'http://idp.other.test/token' }),
      ),
    ).toThrow(/https/);
  });

  it('Defaults: the Claude callback, no dynamic registration', () => {
    const { oauth } = loadRemoteConfig(env());
    expect(oauth.redirectUris).toEqual([
      'https://claude.ai/api/mcp/auth_callback',
    ]);
    expect(oauth.allowDynamicRegistration).toBe(false);
    expect(oauth.stateFile).toMatch(/staging-remote\/oauth-state\.json$/);
    const wider = loadRemoteConfig(
      env({
        ACTUAL_MCP_REDIRECT_URIS:
          'https://claude.ai/api/mcp/auth_callback, https://claude.com/api/mcp/auth_callback',
        ACTUAL_MCP_ALLOW_DYNAMIC_REGISTRATION: '1',
      }),
    ).oauth;
    expect(wider.redirectUris).toHaveLength(2);
    expect(wider.allowDynamicRegistration).toBe(true);
    expect(() =>
      loadRemoteConfig(
        env({ ACTUAL_MCP_REDIRECT_URIS: 'http://evil.example.test/cb' }),
      ),
    ).toThrow(/https/);
  });

  it('Beyond loopback only the public hostname is allowed', () => {
    const open = { ACTUAL_MCP_LISTEN_HOST: '0.0.0.0' };
    expect(loadRemoteConfig(env(open)).allowedHosts).toEqual([
      'mcp-staging.example.test',
    ]);
    for (const hosts of [
      'localhost',
      '127.0.0.1',
      '[::1]',
      '*',
      '*.example.test',
      'mcp-staging.example.test,other.example.test',
    ]) {
      expect(() =>
        loadRemoteConfig(env({ ...open, ACTUAL_MCP_ALLOWED_HOSTS: hosts })),
      ).toThrow(/public hostname/);
    }
    expect(() =>
      loadRemoteConfig(env({ ACTUAL_MCP_ALLOWED_HOSTS: '*' })),
    ).toThrow(/public hostname|wildcard/);
    // Behind a proxy on loopback the public name is accepted alongside the local ones.
    expect(loadRemoteConfig(env()).allowedHosts).toContain(
      'mcp-staging.example.test',
    );
  });
});

describe('Production only under an explicit guard', () => {
  const prod = (extra: Record<string, string | undefined> = {}) =>
    env({
      ACTUAL_SERVER_URL: 'https://actual.example.com',
      ACTUAL_MCP_REMOTE_PRODUCTION: '1',
      ACTUAL_PASSWORD_FILE: undefined,
      ACTUAL_SESSION_TOKEN_FILE: secretFile('minted-token-0123456789', 0o400),
      ACTUAL_MCP_ALLOWED_ACCOUNT: 'auth0|65f0c0ffee',
      ACTUAL_DATA_DIR: '/tmp/actual-mcp/production',
      ...extra,
    });

  it('Production without the flag', () => {
    for (const flags of [{}, { ACTUAL_MCP_ALLOW_PRODUCTION: '1' }]) {
      expect(() =>
        loadRemoteConfig(
          prod({ ACTUAL_MCP_REMOTE_PRODUCTION: undefined, ...flags }),
        ),
      ).toThrow(/production.*ACTUAL_MCP_REMOTE_PRODUCTION=1/);
    }
    expect(() =>
      loadRemoteConfig(prod({ ACTUAL_MCP_REMOTE_PRODUCTION: 'true' })),
    ).toThrow(/ACTUAL_MCP_REMOTE_PRODUCTION=1/);
  });

  it('Production with a password', () => {
    const password = secretFile('hunter2-secret');
    let message = '';
    try {
      loadRemoteConfig(
        prod({
          ACTUAL_SESSION_TOKEN_FILE: undefined,
          ACTUAL_PASSWORD_FILE: password,
        }),
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/session token/);
    expect(message).not.toContain('hunter2-secret');
    expect(message).not.toContain(password);
  });

  it('Production with an email as the account', () => {
    expect(() =>
      loadRemoteConfig(
        prod({ ACTUAL_MCP_ALLOWED_ACCOUNT: 'agent@example.test' }),
      ),
    ).toThrow(/subject identifier/);
  });

  it('Production with another data directory', () => {
    expect(() =>
      loadRemoteConfig(prod({ ACTUAL_DATA_DIR: '/tmp/actual-mcp/other' })),
    ).toThrow(/production-remote/);
  });

  it('Production with the guard met', () => {
    const config = loadRemoteConfig(prod());
    expect(config.env).toBe('production');
    expect(config.production).toBe(true);
    expect(config.writes).toBe(true);
    expect(config.dataDir).toBe('/tmp/actual-mcp/production-remote');
    expect(config.auditLog).toBe(
      '/tmp/actual-mcp/production-remote.audit.jsonl',
    );
    expect(config.sessionToken).toBe('minted-token-0123456789');
    expect(config.password).toBeUndefined();
  });

  it('Staging is not production', () => {
    expect(loadRemoteConfig(env()).production).toBe(false);
  });

  it('A loopback label with a public listener', () => {
    const local = {
      ACTUAL_SERVER_URL: 'http://127.0.0.1:5006',
      ACTUAL_MCP_PUBLIC_URL: 'https://mcp.example.test',
    };
    expect(() =>
      loadRemoteConfig(env({ ...local, ACTUAL_MCP_LISTEN_HOST: '0.0.0.0' })),
    ).toThrow(/loopback/);
    expect(loadRemoteConfig(env(local)).listen.host).toBe('127.0.0.1');
  });
});

describe('API token settings', () => {
  const tokens = {
    ACTUAL_MCP_API_TOKENS_FILE: '/run/actual-mcp/tokens/tokens.json',
  };

  it('Off unless the token file is set', () => {
    expect(loadRemoteConfig(env(), []).apiTokensFile).toBeUndefined();
    const config = loadRemoteConfig(
      env({ ...tokens, ACTUAL_MCP_ALLOWED_ACCOUNT: 'auth0|assistant' }),
      [],
    );
    expect(config.apiTokensFile).toBe(tokens.ACTUAL_MCP_API_TOKENS_FILE);
    expect(config.apiTokenMaxDays).toBe(365);
  });

  it('An email as the allowed account', () => {
    expect(() =>
      loadRemoteConfig(
        env({ ...tokens, ACTUAL_MCP_ALLOWED_ACCOUNT: 'ken@example.com' }),
        [],
      ),
    ).toThrow(/subject identifier/);
  });

  it('A colliding pre-registered client id', () => {
    expect(() =>
      loadRemoteConfig(env({ ACTUAL_MCP_CLIENT_ID: 'token:kiro' }), []),
    ).toThrow(/token:/);
  });

  it('The expiry ceiling is configurable with a default', () => {
    const base = { ...tokens, ACTUAL_MCP_ALLOWED_ACCOUNT: 'auth0|assistant' };
    expect(
      loadRemoteConfig(
        env({ ...base, ACTUAL_MCP_API_TOKEN_MAX_DAYS: '30' }),
        [],
      ).apiTokenMaxDays,
    ).toBe(30);
    for (const bad of ['0', '-1', '1.5', 'x']) {
      expect(() =>
        loadRemoteConfig(
          env({ ...base, ACTUAL_MCP_API_TOKEN_MAX_DAYS: bad }),
          [],
        ),
      ).toThrow(/ACTUAL_MCP_API_TOKEN_MAX_DAYS/);
    }
  });
});
