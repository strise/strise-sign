import assert from "node:assert/strict";
import { test } from "node:test";

import {
  emailNeedsAttention,
  getEmailStatus,
  addEmailDomain,
} from "../email-status.ts";
import { resolveSettings, type AppSettings } from "../settings.ts";
import {
  canSendEmail,
  createEmailService,
  emailAddressesFor,
  fitsAsAttachments,
  isEmailNotConnectedError,
  resolveEmailDriver,
} from "./email.ts";

// What Mailgun's HTTP API is asked to do. Nothing here talks to Mailgun.

const env = {
  EMAIL_DRIVER: "mailgun",
  MAILGUN_API_KEY: "key-test",
  MAILGUN_DOMAIN: "MG.Example.test",
};

const MESSAGE = {
  subject: "Your signed copy",
  template: "completion_notification" as const,
  textBody: "Attached.",
  to: "signer@example.test",
};

type Request = { form: FormData; headers: Headers; url: string };

function mailgunAnswering(
  answers: Array<() => Response>,
  serviceEnv: Record<string, string> = env,
) {
  const requests: Request[] = [];
  const waits: number[] = [];
  const service = createEmailService({
    env: serviceEnv,
    fetch: async (url, init) => {
      requests.push({
        form: init?.body as FormData,
        headers: new Headers(init?.headers),
        url: String(url),
      });

      return answers[Math.min(requests.length - 1, answers.length - 1)]!();
    },
    resolveAddresses: async () => ({
      senderAddress: "Example <hello@mg.example.test>",
      supportAddress: "help@example.test",
    }),
    wait: async (milliseconds) => {
      waits.push(milliseconds);
    },
  });

  return { requests, service, waits };
}

const sent =
  (id = "<1@mg.example.test>") =>
  () =>
    Response.json({ id, message: "Queued. Thank you." });
const rateLimited = (retryAfter?: string) => () =>
  new Response("Too many requests", {
    headers: retryAfter ? { "retry-after": retryAfter } : {},
    status: 429,
  });

test("a message is posted to the domain's messages endpoint with basic auth", async () => {
  const { requests, service } = mailgunAnswering([sent()]);

  const delivery = await service.send({
    ...MESSAGE,
    htmlBody: "<p>Attached.</p>",
  });

  assert.deepEqual(delivery, {
    accepted: [MESSAGE.to],
    messageId: "<1@mg.example.test>",
    rejected: [],
  });

  const [request] = requests;

  assert.equal(
    request?.url,
    "https://api.mailgun.net/v3/mg.example.test/messages",
  );
  assert.equal(
    request?.headers.get("authorization"),
    `Basic ${Buffer.from("api:key-test").toString("base64")}`,
  );
  assert.equal(request?.form.get("from"), "Example <hello@mg.example.test>");
  assert.equal(request?.form.get("to"), MESSAGE.to);
  assert.equal(request?.form.get("subject"), MESSAGE.subject);
  assert.equal(request?.form.get("text"), MESSAGE.textBody);
  assert.equal(request?.form.get("html"), "<p>Attached.</p>");
  // Replies go to the support address unless the message names another.
  assert.equal(request?.form.get("h:Reply-To"), "help@example.test");
  assert.equal(request?.form.get("o:tag"), MESSAGE.template);
});

test("the EU region is used when MAILGUN_API_URL names it", async () => {
  const { requests, service } = mailgunAnswering([sent()], {
    ...env,
    MAILGUN_API_URL: "https://api.eu.mailgun.net/",
  });

  await service.send(MESSAGE);

  assert.equal(
    requests[0]?.url,
    "https://api.eu.mailgun.net/v3/mg.example.test/messages",
  );
});

test("attachments and a reply-to address go with the message", async () => {
  const { requests, service } = mailgunAnswering([sent()]);

  await service.send({
    ...MESSAGE,
    attachments: [
      {
        content: new Uint8Array([37, 80, 68, 70]),
        contentType: "application/pdf",
        filename: "contract.pdf",
      },
    ],
    replyTo: "sender@example.test",
  });

  const form = requests[0]!.form;
  const attachment = form.get("attachment") as File;

  assert.equal(form.get("h:Reply-To"), "sender@example.test");
  assert.equal(attachment.name, "contract.pdf");
  assert.equal(attachment.type, "application/pdf");
  assert.deepEqual(
    [...new Uint8Array(await attachment.arrayBuffer())],
    [37, 80, 68, 70],
  );
});

test("a message Mailgun turns away for rate is sent again after the wait it names", async () => {
  const { requests, service, waits } = mailgunAnswering([
    rateLimited("1"),
    rateLimited(),
    rateLimited("3600"),
    sent(),
  ]);

  await service.send(MESSAGE);

  assert.equal(requests.length, 4);
  assert.deepEqual(waits, [1000, 1000, 5000]);
});

