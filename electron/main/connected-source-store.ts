import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import {
  parseConnectedSourceRecord,
  parseDeviceKeypair,
  readGrantedAuthority,
  toConnectedSourceView,
  type ConnectedSourceRecord,
  type ConnectedSourceView,
  type OCDeviceKeypair,
  type SourceAuthority,
  type SourceTransport,
} from '@exawatt/core';
import {
  readJsonDocument,
  writeJsonFileAtomic,
  type JsonValidity,
} from './atomic-json-file';
import type { AddConnectedSourceInput } from '@exawatt/core/desktop-bridge';

/**
 * Persisted registry of configured Agent Sources (ENG-010 C1).
 *
 * Two files, deliberately separate:
 *
 *   <userData>/connected-sources.json      records, no secrets
 *   <userData>/connected-source-secrets.json  OS-encrypted device credentials
 *
 * The split is not tidiness. The records file is the one a diagnostic export,
 * a support bundle, or a bug report may reasonably want to include; keeping
 * every byte of credential material out of it means that decision can never
 * leak one. Nothing in this module writes a secret to the records file, and
 * the secrets file is written only through the OS keychain's encryption.
 *
 * Credential custody follows the probe finding recorded in the project doc:
 * the Gateway's shared token is admin-capable and is never persisted. Exawatt
 * uses it once, in memory, to pair its own device identity at `operator.read`,
 * and persists only the resulting scoped, server-revocable device token. That
 * is what this store holds.
 *
 * A device credential is two things, and this store keeps them as one
 * (ENG-010 C3, after a live run). The Gateway derives the device id from the
 * public key it was paired with and binds the issued token to that id, so the
 * token alone is not a credential: presented by a process that minted a new
 * keypair it is refused with "device token mismatch", which is what made
 * every relaunch of a saved source fail. The private key is therefore held
 * exactly as the token is, encrypted by the OS and never in the records file,
 * and the two are written, read, and cleared together. Half a credential is
 * not a state anything can use.
 *
 * ENG-010 C3 adds one more rule, and it is an identity rule rather than a
 * storage one:
 *
 * **One server, one record.** A source's id is derived from the server its
 * transport points at rather than minted per act of configuring it, and
 * configuring a server this registry already holds returns the record it
 * already has. Everything downstream hangs off that id — the projection plan,
 * each coworker's Exawatt Agent id, its Project placement, its history — so an
 * id that changed when the operator detached and connected the same server
 * again would return the same people as strangers.
 */

const RECORDS_FILE = 'connected-sources.json';
const SECRETS_FILE = 'connected-source-secrets.json';
/** Named for the recovery owner (`storage-health.ts`), which ends a quarantine. */
export {
  RECORDS_FILE as CONNECTED_SOURCE_RECORDS_FILE,
  SECRETS_FILE as CONNECTED_SOURCE_SECRETS_FILE,
};
const RECORDS_SCHEMA_VERSION = 1;

/** One user's registry cannot plausibly need more than this. */
const MAX_SOURCES = 200;
/** A device token is a bounded credential, not a payload. */
const MAX_TOKEN_LENGTH = 16_384;
/**
 * A serialised keypair is a hex secret and a base64url public key, so this is
 * an order of magnitude of headroom rather than a limit anything real meets.
 */
const MAX_KEYPAIR_LENGTH = 2_048;

export interface ConnectedSourceStoreDependencies {
  /** Directory the two files live in. Injected so tests never touch userData. */
  userDataDir: string;
  /** OS-backed encryption. Absent means the platform refused to provide it. */
  encryption?: {
    isAvailable(): boolean;
    encryptString(plain: string): Buffer;
    decryptString(encrypted: Buffer): string;
  };
  now?: () => number;
}

/**
 * The historical source-id input, as a single stable string.
 *
 * The Gateway port remains here for persisted-id compatibility: every source
 * configured before runtime port discovery included it. Server deduplication
 * uses `serverTarget` below, where the mutable service port is correctly not
 * identity. An identity file is likewise access material, not identity.
 *
 * Reads defensively rather than trusting the declared type: `add` is reachable
 * from the renderer, and this runs before `parseConnectedSourceRecord` has had
 * a chance to refuse a shape. Null means "no target could be read", and the
 * caller falls back to a random id that the parse then rejects along with the
 * rest of the record.
 */
