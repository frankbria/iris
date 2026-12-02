import { execFileSync, spawn } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import WebSocket, { type WebSocketServer } from 'ws';
import { startServer } from '../src/protocol';

/**
 * The container's runtime hardening (issue #332) lives in config files no test
 * executes, so a later edit could quietly drop any line of it and every suite
 * would stay green. These assertions pin each setting; the behaviour itself is
 * proven by the staging deploy probe, which launches a sandboxed Chromium
 * inside the real container.
 */

const ROOT = path.resolve(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** The compose file with comment lines removed, so prose cannot satisfy a check. */
const compose = read('docker-compose.staging.yml')
  .split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n');

describe('docker-compose.staging.yml (token mode) hardening (issue #332)', () => {
  it('reaps Chromium children with an init process as PID 1', () => {
    expect(compose).toMatch(/^\s+init: true$/m);
  });

  it('drops every capability and forbids privilege gain', () => {
    expect(compose).toMatch(/^\s+cap_drop:\n\s+- ALL$/m);
    expect(compose).toMatch(/^\s+- no-new-privileges:true$/m);
  });

  it('runs Chromium sandboxed: a seccomp profile, and no opt-out', () => {
    expect(compose).toMatch(/^\s+- seccomp=\.\/docker\/seccomp-chromium\.json$/m);
    expect(compose).not.toMatch(/IRIS_CHROMIUM_SANDBOX/);
  });

  it('mounts the root filesystem read-only with tmpfs for what Chromium writes', () => {
    expect(compose).toMatch(/^\s+read_only: true$/m);
    expect(compose).toMatch(/^\s+- \/tmp:/m);
    expect(compose).toMatch(/^\s+- \/home\/pwuser:/m);
  });

  it('bounds memory, CPU and process count', () => {
    expect(compose).toMatch(/^\s+mem_limit: \d+[mg]$/m);
    expect(compose).toMatch(/^\s+cpus: '?[\d.]+'?$/m);
    expect(compose).toMatch(/^\s+pids_limit: [1-9]\d*$/m);
  });

  it('gives shutdown longer than the drain plus the force-exit take (src/cli.ts, #309)', () => {
    const grace = compose.match(/^\s+stop_grace_period: (\d+)s$/m);
    expect(grace).not.toBeNull();
    const drainMs = Number(
      read('src/cli.ts')
        .match(/const DRAIN_DEADLINE_MS = ([\d_]+);/)![1]
        .replace(/_/g, ''),
    );
    // The drain, then 5s for wedged sockets before the forced exit.
    expect(Number(grace![1]) * 1000).toBeGreaterThan(drainMs + 5000);
  });

  it('probes readiness, not a 404, in production (#309)', () => {
    const production = read('docker-compose.production.yml');
    expect(production).toMatch(
      /fetch\('http:\/\/127\.0\.0\.1:4000\/health\/ready'\)\.then\(r=>process\.exit\(r\.status===200\?0:1\)/,
    );
  });

  it('delivers the token as a secret file, never as an environment variable', () => {
    expect(compose).not.toMatch(/^\s+IRIS_CONNECT_TOKEN:/m);
    expect(compose).toMatch(/^\s+IRIS_CONNECT_TOKEN_FILE: \/run\/secrets\/connect_token$/m);
    expect(compose).toMatch(/^secrets:\n\s+connect_token:\n\s+file: \.\/secrets\/connect_token$/m);
  });
});

describe('docker/seccomp-chromium.json (issue #332)', () => {
  interface Rule {
    names: string[];
    action: string;
    errnoRet?: number;
    args?: unknown[];
    includes?: { caps?: string[] };
    excludes?: { caps?: string[] };
  }
  const profile = JSON.parse(read('docker/seccomp-chromium.json')) as {
    defaultAction: string;
    syscalls: Rule[];
  };

  it('denies by default, like Docker’s own profile', () => {
    expect(profile.defaultAction).toBe('SCMP_ACT_ERRNO');
  });

  it('allows the sandbox syscalls (user namespace, chroot) without capabilities', () => {
    const unconditional = profile.syscalls.filter(
      (r) => r.action === 'SCMP_ACT_ALLOW' && !r.args?.length && !r.includes?.caps,
    );
    for (const name of ['chroot', 'clone', 'setns', 'unshare']) {
      expect(unconditional.some((r) => r.names.includes(name))).toBe(true);
    }
  });

  // An older profile (Playwright's, 2021) has no clone3 rule, so clone3 hits the
  // default EPERM — and glibc falls back to clone only on ENOSYS, so creating a
  // thread fails outright.
  it('answers clone3 with ENOSYS so glibc falls back to clone', () => {
    const clone3 = profile.syscalls.find((r) => r.names.includes('clone3') && r.errnoRet);
    expect(clone3).toMatchObject({ action: 'SCMP_ACT_ERRNO', errnoRet: 38 });
  });
});

describe('Dockerfile and deploy wiring (issue #332)', () => {
  it('runs the image as the unprivileged pwuser', () => {
    const users = read('Dockerfile').match(/^USER \S+$/gm);
    expect(users?.at(-1)).toBe('USER pwuser');
  });

  // Docker seeds a new named volume from the image's mount point, owner
  // included. Without this /data is root-owned and pwuser cannot create the
  // history database at IRIS_DB_PATH — found while hardening in #332.
  it('hands the /data volume mount point to pwuser', () => {
    expect(read('Dockerfile')).toMatch(/^RUN install -d -o pwuser -g pwuser \/data$/m);
  });

  // History, the cost ledger and the vision cache all resolve from here (#241).
  // The root filesystem is read-only, so anything left cwd-relative under /app
  // would fail with EROFS; the volume is the only durable writable place.
  it('points the data dir at the /data volume', () => {
    expect(read('docker-compose.staging.yml')).toMatch(/^\s+IRIS_DATA_DIR: \/data$/m);
  });

  it('ships the seccomp profile with both deploys: the compose files reference it', () => {
    const ci = read('.github/workflows/ci.yml');
    expect(ci.match(/^\s+scp .* docker\/seccomp-chromium\.json /gm)).toHaveLength(2);
  });
});

describe('token-mode compose Postgres (issue #248)', () => {
  const postgres = compose.slice(compose.indexOf('\n  postgres:'), compose.indexOf('\nvolumes:'));

  it('keeps Postgres off the host: no published port', () => {
    expect(postgres).toMatch(/^\s+image: postgres:/m);
    expect(postgres).not.toMatch(/^\s+ports:/m);
  });

  it('passes the password and the URL as secret files, never as env values', () => {
    expect(postgres).toMatch(/^\s+POSTGRES_PASSWORD_FILE: \/run\/secrets\/pg_password$/m);
    expect(compose).toMatch(/^\s+DATABASE_URL_FILE: \/run\/secrets\/database_url$/m);
    expect(compose).not.toMatch(/^\s+(DATABASE_URL|POSTGRES_PASSWORD):/m);
    expect(compose).toMatch(/^\s+- connect_token\n\s+- database_url$/m);
    expect(compose).toMatch(/depends_on:\n\s+postgres:\n\s+condition: service_healthy$/m);
  });
});

describe('docker/healthcheck.js reads IRIS_CONNECT_TOKEN_FILE (issue #332)', () => {
  let wss: WebSocketServer;
  let port: number;
  let dir: string;

  beforeEach(async () => {
    wss = startServer(0, { authToken: 'right-token' });
    await once(wss, 'listening');
    port = (wss.address() as net.AddressInfo).port;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iris-hc-'));
  });

  afterEach(async () => {
    wss.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Spawned, not awaited synchronously: the server runs in this process. */
  async function probe(token: string): Promise<number | null> {
    const file = path.join(dir, 'token');
    fs.writeFileSync(file, `${token}\n`);
    const env = { ...process.env, IRIS_CONNECT_PORT: String(port), IRIS_CONNECT_TOKEN_FILE: file };
    const proc = spawn(process.execPath, [path.join(ROOT, 'docker/healthcheck.js')], {
      env,
      stdio: 'ignore',
    });
    const [code] = (await once(proc, 'exit')) as [number | null];
    return code;
  }

  it('passes with the token from the file', async () => {
    expect(await probe('right-token')).toBe(0);
  });

  it('fails when the file holds the wrong token', async () => {
    expect(await probe('wrong-token')).toBe(1);
  });

  it('passes on a server at --max-connections: busy is not unhealthy (#342)', async () => {
    wss.close();
    wss = startServer(0, { authToken: 'right-token', limits: { maxConnections: 1 } });
    await once(wss, 'listening');
    port = (wss.address() as net.AddressInfo).port;
    const client = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { authorization: 'Bearer right-token' },
    });
    await once(client, 'open');
    try {
      expect(await probe('right-token')).toBe(0);
    } finally {
      client.terminate();
    }
  });
});

describe('docker-compose.production.yml (issue #273)', () => {
  const file = read('docker-compose.production.yml')
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  /** One service's block: from `  name:` to the next two-space key or top-level key. */
  const service = (name: string) => {
    const m = file.match(new RegExp(`^  ${name}:\\n((?:(?:    .*)?\\n)*)`, 'm'));
    expect(m).not.toBeNull();
    return m![1];
  };

  it('runs postgres, hosted iris-api, the worker and the portal', () => {
    expect(service('iris')).toMatch(
      /^\s+command: \['connect', '4000', '--metrics-port', '9464'\]$/m,
    );
    expect(service('iris')).toMatch(/^\s+IRIS_HOSTED: '1'$/m);
    expect(service('worker')).toMatch(/^\s+command: \['worker', '--metrics-port', '9465'\]$/m);
    expect(service('worker')).toMatch(/^\s+IRIS_HOSTED: '1'$/m);
    expect(service('portal')).toBeTruthy();
    expect(service('postgres')).toMatch(/^\s+image: postgres:17-alpine@sha256:[0-9a-f]{64}$/m);
  });

  it('pins every image by digest: a literal @sha256 or a required digest env var', () => {
    const images = [...file.matchAll(/^\s+image: (.*)$/gm)].map((m) => m[1]);
    expect(images).toHaveLength(6);
    for (const image of images) {
      expect(image).toMatch(
        /^(?:[^\s$]+@sha256:[0-9a-f]{64}|\$\{(?:IRIS|PORTAL)_IMAGE:\?[^}]*\})$/,
      );
    }
  });

  it('gives the worker a heartbeat liveness check its loop feeds (src/worker.ts)', () => {
    const s = service('worker');
    expect(s).toMatch(/^\s+IRIS_WORKER_HEARTBEAT_FILE: \/tmp\/iris-worker-heartbeat$/m);
    expect(s).toMatch(/stat -c %Y \/tmp\/iris-worker-heartbeat\) \)\) -lt 180/);
  });

  it('takes every app image from a required env var, never a tag in the file', () => {
    expect(service('iris')).toMatch(/^\s+image: \$\{IRIS_IMAGE:\?[^}]*\}$/m);
    expect(service('worker')).toMatch(/^\s+image: \$\{IRIS_IMAGE:\?[^}]*\}$/m);
    expect(service('portal')).toMatch(/^\s+image: \$\{PORTAL_IMAGE:\?[^}]*\}$/m);
    expect(file).not.toMatch(/ghcr\.io/);
  });

  it.each(['iris', 'worker'])('hardens %s like staging (#332)', (name) => {
    const s = service(name);
    expect(s).toMatch(/^\s+init: true$/m);
    expect(s).toMatch(/^\s+cap_drop:\n\s+- ALL$/m);
    expect(s).toMatch(/^\s+- no-new-privileges:true$/m);
    expect(s).toMatch(/^\s+- seccomp=\.\/docker\/seccomp-chromium\.json$/m);
    expect(s).toMatch(/^\s+read_only: true$/m);
    expect(s).toMatch(/^\s+- \/tmp:/m);
    expect(s).toMatch(/^\s+- \/home\/pwuser:/m);
    expect(s).toMatch(/^\s+shm_size: 1gb$/m);
    expect(s).toMatch(/^\s+mem_limit: \d+[mg]$/m);
    expect(s).toMatch(/^\s+cpus: '?[\d.]+'?$/m);
    expect(s).toMatch(/^\s+pids_limit: [1-9]\d*$/m);
    expect(Number(s.match(/^\s+stop_grace_period: (\d+)s$/m)?.[1])).toBeGreaterThan(5);
    expect(s).not.toMatch(/IRIS_CHROMIUM_SANDBOX/);
  });

  it('hardens the portal: read-only, no capabilities, no privilege gain, limits', () => {
    const s = service('portal');
    expect(s).toMatch(/^\s+read_only: true$/m);
    expect(s).toMatch(/^\s+cap_drop:\n\s+- ALL$/m);
    expect(s).toMatch(/^\s+- no-new-privileges:true$/m);
    expect(s).toMatch(/^\s+mem_limit: \d+[mg]$/m);
    expect(s).toMatch(/^\s+pids_limit: [1-9]\d*$/m);
  });

  // #549: these were documented as operator settings, but no container received them.
  const S3 = [
    'IRIS_S3_ENDPOINT',
    'IRIS_S3_BUCKET',
    'IRIS_S3_REGION',
    'IRIS_S3_ACCESS_KEY_ID',
    'IRIS_S3_SECRET_ACCESS_KEY_FILE',
  ];
  it.each(['iris', 'worker', 'portal'])(
    'passes object storage to %s, empty when unset (#549)',
    (name) => {
      const s = service(name);
      for (const v of S3) expect(s).toMatch(new RegExp(`^\\s+${v}: \\$\\{${v}:-\\}$`, 'm'));
      expect(s).toMatch(/^\s+- s3_secret_access_key$/m);
    },
  );

  it('passes managed AI credentials to iris only (#549)', () => {
    const s = service('iris');
    expect(s).toMatch(/^\s+IRIS_MANAGED_AI_PROVIDER: \$\{IRIS_MANAGED_AI_PROVIDER:-\}$/m);
    expect(s).toMatch(/^\s+IRIS_MANAGED_AI_KEY_FILE: \$\{IRIS_MANAGED_AI_KEY_FILE:-\}$/m);
    expect(s).toMatch(/^\s+- managed_ai_key$/m);
    expect(service('worker')).not.toMatch(/MANAGED_AI/);
    expect(file).toMatch(/^  s3_secret_access_key:\n    file: \.\/secrets\/s3_secret_access_key$/m);
    expect(file).toMatch(/^  managed_ai_key:\n    file: \.\/secrets\/managed_ai_key$/m);
  });

  // Stripe billing (#261, #345): the webhook runs in iris, Checkout and the Portal in the portal.
  const STRIPE = [
    'IRIS_STRIPE_SECRET_KEY_FILE',
    'IRIS_STRIPE_WEBHOOK_SECRET_FILE',
    'IRIS_STRIPE_PRICE_PRO',
    'IRIS_STRIPE_PRICE_TEAM',
  ];
  it.each(['iris', 'portal'])('passes Stripe billing to %s, empty when unset', (name) => {
    const s = service(name);
    for (const v of STRIPE) expect(s).toMatch(new RegExp(`^\\s+${v}: \\$\\{${v}:-\\}$`, 'm'));
    expect(s).toMatch(/^\s+- stripe_secret_key$/m);
    expect(s).toMatch(/^\s+- stripe_webhook_secret$/m);
    expect(file).toMatch(/^  stripe_secret_key:\n    file: \.\/secrets\/stripe_secret_key$/m);
    expect(file).toMatch(
      /^  stripe_webhook_secret:\n    file: \.\/secrets\/stripe_webhook_secret$/m,
    );
  });

  // The meter report runs in the worker (#264, ADR 0001 §1). It runs tenant pages, so it
  // gets the API key alone: no webhook secret to forge events with, and no prices.
  it('passes the worker the Stripe key and nothing else of Stripe', () => {
    const s = service('worker');
    expect(s).toMatch(/^\s+IRIS_STRIPE_SECRET_KEY_FILE: \$\{IRIS_STRIPE_SECRET_KEY_FILE:-\}$/m);
    expect(s).toMatch(/^\s+- stripe_secret_key$/m);
    expect(s.match(/STRIPE_\w+/g)).toEqual(['STRIPE_SECRET_KEY_FILE', 'STRIPE_SECRET_KEY_FILE']);
    expect(s).not.toMatch(/stripe_webhook_secret/);
  });

  // The webhook and the sweep run in iris only (#266); the portal reads the stored deadline.
  // #317: the portal links the public status page from /contact when this is set.
  it('passes the status page URL to the portal alone, empty when unset', () => {
    expect(service('portal')).toMatch(/^\s+IRIS_STATUS_URL: \$\{IRIS_STATUS_URL:-\}$/m);
    expect(service('iris')).not.toMatch(/IRIS_STATUS_URL/);
    expect(service('worker')).not.toMatch(/IRIS_STATUS_URL/);
  });

  it('passes the payment grace period to iris alone, empty when unset', () => {
    const setting = /^\s+IRIS_BILLING_GRACE_DAYS: \$\{IRIS_BILLING_GRACE_DAYS:-\}$/m;
    expect(service('iris')).toMatch(setting);
    expect(service('portal')).not.toMatch(/GRACE/);
    expect(service('worker')).not.toMatch(/GRACE/);
  });

  it('has the deploy job write the Stripe secrets, and point at them only when set', () => {
    const ci = read('.github/workflows/ci.yml');
    const job = ci.slice(ci.indexOf('\n  deploy-production:'));
    for (const [secret, name] of [
      ['stripe_secret_key', 'IRIS_STRIPE_SECRET_KEY'],
      ['stripe_webhook_secret', 'IRIS_STRIPE_WEBHOOK_SECRET'],
    ]) {
      expect(job).toContain(`put_secret ${secret} "$${name}"`);
      expect(job).toContain(
        `[ -z "$${name}" ] || printf "${name}_FILE='/run/secrets/${secret}'\\n"`,
      );
      expect(job).toContain(`${name}: \${{ secrets.${name} }}`);
    }
    expect(job).toMatch(
      /IRIS_STRIPE_PRICE_PRO IRIS_STRIPE_PRICE_TEAM IRIS_BILLING_GRACE_DAYS IRIS_STATUS_URL; do/,
    );
  });

  // #639: written to settings.env only when the variable is set, so unset keeps the default.
  it('has the deploy job pass the payment grace period from its variable', () => {
    const ci = read('.github/workflows/ci.yml');
    const job = ci.slice(ci.indexOf('\n  deploy-production:'));
    expect(job).toContain('IRIS_BILLING_GRACE_DAYS: ${{ vars.IRIS_BILLING_GRACE_DAYS }}');
    expect(ci.slice(0, ci.indexOf('\n  deploy-production:'))).not.toMatch(/GRACE/);
  });

  // #317, #515: production links its status page like staging, written only when set.
  it('has the deploy job pass the status page URL from its variable', () => {
    const ci = read('.github/workflows/ci.yml');
    const job = ci.slice(ci.indexOf('\n  deploy-production:'));
    expect(job).toContain('IRIS_STATUS_URL: ${{ vars.IRIS_STATUS_URL }}');
    expect(job).toMatch(/IRIS_BILLING_GRACE_DAYS IRIS_STATUS_URL; do/);
  });

  it('reads the empty defaults as unset, not as a partial configuration (#549)', () => {
    const { resolveArtifactStore } = require('../src/artifact-store');
    const { resolveManagedKey } = require('../src/billing/managed-ai');
    const empty = Object.fromEntries(
      [...S3, 'IRIS_MANAGED_AI_PROVIDER', 'IRIS_MANAGED_AI_KEY_FILE'].map((v) => [v, '']),
    );
    expect(resolveArtifactStore(empty)).toBeNull();
    expect(resolveManagedKey(empty)).toBeNull();
    const { resolveStripeConfig } = require('../src/billing/stripe');
    expect(resolveStripeConfig(Object.fromEntries(STRIPE.map((v) => [v, ''])))).toBeNull();
  });

  it('has the deploy job write both secret files, and point at them only when set (#549)', () => {
    const ci = read('.github/workflows/ci.yml');
    const job = ci.slice(ci.indexOf('\n  deploy-production:'));
    expect(job).toMatch(/put_secret s3_secret_access_key "\$IRIS_S3_SECRET_ACCESS_KEY"/);
    expect(job).toMatch(/put_secret managed_ai_key "\$IRIS_MANAGED_AI_KEY"/);
    expect(job).toMatch(
      /\[ -z "\$IRIS_S3_SECRET_ACCESS_KEY" \] \|\| printf "IRIS_S3_SECRET_ACCESS_KEY_FILE='\/run\/secrets\/s3_secret_access_key'\\n"/,
    );
    expect(job).toMatch(
      /\[ -z "\$IRIS_MANAGED_AI_KEY" \] \|\| printf "IRIS_MANAGED_AI_KEY_FILE='\/run\/secrets\/managed_ai_key'\\n"/,
    );
  });

  it('publishes iris-api and the portal on loopback only, at the ingress ports, through the proxy (#347, #316)', () => {
    const ports = [...file.matchAll(/^\s+- '([^']*:\d+)'$/gm)].map((m) => m[1]);
    expect(ports).toEqual([
      '127.0.0.1:${IRIS_API_PORT:-4000}:4000',
      '127.0.0.1:${PORTAL_PORT:-3000}:3000',
    ]);
    expect(service('proxy')).toMatch(/^\s+ports:\n\s+- '127\.0\.0\.1:\$\{IRIS_API_PORT/m);
    for (const name of ['postgres', 'worker', 'iris', 'portal']) {
      expect(service(name)).not.toMatch(/^\s+ports:/m);
    }
    const nginx = read('deploy/nginx/iris.conf');
    expect(nginx).toMatch(/127\.0\.0\.1:4000/);
    expect(nginx).toMatch(/127\.0\.0\.1:3000/);
  });

  // The metrics listeners bind the containers' loopback and publish nothing (#275); the
  // watchdog scrapes each one inside its container, at the port the command names.
  it("serves metrics where the watchdog's default targets look for them", () => {
    const watchdog = read('deploy/watchdog.sh');
    const targets = watchdog.match(/^targets=\$\{WATCHDOG_METRICS-([^}]*)\}$/m)![1];
    for (const target of targets.split(' ')) {
      const [name, port] = target.split(':');
      expect(service(name)).toMatch(new RegExp(`'--metrics-port', '${port}'`));
      expect(service(name)).not.toMatch(new RegExp(`:${port}'`));
    }
  });

  it('passes every secret as a file, never as an environment value', () => {
    for (const name of [
      'BETTER_AUTH_SECRET',
      'SMTP_URL',
      'DATABASE_URL',
      'IRIS_KEY_ENCRYPTION_KEY',
    ]) {
      expect(file).not.toMatch(new RegExp(`^\\s+${name}:`, 'm'));
    }
    expect(file).not.toMatch(/IRIS_CONNECT_TOKEN/);
    // Per release (deploy.sh stages each release in its own directory) ...
    for (const secret of ['better_auth_secret', 'smtp_url']) {
      expect(file).toMatch(new RegExp(`^  ${secret}:\\n\\s+file: \\./secrets/${secret}$`, 'm'));
    }
    // ... and generated once on the box, shared by every release.
    for (const secret of ['pg_password', 'database_url', 'master_key']) {
      expect(file).toMatch(
        new RegExp(`^  ${secret}:\\n\\s+file: \\.\\./\\.\\./shared/secrets/${secret}$`, 'm'),
      );
    }
  });
});

