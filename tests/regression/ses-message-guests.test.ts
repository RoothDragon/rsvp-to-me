// Root cause (2026-11-28): Message Guests counted every server-selected
// address as sent even when SES/SMTP accepted only part of a batch. A retry
// could also lose the locale/privacy boundary or be replayed by another host.
// These tests keep accepted-only logging, server-side recipients, locale
// grouping, unknown-outcome exclusion, and host-bound retry state explicit.
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  session: vi.fn(),
  assertHostOrCohost: vi.fn(),
  captcha: vi.fn(),
  eventFindUnique: vi.fn(),
  rsvpFindMany: vi.fn(),
  invitationCreateMany: vi.fn(),
  sendBlastEmail: vi.fn(),
  translator: vi.fn(),
  redisGetDel: vi.fn(),
  redisSet: vi.fn(),
}));

vi.mock("@/lib/session", () => ({ getSession: m.session }));
vi.mock("@/app/actions/event/shared", () => ({ assertHostOrCohost: m.assertHostOrCohost }));
vi.mock("@/lib/captcha", () => ({ assertCaptcha: m.captcha }));
vi.mock("@/lib/email", () => ({ sendBlastEmail: m.sendBlastEmail, MAX_BLAST_BCC_RECIPIENTS: 49 }));
vi.mock("@/lib/sms", () => ({ sendSmsBlast: vi.fn() }));
vi.mock("@/i18n/server", () => ({
  getTranslator: m.translator,
  getRequestTranslator: vi.fn().mockResolvedValue((key: string) => key),
}));
vi.mock("@/lib/db", () => ({
  db: {
    event: { findUnique: m.eventFindUnique },
    rSVP: { findMany: m.rsvpFindMany },
    invitation: { createMany: m.invitationCreateMany },
  },
}));
vi.mock("@/lib/redis", () => ({
  redisGetDel: m.redisGetDel,
  redisSet: m.redisSet,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logSafe: () => () => null }));

import { retryBlast, sendBlast } from "@/app/actions/event/blasts";

const HOST_ID = "host-1";
let eventNumber = 0;
const redisState = new Map<string, string>();

function setupEvent() {
  const eventId = `event-${++eventNumber}`;
  m.session.mockResolvedValue({ userId: HOST_ID, email: "host@example.com" });
  m.assertHostOrCohost.mockResolvedValue({ id: eventId, hostId: HOST_ID, slug: "party" });
  m.captcha.mockResolvedValue(undefined);
  m.eventFindUnique.mockResolvedValue({
    title: "Party",
    slug: "party",
    theme: null,
    hostDisplayName: null,
    host: { name: "Host", email: "host@example.com" },
  });
  m.rsvpFindMany.mockResolvedValue([]);
  m.invitationCreateMany.mockResolvedValue({ count: 0 });
  m.translator.mockImplementation(
    async (locale: string) => (key: string) => (key === "Email.yourHost" ? `${locale} host` : key)
  );
  m.sendBlastEmail.mockResolvedValue({ accepted: [], rejected: [], unknown: [] });
  return eventId;
}

beforeEach(() => {
  vi.clearAllMocks();
  redisState.clear();
  m.redisGetDel.mockImplementation(async (key: string) => {
    const value = redisState.get(key) ?? null;
    redisState.delete(key);
    return value;
  });
  m.redisSet.mockImplementation(async (key: string, value: string) => {
    redisState.set(key, value);
    return true;
  });
});

