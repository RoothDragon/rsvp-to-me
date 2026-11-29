import { DEFAULT_LOCALE, type Locale } from "@/i18n/config";
import { getTranslator } from "@/i18n/server";
import { createElement } from "react";
import nodemailer from "nodemailer";
import { decryptConfig } from "./crypto";
import { isChannelEnabled, getSystemConfigMap } from "./config";
import { appShellEmailTheme, resolveEmailTheme, type EmailThemeInput } from "./email-theme";
import { getEmailTemplateSettings, mergeWithDefaults } from "./email-settings";
import { renderEmail, substitutePlaceholders } from "@/emails/render";
import { mergedToggles, type TemplateId } from "@/emails/registry";
import type { EventEmailDetails } from "@/emails/components/DetailsCard";

import { InviteEmail } from "@/emails/templates/InviteEmail";
import { RsvpConfirmationEmail } from "@/emails/templates/RsvpConfirmationEmail";
import { ApprovalEmail } from "@/emails/templates/ApprovalEmail";
import { BlastEmail } from "@/emails/templates/BlastEmail";
import { HostRsvpAlertEmail } from "@/emails/templates/HostRsvpAlertEmail";
import { MagicLinkEmail } from "@/emails/templates/MagicLinkEmail";
import { WelcomeEmail } from "@/emails/templates/WelcomeEmail";
import { TestEmail } from "@/emails/templates/TestEmail";
import { CoHostInviteEmail } from "@/emails/templates/CoHostInviteEmail";
import { formatEventDateTime } from "./calendar";

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";

/**
 * Admin-editable copy (subject/body with {placeholders}) + structural toggles
 * for a template, resolved from SystemConfig at send time.
 */
async function templateCopy(
  id: TemplateId,
  vars: Record<string, string | undefined>,
  locale: Locale
) {
  const t = await getTranslator(locale);
  const overrides = await getEmailTemplateSettings(id);
  const merged = mergeWithDefaults(id, overrides, t, vars);
  return {
    subject: overrides.subject ? substitutePlaceholders(overrides.subject, vars) : merged.subject,
    body: overrides.body ? substitutePlaceholders(merged.body, vars) : merged.body,
    toggles: mergedToggles(id, overrides),
  };
}

