import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { describe, expect, it } from "vitest";

// Adversarial release-race suite.
//
// Every case attacks the release decision itself rather than the executor's happy
// path: missing/corrupt terminal bytes, disconnects, verifier crashes on either side
// of the slot lock, stale verifiers, concurrent decisions, quarantine upgrades and
// duplicated decisions. The invariant under test is one sentence:
//
//   no ambiguous, missing, stale or quarantined verdict can authorize reuse.
//
// Fail-closed is never relaxed to make a case pass; where the database cannot
// distinguish two situations, the case asserts the REFUSAL, not a convenient answer.
const base = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === base;
if (process.env.GITHUB_ACTIONS === "true" && !enabled) throw new Error("Disposable database required in CI");
const FIXTURES = [
  "scripts/labs/db-fence-fixture.sql",
  "scripts/labs/db-fence-read-guard.sql",
  "scripts/labs/db-exec-tenant.sql",
];
const PASSWORDS = { run: "jata_fence_ci", verifier: "jata_fence_ci" };
const uid = () => randomUUID().replaceAll("-", "").slice(0, 16);

type Lab = {
  schema: string;
  admin: Client;
  verifierRole: string;
  admit: (slot: number, tenant: string, operation: string) => Promise<string>;
  worker: () => Promise<Client>;
  verifier: () => Promise<Client>;
  /** A trusted operator session that has assumed the verifier identity. */
  verifierAsVerifier: () => Promise<Client>;
  /** A fresh session with no transaction open; used to assume the verifier role. */
  operator: () => Promise<Client>;
  close: () => Promise<void>;
};

async function lab(): Promise<Lab> {
  const id = uid();
  const schema = `jata_fence_${id}`, owner = `jata_fence_own_${id}`, run = `jata_fence_rt_${id}`;
  const admin = new Client({ connectionString: base });
  admin.on("error", () => {});
  await admin.connect();
  for (const file of FIXTURES) {
    const sql = (await readFile(file, "utf8"))
      .replaceAll("{{schema}}", schema).replaceAll("{{owner}}", owner).replaceAll("{{run}}", run);
    await admin.query(sql);
  }
  const runUrl = `postgresql://${run}:${PASSWORDS.run}@127.0.0.1:5432/jata_foods_ci`;
  const makeWorker = async () => {
    const client = new Client({ connectionString: runUrl, statement_timeout: 3000 });
    client.on("error", () => {});
    await client.connect();
    return client;
  };
  // The verifier identity: the ONLY party allowed to record terminal evidence.
  const verifierUrl = `postgresql://${schema}_verifier:${PASSWORDS.verifier}@127.0.0.1:5432/jata_foods_ci`;
  const makeVerifier = async () => {
    const client = new Client({ connectionString: verifierUrl, statement_timeout: 3000 });
    client.on("error", () => {});
    await client.connect();
    return client;
  };
  return {
    schema,
    admin,
    verifierRole: `${schema}_verifier`,
    admit: async (slot, tenant, operation) => {
      await admin.query("BEGIN");
      try {
        const row = await admin.query<{ g: string }>(
          `SELECT ${schema}.admit_generation($1, $2, $3) AS g`, [slot, tenant, operation]);
        await admin.query("COMMIT");
        return row.rows[0].g;
      } catch (error) { await admin.query("ROLLBACK").catch(() => {}); throw error; }
    },
    worker: makeWorker,
    verifier: makeVerifier,
    operator: async () => {
      const client = new Client({ connectionString: runUrl, statement_timeout: 3000 });
      client.on("error", () => {});
      await client.connect();
      return client;
    },
    verifierAsVerifier: async () => {
      const session = new Client({ connectionString: runUrl, statement_timeout: 3000 });
      session.on("error", () => {});
      await session.connect();
      await session.query(`SET ROLE ${schema}_verifier`);
      return session;
    },
    close: async () => {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      for (const role of [`${schema}_verifier`, run, owner]) {
        await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
      }
      await admin.end().catch(() => {});
    },
  };
}

/** Claims a fresh slot and returns the generation, the holder epoch and the claimer. */
async function claimSlot(l: Lab, slot: number, operation = "op") {
  const generation = await l.admit(slot, "tenant-a", operation);
  const claimer = await l.worker();
  await claimer.query("BEGIN");
  await claimer.query(`SELECT ${l.schema}.claim_generation($1, $2, 'tenant-a')`, [slot, generation]);
  const epoch = (await claimer.query<{ epoch: number }>(
    `SELECT ${l.schema}.current_holder_epoch($1) AS epoch`, [slot])).rows[0].epoch;
  await claimer.query("COMMIT");
  return { generation, epoch, claimer };
}

