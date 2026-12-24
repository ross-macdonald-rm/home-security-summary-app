#!/usr/bin/env node
/**
 * Interactive Ring authentication. Run by the HUMAN in a terminal, never by the AI.
 *
 *   npm run auth            Sign in (e-mail, password, 2FA) and store the refresh token
 *   npm run auth:status     Show whether a token is stored (never prints it); add --verify to test it
 *   npm run auth:logout     Delete the stored token
 *   npm run http-token      Generate a bearer token for the optional HTTP transport
 *
 * The password and 2FA code are sent only to Ring (oauth.ring.com) by ring-client-api,
 * are never written to disk, and are dropped from memory when the process exits.
 */
import { randomBytes } from 'node:crypto'
import readline from 'node:readline'
import { Writable } from 'node:stream'
import { loadConfig } from '../config.js'
import { createHttpTokenStore, createRefreshTokenStore, loadRefreshToken } from './token-store.js'

function ask(question: string, hidden = false): Promise<string> {
  let muted = false
  const output = new Writable({
    write(chunk, _enc, cb) {
      if (!muted) process.stdout.write(chunk)
      cb()
    },
  })
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true })
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close()
      if (hidden) process.stdout.write('\n')
      resolve(answer.trim())
    })
    muted = hidden
  })
}

async function login() {
  const config = loadConfig()
  const store = createRefreshTokenStore(config)
  if (!process.stdin.isTTY) {
    console.error('This command must be run interactively in a terminal.')
    process.exit(1)
  }
  console.log('Ring MCP: secure sign-in')
  console.log('------------------------')
  console.log('Your password and 2FA code go only to Ring. They are never saved.')
  console.log(`The resulting refresh token will be stored in: ${store.description}\n`)

  const { RingRestClient } = await import('ring-client-api/rest-client')
  const email = await ask('Ring e-mail: ')
  const password = await ask('Ring password (hidden): ', true)
  if (!email || !password) {
    console.error('E-mail and password are required.')
    process.exit(1)
  }
  // JS strings are immutable and cannot be wiped; the password lives only in this short-lived process.
  const client = new RingRestClient({ email, password, controlCenterDisplayName: 'ring-mcp' })

  try {
    await client.getCurrentAuth()
  } catch (e) {
    if (!client.promptFor2fa) {
      console.error(`\nSign-in failed: ${(e as Error).message}`)
      process.exit(1)
    }
    console.log(`\n${client.promptFor2fa}`)
    let ok = false
    for (let attempt = 1; attempt <= 5 && !ok; attempt++) {
      const code = await ask('2FA code: ')
      if (!/^\d{4,8}$/.test(code)) {
        console.log('The code should be 4–8 digits.')
        continue
      }
      try {
        await client.getAuth(code)
        ok = true
      } catch {
        console.log(attempt < 5 ? 'That code was not accepted. Try again.' : 'Too many failed attempts.')
      }
    }
    if (!ok) process.exit(1)
  }

  const token = client.refreshToken
  if (!token) {
    console.error('Ring did not return a refresh token.')
    process.exit(1)
  }
  await store.set(token)
  client.close()
  console.log(`\n✔ Signed in. Refresh token saved to ${store.description}.`)
  console.log('  The token is never displayed. This server will appear as "ring-mcp" in')
  console.log('  Ring app → Menu → Control Center → Authorised Client Devices, where you can revoke it.')
  process.exit(0)
}

async function status(verify: boolean) {
  const config = loadConfig()
  const store = createRefreshTokenStore(config)
  const token = await loadRefreshToken(config, store)
  console.log(`Token store: ${store.description}`)
  console.log(`Refresh token: ${token ? 'present' : 'NOT FOUND (run `npm run auth`)'}`)
  if (token && verify) {
    const { RealRingGateway } = await import('../ring/real-gateway.js')
    const gw = await RealRingGateway.create(config, store, token)
    try {
      const locations = await gw.listLocations()
      const cameras = await gw.listCameras()
      console.log(`Verified: ${locations.length} location(s), ${cameras.length} camera(s).`)
    } catch (e) {
      console.error(`Verification failed: ${(e as Error).message}`)
      process.exitCode = 1
    } finally {
      await gw.disconnect()
    }
  }
  process.exit(process.exitCode ?? 0)
}

async function logout() {
  const config = loadConfig()
  const store = createRefreshTokenStore(config)
  await store.delete()
  console.log(`Deleted refresh token from ${store.description}.`)
  console.log('To revoke it on Ring\'s side too: Ring app → Control Center → Authorised Client Devices → remove "ring-mcp".')
}

async function httpToken() {
  const config = loadConfig()
  const store = createHttpTokenStore(config)
  const token = randomBytes(36).toString('base64url')
  await store.set(token)
  console.log(`New HTTP bearer token saved to ${store.description}.`)
  console.log('It is shown ONCE below. Configure your remote MCP client with the header:')
  console.log(`\n  Authorization: Bearer ${token}\n`)
  console.log('Clear your terminal scrollback afterwards. Re-run to rotate (invalidates the old token).')
}

const cmd = process.argv[2] ?? 'login'
const run =
  cmd === 'login' ? login() : cmd === 'status' ? status(process.argv.includes('--verify')) : cmd === 'logout' ? logout() : cmd === 'http-token' ? httpToken() : Promise.reject(new Error(`Unknown command ${cmd}`))

run.catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
})