export function isSafeWorkerUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();

    // Block localhost and .local domains
    if (host === "localhost" || host.endsWith(".local")) {
      return false;
    }

    // Helper to check if an IPv4 octet list is private/loopback
    const isPrivateIpv4Octets = (o1: number, o2: number, o3: number, o4: number): boolean => {
      if (o1 > 255 || o2 > 255 || o3 > 255 || o4 > 255) return true; // Invalid format treated as unsafe

      // 127.0.0.0/8 (Loopback)
      if (o1 === 127) return true;
      // 0.0.0.0/8 (Broadcast/Local)
      if (o1 === 0) return true;
      // 10.0.0.0/8 (Private Class A)
      if (o1 === 10) return true;
      // 172.16.0.0/12 (Private Class B)
      if (o1 === 172 && o2 >= 16 && o2 <= 31) return true;
      // 192.168.0.0/16 (Private Class C)
      if (o1 === 192 && o2 === 168) return true;
      // 169.254.0.0/16 (Link-local)
      if (o1 === 169 && o2 === 254) return true;
      // 100.64.0.0/10 (Carrier-grade NAT)
      if (o1 === 100 && o2 >= 64 && o2 <= 127) return true;
      // 198.18.0.0/15 (Benchmark testing)
      if (o1 === 198 && o2 >= 18 && o2 <= 19) return true;

      return false;
    };

    const isPrivateIpv4 = (ip: string): boolean => {
      const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
      if (!match) return false;
      const [, o1, o2, o3, o4] = match.map(Number);
      return isPrivateIpv4Octets(o1, o2, o3, o4);
    };

    // Check if hostname is raw IPv4
    if (/^[0-9.]+$/.test(host)) {
      if (isPrivateIpv4(host)) return false;
    }

    // Check if hostname is raw IPv6
    if (host.includes(":")) {
      // Remove enclosing brackets if present
      const cleanIpv6 = host.replace(/[\[\]]/g, "");

      // Check for IPv4-mapped IPv6 (e.g. ::ffff:192.168.1.1 or ::ffff:7f00:1)
      if (cleanIpv6.startsWith("::ffff:")) {
        const ipv4Part = cleanIpv6.substring(7);
        if (ipv4Part.includes(".")) {
          if (isPrivateIpv4(ipv4Part)) return false;
        } else if (ipv4Part.includes(":")) {
          const parts = ipv4Part.split(":");
          if (parts.length === 2) {
            const part1 = parts[0].padStart(4, "0");
            const part2 = parts[1].padStart(4, "0");
            const o1 = parseInt(part1.substring(0, 2), 16);
            const o2 = parseInt(part1.substring(2, 4), 16);
            const o3 = parseInt(part2.substring(0, 2), 16);
            const o4 = parseInt(part2.substring(2, 4), 16);
            if (isPrivateIpv4Octets(o1, o2, o3, o4)) return false;
          }
        }
      }

      // IPv6 Loopback: ::1
      if (cleanIpv6 === "::1" || cleanIpv6 === "0:0:0:0:0:0:0:1" || cleanIpv6 === "::") {
        return false;
      }

      // Unique Local Addresses (ULA): fc00::/7
      if (cleanIpv6.startsWith("fc") || cleanIpv6.startsWith("fd")) {
        return false;
      }

      // Link-Local Addresses: fe80::/10
      if (
        cleanIpv6.startsWith("fe8") ||
        cleanIpv6.startsWith("fe9") ||
        cleanIpv6.startsWith("fea") ||
        cleanIpv6.startsWith("feb")
      ) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

type MailOpts = {
  to: string | string[];
  bcc?: string | string[];
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
};

type WorkerMailOpts = {
  from: string;
  to: string | string[];
  bcc?: string | string[];
  replyTo?: string;
  subject: string;
  html: string;
  text?: string;
};

/** Per-recipient delivery state used by host blasts and invitation logging. */
export type EmailDeliveryResult = {
  accepted: string[];
  rejected: string[];
  /** The provider did not tell us whether these destinations received the message. */
  unknown: string[];
};

const emptyDeliveryResult = (): EmailDeliveryResult => ({
  accepted: [],
  rejected: [],
  unknown: [],
});

function addressValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry === "string") return [entry];
    if (
      entry &&
      typeof entry === "object" &&
      "address" in entry &&
      typeof entry.address === "string"
    ) {
      return [entry.address];
    }
    return [];
  });
}

function classifyEmailOutcome(attempted: string[], details: unknown): EmailDeliveryResult {
  const record = details && typeof details === "object" ? details : {};
  const accepted = new Set(
    addressValues("accepted" in record ? record.accepted : undefined).map((value) =>
      value.toLowerCase()
    )
  );
  const rejected = new Set(
    addressValues("rejected" in record ? record.rejected : undefined).map((value) =>
      value.toLowerCase()
    )
  );

  return attempted.reduce<EmailDeliveryResult>((result, address) => {
    const normalized = address.toLowerCase();
    if (accepted.has(normalized)) result.accepted.push(address);
    else if (rejected.has(normalized)) result.rejected.push(address);
    else result.unknown.push(address);
    return result;
  }, emptyDeliveryResult());
}