test("a rate limit that does not clear is reported after a few tries", async () => {
  const { requests, service, waits } = mailgunAnswering([rateLimited("1")]);

  await assert.rejects(service.send(MESSAGE), /Mailgun: 429/);
  assert.equal(requests.length, 4);
  assert.equal(waits.length, 3);
});

test("other failures are reported with Mailgun's own message, without retrying", async () => {
  const { requests, service } = mailgunAnswering([
    () =>
      Response.json(
        { message: "Domain mg.example.test is not allowed to send" },
        { status: 403 },
      ),
  ]);

  await assert.rejects(service.send(MESSAGE), /not allowed to send/);
  assert.equal(requests.length, 1);
});

test("a batch is sent one message after another, attachments allowed", async () => {
  const { requests, service } = mailgunAnswering([
    sent("<1@mg>"),
    sent("<2@mg>"),
  ]);
  const second = { ...MESSAGE, to: "second@example.test" };

  const deliveries = await service.sendBatch([MESSAGE, second]);

  assert.deepEqual(
    deliveries.map((delivery) => delivery.messageId),
    ["<1@mg>", "<2@mg>"],
  );
  assert.deepEqual(
    requests.map((request) => request.form.get("to")),
    [MESSAGE.to, second.to],
  );
  assert.deepEqual(await service.sendBatch([]), []);
});

test("without its key and domain Mailgun counts as not connected", async () => {
  assert.equal(resolveEmailDriver(env), "mailgun");
  assert.equal(canSendEmail({ ...env, NODE_ENV: "production" }), true);
  assert.equal(
    canSendEmail({ EMAIL_DRIVER: "mailgun", NODE_ENV: "production" }),
    false,
  );

  try {
    createEmailService({ env: { EMAIL_DRIVER: "mailgun" } });
    assert.fail("expected a configuration error");
  } catch (error) {
    assert.ok(isEmailNotConnectedError(error));
    assert.match(String(error), /MAILGUN_API_KEY, MAILGUN_DOMAIN/);
  }
});

const stored: AppSettings = {
  allowedEmailDomains: [],
  brandColor: null,
  consentDisclosure: null,
  emailReadyAt: null,
  logoVersion: null,
  organizationName: "Acme Corp",
  part11Mode: false,
  privacyUrl: null,
  requireTwoFactor: false,
  retentionDays: null,
  senderAddress: null,
  sessionIdleMinutes: null,
  sessionMaxHours: null,
  setupCompletedAt: 1_800_000_000,
  signupMode: "domains",
  supportAddress: null,
  termsUrl: null,
};

test("until a sender is saved, mail comes from Mailgun's domain", () => {
  const { senderAddress } = emailAddressesFor(
    resolveSettings(stored, env),
    env,
  );

  assert.match(senderAddress, /<notifications@mg\.example\.test>$/);
});

test("Settings reports Mailgun without asking Resend, and asks for a test email", async () => {
  const settings = resolveSettings(stored, env);

  assert.deepEqual(await getEmailStatus({ env, settings }), {
    mailgunDomain: "mg.example.test",
    senderAddress: "notifications@mg.example.test",
    state: "mailgun",
    tested: false,
  });
  // There is no domain for the app to add: that is done in Mailgun.
  assert.equal((await addEmailDomain({ env, settings })).state, "mailgun");

  const tested = resolveSettings(
    { ...stored, emailReadyAt: 1_800_000_100 },
    env,
  );

  assert.equal(
    ((await getEmailStatus({ env, settings: tested })) as { tested: boolean })
      .tested,
    true,
  );
});

test("missing Mailgun settings are named, not reported as a missing Resend key", async () => {
  const partial = { EMAIL_DRIVER: "mailgun", MAILGUN_API_KEY: "key-test" };

  assert.deepEqual(
    await getEmailStatus({
      env: partial,
      settings: resolveSettings(stored, partial),
    }),
    { state: "mailgun_missing_config", variables: ["MAILGUN_DOMAIN"] },
  );
});

test("the setup notice shows only while Mailgun's settings are missing", () => {
  const settings = resolveSettings(stored, env);

  assert.equal(emailNeedsAttention(settings, env), false);
  assert.equal(
    emailNeedsAttention(settings, { EMAIL_DRIVER: "mailgun" }),
    true,
  );
});

test("attachments are kept within Mailgun's smaller message size", () => {
  const pdf = (megabytes: number) => [
    {
      content: new Uint8Array(megabytes * 1024 * 1024),
      contentType: "application/pdf",
      filename: "contract.pdf",
    },
  ];

  assert.equal(fitsAsAttachments(pdf(18), env), true);
  assert.equal(fitsAsAttachments(pdf(19), env), false);
  assert.equal(fitsAsAttachments(pdf(19), { EMAIL_DRIVER: "resend" }), true);
});