/**
 * Staging runs the hosted stack (#440): the production compose file through deploy.sh,
 * in its own directory and compose project, so `staged-<sha>` proves what production
 * then promotes. Only a merge to main runs the job, so these pin its shape.
 */
describe('container egress firewall (issue #376)', () => {
  const nonComment = (name: string) =>
    read(name)
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
  const egress = nonComment('docker-compose.production.yml').match(
    /^  egress:\n((?:(?:    .*)?\n)*)/m,
  )![1];
  const script = nonComment('docker/egress-firewall.sh');
  const deploy = nonComment('deploy/deploy.sh');

  it('runs the firewall script from the iris image, on the host network, with NET_ADMIN alone', () => {
    expect(egress).toMatch(/^\s+image: \$\{IRIS_IMAGE:\?[^}]*\}$/m);
    expect(egress).toMatch(/^\s+entrypoint: \['bash', '\/app\/docker\/egress-firewall\.sh'\]$/m);
    expect(egress).toMatch(/^\s+network_mode: host$/m);
    expect(egress).toMatch(
      /^\s+cap_drop:\n\s+- ALL\n\s+cap_add:\n\s+- NET_ADMIN\n\s+- NET_RAW\n\s+security_opt:/m,
    );
    expect(egress).toMatch(/^\s+- no-new-privileges:true$/m);
    expect(egress).toMatch(/^\s+read_only: true$/m);
    expect(egress).toMatch(/^\s+restart: unless-stopped$/m);
    expect(egress).toMatch(/^\s+IRIS_EGRESS_BRIDGE: \$\{IRIS_EGRESS_BRIDGE:-\}$/m);
    expect(egress).toMatch(
      /test: \['CMD', 'bash', '\/app\/docker\/egress-firewall\.sh', 'check'\]/,
    );
    expect(egress).not.toMatch(/privileged|ports:|volumes:|secrets:/);
  });

  it('refuses private, CGNAT, link-local (metadata) and reserved ranges, TCP with a reset', () => {
    const denied = script
      .match(/^denied=\(\n([\s\S]*?)\n\)$/m)![1]
      .trim()
      .split(/\s+/);
    for (const range of [
      '0.0.0.0/8',
      '10.0.0.0/8',
      '100.64.0.0/10',
      '127.0.0.0/8',
      '169.254.0.0/16',
      '172.16.0.0/12',
      '192.0.0.0/24',
      '192.0.2.0/24',
      '192.168.0.0/16',
      '198.18.0.0/15',
      '198.51.100.0/24',
      '203.0.113.0/24',
      '224.0.0.0/4',
      '240.0.0.0/4',
    ]) {
      expect(denied).toContain(range);
    }
    expect(script).toContain('-d $range -p tcp -j REJECT --reject-with tcp-reset');
    expect(script).toContain('-d $range -j REJECT --reject-with icmp-admin-prohibited');
    // Routed traffic leaving the bridge, and traffic to the host itself.
    expect(script).toContain('DOCKER-USER -i $bridge ! -o $bridge -j $chain');
    expect(script).toContain('INPUT -i $bridge -j $chain');
  });

  it('exempts DNS to the host resolvers only, and keeps both jumps first (codex review)', () => {
    // No blanket port-53 exemption: a private address must not be reachable on 53.
    expect(script).not.toMatch(/^\s+echo "-p (udp|tcp) --dport 53 -j RETURN"$/m);
    expect(script).toContain('echo "-d $resolver/32 -p udp --dport 53 -j RETURN"');
    expect(script).toMatch(/\$2 !~ \/\^127\\\.\//);
    // A rule above a jump (ufw's ACCEPTs) fails the check; the repair re-inserts at 1.
    expect(script).toContain('sed -n 2p)" = "-A $rule" ] || return 1');
    expect(script).toContain('"$ipt" -w -I ${rule/ / 1 }');
  });

  it('ships the script and the probe in the iris image, with iptables', () => {
    const runtime = nonComment('Dockerfile').split(/^FROM .* AS runtime$/m)[1];
    expect(runtime).toMatch(/apt-get install -y --no-install-recommends iptables/);
    expect(runtime).toMatch(/^COPY docker\/egress-firewall\.sh \.\/docker\/egress-firewall\.sh$/m);
    expect(runtime).toMatch(/^COPY docker\/egress-probe\.js \.\/docker\/egress-probe\.js$/m);
  });

  it('has deploy.sh start it on the bridge before the gates and probe before switching', () => {
    expect(deploy).toMatch(/grep -vxF -e iris -e worker -e portal -e egress/);
    expect(deploy).toMatch(/\{\{\.EnableIPv6\}\}/);
    expect(deploy).toMatch(/^printf 'IRIS_EGRESS_BRIDGE=%s\\n' "\$bridge" >> \.env$/m);
    const start = deploy.indexOf('up -d --wait --wait-timeout "$wait_timeout" egress');
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(deploy.indexOf('verify-smtp.js'));
    expect(deploy).toMatch(/docker exec "\$id" node docker\/egress-probe\.js/);
    // Both ways to the switch probe the new containers first (#316 moved them).
    expect(deploy).toMatch(/wait_healthy "\$\{new\[@\]\}" && egress_probe "\$\{new\[@\]\}"/);
    expect(deploy).toMatch(/&& egress_probe "\$\{serving\[@\]\}" \\\n\s+&& switch_proxy/);
  });
});

