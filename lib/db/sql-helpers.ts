// Direct SQL Server connection helpers
import sql from 'mssql';

// The free-tier Azure SQL database auto-pauses when idle. The first connection
// after a pause can take up to ~60s while it resumes, and Azure may reject early
// attempts with "database is not currently available" (error 40613). We allow a
// long connect timeout and retry transient failures so the first visitor after a
// quiet period still gets a response.
const CONNECT_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_CONNECT_ATTEMPTS = 4;
const RETRY_DELAY_MS = 5_000;

// Azure SQL transient error numbers, including "database paused / resuming"
const TRANSIENT_ERROR_NUMBERS = new Set([40613, 40197, 40501, 49918, 49919, 49920, 4060, 4221, 10928, 10929]);

/**
 * Parse DATABASE_URL. Supports:
 *  - Prisma style:  sqlserver://host:1433;database=db;user=u;password=p;encrypt=true
 *  - URL style:     sqlserver://u:p@host:1433;database=db;encrypt=true
 *  - ADO.NET style: Server=tcp:host,1433;Initial Catalog=db;User ID=u;Password=p;Encrypt=True;Connect Timeout=60;
 */
function parseConnectionString(dbUrl: string): sql.config {
  const params: Record<string, string> = {};
  // Strip surrounding quotes (often pasted into Vercel by mistake) and a JDBC prefix
  let rest = dbUrl.trim().replace(/^["']|["']$/g, '').replace(/^jdbc:/i, '');
  let server = '';
  let port: number | undefined;
  let user: string | undefined;
  let password: string | undefined;

  if (/^sqlserver:\/\//i.test(rest)) {
    rest = rest.replace(/^sqlserver:\/\//i, '');
    const [hostPart, ...paramParts] = rest.split(';');
    let host = hostPart;
    const at = hostPart.lastIndexOf('@');
    if (at !== -1) {
      const creds = hostPart.slice(0, at);
      host = hostPart.slice(at + 1);
      const colon = creds.indexOf(':');
      user = decodeURIComponent(colon === -1 ? creds : creds.slice(0, colon));
      if (colon !== -1) password = decodeURIComponent(creds.slice(colon + 1));
    }
    const [h, p] = host.split(':');
    server = h;
    if (p) port = parseInt(p, 10);
    rest = paramParts.join(';');
  }

  for (const part of rest.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    params[part.slice(0, eq).trim().toLowerCase().replace(/\s+/g, '')] = part.slice(eq + 1).trim();
  }

  const unbrace = (v?: string) => (v && v.startsWith('{') && v.endsWith('}') ? v.slice(1, -1) : v);

  // ADO.NET: Server=tcp:host,1433
  const adoServer = params['server'] ?? params['datasource'] ?? params['address'];
  if (!server && adoServer) {
    const [h, p] = adoServer.replace(/^tcp:/i, '').split(',');
    server = h;
    if (p) port = parseInt(p, 10);
  }

  const database = params['database'] ?? params['initialcatalog'];
  user = user ?? params['user'] ?? params['userid'] ?? params['uid'] ?? params['username'];
  password = unbrace(password ?? params['password'] ?? params['pwd']);

  const isTrue = (v?: string) => v?.toLowerCase() === 'true' || v?.toLowerCase() === 'yes';

  // Honour a timeout in the connection string if one is longer than our default (values are in seconds)
  const csTimeout = parseInt(
    params['connecttimeout'] ?? params['connectiontimeout'] ?? params['logintimeout'] ?? '',
    10
  );
  const connectionTimeout = Math.max(CONNECT_TIMEOUT_MS, Number.isFinite(csTimeout) ? csTimeout * 1000 : 0);

  const missing = Object.entries({ server, database, user, password })
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length) {
    throw new Error(
      `Could not read ${missing.join(', ')} from DATABASE_URL (recognised keys: ${Object.keys(params).join(', ') || 'none'})`
    );
  }

  return {
    server,
    database,
    user,
    password,
    port: port ?? 1433,
    connectionTimeout,
    requestTimeout: REQUEST_TIMEOUT_MS,
    pool: { min: 0, max: 10, idleTimeoutMillis: 30_000 },
    options: {
      encrypt: true,
      trustServerCertificate: isTrue(params['trustservercertificate']),
      enableArithAbort: true,
    },
  };
}

function getConnectionConfig(): sql.config {
  if (process.env.DATABASE_URL) {
    return parseConnectionString(process.env.DATABASE_URL);
  }

  // Fallback to individual environment variables
  const { DB_SERVER, DB_NAME, DB_USER, DB_PASSWORD } = process.env;
  if (!DB_SERVER || !DB_NAME || !DB_USER || !DB_PASSWORD) {
    throw new Error('Database not configured: set DATABASE_URL (or DB_SERVER, DB_NAME, DB_USER, DB_PASSWORD)');
  }
  return {
    server: DB_SERVER,
    database: DB_NAME,
    user: DB_USER,
    password: DB_PASSWORD,
    port: parseInt(process.env.DB_PORT || '1433', 10),
    connectionTimeout: CONNECT_TIMEOUT_MS,
    requestTimeout: REQUEST_TIMEOUT_MS,
    pool: { min: 0, max: 10, idleTimeoutMillis: 30_000 },
    options: {
      encrypt: true,
      trustServerCertificate: false,
      enableArithAbort: true,
    },
  };
}

function isTransient(error: unknown): boolean {
  const err = error as { number?: number; code?: string; originalError?: { number?: number; code?: string } };
  const num = err?.number ?? err?.originalError?.number;
  const code = err?.code ?? err?.originalError?.code;
  return (num !== undefined && TRANSIENT_ERROR_NUMBERS.has(num)) || code === 'ETIMEOUT' || code === 'ESOCKET';
}

// Global connection pool (cached on globalThis so dev hot-reload doesn't leak pools)
const globalForSql = globalThis as unknown as { sqlPoolPromise?: Promise<sql.ConnectionPool> };

async function connectWithRetry(): Promise<sql.ConnectionPool> {
  const config = getConnectionConfig();
  console.log('Attempting to connect to database:', { server: config.server, database: config.database });

  for (let attempt = 1; ; attempt++) {
    const pool = new sql.ConnectionPool(config);
    try {
      await pool.connect();
      pool.on('error', (err) => {
        console.error('Database pool error, resetting pool:', err);
        globalForSql.sqlPoolPromise = undefined;
      });
      console.log(`Database connection successful (attempt ${attempt})`);
      return pool;
    } catch (error) {
      pool.close().catch(() => {});
      if (attempt >= MAX_CONNECT_ATTEMPTS || !isTransient(error)) {
        console.error('Database connection failed:', error instanceof Error ? error.message : String(error));
        throw error;
      }
      console.warn(
        `Database connection attempt ${attempt} failed (database may be resuming from pause), retrying in ${RETRY_DELAY_MS / 1000}s...`
      );
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    }
  }
}

export async function getPool(): Promise<sql.ConnectionPool> {
  if (!globalForSql.sqlPoolPromise) {
    // Share one in-flight connection attempt between concurrent requests
    globalForSql.sqlPoolPromise = connectWithRetry().catch((error) => {
      globalForSql.sqlPoolPromise = undefined;
      throw error;
    });
  }
  return globalForSql.sqlPoolPromise;
}