function transportTarget(transport: unknown): string | null {
  if (!transport || typeof transport !== 'object' || Array.isArray(transport)) {
    return null;
  }
  const candidate = transport as Record<string, unknown>;
  const parts: readonly unknown[] | null =
    candidate.kind === 'ssh-alias'
      ? ['ssh-alias', candidate.alias, candidate.remotePort]
      : candidate.kind === 'ssh-manual'
        ? [
            'ssh-manual',
            candidate.user,
            candidate.host,
            candidate.port,
            candidate.remotePort,
          ]
        : candidate.kind === 'local-loopback'
          ? ['local-loopback', candidate.port]
          : null;
  if (parts === null) return null;
  if (parts.some(part => part === undefined || part === null)) return null;
  return JSON.stringify(parts);
}

/** One server regardless of mutable Gateway port or key-file access path. */
function serverTarget(transport: unknown): string | null {
  if (!transport || typeof transport !== 'object' || Array.isArray(transport)) {
    return null;
  }
  const candidate = transport as Record<string, unknown>;
  const parts: readonly unknown[] | null =
    candidate.kind === 'ssh-alias'
      ? ['ssh-alias', candidate.alias]
      : candidate.kind === 'ssh-manual'
        ? ['ssh-manual', candidate.user, candidate.host, candidate.port]
        : candidate.kind === 'local-loopback'
          ? ['local-loopback', candidate.port]
          : null;
  if (parts === null) return null;
  if (parts.some(part => part === undefined || part === null)) return null;
  return JSON.stringify(parts);
}

/**
 * Exawatt's id for one configured server.
 *
 * Derived rather than random, for the same reason a coworker's id is derived:
 * detaching and connecting the same server again must return the operator the
 * source they already had, not a second one wearing the same name. It is a
 * digest, so it carries no alias, host, user, or port in the clear. It is not
 * keyed, though, so anyone who guesses the alias can recompute it: fine on
 * this machine, and replaced by a per-install pseudonym in anything that
 * leaves it (`diagnostics-pseudonyms.ts`).
 */
export function deriveConnectedSourceId(transport: SourceTransport): string {
  return sourceIdForTarget(transportTarget(transport));
}

/**
 * A target nothing could be read from gets a random id, which the record parse
 * then rejects along with the rest of the shape. Never a shared constant: two
 * unreadable transports must not collide into one identity on the way to being
 * refused.
 */
function sourceIdForTarget(target: string | null): string {
  if (target === null) return randomUUID();
  const digest = createHash('sha256').update(target).digest('hex');
  return `source-${digest.slice(0, 24)}`;
}

export type AddConnectedSourceResult =
  | {
      ok: true;
      record: ConnectedSourceRecord;
      /**
       * False when the server was already saved and the existing record came
       * back. A caller that did not create a record must never release it:
       * the Connect flow treated a returned record as its own draft and
       * detached a working server on Cancel (BUG-155).
       */
      created: boolean;
    }
  | { ok: false; issues: readonly string[] };

export type DeviceCredentialWriteResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'encryption-unavailable'
        | 'invalid-token'
        | 'invalid-keypair'
        | 'unknown-source'
        | 'io';
    };

/**
 * What Exawatt must present to be the device this source already knows: the
 * scoped token the Gateway issued, and the identity it issued it to.
 */
export interface DeviceCredential {
  token: string;
  keypair: OCDeviceKeypair;
}

/**
 * What reading a source's device credential found (BUG-364). Three answers,
 * because "Exawatt holds none" and "Exawatt could not read the one it holds"
 * lead to opposite acts: the first pairs a device, and pairing over the
 * second would mint a second device on the operator's server and read its
 * admin-capable secret again, unasked, while the first device's credential
 * was sitting in the keychain all along.
 *
 * - `ok`: both halves, readable. Present it.
 * - `absent`: nothing usable is stored. `identity` is the device keypair when
 *   that half is held without a token (the token was cleared or refused), so
 *   pairing again reissues a token to the same device.
 * - `unreadable`: something is stored and could not be read. The caller must
 *   neither pair nor clear; the operator unlocks the keychain, or detaches.
 */
