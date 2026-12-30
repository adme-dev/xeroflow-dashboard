import { createEvent } from 'h3'
import { describe, expect, it } from 'vitest'
import { resolveMcpRuntimeConfig } from '~~/server/utils/ai/mcp/runtimeConfig'
import {
  requireHostedVehicleSearchIntake,
  requireVehicleSearchGrant,
  resolveVehicleSearchReadGate
} from '~~/server/utils/reporting/vehicleSearch/runtime'

const site = {
  siteId: '00000000-0000-4000-8000-000000000581',
  clientId: '00000000-0000-4000-8000-000000000582',
  dealerId: '00000000-0000-4000-8000-000000000583',
  dealerCode: 'example-dealer',
  hostname: 'dealer.example',
  clientName: 'Example Dealer'
}
const compact = {
  appHost: 'report.example',
  binding: site,
  grantId: '00000000-0000-4000-8000-000000000584',
  dbRole: 'report_pilot',
  db: 'secretBundle',
  ingestMode: 'active',
  read: '1',
  readerIds: '00000000-0000-4000-8000-000000000585'
}
const databaseUrl = 'postgresql://report_pilot:fixture@db.example/report?sslmode=verify-full'
const hmacSecret = 'a'.repeat(32)
const bundle = (vehicleSearchHosted: unknown) => JSON.stringify({ vehicleSearchHosted })
const env = {
  MCP_SUITE_CONFIG: bundle(compact),
  XEROFLOW_ROOFTOP_PREVIEW_GRANTS: bundle({ hmacSecret, databaseUrl })
}

function eventWith(bindings: Record<string, unknown>) {
  const request = {
    url: '/',
    headers: Object.fromEntries([
      ['host', compact.appHost],
      ['x-forwarded-proto', 'https']
    ])
  }
  const event = createEvent(
    request as Parameters<typeof createEvent>[0],
    {} as Parameters<typeof createEvent>[1]
  )
  event.context.cloudflare = { env: bindings }
  return event
}