describe('zero-downtime deploys (issue #316)', () => {
  const nonComment = (name: string) =>
    read(name)
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
  const proxy = nonComment('docker-compose.production.yml').match(
    /^  proxy:\n((?:(?:    .*)?\n)*)/m,
  )![1];
  const deploy = read('deploy/deploy.sh');

  it('runs a digest-pinned nginx as the one holder of the host ports, hardened', () => {
    expect(proxy).toMatch(/^\s+image: nginx:[\w.-]+@sha256:[0-9a-f]{64}$/m);
    expect(proxy).toMatch(/^\s+- \.\.\/\.\.\/shared\/proxy:\/etc\/iris-proxy:ro$/m);
    expect(proxy).toMatch(/^\s+user: '101:101'$/m);
    expect(proxy).toMatch(/^\s+cap_drop:\n\s+- ALL$/m);
    expect(proxy).toMatch(/^\s+- no-new-privileges:true$/m);
    expect(proxy).toMatch(/^\s+read_only: true$/m);
    expect(proxy).toMatch(/^\s+restart: unless-stopped$/m);
  });

  it('proxies TCP (sessions and headers pass through) and lets old workers finish on reload', () => {
    const conf = deploy.match(/<<'NGINX'\n([\s\S]*?)\nNGINX\n/)![1];
    expect(conf).toMatch(/^stream \{$/m);
    expect(conf).not.toMatch(/^http \{|proxy_set_header/m);
    expect(conf).toMatch(/^worker_shutdown_timeout 1h;$/m);
    expect(conf).toMatch(/resolver 127\.0\.0\.11/);
    expect(conf).toMatch(/listen 4000; proxy_pass iris_api;/);
    expect(conf).toMatch(/listen 3000; proxy_pass portal;/);
    // By name (follows a restart) and, until the name resolves, by address (codex review).
    expect(deploy).toMatch(/server %s:%s resolve; server %s:%s backup;/);
  });

  it('switches only after the new containers are healthy and probed, then drains the old ones', () => {
    const rolling = deploy.slice(deploy.indexOf('# Rolling (#316)'));
    const order = [
      '--no-recreate "${scale[@]}"',
      'wait_healthy "${new[@]}"',
      'switch_proxy "$(new_of iris)"',
      'point_current "$release"',
      'open_connections "$id"',
      'docker rm -f "${old[@]}"',
    ].map((step) => rolling.indexOf(step));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(deploy).toMatch(/^drain_timeout=\$\{DEPLOY_DRAIN_TIMEOUT:-300\}$/m);
    // The old worker gets SIGTERM (stop after the current job) with the whole drain window.
    expect(deploy).toMatch(/docker stop -t "\$drain_timeout" "\$id"/);
  });

  it('has deploy-staging hold a session across deploy.sh and fail a rolling deploy that drops one', () => {
    const ci = read('.github/workflows/ci.yml');
    const staging = ci.slice(ci.indexOf('  deploy-staging:'), ci.indexOf('  deploy-production:'));
    const production = ci.slice(ci.indexOf('  deploy-production:'));
    expect(staging).toMatch(/scp .* scripts\/rollout-watch\.js /);
    const start = staging.indexOf('/watch/rollout-watch.js $IRIS_API_PORT $PORTAL_PORT');
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(staging.indexOf('./deploy.sh; \\'));
    expect(staging).toMatch(
      /jq -e '\.held\.failed == 0 and \.held\.sockets == 1 and \.held\.spannedSwitch and \.fresh\.failed == 0'/,
    );
    expect(production).not.toMatch(/rollout-watch/);
  });

  it("keeps the portal's auth rate limits in the database, shared by both portals", () => {
    expect(read('apps/portal/lib/auth.ts')).toMatch(/rateLimit: \{ storage: "database" \}/);
    expect(read('src/db/migrate.ts')).toMatch(/'0023_auth_rate_limit': authRateLimit/);
  });
});

describe('deploy-staging runs the hosted stack (issue #440)', () => {
  const ci = read('.github/workflows/ci.yml');
  const uncomment = (text: string) =>
    text
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
  const staging = uncomment(
    ci.slice(ci.indexOf('\n  deploy-staging:\n'), ci.indexOf('\n  deploy-production:\n')),
  );
  const production = uncomment(ci.slice(ci.indexOf('\n  deploy-production:\n')));
  const steps = staging.split(/\n {6}- /);
  const stepIndex = (name: string) => steps.findIndex((s) => s.includes(`name: ${name}\n`));

  it('deploys docker-compose.production.yml with deploy.sh, not the token-mode file', () => {
    expect(staging).toContain(
      'scp "${ssh_opts[@]}" docker-compose.production.yml "$DEPLOY_USER@$DEPLOY_HOST:$release/docker-compose.yml"',
    );
    expect(staging).toContain(
      'scp "${ssh_opts[@]}" deploy/deploy.sh "$DEPLOY_USER@$DEPLOY_HOST:$release/deploy.sh"',
    );
    expect(staging).toContain("IRIS_IMAGE='$IRIS_IMAGE' PORTAL_IMAGE='$PORTAL_IMAGE' ./deploy.sh;");
    expect(staging).not.toMatch(/docker-compose\.staging\.yml/);
    expect(staging).not.toMatch(/IRIS_CONNECT_TOKEN/);
  });

  it('keeps apart from production: its own deploy directory and compose project', () => {
    expect(staging).toMatch(/^\s+DEPLOY_DIR: \/opt\/iris-staging$/m);
    expect(production).toMatch(/^\s+DEPLOY_DIR: \/opt\/iris-production$/m);
    expect(staging).toContain(`printf "COMPOSE_PROJECT_NAME='iris-staging'\\n"`);
    expect(staging).toContain(
      'release="$DEPLOY_DIR/releases/staging-${GITHUB_SHA::12}-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"',
    );
  });

  it('fails by name when the box is configured and a hosted setting is missing', () => {
    expect(staging).toContain('for name in BETTER_AUTH_SECRET SMTP_URL PORTAL_URL SMTP_FROM; do');
    expect(staging).toContain('::error::The staging environment is missing:');
    for (const name of ['BETTER_AUTH_SECRET', 'SMTP_URL']) {
      expect(staging).toContain(`${name}: \${{ secrets.${name} }}`);
    }
    for (const name of ['PORTAL_URL', 'SMTP_FROM']) {
      expect(staging).toContain(`${name}: \${{ vars.${name} }}`);
    }
    expect(staging).toContain('::error::PORTAL_URL must be https');
    // Still skips when there is no box at all (a fork).
    expect(staging).toContain('::notice::Staging secrets not configured - skipping deploy.');
  });

  // The same secret files and the same _FILE pointers as production, so the deploy
  // that gates production's promotion configures the services the same way.
  it("writes the release's secrets and optional settings as production does", () => {
    const lines = (text: string) =>
      [
        ...text.matchAll(
          /^\s+(put_secret \w+ "\$\w+"|\[ -z "\$\w+" \] \|\| printf "\w+_FILE=.*)$/gm,
        ),
      ].map((m) => m[1]);
    expect(lines(staging)).toHaveLength(10);
    expect(lines(staging)).toEqual(lines(production));
    const optional =
      /for name in IRIS_SECURITY_CONTACT IRIS_ABUSE_CONTACT IRIS_SUPPORT_CONTACT IRIS_SECURITY_TXT_EXPIRES_DAYS \\\n\s+IRIS_S3_ENDPOINT IRIS_S3_BUCKET IRIS_S3_REGION IRIS_S3_ACCESS_KEY_ID IRIS_MANAGED_AI_PROVIDER \\\n\s+IRIS_STRIPE_PRICE_PRO IRIS_STRIPE_PRICE_TEAM/;
    // Both take the status page URL (#317, #515).
    expect(staging).toMatch(new RegExp(`${optional.source} IRIS_STATUS_URL; do`));
    // Production also takes the payment grace period (#639); staging runs no Stripe sweep.
    expect(production).toMatch(
      new RegExp(`${optional.source} IRIS_BILLING_GRACE_DAYS IRIS_STATUS_URL; do`),
    );
    expect(staging).toContain("if [ ! -s master_key ]; then printf 'k1:%s'");
    expect(staging).toContain('if [ ! -s pg_password ]; then');
  });

  it("publishes on loopback ports that default apart from production's", () => {
    expect(staging).toContain("IRIS_API_PORT: ${{ vars.IRIS_API_PORT || '14000' }}");
    expect(staging).toContain("PORTAL_PORT: ${{ vars.PORTAL_PORT || '13000' }}");
    expect(staging).toContain(`printf 'IRIS_API_PORT=%d\\nPORTAL_PORT=%d\\n'`);
  });

  it('deploys the digests it built, and records staged-<sha> only after the deploy', () => {
    expect(staging).toContain(
      'IRIS_IMAGE: ghcr.io/${{ github.repository }}@${{ steps.iris_image.outputs.digest }}',
    );
    expect(staging).toContain(
      'PORTAL_IMAGE: ghcr.io/${{ github.repository }}-portal@${{ steps.portal_image.outputs.digest }}',
    );
    const deploy = stepIndex('Deploy');
    expect(deploy).toBeGreaterThan(0);
    expect(stepIndex('Record the staged digests')).toBe(steps.length - 1);
    expect(stepIndex('Record the staged digests')).toBe(deploy + 1);
    // The runner-side portal boot (#273) is gone: staging serves the portal itself.
    expect(staging).not.toMatch(/portal-smoke/);
  });

  it('proves Chromium in iris and the worker, and both host ports, after deploy.sh', () => {
    const deploy = steps[stepIndex('Deploy')];
    const smoke = deploy.slice(deploy.indexOf('./deploy.sh;'));
    expect(smoke).toContain('for service in iris worker; do');
    expect(smoke).toContain('require(\\"./dist/browser\\").launchBrowser()');
    expect(smoke).toContain('docker compose exec -T iris node dist/cli.js --version');
    expect(smoke).toContain('http://127.0.0.1:$IRIS_API_PORT/health/ready');
    expect(smoke).toContain('http://127.0.0.1:$PORTAL_PORT/api/health');
  });

  // Compose takes COMPOSE_PROJECT_NAME from the project's .env over the file's top-level
  // `name: iris-production`; deploy.sh writes .env from settings.env. Needs only the
  // docker CLI (no daemon): required under CI, skipped locally without it.
  const composeCli = (() => {
    try {
      execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' });
      return true;
    } catch {
      if (process.env.CI) throw new Error('docker compose is required in CI');
      return false;
    }
  })();
  (composeCli ? it : it.skip)('names the compose project iris-staging through settings.env', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iris-staging-name-'));
    try {
      fs.copyFileSync(
        path.join(ROOT, 'docker-compose.production.yml'),
        path.join(dir, 'docker-compose.yml'),
      );
      const digest = `sha256:${'a'.repeat(64)}`;
      fs.writeFileSync(
        path.join(dir, '.env'),
        "COMPOSE_PROJECT_NAME='iris-staging'\nPORTAL_URL='https://staging.example'\n" +
          `SMTP_FROM='IRIS <no-reply@example.com>'\nIRIS_IMAGE=ghcr.io/o/iris@${digest}\n` +
          `PORTAL_IMAGE=ghcr.io/o/iris-portal@${digest}\nIRIS_API_PORT=14000\nPORTAL_PORT=13000\n`,
      );
      const config = JSON.parse(
        execFileSync('docker', ['compose', 'config', '--format', 'json', '--no-path-resolution'], {
          cwd: dir,
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? '',
          },
        }),
      ) as { name: string; services: Record<string, { ports?: { published: string }[] }> };
      expect(config.name).toBe('iris-staging');
      // Published by the proxy since #316.
      expect(config.services.proxy.ports?.map((p) => p.published)).toEqual(['14000', '13000']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Staging's own object store (issue #514): SeaweedFS from a staging-only compose file
 * that deploy-staging copies into the release and names in COMPOSE_FILE. Production
 * never gets it, and its key is generated on the box, never a workflow secret.
 */
describe('staging object store (issue #514)', () => {
  const uncomment = (text: string) =>
    text
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
  const store = uncomment(read('docker-compose.staging-s3.yml'));
  const ci = read('.github/workflows/ci.yml');
  const staging = uncomment(
    ci.slice(ci.indexOf('\n  deploy-staging:\n'), ci.indexOf('\n  deploy-production:\n')),
  );
  const production = uncomment(ci.slice(ci.indexOf('\n  deploy-production:\n')));

  it('runs SeaweedFS pinned exactly as in CI, with identities, on loopback, in a named volume', () => {
    const image = /^\s+image: (chrislusf\/seaweedfs:[\d.]+@sha256:[0-9a-f]{64})$/m.exec(store)?.[1];
    expect(image).toBeDefined();
    expect(ci).toContain(`            ${image} \\\n            server -s3 -s3.config=`);
    expect(store).toContain(
      "command: ['server', '-dir=/data', '-s3', '-s3.config=/run/secrets/seaweedfs_s3']",
    );
    expect(store).toMatch(/^ {6}- '127\.0\.0\.1:\$\{IRIS_S3_PORT:-18333\}:8333'$/m);
    expect(store).toMatch(/^ {6}- seaweedfs-data:\/data$/m);
    expect(store).toMatch(/^volumes:\n {2}seaweedfs-data:$/m);
    // Shared, not per release: compose does not recreate the store when only a secret
    // file's path changes, so a pruned release would take its bind source away.
    expect(store).toMatch(
      /^ {2}seaweedfs_s3:\n {4}file: \.\.\/\.\.\/shared\/secrets\/seaweedfs_s3\.json$/m,
    );
    expect(store).toMatch(/^\s+- no-new-privileges:true$/m);
    expect(store).toMatch(/^\s+mem_limit: \d+[mg]$/m);
  });

  it('reaches staging alone: deploy-staging copies it and names it in COMPOSE_FILE', () => {
    expect(staging).toContain(
      'scp "${ssh_opts[@]}" docker-compose.staging-s3.yml "$DEPLOY_USER@$DEPLOY_HOST:$release/docker-compose.staging-s3.yml"',
    );
    expect(staging).toContain(
      `printf "COMPOSE_FILE='docker-compose.yml:docker-compose.staging-s3.yml'\\n"`,
    );
    expect(production).not.toMatch(/staging-s3|seaweedfs|COMPOSE_FILE/);
    expect(read('docker-compose.production.yml')).not.toMatch(/seaweedfs/);
  });

  it('generates the key on the box once and points the services at it only with an endpoint', () => {
    expect(staging).toContain('if [ ! -s s3_secret_access_key ]; then head -c 32 /dev/urandom');
    expect(staging).toContain('mv seaweedfs_s3.json.new seaweedfs_s3.json');
    // The image's entrypoint drops to `seaweed` (uid 1000) before reading it (codex review).
    expect(staging).toContain('chown 1000:1000 seaweedfs_s3.json; chmod 400 seaweedfs_s3.json');
    // A new file renamed over put_secret's read-only one (codex review): no truncation.
    expect(staging).toContain(
      `printf '%s' \\"\\$key\\" > $release/secrets/s3_secret_access_key.new`,
    );
    expect(staging).toContain(
      'mv $release/secrets/s3_secret_access_key.new $release/secrets/s3_secret_access_key"',
    );
    // Never a workflow secret; bucket and key id only with the endpoint (a partial
    // configuration exits 3).
    expect(staging).not.toMatch(/secrets\.IRIS_S3_/);
    expect(staging).toContain(
      "IRIS_S3_BUCKET: ${{ vars.IRIS_S3_ENDPOINT && 'iris-staging' || '' }}",
    );
    expect(staging).toContain(
      "IRIS_S3_ACCESS_KEY_ID: ${{ vars.IRIS_S3_ENDPOINT && 'iris-staging' || '' }}",
    );
    expect(staging).toMatch(
      /if \[ -n "\$IRIS_S3_ENDPOINT" \]; then\n\s+printf "IRIS_S3_SECRET_ACCESS_KEY_FILE='\/run\/secrets\/s3_secret_access_key'\\n"\n\s+fi/,
    );
    // Production keeps its own store's settings from its environment (#549).
    expect(production).toContain(
      'IRIS_S3_SECRET_ACCESS_KEY: ${{ secrets.IRIS_S3_SECRET_ACCESS_KEY }}',
    );
  });

  it('proves the bucket exists and refuses an unsigned request after the deploy', () => {
    const smoke = staging.slice(staging.indexOf('./deploy.sh;'));
    expect(smoke).toContain('s3.bucket.create -name iris-staging');
    expect(smoke).toContain('http://127.0.0.1:18333/iris-staging/');
    expect(smoke).toContain('[ \\"\\$code\\" = 403 ]');
  });

  const composeCli = (() => {
    try {
      execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' });
      return true;
    } catch {
      if (process.env.CI) throw new Error('docker compose is required in CI');
      return false;
    }
  })();
  (composeCli ? it : it.skip)('merges with the production file under COMPOSE_FILE', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iris-staging-s3-'));
    try {
      fs.copyFileSync(
        path.join(ROOT, 'docker-compose.production.yml'),
        path.join(dir, 'docker-compose.yml'),
      );
      fs.copyFileSync(
        path.join(ROOT, 'docker-compose.staging-s3.yml'),
        path.join(dir, 'docker-compose.staging-s3.yml'),
      );
      const digest = `sha256:${'a'.repeat(64)}`;
      fs.writeFileSync(
        path.join(dir, '.env'),
        "COMPOSE_PROJECT_NAME='iris-staging'\nPORTAL_URL='https://staging.example'\n" +
          `SMTP_FROM='IRIS <no-reply@example.com>'\nIRIS_IMAGE=ghcr.io/o/iris@${digest}\n` +
          `PORTAL_IMAGE=ghcr.io/o/iris-portal@${digest}\n` +
          "COMPOSE_FILE='docker-compose.yml:docker-compose.staging-s3.yml'\n",
      );
      const config = JSON.parse(
        execFileSync('docker', ['compose', 'config', '--format', 'json', '--no-path-resolution'], {
          cwd: dir,
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? '',
          },
        }),
      ) as {
        name: string;
        services: Record<string, { ports?: { host_ip: string; published: string }[] }>;
        volumes: Record<string, { name: string }>;
      };
      expect(config.name).toBe('iris-staging');
      expect(Object.keys(config.services).sort()).toEqual([
        'egress',
        'iris',
        'portal',
        'postgres',
        'proxy',
        'seaweedfs',
        'worker',
      ]);
      expect(config.services.seaweedfs.ports).toEqual([
        expect.objectContaining({ host_ip: '127.0.0.1', published: '18333' }),
      ]);
      expect(config.volumes['seaweedfs-data'].name).toBe('iris-staging_seaweedfs-data');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Dockerfile.portal (issue #273)', () => {
  const dockerfile = read('Dockerfile.portal');

  it('runs the standalone server as uid 1001 on the engines-floor Node line', () => {
    // Digest-pinned since #360.
    expect(dockerfile).toMatch(/^FROM node:24-alpine@sha256:[0-9a-f]{64} AS runtime$/m);
    expect(dockerfile).toMatch(/^USER portal$/m);
    expect(dockerfile).toMatch(/adduser -D -H -u 1001 portal/);
    expect(dockerfile).toMatch(/^CMD \["node", "apps\/portal\/server\.js"\]$/m);
    // Readiness, not liveness: the deploy waits on this (#273).
    expect(dockerfile).toMatch(
      /^\s+CMD \["node", "-e", "fetch\('http:\/\/127\.0\.0\.1:3000\/api\/health'\)/m,
    );
    expect(read('apps/portal/next.config.ts')).toMatch(/output: "standalone"/);
  });

  it('has its own ignore file that keeps credentials out of the context', () => {
    const ignore = read('Dockerfile.portal.dockerignore');
    expect(ignore).toMatch(/^\*\*\/\.env$/m);
    expect(ignore).toMatch(/^secrets$/m);
    expect(ignore).toMatch(/^\*\*\/node_modules$/m);
  });
});

describe('image base tag and dependency updates (issue #306)', () => {
  /** The playwright version npm installed, from the lockfile, not a range. */
  const installed = JSON.parse(read('package-lock.json')).packages['node_modules/playwright']
    .version as string;

  it('every Playwright base image in the Dockerfile matches the installed playwright', () => {
    const tags = [
      ...read('Dockerfile').matchAll(
        // Up to the final `-<distro>` suffix, so a pre-release (`v1.64.0-beta-1-noble`) stays whole.
        /^FROM mcr\.microsoft\.com\/playwright:v(.+?)-\w+(?:@sha256:[0-9a-f]{64})?(\s|$)/gm,
      ),
    ].map((m) => m[1]);
    // Three stages (deps, build, runtime), so a match can never be vacuous. The library and
    // the bundled browsers are matched pairs (Dockerfile header): a bump of one without the
    // other breaks the image in ways that look like application bugs.
    expect(tags).toHaveLength(3);
    expect(new Set(tags)).toEqual(new Set([installed]));
  });

  it('Dependabot watches the Docker base images', () => {
    const dependabot = read('.github/dependabot.yml');
    expect(dependabot).toMatch(/- package-ecosystem: docker\n/);
  });
});

describe('image supply chain (issue #360)', () => {
  const nonComment = (file: string) =>
    read(file)
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');

  it.each(['Dockerfile', 'Dockerfile.portal'])('pins every base image in %s by digest', (file) => {
    const froms = [...read(file).matchAll(/^FROM (\S+)/gm)].map((m) => m[1]);
    expect(froms.length).toBeGreaterThanOrEqual(2);
    for (const from of froms) expect(from).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it('ships third-party notices generated from what the deps stage installed', () => {
    const dockerfile = nonComment('Dockerfile');
    expect(dockerfile).toMatch(
      /RUN node scripts\/third-party-notices\.js \. > THIRD_PARTY_NOTICES\.txt/,
    );
    expect(dockerfile).toMatch(/COPY --from=deps \/app\/THIRD_PARTY_NOTICES\.txt/);
  });

  it('removes npm from the runtime image', () => {
    const runtime = nonComment('Dockerfile').split(/^FROM .* AS runtime$/m)[1];
    expect(runtime).toMatch(/rm -rf \/usr\/lib\/node_modules\/npm \/usr\/bin\/npm \/usr\/bin\/npx/);
  });

  it('scans both images in CI with a digest-pinned Trivy, failing on fixable CRITICAL', () => {
    const ci = nonComment('.github/workflows/ci.yml');
    expect(ci).toMatch(/TRIVY: aquasec\/trivy:[\d.]+@sha256:[0-9a-f]{64}/);
    expect(ci).toMatch(/for image in iris:ci iris-portal:ci; do/);
    // Both images scanned before the gate fails (PR bot review: bash -e stopped at the first).
    expect(ci).toMatch(
      /--severity CRITICAL --ignore-unfixed --exit-code 1 "\$sbom" \|\| failed=1\n\s+done\n\s+exit "\$failed"/,
    );
    expect(ci).toMatch(/trivy image --timeout \S+ --format cyclonedx/);
    expect(ci).toMatch(/uses: actions\/upload-artifact@[0-9a-f]{40}/);
    // Uploaded even when the gate failed (codex review).
    expect(ci).toMatch(/- if: \$\{\{ !cancelled\(\) \}\}\n\s+uses: actions\/upload-artifact@/);
  });
});

describe('third-party notices script (issue #360)', () => {
  const { notices, productionPackages } = require('../scripts/third-party-notices.js');

  it('lists every installed production dependency with its license text', () => {
    const text: string = notices(ROOT);
    const packages: Array<{ dir: string; version: string }> = productionPackages(ROOT);
    expect(packages.length).toBeGreaterThan(20);
    expect(text).toMatch(/^ws@\d+\.\d+\.\d+\nLicense: MIT\n/m);
    expect(text).toMatch(/Copyright/);
  });

  it('leaves out dev dependencies', () => {
    const names = productionPackages(ROOT).map((p: { dir: string }) => p.dir);
    expect(names).not.toContain('node_modules/jest');
    expect(names).not.toContain('node_modules/typescript');
  });
});

describe('workflow pinning and deploy configuration (issue #359)', () => {
  const workflows = fs
    .readdirSync(path.join(ROOT, '.github/workflows'))
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => [f, read(path.join('.github/workflows', f))] as const);
  const uses = workflows.flatMap(([file, text]) =>
    [...text.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map((m) => [file, m[1]] as const),
  );

  it('finds the workflow steps it checks', () => {
    expect(uses.length).toBeGreaterThan(10);
  });

  // A tag (`@v7`) is moved by whoever controls the action's repository; a commit SHA
  // is not. Dependabot's github-actions entry keeps the SHAs and their comments current.
  it('pins every action and reusable workflow to a full commit SHA', () => {
    const floating = uses.filter(
      ([file, ref]) =>
        !/@[0-9a-f]{40}$/.test(ref) &&
        // The one documented exception: the reviewer floats so an upstream scope change
        // cannot fail it silently (see check-workflow-calls.yml); the guard is pinned.
        !(
          file === 'glm-review.yml' &&
          ref === 'frankbria/glm-review/.github/workflows/review.yml@main'
        ),
    );
    expect(floating).toEqual([]);
  });

  it('trusts no host key on first use: staging and production require SSH_KNOWN_HOSTS', () => {
    const ci = read('.github/workflows/ci.yml');
    // Commands only: a comment may explain why ssh-keyscan is not used.
    const commands = ci
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
    expect(commands).not.toMatch(/ssh-keyscan/);
    expect(
      ci.match(/::error::Set SSH_KNOWN_HOSTS in the (staging|production) environment/g),
    ).toHaveLength(2);
  });

  it('bounds both deploy jobs with a timeout', () => {
    const ci = read('.github/workflows/ci.yml');
    for (const job of ['deploy-staging', 'deploy-production']) {
      const body = ci.slice(
        ci.indexOf(`\n  ${job}:`),
        ci.indexOf('steps:', ci.indexOf(`\n  ${job}:`)),
      );
      expect(body).toMatch(/timeout-minutes: \d+/);
    }
  });
});

/**
 * The dependency audit gate (issue #363) is one line of ci.yml. Nothing else fails when
 * it is deleted, made advisory or widened to a level that never trips, so these pin it.
 * That it does catch a vulnerable production dependency of either package is shown
 * against the registry in the PR, not here: the suite makes no network calls.
 */
describe('dependency audit gate (issue #363)', () => {
  const ci = read('.github/workflows/ci.yml')
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  /** One top-level job's text, from its key to the next job's key. */
  const job = (name: string) => {
    const start = ci.indexOf(`\n  ${name}:\n`);
    expect(start).toBeGreaterThan(-1);
    // Any line at a job key's indent ends the job, a quoted key too.
    const next = ci.slice(start + 1).search(/\n {2}\S/);
    return next === -1 ? ci.slice(start) : ci.slice(start, start + 1 + next);
  };

  it('fails the build on a high or critical advisory in a production dependency', () => {
    const audits = ci.split('\n').filter((line) => /npm audit/.test(line));
    expect(audits.map((line) => line.trim())).toEqual([
      '- run: npm audit --omit=dev --audit-level=high',
    ]);
    // The job ends with that line: the step is in `build`, and has no key after it
    // (`if: false`, a `shell` that swallows the exit code, a `working-directory`).
    expect(job('build').trimEnd().endsWith(`\n${audits[0]}`)).toBe(true);
    expect(ci).not.toMatch(/^ *defaults:/m);
  });

  it('cannot be passed over: no step of the build job may fail quietly', () => {
    expect(job('build')).not.toMatch(/continue-on-error/);
  });

  it('gates both deploys, which run only after the build job', () => {
    for (const deploy of ['deploy-staging', 'deploy-production']) {
      const settings = job(deploy).split('\n    steps:\n')[0];
      expect(settings).toMatch(/\n {4}needs: (build|\[build\])\n/);
      // A status function in the job's `if` would run it after a failed build.
      expect(settings).toMatch(/\n {4}if: /);
      // Function names are case-insensitive and may be spaced from the bracket.
      expect(settings).not.toMatch(/\b(always|cancelled|failure)\s*\(/i);
    }
  });

  // `npm audit` at the root reads the root lockfile, which holds a workspace's
  // dependencies too. A portal that stopped being a workspace would drop out of it.
  it('covers the portal: it is a workspace recorded in the root lockfile', () => {
    const root = JSON.parse(read('package.json')) as { workspaces: string[] };
    expect(root.workspaces).toContain('apps/*');
    const portal = JSON.parse(read('apps/portal/package.json')) as {
      dependencies: Record<string, string>;
    };
    const lock = JSON.parse(read('package-lock.json')) as {
      packages: Record<string, { dependencies?: Record<string, string> }>;
    };
    expect(Object.keys(portal.dependencies).length).toBeGreaterThan(5);
    expect(lock.packages['apps/portal']?.dependencies).toEqual(portal.dependencies);
  });

  // Development dependencies are outside the gate; their advisories arrive as
  // Dependabot security updates, whose PRs then pass through it.
  it('leaves development dependencies to Dependabot security updates for the one lockfile', () => {
    const dependabot = read('.github/dependabot.yml');
    const npm = dependabot.slice(
      dependabot.indexOf('- package-ecosystem: npm'),
      dependabot.indexOf('- package-ecosystem: github-actions'),
    );
    expect(npm).toMatch(/directory: \/\n/);
    expect(npm).toMatch(
      /security-updates:\n\s+applies-to: security-updates\n\s+patterns: \["\*"\]/,
    );
  });
});
