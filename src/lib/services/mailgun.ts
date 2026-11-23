import { type EnvSource, readEnv } from "../utils/env.ts";
import type { EmailAddresses } from "./email-addresses.ts";
import type {
  EmailDeliveryResult,
  EmailService,
  TransactionalEmailMessage,
} from "./email.ts";
import { assertServiceConfig } from "./service-config.ts";

// Mailgun, through its HTTP API. One request sends one message.
// https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/messages

export const MAILGUN_ENV_KEYS = ["MAILGUN_API_KEY", "MAILGUN_DOMAIN"] as const;

/** Mailgun's US region. Its EU region is https://api.eu.mailgun.net. */
const DEFAULT_MAILGUN_API_URL = "https://api.mailgun.net";

/** How often a message Mailgun turned away for rate is tried again. */
const RATE_LIMIT_RETRIES = 3;
const DEFAULT_RATE_LIMIT_WAIT_MS = 1_000;
const MAX_RATE_LIMIT_WAIT_MS = 5_000;

export type MailgunSettings = {
  apiKey: string;
  apiUrl: string;
  domain: string;
};

/** The Mailgun settings from the environment, or null when one is missing. */
export function readMailgunSettings(env: EnvSource): MailgunSettings | null {
  const apiKey = readEnv(env, "MAILGUN_API_KEY");
  const domain = readEnv(env, "MAILGUN_DOMAIN");

  if (!apiKey || !domain) {
    return null;
  }

  return {
    apiKey,
    apiUrl: (
      readEnv(env, "MAILGUN_API_URL") ?? DEFAULT_MAILGUN_API_URL
    ).replace(/\/+$/, ""),
    domain: domain.toLowerCase(),
  };
}

function rateLimitWaitMs(headers: Headers): number {
  const seconds = Number(headers.get("retry-after"));

  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds * 1000, MAX_RATE_LIMIT_WAIT_MS)
    : DEFAULT_RATE_LIMIT_WAIT_MS;
}

async function readErrorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");

  try {
    const { message } = JSON.parse(text) as { message?: unknown };

    if (typeof message === "string" && message) {
      return `Mailgun: ${message}`;
    }
  } catch {
    // Not JSON: fall through to the status.
  }

  return `Mailgun: ${String(response.status)} ${text || response.statusText}`.trim();
}

function buildForm(
  message: TransactionalEmailMessage,
  addresses: EmailAddresses,
): FormData {
  const form = new FormData();
  const replyTo = message.replyTo ?? addresses.supportAddress;

  form.append("from", addresses.senderAddress);
  form.append("to", message.to);
  form.append("subject", message.subject);
  form.append("text", message.textBody);

  if (message.htmlBody) {
    form.append("html", message.htmlBody);
  }

  if (replyTo) {
    form.append("h:Reply-To", replyTo);
  }

  form.append("o:tag", message.template);

  for (const attachment of message.attachments ?? []) {
    form.append(
      "attachment",
      new Blob([new Uint8Array(attachment.content)], {
        type: attachment.contentType,
      }),
      attachment.filename,
    );
  }

  return form;
}

type CreateMailgunEmailServiceOptions = {
  env: EnvSource;
  fetch?: typeof globalThis.fetch;
  resolveAddresses: () => Promise<EmailAddresses>;
  wait: (milliseconds: number) => Promise<void>;
};

export function createMailgunEmailService({
  env,
  fetch = globalThis.fetch,
  resolveAddresses,
  wait,
}: CreateMailgunEmailServiceOptions): EmailService {
  assertServiceConfig("email", MAILGUN_ENV_KEYS, env);

  const settings = readMailgunSettings(env)!;
  const endpoint = `${settings.apiUrl}/v3/${encodeURIComponent(settings.domain)}/messages`;
  const authorization = `Basic ${Buffer.from(`api:${settings.apiKey}`).toString("base64")}`;

  // Mailgun turns away requests over the account's rate, and the message
  // would be lost, so it is tried again after the wait Mailgun names.
  async function deliver(
    message: TransactionalEmailMessage,
    addresses: EmailAddresses,
  ): Promise<EmailDeliveryResult> {
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(endpoint, {
        body: buildForm(message, addresses),
        headers: { authorization },
        method: "POST",
      });

      if (response.status === 429 && attempt < RATE_LIMIT_RETRIES) {
        await response.body?.cancel();
        await wait(rateLimitWaitMs(response.headers));
        continue;
      }

      if (!response.ok) {
        throw new Error(await readErrorMessage(response));
      }

      const { id } = (await response.json().catch(() => ({}))) as {
        id?: unknown;
      };

      return {
        accepted: [message.to],
        messageId: typeof id === "string" ? id : undefined,
        rejected: [],
      };
    }
  }

  return {
    async send(message) {
      return deliver(message, await resolveAddresses());
    },
    // Mailgun's batch sending is one message to many recipients, and each
    // of these messages is its own, so they are sent one after another.
    async sendBatch(messages) {
      if (messages.length === 0) {
        return [];
      }

      const addresses = await resolveAddresses();
      const results: EmailDeliveryResult[] = [];

      for (const message of messages) {
        results.push(await deliver(message, addresses));
      }

      return results;
    },
  };
}