export type DeviceCredentialRead =
  | { state: 'ok'; credential: DeviceCredential }
  | { state: 'absent'; identity: OCDeviceKeypair | null }
  | { state: 'unreadable'; reason: DeviceCredentialUnreadableReason };

export type DeviceCredentialUnreadableReason =
  /** The OS is not offering decryption right now. */
  | 'encryption-unavailable'
  /** The OS refused to decrypt what is stored. */
  | 'undecryptable'
  /** It decrypted to something that is not a credential. */
  | 'malformed'
  /** The secrets file itself could not be read. */
  | 'store-unreadable';

interface SecretsFileShape {
  schemaVersion: number;
  /** configured source id -> base64 of the OS-encrypted token. */
  tokens: Record<string, string>;
  /**
   * configured source id -> base64 of the OS-encrypted device keypair.
   *
   * A separate map rather than a field inside the token blob so that reading
   * one never means decrypting the other: the identity is read on every
   * connect, the token beside it, and neither is ever handed to a caller that
   * asked for the other.
   */
  devices: Record<string, string>;
}

/** Ciphertext structure is validated before any read-modify-write can drop a key. */
function validCiphertextMap(value: unknown, maxLength: number): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every(
      entry => typeof entry === 'string' && entry.length <= maxLength
    )
  );
}

/**
 * Whose file this is, by its `schemaVersion` (BUG-359). Absent or current is
 * ours to read. A higher whole number was written by a newer build sharing
 * this profile: it is `unsupported`, which leaves the file exactly where it
 * is, neither set aside as damage nor written over, so the newer build still
 * finds its sources. Anything else is damage.
 */
function schemaVersionValidity(record: Record<string, unknown>): JsonValidity {
  const version = record.schemaVersion;
  if (version === undefined || version === RECORDS_SCHEMA_VERSION) return true;
  return typeof version === 'number' &&
    Number.isInteger(version) &&
    version > RECORDS_SCHEMA_VERSION
    ? 'unsupported'
    : false;
}

export function validSecretsFile(value: unknown): JsonValidity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const version = schemaVersionValidity(record);
  if (version !== true) return version;
  return (
    validCiphertextMap(record.tokens, MAX_TOKEN_LENGTH * 2) &&
    // Token-only credentials predate paired-device storage.
    (record.devices === undefined ||
      validCiphertextMap(record.devices, MAX_KEYPAIR_LENGTH * 2))
  );
}

export function validSourceRegistry(value: unknown): JsonValidity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const version = schemaVersionValidity(record);
  if (version !== true) return version;
  if (!Array.isArray(record.sources) || record.sources.length > MAX_SOURCES)
    return false;
  const ids = new Set<string>();
  return record.sources.every(candidate => {
    const parsed = parseConnectedSourceRecord(candidate);
    if (!parsed.ok || ids.has(parsed.record.id)) return false;
    ids.add(parsed.record.id);
    return true;
  });
}

export class ConnectedSourceStore {
  private readonly recordsPath: string;
  private readonly secretsPath: string;
  private readonly deps: ConnectedSourceStoreDependencies;

  constructor(deps: ConnectedSourceStoreDependencies) {
    this.deps = deps;
    this.recordsPath = path.join(deps.userDataDir, RECORDS_FILE);
    this.secretsPath = path.join(deps.userDataDir, SECRETS_FILE);
  }