async function resolveEmailConfig() {
  const configMap = await getSystemConfigMap();

  const from = configMap.email_from || process.env.EMAIL_FROM || "RSVP to Me <noreply@example.com>";

  let provider = configMap.email_provider;
  if (!provider) {
    if (process.env.CLOUDFLARE_WORKER_EMAIL_URL) {
      provider = "cloudflare";
    } else if (process.env.SMTP_HOST) {
      provider = "smtp";
    } else {
      provider = "console";
    }
  }

  const smtpHost = configMap.smtp_host || process.env.SMTP_HOST;
  const smtpPort = parseInt(configMap.smtp_port || process.env.SMTP_PORT || "587");
  const smtpSecure = (configMap.smtp_secure || process.env.SMTP_SECURE) === "true";
  const smtpUser = configMap.smtp_user || process.env.SMTP_USER;
  const smtpPass = decryptConfig(configMap.smtp_pass) || process.env.SMTP_PASS;

  const cfUrl = configMap.cloudflare_worker_email_url || process.env.CLOUDFLARE_WORKER_EMAIL_URL;
  const cfSecret =
    decryptConfig(configMap.cloudflare_worker_api_secret) ||
    process.env.CLOUDFLARE_WORKER_API_SECRET;
  const cfAccountId = configMap.cloudflare_account_id || process.env.CLOUDFLARE_ACCOUNT_ID;
  const cfApiToken =
    decryptConfig(configMap.cloudflare_api_token) || process.env.CLOUDFLARE_API_TOKEN;

  return {
    provider,
    from,
    smtp: {
      host: smtpHost,
      port: smtpPort,
      secure: smtpSecure,
      user: smtpUser,
      pass: smtpPass,
    },
    cloudflare: {
      url: cfUrl,
      secret: cfSecret,
      accountId: cfAccountId,
      apiToken: cfApiToken,
    },
  };
}

function getSmtpTransport(smtpConfig: {
  host?: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
}) {
  if (!smtpConfig.host) return null;
  return nodemailer.createTransport({
    host: smtpConfig.host,
    port: smtpConfig.port,
    secure: smtpConfig.secure,
    auth: smtpConfig.user ? { user: smtpConfig.user, pass: smtpConfig.pass } : undefined,
  });
}

type ProviderSendState = "accepted" | "failed" | "unknown";

