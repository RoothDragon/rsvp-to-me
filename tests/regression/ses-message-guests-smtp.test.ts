// Root cause: SES counts the sender in To toward its 50-recipient envelope limit.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sendBlastEmail } from "@/lib/email";

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn() }));
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail }) } }));
vi.mock("@/lib/config", () => ({
  isChannelEnabled: async () => true,
  getSystemConfigMap: async () => ({
    email_provider: "smtp",
    smtp_host: "smtp.invalid",
    email_from: "sender@example.invalid",
  }),
}));
vi.mock("@/lib/email-settings", async (load) => ({
  ...(await load<typeof import("@/lib/email-settings")>()),
  getEmailTemplateSettings: async () => ({}),
}));
const options = {
  locale: "en-US",
  eventTitle: "Regression",
  eventSlug: "regression",
  hostName: "Host",
  message: "Fixture",
} as const;
const guests = (n: number) => Array.from({ length: n }, (_, i) => `fixture${i}@example.invalid`);

describe("Message Guests SMTP envelope and outcomes", () => {
  beforeEach(() => {
    sendMail
      .mockReset()
      .mockImplementation(async ({ to, bcc }) => ({ accepted: [to, ...bcc], rejected: [] }));
  });
  it.each([
    [0, []],
    [1, [1]],
    [49, [49]],
    [50, [49, 1]],
    [98, [49, 49]],
    [99, [49, 49, 1]],
  ] as const)("delivers %i guests with one sender per envelope", async (count, sizes) => {
    const addresses = guests(count);
    expect(await sendBlastEmail(addresses, options, true)).toEqual({
      accepted: addresses,
      rejected: [],
      unknown: [],
    });
    const messages = sendMail.mock.calls.map(([mail]) => mail);
    expect(messages.map((mail) => mail.bcc.length)).toEqual(sizes);
    expect(messages.flatMap((mail) => mail.bcc)).toEqual(addresses);
    for (const mail of messages) {
      expect(mail.to).toBe("sender@example.invalid");
      expect(mail.cc).toBeUndefined();
    }
  });
  it("separates a DATA rejection from an indeterminate second transaction", async () => {
    const addresses = guests(50);
    sendMail
      .mockRejectedValueOnce({
        responseCode: 554,
        command: "DATA",
        accepted: addresses.slice(0, 49),
      })
      .mockRejectedValueOnce({ code: "ETIMEDOUT", command: "DATA", accepted: addresses.slice(49) });
    expect(await sendBlastEmail(addresses, options, true)).toEqual({
      accepted: [],
      rejected: addresses.slice(0, 49),
      unknown: addresses.slice(49),
    });
    expect(sendMail).toHaveBeenCalledTimes(2);
  });
  it("counts only guest RCPT outcomes after provider acceptance", async () => {
    const [first, second, third] = guests(3);
    sendMail.mockResolvedValueOnce({
      accepted: ["sender@example.invalid", first],
      rejected: [second],
    });
    expect(await sendBlastEmail([first, second, third], options, true)).toEqual({
      accepted: [first],
      rejected: [second],
      unknown: [third],
    });
  });
});