describe("Message Guests accepted-delivery boundary", () => {
  it("uses only server RSVP addresses and logs accepted recipients", async () => {
    const eventId = setupEvent();
    m.rsvpFindMany.mockResolvedValue([
      { guestEmail: "accepted@example.com", user: { preferredLocale: "en-US" } },
      { guestEmail: "rejected@example.com", user: { preferredLocale: "en-US" } },
    ]);
    m.sendBlastEmail.mockResolvedValue({
      accepted: ["accepted@example.com"],
      rejected: ["rejected@example.com"],
      unknown: [],
    });

    const result = await sendBlast(eventId, "Hello", ["ALL"]);

    expect(result).toMatchObject({ success: true, sent: 1, retryable: 1, unknown: 0 });
    expect(result.retryToken).toEqual(expect.any(String));
    expect(m.sendBlastEmail).toHaveBeenCalledWith(
      ["accepted@example.com", "rejected@example.com"],
      expect.objectContaining({ locale: "en-US", message: "Hello" }),
      true
    );
    expect(m.invitationCreateMany).toHaveBeenCalledWith({
      data: [{ eventId, sentTo: "accepted@example.com", channel: "EMAIL" }],
    });
  });

  it("groups server recipients by their persisted locale", async () => {
    const eventId = setupEvent();
    m.rsvpFindMany.mockResolvedValue([
      { guestEmail: "en@example.com", user: { preferredLocale: "en-US" } },
      { guestEmail: "nl@example.com", user: { preferredLocale: "nl-NL" } },
    ]);
    m.sendBlastEmail.mockImplementation(async (addresses: string[]) => ({
      accepted: addresses,
      rejected: [],
      unknown: [],
    }));

    const result = await sendBlast(eventId, "Localized", ["ALL"]);

    expect(result).toMatchObject({ success: true, sent: 2, retryable: 0, unknown: 0 });
    expect(m.sendBlastEmail).toHaveBeenCalledTimes(2);
    expect(m.sendBlastEmail).toHaveBeenCalledWith(
      ["en@example.com"],
      expect.objectContaining({ locale: "en-US" }),
      true
    );
    expect(m.sendBlastEmail).toHaveBeenCalledWith(
      ["nl@example.com"],
      expect.objectContaining({ locale: "nl-NL" }),
      true
    );
  });

  it("does not count or retry unknown outcomes", async () => {
    const eventId = setupEvent();
    m.rsvpFindMany.mockResolvedValue([
      { guestEmail: "uncertain@example.com", user: { preferredLocale: "en-US" } },
    ]);
    m.sendBlastEmail.mockResolvedValue({
      accepted: [],
      rejected: [],
      unknown: ["uncertain@example.com"],
    });

    const result = await sendBlast(eventId, "Hello", ["ALL"]);

    expect(result).toMatchObject({ success: true, sent: 0, retryable: 0, unknown: 1 });
    expect(result.retryToken).toBeUndefined();
    expect(m.invitationCreateMany).not.toHaveBeenCalled();
  });

  it("reports unsent guests without offering a token when Redis cannot save the retry", async () => {
    const eventId = setupEvent();
    m.rsvpFindMany.mockResolvedValue([{ guestEmail: "fixture@example.invalid" }]);
    m.sendBlastEmail.mockResolvedValue({
      accepted: [],
      rejected: ["fixture@example.invalid"],
      unknown: [],
    });
    m.redisSet.mockResolvedValueOnce(false);
    expect(await sendBlast(eventId, "Fixture", ["ALL"])).toMatchObject({
      sent: 0,
      retryable: 1,
      unknown: 0,
      retryToken: undefined,
    });
    expect(m.sendBlastEmail).toHaveBeenCalledTimes(1);
  });

  it("retries only the same attempt's definitive failures and binds the token to its host", async () => {
    const eventId = setupEvent();
    m.rsvpFindMany.mockResolvedValue([
      { guestEmail: "accepted@example.com", user: { preferredLocale: "en-US" } },
      { guestEmail: "retry@example.com", user: { preferredLocale: "en-US" } },
    ]);
    m.sendBlastEmail.mockResolvedValueOnce({
      accepted: ["accepted@example.com"],
      rejected: ["retry@example.com"],
      unknown: [],
    });

    const first = await sendBlast(eventId, "Hello", ["ALL"]);
    expect(first.retryToken).toEqual(expect.any(String));

    m.sendBlastEmail.mockResolvedValueOnce({
      accepted: ["retry@example.com"],
      rejected: [],
      unknown: [],
    });
    m.session.mockResolvedValue({ userId: "other-host" });
    await expect(retryBlast(eventId, first.retryToken!, "captcha")).rejects.toThrow(
      "messageRetryInvalid"
    );
    m.session.mockResolvedValue({ userId: HOST_ID });
    await expect(retryBlast("other-event", first.retryToken!, "captcha")).rejects.toThrow(
      "messageRetryInvalid"
    );
    const retried = await retryBlast(eventId, first.retryToken!, "captcha");

    expect(retried).toMatchObject({ success: true, sent: 2, retryable: 0, unknown: 0 });
    expect(m.sendBlastEmail).toHaveBeenLastCalledWith(
      ["retry@example.com"],
      expect.objectContaining({ message: "Hello", locale: "en-US" }),
      true
    );
    expect(m.invitationCreateMany).toHaveBeenLastCalledWith({
      data: [{ eventId, sentTo: "retry@example.com", channel: "EMAIL" }],
    });

    m.session.mockResolvedValue({ userId: "another-host", email: "other@example.com" });
    await expect(retryBlast(eventId, first.retryToken!, "captcha")).rejects.toThrow(
      "messageRetryInvalid"
    );
  });

  it("checkpoints a successful batch and retries only the failed and unattempted batches", async () => {
    const eventId = setupEvent();
    const guests = Array.from({ length: 100 }, (_, i) => `guest${i}@example.invalid`);
    m.rsvpFindMany.mockResolvedValue(guests.map((guestEmail) => ({ guestEmail })));
    m.sendBlastEmail
      .mockImplementation(async (addresses: string[]) => ({
        accepted: addresses,
        rejected: [],
        unknown: [],
      }))
      .mockResolvedValueOnce({ accepted: guests.slice(0, 49), rejected: [], unknown: [] })
      .mockResolvedValueOnce({ accepted: [], rejected: guests.slice(49, 98), unknown: [] });
    const result = await sendBlast(eventId, "Example", ["ALL"]);
    expect(result).toMatchObject({ sent: 49, retryable: 51, unknown: 0 });
    expect(m.sendBlastEmail).toHaveBeenCalledTimes(2);
    expect(m.invitationCreateMany).toHaveBeenCalledTimes(1);
    m.sendBlastEmail.mockClear();
    const final = await retryBlast(eventId, result.retryToken!);
    expect(final).toMatchObject({ sent: 100, retryable: 0, unknown: 0 });
    expect(m.sendBlastEmail.mock.calls.flatMap(([addresses]) => addresses)).toEqual(
      guests.slice(49)
    );
  });

  it("rejects a duplicate retry while the same host has an active send", async () => {
    const eventId = setupEvent();
    m.rsvpFindMany.mockResolvedValue([
      { guestEmail: "retry@example.com", user: { preferredLocale: "en-US" } },
    ]);
    m.sendBlastEmail.mockResolvedValue({
      accepted: [],
      rejected: ["retry@example.com"],
      unknown: [],
    });
    const first = await sendBlast(eventId, "Hello", ["ALL"]);

    let release: (() => void) | undefined;
    m.sendBlastEmail.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ accepted: ["retry@example.com"], rejected: [], unknown: [] });
        })
    );
    const activeRetry = retryBlast(eventId, first.retryToken!, "captcha");
    await Promise.resolve();

    await expect(retryBlast(eventId, first.retryToken!, "captcha")).rejects.toThrow(
      "messageRetryInvalid"
    );
    release?.();
    await activeRetry;
  });
});