async function sendViaWorker(
  opts: WorkerMailOpts,
  workerConfig: { url?: string; secret?: string },
  tracked = false
): Promise<ProviderSendState> {
  if (!workerConfig.url || !isSafeWorkerUrl(workerConfig.url)) return "failed";
  try {
    const res = await fetch(`${workerConfig.url}/send`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${workerConfig.secret ?? ""}`,
      },
      body: JSON.stringify(opts),
    });
    if (!res.ok) {
      if (tracked) {
        console.error("[email:worker] tracked send failed:", res.status);
        if (res.status >= 500 || res.status === 408) return "unknown";
      } else {
        console.error("[email:worker] send failed:", res.status, await res.text());
      }
      return "failed";
    }
    return "accepted";
  } catch (err) {
    // A connection error may happen after the provider accepted the message.
    // Do not fall back to another transport or retry an unknown outcome.
    console.error("[email:worker] fetch error", tracked ? "(tracked send)" : err);
    return "unknown";
  }
}

async function sendViaRestApi(
  opts: WorkerMailOpts,
  cloudflareApi: { accountId?: string; apiToken?: string },
  tracked = false
): Promise<ProviderSendState> {
  if (!cloudflareApi.accountId || !cloudflareApi.apiToken) {
    console.error("[email:rest-api] accountId or apiToken is missing");
    return "failed";
  }
  try {
    const url = `https://api.cloudflare.com/client/v4/accounts/${cloudflareApi.accountId}/email/sending/send`;
    if (!isSafeWorkerUrl(url)) return "failed";
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cloudflareApi.apiToken}`,
      },
      body: JSON.stringify({
        from: opts.from,
        to: opts.to,
        bcc: opts.bcc,
        subject: opts.subject,
        html: opts.html,
        text: opts.text,
        replyTo: opts.replyTo,
      }),
    });
    if (!res.ok) {
      if (tracked) {
        console.error("[email:rest-api] tracked send failed:", res.status);
        if (res.status >= 500 || res.status === 408) return "unknown";
      } else {
        console.error("[email:rest-api] send failed:", res.status, await res.text());
      }
      return "failed";
    }
    return "accepted";
  } catch (err) {
    console.error("[email:rest-api] fetch error", tracked ? "(tracked send)" : err);
    return "unknown";
  }
}

function smtpFailure(recipients: string[], error: unknown): EmailDeliveryResult {
  // A negative final SMTP reply rejects the transaction. A connection loss
  // after DATA can leave delivery uncertain even if RCPT TO succeeded.
  if (error && typeof error === "object") {
    if (
      "responseCode" in error &&
      typeof error.responseCode === "number" &&
      error.responseCode >= 400 &&
      error.responseCode < 600
    ) {
      return { accepted: [], rejected: recipients, unknown: [] };
    }
    if ("rejected" in error) return classifyEmailOutcome(recipients, { rejected: error.rejected });
  }
  return { accepted: [], rejected: [], unknown: recipients };
}

async function send(opts: MailOpts, guests: string[]): Promise<EmailDeliveryResult>;
async function send(opts: MailOpts): Promise<unknown>;
async function send(opts: MailOpts, guests?: string[]) {
  const config = await resolveEmailConfig();
  const mail = { ...opts, from: config.from, to: opts.to === "FROM" ? config.from : opts.to };
  let state: ProviderSendState | undefined;
  if (config.provider === "cloudflare" && config.cloudflare.url) {
    state = await sendViaWorker(mail, config.cloudflare, Boolean(guests));
  } else if (
    config.provider === "cloudflare_api" &&
    config.cloudflare.accountId &&
    config.cloudflare.apiToken
  ) {
    state = await sendViaRestApi(mail, config.cloudflare, Boolean(guests));
  }
  if (state === "accepted") {
    if (guests) return { accepted: guests, rejected: [], unknown: [] };
    return;
  }
  if (guests && state === "unknown") return { accepted: [], rejected: [], unknown: guests };

  const transport = getSmtpTransport(config.smtp);
  if (!transport) {
    if (process.env.NODE_ENV === "production" || guests) {
      console.warn(
        "[email:dev] No email transport configured — message not sent. Configure SMTP or a Cloudflare provider."
      );
    } else {
      console.log("[email:dev]", { to: mail.to, subject: opts.subject, html: opts.html });
    }
    if (guests) return { accepted: [], rejected: guests, unknown: [] };
    return;
  }
  if (!guests) return transport.sendMail(mail);
  try {
    return classifyEmailOutcome(guests, await transport.sendMail(mail));
  } catch (error) {
    return smtpFailure(guests, error);
  }
}

/**
 * Send an already-rendered email through the configured transport. Used by the
 * admin/host template test-sends, which render via the registry themselves.
 */
export async function sendRenderedEmail(opts: {
  to: string;
  subject: string;
  html: string;
  text?: string;
}) {
  return send(opts);
}

export async function sendMagicLinkEmail(to: string, magicLink: string, locale: Locale) {
  if (process.env.NODE_ENV !== "production") {
    console.log(`[auth:magic-link-fallback] Magic link for ${to} is: ${magicLink}`);
  }

  const { subject, body } = await templateCopy("magicLink", {}, locale);
  const { html, text } = await renderEmail(
    createElement(MagicLinkEmail, { theme: appShellEmailTheme(), body, magicLink }),
    locale
  );
  return send({ to, subject, html, text });
}

export async function sendWelcomeEmail(to: string, magicLink: string, locale: Locale) {
  if (process.env.NODE_ENV !== "production") {
    console.log(`[admin:welcome-email] Welcome link for ${to} is: ${magicLink}`);
  }

  const { subject, body } = await templateCopy("welcome", {}, locale);
  const { html, text } = await renderEmail(
    createElement(WelcomeEmail, { theme: appShellEmailTheme(), body, magicLink }),
    locale
  );
  return send({ to, subject, html, text });
}

export async function sendCoHostInviteEmail(
  to: string,
  opts: {
    locale: Locale;
    hostName: string;
    eventTitle: string;
    eventSlug: string;
    startAt: Date;
    locationName?: string | null;
    inviteUrl: string;
    replyTo?: string;
  } & EventEmailContext
) {
  if (!(await isChannelEnabled("email"))) return;
  const event = eventDetails(opts);
  const { subject } = await templateCopy(
    "coHostInvite",
    {
      hostName: opts.hostName,
      eventTitle: opts.eventTitle,
    },
    opts.locale
  );
  const { html, text } = await renderEmail(
    createElement(CoHostInviteEmail, {
      theme: resolveEmailTheme(opts.theme),
      event,
      hostName: opts.hostName,
      inviteUrl: opts.inviteUrl,
    }),
    opts.locale
  );
  return send({ to, subject, html, text, replyTo: opts.replyTo });
}

export type EventEmailContext = {
  theme?: EmailThemeInput | null;
  eventId?: string;
  endAt?: Date | null;
  timezone?: string;
  locationAddress?: string | null;
  locationType?: "PHYSICAL" | "VIRTUAL" | "TBD";
  virtualUrl?: string | null;
};

function eventDetails(
  opts: {
    eventTitle: string;
    eventSlug: string;
    startAt: Date;
    locationName?: string | null;
  } & EventEmailContext
): EventEmailDetails {
  return {
    id: opts.eventId ?? opts.eventSlug,
    slug: opts.eventSlug,
    title: opts.eventTitle,
    startAt: opts.startAt,
    endAt: opts.endAt ?? null,
    timezone: opts.timezone,
    locationType: opts.locationType,
    locationName: opts.locationName ?? null,
    locationAddress: opts.locationAddress ?? null,
    virtualUrl: opts.virtualUrl ?? null,
  };
}

export async function sendEventInviteEmail(
  to: string,
  opts: {
    locale: Locale;
    guestName: string;
    hostName: string;
    eventTitle: string;
    eventSlug: string;
    startAt: Date;
    locationName?: string | null;
    rsvpBaseUrl: string;
    maybeEnabled: boolean;
    replyTo?: string;
  } & EventEmailContext
) {
  if (!(await isChannelEnabled("email"))) return;
  const eventUrl = new URL(`${APP_URL}/e/${opts.eventSlug}`);
  const token = new URL(opts.rsvpBaseUrl).searchParams.get("token");
  if (token) eventUrl.searchParams.set("token", token);
  const event = eventDetails(opts);
  const { subject, body, toggles } = await templateCopy(
    "invite",
    {
      guestName: opts.guestName,
      hostName: opts.hostName,
      eventTitle: opts.eventTitle,
      eventDate: formatEventDateTime(opts.startAt, opts.endAt, opts.timezone, opts.locale).date,
      location: opts.locationName ?? "",
    },
    opts.locale
  );
  const { html, text } = await renderEmail(
    createElement(InviteEmail, {
      theme: resolveEmailTheme(opts.theme),
      body,
      toggles,
      event,
      hostName: opts.hostName,
      rsvpBaseUrl: opts.rsvpBaseUrl,
      maybeEnabled: opts.maybeEnabled,
      eventUrl: eventUrl.toString(),
    }),
    opts.locale
  );
  return send({ to, subject, html, text, replyTo: opts.replyTo });
}

export async function sendApprovalEmail(
  to: string,
  opts: {
    locale: Locale;
    guestName: string;
    eventTitle: string;
    eventSlug: string;
    approved: boolean;
    message?: string;
    replyTo?: string;
    theme?: EmailThemeInput | null;
  }
) {
  if (!(await isChannelEnabled("email"))) return;
  const eventUrl = `${APP_URL}/e/${opts.eventSlug}`;
  const { subject, toggles } = await templateCopy(
    "approval",
    {
      guestName: opts.guestName,
      eventTitle: opts.eventTitle,
      decision: (await getTranslator(opts.locale))(
        opts.approved ? "Email.decision.approved" : "Email.decision.declined"
      ),
    },
    opts.locale
  );
  const { html, text } = await renderEmail(
    createElement(ApprovalEmail, {
      theme: resolveEmailTheme(opts.theme),
      toggles,
      eventTitle: opts.eventTitle,
      approved: opts.approved,
      hostMessage: opts.message,
      eventUrl,
    }),
    opts.locale
  );
  return send({ to, subject, html, text, replyTo: opts.replyTo });
}

/** Amazon SES accepts at most 50 total recipients, including the To address. */
export const MAX_BLAST_BCC_RECIPIENTS = 49;

type BlastEmailOptions = {
  locale: Locale;
  eventTitle: string;
  eventSlug: string;
  message: string;
  hostName: string;
  replyTo?: string;
  theme?: EmailThemeInput | null;
};

export async function sendBlastEmail(
  to: string[],
  opts: BlastEmailOptions,
  tracked: true
): Promise<EmailDeliveryResult>;
export async function sendBlastEmail(to: string[], opts: BlastEmailOptions): Promise<unknown>;
export async function sendBlastEmail(to: string[], opts: BlastEmailOptions, tracked = false) {
  if (!to.length) return emptyDeliveryResult();
  if (!(await isChannelEnabled("email"))) {
    if (tracked) return { accepted: [], rejected: to, unknown: [] };
    return;
  }
  const eventUrl = `${APP_URL}/e/${opts.eventSlug}`;
  const { subject, toggles } = await templateCopy(
    "blast",
    {
      hostName: opts.hostName,
      eventTitle: opts.eventTitle,
    },
    opts.locale
  );
  const { html, text } = await renderEmail(
    createElement(BlastEmail, {
      theme: resolveEmailTheme(opts.theme),
      toggles,
      eventTitle: opts.eventTitle,
      hostName: opts.hostName,
      message: opts.message,
      eventUrl,
    }),
    opts.locale
  );

  const mail = { to: "FROM", subject, html, text, replyTo: opts.replyTo };
  if (!tracked) return send({ ...mail, bcc: to });
  const result = emptyDeliveryResult();
  for (let offset = 0; offset < to.length; offset += MAX_BLAST_BCC_RECIPIENTS) {
    const batch = to.slice(offset, offset + MAX_BLAST_BCC_RECIPIENTS);
    const outcome = await send({ ...mail, bcc: batch }, batch);
    result.accepted.push(...outcome.accepted);
    result.rejected.push(...outcome.rejected);
    result.unknown.push(...outcome.unknown);
  }
  return result;
}

export async function sendRsvpConfirmationEmail(
  to: string,
  opts: {
    locale: Locale;
    guestName: string;
    eventTitle: string;
    eventSlug: string;
    status: "GOING" | "MAYBE" | "NO";
    editToken: string;
    startAt: Date;
    locationName?: string | null;
    replyTo?: string;
  } & EventEmailContext
) {
  if (!(await isChannelEnabled("email"))) return;
  const eventUrl = `${APP_URL}/e/${opts.eventSlug}`;
  const editUrl = `${APP_URL}/e/${opts.eventSlug}/rsvp?token=${opts.editToken}`;
  const t = await getTranslator(opts.locale);
  const label = t(`Email.status.${opts.status}`);
  const event = eventDetails(opts);
  const { subject, body, toggles } = await templateCopy(
    "rsvpConfirmation",
    {
      guestName: opts.guestName,
      eventTitle: opts.eventTitle,
      eventDate: formatEventDateTime(opts.startAt, opts.endAt, opts.timezone, opts.locale).date,
      location: opts.locationName ?? "",
      status: label,
    },
    opts.locale
  );
  const { html, text } = await renderEmail(
    createElement(RsvpConfirmationEmail, {
      theme: resolveEmailTheme(opts.theme),
      body,
      toggles,
      event,
      status: opts.status,
      eventUrl,
      editUrl,
    }),
    opts.locale
  );
  return send({ to, subject, html, text, replyTo: opts.replyTo });
}

export async function sendHostRsvpAlertEmail(
  to: string,
  opts: {
    locale: Locale;
    guestName: string;
    status: "GOING" | "MAYBE" | "NO";
    plusOneCount: number;
    note?: string | null;
    eventTitle: string;
    eventSlug: string;
    goingCount: number;
    maybeCount: number;
    noCount: number;
    theme?: EmailThemeInput | null;
  }
) {
  const guestListUrl = `${APP_URL}/e/${opts.eventSlug}#guests`;
  const t = await getTranslator(opts.locale);
  const label = t(`Email.status.${opts.status}`);
  const { subject } = await templateCopy(
    "hostRsvpAlert",
    {
      guestName: opts.guestName,
      status: label,
      eventTitle: opts.eventTitle,
    },
    opts.locale
  );
  const { html, text } = await renderEmail(
    createElement(HostRsvpAlertEmail, {
      theme: resolveEmailTheme(opts.theme),
      guestName: opts.guestName,
      status: opts.status,
      plusOneCount: opts.plusOneCount,
      note: opts.note,
      eventTitle: opts.eventTitle,
      goingCount: opts.goingCount,
      maybeCount: opts.maybeCount,
      noCount: opts.noCount,
      guestListUrl,
    }),
    opts.locale
  );
  return send({ to, subject, html, text });
}

export async function testEmailConfig(
  testTo: string,
  config: {
    provider: string;
    from: string;
    smtp: {
      host?: string;
      port: number;
      secure: boolean;
      user?: string;
      pass?: string;
    };
    cloudflare: {
      url?: string;
      secret?: string;
      accountId?: string;
      apiToken?: string;
    };
  },
  locale: Locale = DEFAULT_LOCALE
): Promise<{ success: boolean; error?: string }> {
  const { subject, body } = await templateCopy("test", {}, locale);
  const { html, text } = await renderEmail(
    createElement(TestEmail, { theme: appShellEmailTheme(), body }),
    locale
  );

  if (config.provider === "cloudflare_api") {
    if (!config.cloudflare.accountId || !config.cloudflare.apiToken) {
      return { success: false, error: "Cloudflare Account ID and API Token are required." };
    }
    const url = `https://api.cloudflare.com/client/v4/accounts/${config.cloudflare.accountId}/email/sending/send`;
    if (!isSafeWorkerUrl(url)) {
      return { success: false, error: "Invalid Cloudflare REST API URL." };
    }
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.cloudflare.apiToken}`,
        },
        body: JSON.stringify({
          from: config.from,
          to: testTo,
          subject,
          html,
          text,
        }),
      });
      if (!res.ok) {
        const errorText = await res.text();
        console.error("[email:config-test] Cloudflare REST API error:", res.status, errorText);
        return {
          success: false,
          error:
            "Cloudflare REST API request failed. Verify your Account ID, API Token, and sender configuration.",
        };
      }
      return { success: true };
    } catch (err: unknown) {
      console.error("[email:config-test] Cloudflare REST API connection failed:", err);
      return {
        success: false,
        error:
          "Failed to connect to Cloudflare REST API. Check your network connection and API endpoint.",
      };
    }
  }

  if (config.provider === "cloudflare") {
    if (!config.cloudflare.url || !isSafeWorkerUrl(config.cloudflare.url)) {
      return {
        success: false,
        error: "Invalid or unsafe Cloudflare Worker URL. Only public HTTPS URLs are allowed.",
      };
    }
    try {
      const res = await fetch(`${config.cloudflare.url}/send`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.cloudflare.secret ?? ""}`,
        },
        body: JSON.stringify({
          from: config.from,
          to: testTo,
          subject,
          html,
          text,
        }),
      });
      if (!res.ok) {
        const errorText = await res.text();
        console.error("[email:config-test] Cloudflare Worker error:", res.status, errorText);
        return {
          success: false,
          error: "Cloudflare Worker request failed. Verify your Worker URL and Secret.",
        };
      }
      return { success: true };
    } catch (err: unknown) {
      console.error("[email:config-test] Cloudflare Worker connection failed:", err);
      return {
        success: false,
        error:
          "Failed to connect to Cloudflare Worker. Check your network connection and Worker URL.",
      };
    }
  }

  if (config.provider === "smtp") {
    if (!config.smtp.host) {
      return { success: false, error: "SMTP Host is not configured." };
    }
    try {
      const transport = nodemailer.createTransport({
        host: config.smtp.host,
        port: config.smtp.port,
        secure: config.smtp.secure,
        auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
      });

      // 1. Verify connection/handshake
      await transport.verify();

      // 2. Send the actual email
      await transport.sendMail({
        from: config.from,
        to: testTo,
        subject,
        html,
        text,
      });

      return { success: true };
    } catch (err: unknown) {
      console.error("[email:config-test] SMTP connection/send failed:", err);
      return {
        success: false,
        error: "SMTP connection failed. Check your host, port, credentials, and network settings.",
      };
    }
  }

  // console provider fallback
  console.log("[email:dev-test]", { to: testTo, subject });
  return { success: true };
}