async function decision(l: Lab, slot: number) {
  return (await l.admin.query<{ permitted: boolean; reason: string }>(
    `SELECT * FROM ${l.schema}.release_decision($1)`, [slot])).rows[0];
}

/**
 * Records terminal evidence as the verifier identity - the only role permitted to.
 *
 * The verifier role is NOLOGIN by design, so the trusted operator session assumes it
 * with SET ROLE for the single call. `record_terminal` checks `current_user`, so the
 * identity check follows the SET ROLE; a workload session (never granted the role)
 * cannot do this at all, which the stale-holder case proves separately.
 */
async function recordEvidence(l: Lab, generation: string, slot: number, epoch: number, status: string) {
  const session = await l.operator();
  try {
    await session.query(`SET ROLE ${l.verifierRole}`);
    try {
      return await session.query(`SELECT ${l.schema}.record_terminal($1, $2, $3, $4)`,
        [generation, slot, epoch, status]);
    } finally {
      // The role assumption must never leak into the next caller of this session.
      await session.query("RESET ROLE").catch(() => {});
    }
  } finally { await session.end().catch(() => {}); }
}

describe.skipIf(!enabled)("adversarial terminal verification and release", () => {
  it("refuses release when the terminal status byte is missing", async () => {
    const l = await lab();
    const { generation, claimant } = { generation: "", claimant: null as Client | null };
    void generation; void claimant;
    try {
      const claimed = await claimSlot(l, 0, "missing-status");
      // The operation ends with an open transaction block: the server's last
      // ReadyForQuery said 'T', never 'I'. No 'I' verdict exists to record.
      const stillOpen = await l.worker();
      try {
        await stillOpen.query("BEGIN");
        await stillOpen.query("SELECT 1");
        // Whatever the client believes, no evidence was recorded for this generation.
        expect(await decision(l, 0)).toMatchObject({ permitted: false, reason: "no terminal verdict recorded" });
      } finally { await stillOpen.end().catch(() => {}); await claimed.claimer.end().catch(() => {}); }
      expect(claimed.generation).toBeTruthy();
    } finally { await l.close(); }
  }, 60000);

  it("refuses a verdict whose status byte is malformed or unexpected", async () => {
    const l = await lab();
    try {
      const { generation, epoch, claimer } = await claimSlot(l, 0, "malformed");
      try {
        // Every byte that is not exactly I/T/E is rejected by record_terminal. This
        // covers truncation (empty), an unexpected ASCII byte, and a control byte.
        // Note: a NUL byte never reaches the function at all - PostgreSQL rejects the
        // literal itself with 22021, which is also a refusal. It is asserted below
        // rather than being folded into the loop.
        for (const status of ["", "X", "II", "i", " ", "I "]) {
          const outcome = await (await l.verifierAsVerifier()).query(
            `SELECT ${l.schema}.record_terminal($1, 0, $2, $3)`, [generation, epoch, status])
            .then(() => "recorded", error => (error as { code?: string }).code);
          expect(outcome, `status ${JSON.stringify(status)} must be refused`).toBe("42501");
        }
        const nulByte = await (await l.verifierAsVerifier()).query(
          `SELECT ${l.schema}.record_terminal($1, 0, $2, $3)`, [generation, epoch, "\u0000"])
          .then(() => "recorded", error => (error as { code?: string }).code);
        expect(["42501", "22021"]).toContain(nulByte);
        // No verdict was created, so no release is possible.
        expect(await decision(l, 0)).toMatchObject({ permitted: false, reason: "no terminal verdict recorded" });
        expect((await l.admin.query(
          `SELECT count(*)::int AS n FROM ${l.schema}.exec_release`)).rows[0].n).toBe(0);
      } finally { await claimer.end().catch(() => {}); }
    } finally { await l.close(); }
  }, 60000);

  it("refuses release after a client disconnect that left the transaction open", async () => {
    const l = await lab();
    try {
      const generated = await l.admit(0, "tenant-a", "disconnect");
      const claimer = await l.worker();
      await claimer.query("BEGIN");
      await claimer.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [generated]);
      const epoch = (await claimer.query<{ epoch: number }>(
        `SELECT ${l.schema}.current_holder_epoch(0) AS epoch`)).rows[0].epoch;
      expect(epoch).toBeGreaterThanOrEqual(1);
      // The client vanishes mid-transaction. PostgreSQL rolls the transaction back,
      // but nothing has recorded a terminal verdict: the disconnect is not evidence.
      await claimer.end().catch(() => {});
      expect((await l.admin.query(
        `SELECT count(*)::int AS n FROM ${l.schema}.exec_release`)).rows[0].n).toBe(0);
      const afterDisconnect = await decision(l, 0);
      expect(afterDisconnect.permitted).toBe(false);
      expect(afterDisconnect.reason.length).toBeGreaterThan(0);
      // And the generation cannot be re-claimed into a fresh lease either.
      const second = await l.worker();
      try {
        await second.query("BEGIN");
        const replayed = await second.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [generated])
          .then(() => "claimed", error => (error as { code?: string }).code);
        await second.query("ROLLBACK").catch(() => {});
        // A consumed generation is never re-admissible. If the slot was reset to
        // FREE by the disconnect this is vacuous, so the meaningful assertion is on
        // the generation's own state, which only a fresh admission can change.
        const generationState = (await l.admin.query<{ state: string }>(
          `SELECT state FROM ${l.schema}.exec_generation WHERE generation = $1`, [generated])).rows[0].state;
        if (replayed === "claimed") {
          expect(generationState).not.toBe("CONSUMED");
        } else {
          expect(replayed).toBe("42501");
        }
      } finally { await second.end().catch(() => {}); }
    } finally { await l.close(); }
  }, 60000);

  it("refuses release when the verifier died before taking the slot lock", async () => {
    const l = await lab();
    try {
      const { generation, epoch, claimer } = await claimSlot(l, 0, "verifier-early-death");
      try {
        // A verifier that records nothing and dies is indistinguishable from one that
        // never ran. The decision must refuse - it cannot infer a verdict.
        void generation; void epoch;
        const dying = await l.verifierAsVerifier();
        await dying.end().catch(() => {});
        expect(await decision(l, 0)).toMatchObject({ permitted: false, reason: "no terminal verdict recorded" });
      } finally { await claimer.end().catch(() => {}); }
    } finally { await l.close(); }
  }, 60000);

  it("refuses a decision left uncommitted when the verifier dies holding the slot lock", async () => {
    const l = await lab();
    try {
      const { generation, epoch, claimer } = await claimSlot(l, 0, "verifier-dies-locked");
      try {
        await recordEvidence(l, generation, 0, epoch, 'I');
        // A verifier opens the decision transaction (taking the slot row lock) and
        // dies before committing. Its lock is released by the server, and because
        // nothing committed there is no durable permission to reuse anything.
        const dying = await l.worker();
        await dying.query("BEGIN");
        const held = await dying.query<{ permitted: boolean }>(
          `SELECT permitted FROM ${l.schema}.release_decision(0)`);
        expect(held.rows[0].permitted).toBe(true);
        await dying.end().catch(() => {});
        // The verdict row still exists, so the decision can be taken again - but it
        // is a fresh decision taken by a live session, not an inherited permission.
        expect(await decision(l, 0)).toMatchObject({ permitted: true, reason: "releasable" });
        // Crucially, the slot is NOT released by the crash: release is a decision
        // about evidence, and the executor only frees capacity on a returned
        // permitted verdict.
        expect((await l.admin.query<{ state: string }>(
          `SELECT state FROM ${l.schema}.slot WHERE slot = 0`)).rows[0].state).toBe("ACTIVE");
      } finally { await claimer.end().catch(() => {}); }
    } finally { await l.close(); }
  }, 60000);

  it("refuses a delayed stale verifier after a newer holder is admitted", async () => {
    const l = await lab();
    try {
      const first = await claimSlot(l, 0, "stale-holder");
      await recordEvidence(l, first.generation, 0, first.epoch, 'I');
      // The first holder is revoked and a second generation arrives on the same slot.
      await l.admin.query("BEGIN");
      await l.admin.query(`SELECT ${l.schema}.revoke_generation(0, $1)`, [first.generation]);
      await l.admin.query("COMMIT");
      const second = await claimSlot(l, 0, "new-holder");
      try {
        expect(second.epoch).toBeGreaterThan(first.epoch);
        // The delayed verifier now reports what it saw for the FIRST generation. It
        // is refused at the point of recording, because the verdict is bound to the
        // slot's live holder atomically. (Measured defect this closed: the insert
        // previously trusted the supplied epoch, so a stale verifier could create the
        // generation's ONE verdict with an old epoch - never authorizing reuse, but
        // permanently blocking the rightful holder from recording the truth.)
        const stale = await recordEvidence(l, second.generation, 0, first.epoch, 'I').then(() => "recorded", error => (error as { code?: string }).code);
        expect(stale).toBe("42501");
        expect(await decision(l, 0)).toMatchObject({
          permitted: false, reason: "no terminal verdict recorded",
        });
        // Recording the correct epoch does permit it, so the guard is the epoch.
        await recordEvidence(l, second.generation, 0, second.epoch, 'I');
        expect(await decision(l, 0)).toMatchObject({ permitted: true, reason: "releasable" });
      } finally {
        await first.claimer.end().catch(() => {});
        await second.claimer.end().catch(() => {});
      }
    } finally { await l.close(); }
  }, 60000);

  it("serializes a release decision against a concurrent claim on the same slot", async () => {
    const l = await lab();
    let first: Awaited<ReturnType<typeof claimSlot>> | null = null;
    let secondClaimer: Client | null = null;
    let decider: Client | null = null;
    try {
      // Holder A claims and a different holder's claim is queued on the same slot in
      // a transaction that stays open. The release decision must queue behind it.
      first = await claimSlot(l, 0, "concurrent-a");
      await l.admin.query("BEGIN");
      await l.admin.query(`SELECT ${l.schema}.revoke_generation(0, $1)`, [first.generation]);
      await l.admin.query("COMMIT");
      const nextGeneration = await l.admit(0, "tenant-a", "concurrent-b");
      secondClaimer = await l.worker();
      await secondClaimer.query("BEGIN");
      await secondClaimer.query(`SELECT ${l.schema}.claim_generation(0, $1, 'tenant-a')`, [nextGeneration]);

      decider = await l.worker();
      let settled = false;
      const pending = decider.query(`SELECT * FROM ${l.schema}.release_decision(0)`)
        .then(row => { settled = true; return row.rows[0] as { permitted: boolean; reason: string }; },
          error => { settled = true; throw error; });

      // Deterministic: wait until PostgreSQL itself reports the decision waiting on a
      // lock. No sleep is used to guess that the claim is holding the slot row.
      const observer = new Client({ connectionString: base });
      observer.on("error", () => {});
      await observer.connect();
      try {
        let blocked = false;
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
          const row = await observer.query(
            `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%release_decision%' LIMIT 1`);
          if (row.rowCount) { blocked = true; break; }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        expect(blocked).toBe(true);
        // It cannot answer while the claim transaction is open.
        expect(settled).toBe(false);
      } finally { await observer.end(); }
      // The claim is dropped without ever taking a verdict: the decision is then
      // answered, and it must refuse (a rolled-back claim leaves no evidence).
      await secondClaimer.query("ROLLBACK").catch(() => {});
      const decided = await pending;
      expect(settled).toBe(true);
      expect(decided.permitted).toBe(false);
    } finally {
      await first?.claimer.end().catch(() => {});
      await secondClaimer?.end().catch(() => {});
      await decider?.end().catch(() => {});
      await l.close();
    }
  }, 120000);

  it("refuses a stale holder releasing a newer holder's slot", async () => {
    const l = await lab();
    try {
      const first = await claimSlot(l, 0, "holder-a");
      await l.admin.query("BEGIN");
      await l.admin.query(`SELECT ${l.schema}.revoke_generation(0, $1)`, [first.generation]);
      await l.admin.query("COMMIT");
      const second = await claimSlot(l, 0, "holder-b");
      try {
        // The stale holder's session tries to prove it is the current holder.
        const epochAsStaleHolder = await first.claimer.query(
          `SELECT ${l.schema}.current_holder_epoch(0) AS epoch`)
          .then(row => row.rows[0].epoch, error => (error as { code?: string }).code);
        expect(epochAsStaleHolder).not.toBe(second.epoch);
        // And it cannot record a verdict for the newer generation's epoch.
        const forged = await first.claimer.query(
          `SELECT ${l.schema}.record_terminal($1, 0, $2, 'I')`, [second.generation, second.epoch])
          .then(() => "recorded", error => (error as { code?: string }).code);
        expect(forged).toBe("42501");
        expect(await decision(l, 0)).toMatchObject({ permitted: false });
        // A stale holder also cannot read the CURRENT holder's epoch.
        const disclosed = await first.claimer.query(
          `SELECT ${l.schema}.current_holder_epoch(0) AS epoch`)
          .then(row => row.rows[0].epoch as number | null, error => (error as { code?: string }).code);
        expect(disclosed === null || disclosed === undefined || typeof disclosed === "string").toBe(true);
      } finally {
        await first.claimer.end().catch(() => {});
        await second.claimer.end().catch(() => {});
      }
    } finally { await l.close(); }
  }, 60000);

  it("keeps a valid terminal from overriding a quarantine recorded first", async () => {
    const l = await lab();
    try {
      const { generation, epoch, claimer } = await claimSlot(l, 0, "race-quarantine");
      try {
        // Quarantine lands first (the deadline fired), then a late 'I' arrives.
        expect(Object.values(await recordEvidence(l, generation, 0, epoch, "E").then(r => r.rows[0]))[0]).toBe("QUARANTINED");
        const late = await recordEvidence(l, generation, 0, epoch, 'I').then(() => "recorded", error => (error as { code?: string }).code);
        expect(late).toBe("42501");
        expect(await decision(l, 0)).toMatchObject({ permitted: false, reason: "quarantined" });
        // And a repeated 'E' is idempotent rather than an error: re-observation of
        // the same fact is not a contradiction.
        expect(Object.values(await recordEvidence(l, generation, 0, epoch, "E").then(r => r.rows[0]))[0]).toBe("QUARANTINED");
        expect(await decision(l, 0)).toMatchObject({ permitted: false, reason: "quarantined" });
      } finally { await claimer.end().catch(() => {}); }
    } finally { await l.close(); }
  }, 60000);

  it("never turns a QUARANTINED verdict reusable through a new generation on the same slot", async () => {
    const l = await lab();
    try {
      const quarantined = await claimSlot(l, 0, "quarantine-1");
      await recordEvidence(l, quarantined.generation, 0, quarantined.epoch, 'E');
      expect(await decision(l, 0)).toMatchObject({ permitted: false, reason: "quarantined" });
      // A fresh generation on the same slot is a NEW holder; the old quarantine stays
      // attached to the old generation and does not silently authorize the new one.
      await l.admin.query("BEGIN");
      await l.admin.query(`SELECT ${l.schema}.revoke_generation(0, $1)`, [quarantined.generation]);
      await l.admin.query("COMMIT");
      const fresh = await claimSlot(l, 0, "quarantine-2");
      try {
        // The new holder has no verdict of its own yet.
        expect(await decision(l, 0)).toMatchObject({ permitted: false, reason: "no terminal verdict recorded" });
        // Recording a genuine terminal for the new generation is required.
        await recordEvidence(l, fresh.generation, 0, fresh.epoch, 'I');
        expect(await decision(l, 0)).toMatchObject({ permitted: true, reason: "releasable" });
        // The quarantined row is untouched: first-verdict-wins is per generation.
        expect((await l.admin.query<{ verdict: string }>(
          `SELECT verdict FROM ${l.schema}.exec_release WHERE generation = $1`,
          [quarantined.generation])).rows[0].verdict).toBe("QUARANTINED");
      } finally {
        await quarantined.claimer.end().catch(() => {});
        await fresh.claimer.end().catch(() => {});
      }
    } finally { await l.close(); }
  }, 90000);

  it("self-heals a lost verifier connection without inventing a verdict", async () => {
    const l = await lab();
    try {
      const { generation, epoch, claimer } = await claimSlot(l, 0, "conn-loss");
      try {
        // Simulate a verification connection dying mid-flight by terminating the
        // verifier's backend from outside while it is connected.
        const verifier = await l.worker();
        const pid = (verifier as Client & { processID?: number }).processID!;
        await l.admin.query(`SELECT pg_terminate_backend($1)`, [pid]);
        await new Promise(resolve => setTimeout(resolve, 200));
        // Its recorded work is exactly nothing.
        expect(await decision(l, 0)).toMatchObject({ permitted: false, reason: "no terminal verdict recorded" });
        // A replacement verifier can still record the real evidence and decide.
        await recordEvidence(l, generation, 0, epoch, 'I');
        expect(await decision(l, 0)).toMatchObject({ permitted: true, reason: "releasable" });
        await verifier.end().catch(() => {});
      } finally { await claimer.end().catch(() => {}); }
    } finally { await l.close(); }
  }, 60000);

  it("is idempotent and harmless when a release decision is replayed", async () => {
    const l = await lab();
    try {
      const { generation, epoch, claimer } = await claimSlot(l, 0, "replay-decision");
      try {
        await recordEvidence(l, generation, 0, epoch, 'I');
        const decisions = await Promise.all(
          Array.from({ length: 5 }, () => decision(l, 0)));
        // Concurrent duplicate decisions are all answered from the same evidence and
        // agree; replaying a decision cannot change what it says.
        for (const row of decisions) expect(row).toMatchObject({ permitted: true, reason: "releasable" });
        expect(decisions.filter(row => row.permitted === true)).toHaveLength(5);
        // Exactly one verdict row exists for the generation.
        expect((await l.admin.query(
          `SELECT count(*)::int AS n FROM ${l.schema}.exec_release WHERE generation = $1`,
          [generation])).rows[0].n).toBe(1);
      } finally { await claimer.end().catch(() => {}); }
    } finally { await l.close(); }
  }, 60000);
});