describe('hosted vehicle search configuration', () => {
  it('reads all eight compact fields and the dedicated encrypted credentials', () => {
    const event = eventWith(env)
    const gate = {
      site,
      grantId: compact.grantId,
      appHost: compact.appHost,
      dbRole: compact.dbRole,
      connectionString: databaseUrl
    }
    expect(requireHostedVehicleSearchIntake(event)).toEqual({ ...gate, mode: 'active', secret: hmacSecret })
    const read = resolveVehicleSearchReadGate(event)
    expect(read).toEqual({ ...gate, environment: 'internal', readers: compact.readerIds })
    expect(() => requireVehicleSearchGrant(read.readers, compact.readerIds)).not.toThrow()
  })

  it('accepts exact env names in the compact section and resolves a named database binding', () => {
    const event = eventWith({
      ...env,
      MCP_SUITE_CONFIG: bundle({
        appHost: 'ignored.example',
        VEHICLE_SEARCH_HOSTED_APP_HOST: compact.appHost,
        VEHICLE_SEARCH_HOSTED_BINDING: JSON.stringify(site),
        VEHICLE_SEARCH_HOSTED_GRANT_ID: compact.grantId,
        VEHICLE_SEARCH_HOSTED_DB_ROLE: compact.dbRole,
        VEHICLE_SEARCH_HOSTED_DB: 'PILOT_DATABASE',
        VEHICLE_SEARCH_HOSTED_INGEST_MODE: 'withdrawals_only',
        VEHICLE_SEARCH_HOSTED_READ: '1',
        VEHICLE_SEARCH_HOSTED_READER_IDS: compact.readerIds
      }),
      PILOT_DATABASE: { connectionString: 'postgresql://binding.example/report' }
    })
    expect(requireHostedVehicleSearchIntake(event)).toMatchObject({
      site,
      grantId: compact.grantId,
      appHost: compact.appHost,
      dbRole: compact.dbRole,
      connectionString: 'postgresql://binding.example/report',
      mode: 'withdrawals_only'
    })
    expect(resolveVehicleSearchReadGate(event)).toMatchObject({ readers: compact.readerIds })
  })

  it('prefers direct bindings and treats explicit disablement as authoritative', () => {
    const secret = 'b'.repeat(32)
    const event = eventWith({
      ...env,
      VEHICLE_SEARCH_HOSTED_INGEST_MODE: 'withdrawals_only',
      VEHICLE_SEARCH_HOSTED_DB: { connectionString: 'postgresql://direct.example/report' },
      VEHICLE_SEARCH_HOSTED_HMAC_SECRET: secret,
      VEHICLE_SEARCH_HOSTED_READ: '0'
    })
    expect(requireHostedVehicleSearchIntake(event)).toMatchObject({
      mode: 'withdrawals_only',
      secret,
      connectionString: 'postgresql://direct.example/report'
    })
    expect(() => resolveVehicleSearchReadGate(event)).toThrow(expect.objectContaining({ statusCode: 404 }))
    event.context.cloudflare.env.VEHICLE_SEARCH_HOSTED_HMAC_SECRET = ''
    expect(() => requireHostedVehicleSearchIntake(event)).toThrow(
      expect.objectContaining({ statusCode: 404 })
    )
  })

  it('keeps fully direct legacy configuration working when both JSON sources are malformed', () => {
    const event = eventWith({
      MCP_SUITE_CONFIG: '{',
      XEROFLOW_ROOFTOP_PREVIEW_GRANTS: '{',
      VEHICLE_SEARCH_HOSTED_APP_HOST: compact.appHost,
      VEHICLE_SEARCH_HOSTED_BINDING: JSON.stringify(site),
      VEHICLE_SEARCH_HOSTED_GRANT_ID: compact.grantId,
      VEHICLE_SEARCH_HOSTED_DB_ROLE: compact.dbRole,
      VEHICLE_SEARCH_HOSTED_DB: { connectionString: databaseUrl },
      VEHICLE_SEARCH_HOSTED_INGEST_MODE: 'active',
      VEHICLE_SEARCH_HOSTED_READ: '1',
      VEHICLE_SEARCH_HOSTED_READER_IDS: compact.readerIds,
      VEHICLE_SEARCH_HOSTED_HMAC_SECRET: hmacSecret
    })
    expect(requireHostedVehicleSearchIntake(event)).toMatchObject({
      site,
      secret: hmacSecret,
      mode: 'active'
    })
    expect(resolveVehicleSearchReadGate(event)).toMatchObject({ site, readers: compact.readerIds })
  })

  it.each(['{', 'null', '[]', bundle(null)])(
    'closes intake and reads with malformed compact config %s',
    (raw) => {
      const event = eventWith({ ...env, MCP_SUITE_CONFIG: raw })
      expect(() => requireHostedVehicleSearchIntake(event)).toThrow(
        expect.objectContaining({ statusCode: 404 })
      )
      expect(() => resolveVehicleSearchReadGate(event)).toThrow(expect.objectContaining({ statusCode: 404 }))
    }
  )

  it.each([undefined, '{', '[]', bundle({}), bundle({ hmacSecret: 'short' })])(
    'closes intake with invalid or missing secret config %s',
    (raw) => {
      const event = eventWith({
        ...env,
        MCP_SUITE_CONFIG: bundle({ ...compact, hmacSecret }),
        VEHICLE_SEARCH_HOSTED_DB: { connectionString: databaseUrl },
        XEROFLOW_ROOFTOP_PREVIEW_GRANTS: raw
      })
      expect(() => requireHostedVehicleSearchIntake(event)).toThrow(
        expect.objectContaining({ statusCode: 404 })
      )
      expect(resolveVehicleSearchReadGate(event)).toMatchObject({ environment: 'internal' })
    }
  )

  it.each([
    undefined,
    databaseUrl.replace('verify-full', 'disable'),
    databaseUrl.replace('report_pilot', 'shared_role')
  ])('closes the bundled database gate with invalid credentials %s', (url) => {
    const event = eventWith({
      ...env,
      XEROFLOW_ROOFTOP_PREVIEW_GRANTS: bundle({ hmacSecret, databaseUrl: url })
    })
    expect(() => requireHostedVehicleSearchIntake(event)).toThrow(
      expect.objectContaining({ statusCode: 404 })
    )
    expect(() => resolveVehicleSearchReadGate(event)).toThrow(expect.objectContaining({ statusCode: 404 }))
  })

  it('keeps existing MCP flags enabled alongside the pilot section', () => {
    const event = eventWith({
      MCP_SUITE_CONFIG: JSON.stringify({ writes: true, vehicleSearchHosted: compact })
    })
    expect(resolveMcpRuntimeConfig(event).suiteFlags.writes).toBe(true)
  })
})