  /**
   * Every configured source, in creation order. Stored rows must all decode:
   * otherwise preserve the whole registry for recovery instead of allowing a
   * later edit to silently erase whichever sources could not be read.
   */
  list(): ConnectedSourceRecord[] {
    const parsed = readJsonDocument(this.recordsPath, validSourceRegistry);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return [];
    }
    const sources = (parsed as { sources?: unknown }).sources;
    if (!Array.isArray(sources)) return [];
    const records: ConnectedSourceRecord[] = [];
    const seen = new Set<string>();
    for (const candidate of sources.slice(0, MAX_SOURCES)) {
      const result = parseConnectedSourceRecord(candidate);
      if (!result.ok) continue;
      if (seen.has(result.record.id)) continue;
      seen.add(result.record.id);
      records.push(result.record);
    }
    return records;
  }

  /** Renderer-safe projection of the registry. */
  listViews(): ConnectedSourceView[] {
    return this.list().map(toConnectedSourceView);
  }

  get(id: string): ConnectedSourceRecord | null {
    return this.list().find(record => record.id === id) ?? null;
  }

  /**
   * Configure a server.
   *
   * Idempotent in the server, not in the act: connecting a server this
   * registry already holds a record for answers with that record rather than
   * minting a second identity for one installation. The operator's freshly
   * typed name is taken — they just wrote it — while the id, the paired device
   * credential, the authority the Gateway granted, and when the source was
   * first configured all stay exactly where they were.
   */
  add(input: AddConnectedSourceInput): AddConnectedSourceResult {
    const existing = this.list();
    const target = transportTarget(input?.transport);
    const server = serverTarget(input?.transport);
    const already =
      server === null
        ? undefined
        : existing.find(record => serverTarget(record.transport) === server);
    if (already) {
      const reused = parseConnectedSourceRecord({
        ...already,
        displayName: input.displayName,
      });
      if (!reused.ok) return { ok: false, issues: reused.issues };
      if (reused.record.displayName !== already.displayName) {
        this.persist(
          existing.map(record =>
            record.id === already.id ? reused.record : record
          )
        );
      }
      return { ok: true, record: reused.record, created: false };
    }

    if (existing.length >= MAX_SOURCES) {
      return { ok: false, issues: ['source limit reached'] };
    }
    const candidate = {
      id: sourceIdForTarget(target),
      adapterId: input.adapterId,
      placement: input.placement,
      displayName: input.displayName,
      transport: input.transport,
      credentialOwner: input.credentialOwner,
      hasDeviceCredential: false,
      // Every source starts read-only. Authority is only ever raised by a
      // grant the Gateway returned, never by how the source was configured.
      grantedAuthority: 'read',
      createdAt: (this.deps.now ?? Date.now)(),
    };
    const parsed = parseConnectedSourceRecord(candidate);
    if (!parsed.ok) return { ok: false, issues: parsed.issues };
    this.persist([...existing, parsed.record]);
    return { ok: true, record: parsed.record, created: true };
  }

  rename(id: string, displayName: string): boolean {
    const records = this.list();
    const index = records.findIndex(record => record.id === id);
    if (index < 0) return false;
    const parsed = parseConnectedSourceRecord({
      ...records[index],
      displayName,
    });
    if (!parsed.ok) return false;
    records[index] = parsed.record;
    this.persist(records);
    return true;
  }

  /**
   * Remember the Gateway port an SSH-alias source declared during bootstrap.
   *
   * The alias identifies the server; the Gateway port is mutable service
   * configuration on that server. Updating it must therefore preserve the
   * configured source id, its projection, and its device credential. The
   * session performs this write only from a successfully parsed remote config,
   * never from a failed tunnel or an untrusted renderer value.
   */
  setDiscoveredGatewayPort(id: string, gatewayPort: number): boolean {
    if (
      !Number.isInteger(gatewayPort) ||
      gatewayPort < 1 ||
      gatewayPort > 65_535
    ) {
      return false;
    }
    const records = this.list();
    const index = records.findIndex(record => record.id === id);
    if (index < 0) return false;
    const record = records[index];
    if (record.transport.kind !== 'ssh-alias') return false;
    if (record.transport.remotePort === gatewayPort) return true;
    const parsed = parseConnectedSourceRecord({
      ...record,
      transport: { ...record.transport, remotePort: gatewayPort },
    });
    if (!parsed.ok) return false;
    records[index] = parsed.record;
    this.persist(records);
    return true;
  }

  /**
   * Record the authority the Gateway granted this device.
   *
   * Write-only from the session that observed the handshake: nothing else may
   * raise it, and no caller may set it to something the Gateway did not
   * answer with. Lowering it always succeeds, because asking for less needs
   * nobody's permission.
   */
  setGrantedAuthority(id: string, grantedAuthority: SourceAuthority): boolean {
    const records = this.list();
    const index = records.findIndex(record => record.id === id);
    if (index < 0) return false;
    if (
      readGrantedAuthority(records[index].grantedAuthority) === grantedAuthority
    ) {
      return true;
    }
    const parsed = parseConnectedSourceRecord({
      ...records[index],
      grantedAuthority,
    });
    if (!parsed.ok) return false;
    records[index] = parsed.record;
    this.persist(records);
    return true;
  }

  /**
   * Detach. Removes Exawatt's record and its stored credential and nothing
   * else. The remote installation, its Agents, workspaces, history,
   * automations, and its own credentials are untouched, and the paired device
   * remains revocable on the source with the source's own tooling.
   */
  remove(id: string): boolean {
    const records = this.list();
    const next = records.filter(record => record.id !== id);
    if (next.length === records.length) return false;
    // Verify both documents before detaching either half of the source.
    this.readSecrets();
    this.clearDeviceToken(id);
    this.persist(next);
    return true;
  }

  /**
   * Persist one device credential: the scoped token, and the identity the
   * Gateway issued it to.
   *
   * Both halves in one write, because either half alone is a state Exawatt
   * cannot connect from. Fails closed when the OS refuses encryption: an
   * operator who has to pair again is a better outcome than a private key
   * lying at rest in the clear, so this never falls back to plaintext and
   * never keeps the token when it could not keep the key.
   */
  writeDeviceCredential(
    id: string,
    credential: DeviceCredential
  ): DeviceCredentialWriteResult {
    const token = credential?.token;
    if (
      typeof token !== 'string' ||
      token.length === 0 ||
      token.length > MAX_TOKEN_LENGTH
    ) {
      return { ok: false, reason: 'invalid-token' };
    }
    const keypair = parseDeviceKeypair(credential?.keypair);
    if (keypair === null) return { ok: false, reason: 'invalid-keypair' };
    const serialisedKeypair = JSON.stringify(keypair);
    if (serialisedKeypair.length > MAX_KEYPAIR_LENGTH) {
      return { ok: false, reason: 'invalid-keypair' };
    }
    // A credential for a record that is not here would outlive it with
    // nothing left to name it, and nothing would ever clear it: `remove` is
    // the only path that does, and it has already run.
    if (this.get(id) === null) return { ok: false, reason: 'unknown-source' };
    const encryption = this.deps.encryption;
    if (!this.encryptionAvailable(encryption)) {
      return { ok: false, reason: 'encryption-unavailable' };
    }
    try {
      const encryptedToken = encryption.encryptString(token);
      const encryptedKeypair = encryption.encryptString(serialisedKeypair);
      const secrets = this.readSecrets();
      secrets.tokens[id] = encryptedToken.toString('base64');
      secrets.devices[id] = encryptedKeypair.toString('base64');
      writeJsonFileAtomic(this.secretsPath, secrets, validSecretsFile);
      this.setCredentialFlag(id, true);
      return { ok: true };
    } catch {
      return { ok: false, reason: 'io' };
    }
  }

  /**
   * The device credential held for this source, or which of the two ways
   * there is none to present. Never throws: a secrets file that cannot be
   * read is `unreadable`, the same as a secret that cannot be decrypted.
   *
   * A token stored without its keypair is `absent`: it belongs to a device
   * this process can no longer be (the state a build before paired-device
   * storage left behind), so there is nothing here to present or to protect.
   */
  readDeviceCredential(id: string): DeviceCredentialRead {
    let secrets: SecretsFileShape;
    try {
      secrets = this.readSecrets();
    } catch {
      return { state: 'unreadable', reason: 'store-unreadable' };
    }
    const storedDevice = secrets.devices[id];
    const storedToken = secrets.tokens[id];
    if (storedDevice === '' || storedToken === '') {
      return { state: 'unreadable', reason: 'malformed' };
    }
    if (storedDevice === undefined) return { state: 'absent', identity: null };

    const device = this.readSecret(storedDevice);
    if (device.state !== 'ok') return device;
    let keypair: OCDeviceKeypair | null;
    try {
      keypair = parseDeviceKeypair(JSON.parse(device.plain));
    } catch {
      keypair = null;
    }
    if (keypair === null) return { state: 'unreadable', reason: 'malformed' };
    if (storedToken === undefined)
      return { state: 'absent', identity: keypair };

    const token = this.readSecret(storedToken);
    if (token.state !== 'ok') return token;
    return { state: 'ok', credential: { token: token.plain, keypair } };
  }

  /**
   * Forget this source's device credential, both halves.
   *
   * Named for the token because the token is the half a caller asks about,
   * but the identity goes with it every time. Keeping the keypair after
   * discarding the token would leave a device with nothing to present, and
   * keeping the token after discarding the keypair would leave a token no
   * device can present; both read as "credential held" to everything
   * downstream and neither can connect.
   */
  clearDeviceToken(id: string): void {
    const secrets = this.readSecrets();
    if (!(id in secrets.tokens) && !(id in secrets.devices)) {
      this.setCredentialFlag(id, false);
      return;
    }
    delete secrets.tokens[id];
    delete secrets.devices[id];
    writeJsonFileAtomic(this.secretsPath, secrets, validSecretsFile);
    this.setCredentialFlag(id, false);
  }

  private encryptionAvailable(
    encryption: ConnectedSourceStoreDependencies['encryption']
  ): encryption is NonNullable<ConnectedSourceStoreDependencies['encryption']> {
    try {
      return encryption?.isAvailable() === true;
    } catch {
      return false;
    }
  }

  /**
   * One stored secret, decrypted, or why it could not be.
   *
   * A secret encrypted under a different OS user or keychain state does not
   * decrypt, and neither does one behind a locked keychain; from here the
   * two look alike, so neither is reported as absence. No branch puts the
   * ciphertext, the plaintext, or the OS's own message in the answer.
   */
  private readSecret(
    stored: string
  ):
    | { state: 'ok'; plain: string }
    | { state: 'unreadable'; reason: DeviceCredentialUnreadableReason } {
    const encryption = this.deps.encryption;
    if (!this.encryptionAvailable(encryption)) {
      return { state: 'unreadable', reason: 'encryption-unavailable' };
    }
    let plain: unknown;
    try {
      plain = encryption.decryptString(Buffer.from(stored, 'base64'));
    } catch {
      return { state: 'unreadable', reason: 'undecryptable' };
    }
    return typeof plain === 'string' && plain.length > 0
      ? { state: 'ok', plain }
      : { state: 'unreadable', reason: 'malformed' };
  }

  private setCredentialFlag(id: string, hasDeviceCredential: boolean): void {
    const records = this.list();
    const index = records.findIndex(record => record.id === id);
    if (index < 0) return;
    if (records[index].hasDeviceCredential === hasDeviceCredential) return;
    const parsed = parseConnectedSourceRecord({
      ...records[index],
      hasDeviceCredential,
    });
    if (!parsed.ok) return;
    records[index] = parsed.record;
    this.persist(records);
  }

  private readSecrets(): SecretsFileShape {
    const file = readJsonDocument(
      this.secretsPath,
      validSecretsFile
    ) as SecretsFileShape | null;
    return {
      schemaVersion: RECORDS_SCHEMA_VERSION,
      tokens: { ...file?.tokens },
      devices: { ...file?.devices },
    };
  }

  private persist(records: readonly ConnectedSourceRecord[]): void {
    writeJsonFileAtomic(
      this.recordsPath,
      {
        schemaVersion: RECORDS_SCHEMA_VERSION,
        sources: records,
      },
      validSourceRegistry
    );
  }
}
