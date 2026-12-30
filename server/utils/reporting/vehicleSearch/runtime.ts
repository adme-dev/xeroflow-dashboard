import { createError, getRequestURL, type H3Event } from 'h3'
import { reportingUuid, siteBindingSchema } from './contract'
import type { HostedIntakeMode } from './hosted'

function readBinding(raw: unknown) {
  if (typeof raw === 'string') {
    try {
      return siteBindingSchema.parse(JSON.parse(raw))
    } catch {
      // A malformed or partial binding leaves the pilot closed.
    }
  }
  throw createError({ statusCode: 404, statusMessage: 'Report unavailable' })
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function hostedSection(raw: unknown) {
  if (typeof raw !== 'string') return undefined
  try {
    return record(record(JSON.parse(raw))?.vehicleSearchHosted)
  } catch {
    return undefined
  }
}

function hostedConfig(env: Record<string, unknown> = {}) {
  const compact = hostedSection(env.MCP_SUITE_CONFIG)
  const secrets = hostedSection(env.XEROFLOW_ROOFTOP_PREVIEW_GRANTS)
  const setting = (suffix: string, key: string) => {
    const name = `VEHICLE_SEARCH_HOSTED_${suffix}`
    if (Object.hasOwn(env, name)) return env[name]
    return compact && Object.hasOwn(compact, name) ? compact[name] : compact?.[key]
  }

  const db = setting('DB', 'db')
  const dbRole = setting('DB_ROLE', 'dbRole')
  const bundledSite = setting('BINDING', 'binding')
  let connectionString = record(db)?.connectionString
  if (!Object.hasOwn(env, 'VEHICLE_SEARCH_HOSTED_DB')) {
    connectionString = undefined
    if (db === 'secretBundle') {
      connectionString = bundledDatabaseUrl(secrets?.databaseUrl, dbRole)
    } else if (typeof db === 'string' && /^[A-Z][A-Z0-9_]*$/.test(db) && Object.hasOwn(env, db)) {
      connectionString = record(env[db])?.connectionString
    }
  }
  return {
    appHost: setting('APP_HOST', 'appHost'),
    site:
      !Object.hasOwn(env, 'VEHICLE_SEARCH_HOSTED_BINDING') && record(bundledSite)
        ? JSON.stringify(bundledSite)
        : bundledSite,
    grantId: setting('GRANT_ID', 'grantId'),
    dbRole,
    connectionString,
    ingestMode: setting('INGEST_MODE', 'ingestMode'),
    read: setting('READ', 'read'),
    readerIds: setting('READER_IDS', 'readerIds'),
    secret: Object.hasOwn(env, 'VEHICLE_SEARCH_HOSTED_HMAC_SECRET')
      ? env.VEHICLE_SEARCH_HOSTED_HMAC_SECRET
      : secrets?.hmacSecret
  }
}

function bundledDatabaseUrl(raw: unknown, dbRole: unknown) {
  if (typeof raw !== 'string') return undefined
  try {
    const url = new URL(raw)
    // Allow only the explicit TLS mode. pg accepts connection overrides in query parameters.
    if (
      url.protocol === 'postgresql:'
      && url.hostname
      && decodeURIComponent(url.username) === dbRole
      && url.password
      && url.pathname.length > 1
      && !url.hash
      && url.search === '?sslmode=verify-full'
    )
      return url.href
  } catch {
    return undefined
  }
}

export function requireLocalVehicleSearchQa(event: H3Event) {
  if (event.context.cloudflare || process.env.NODE_ENV !== 'development'
    || process.env.VEHICLE_SEARCH_QA !== '1') {
    throw createError({ statusCode: 404, statusMessage: 'Report unavailable' })
  }
  return readBinding(process.env.VEHICLE_SEARCH_QA_BINDING)
}

function hostedBinding(event: H3Event, config: ReturnType<typeof hostedConfig>) {
  const { appHost, dbRole, connectionString } = config
  const url = getRequestURL(event)
  const grant = reportingUuid.safeParse(config.grantId)
  if (
    url.protocol !== 'https:'
    || url.host !== appHost
    || !grant.success
    || typeof dbRole !== 'string'
    || !/^[a-z][a-z0-9_]{0,62}$/.test(dbRole)
    || typeof connectionString !== 'string'
    || !connectionString
  ) {
    throw createError({ statusCode: 404, statusMessage: 'Vehicle search unavailable' })
  }
  return {
    site: readBinding(config.site),
    grantId: grant.data,
    appHost: url.host,
    dbRole,
    connectionString
  }
}

export function requireHostedVehicleSearchIntake(event: H3Event) {
  const config = hostedConfig(event.context.cloudflare?.env)
  const { ingestMode: mode, secret } = config
  if (mode !== 'active' && mode !== 'withdrawals_only') {
    throw createError({ statusCode: 404, statusMessage: 'Vehicle search unavailable' })
  }
  const gate = hostedBinding(event, config)
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) {
    throw createError({ statusCode: 404, statusMessage: 'Vehicle search unavailable' })
  }
  return { ...gate, mode: mode as HostedIntakeMode, secret }
}

export function resolveVehicleSearchReadGate(event: H3Event) {
  if (event.context.cloudflare) {
    const config = hostedConfig(event.context.cloudflare.env)
    if (config.read !== '1') {
      throw createError({ statusCode: 404, statusMessage: 'Report unavailable' })
    }
    return { ...hostedBinding(event, config), environment: 'internal' as const, readers: config.readerIds }
  }
  return {
    environment: 'qa' as const,
    readers: process.env.VEHICLE_SEARCH_QA_READER_IDS,
    site: requireLocalVehicleSearchQa(event)
  }
}

export function requireVehicleSearchGrant(readers: unknown, actor: string) {
  const identity = reportingUuid.safeParse(actor)
  const allowed = typeof readers === 'string'
    ? readers.split(',').map(id => reportingUuid.safeParse(id.trim()))
    : []
  if (!identity.success || !allowed.some(id => id.success && id.data === identity.data)) {
    throw createError({ statusCode: 403, statusMessage: 'Vehicle search report permission required' })
  }
}
