import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { isDevOrTest } from "../config/env";

/**
 * Transactional e-mail through AWS SES (v2).
 *
 * Configuration (see .env.example):
 *   MAIL_FROM          verified SES sender, e.g. "EduPye <no-reply@edupye.com>"   (required to send)
 *   SES_REGION         SES region, e.g. ap-south-1 (falls back to AWS_REGION)
 * Credentials come from the default AWS provider chain (IAM role on AWS; never hard-coded).
 *
 * When mail is not configured:
 *   - development/test: the message is kept in memory (tests) and a short notice is logged;
 *   - production: sending fails with MailNotConfiguredError (logged by the caller).
 */

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export class MailNotConfiguredError extends Error {
  constructor() {
    super("E-mail sending is not configured (MAIL_FROM / SES_REGION).");
    this.name = "MailNotConfiguredError";
  }
}

/** Messages captured in dev/test when SES is not configured (used by automated tests). */
export const capturedMail: MailMessage[] = [];

let client: SESv2Client | null = null;
let clientRegion = "";

const getConfig = () => {
  const from = (process.env.MAIL_FROM || "").trim();
  const region = (process.env.SES_REGION || process.env.AWS_REGION || "").trim();
  return { from, region, configured: Boolean(from && region) };
};

export const isMailConfigured = (): boolean => getConfig().configured;

export async function sendMail(message: MailMessage): Promise<void> {
  const { from, region, configured } = getConfig();

  if (!configured) {
    if (isDevOrTest()) {
      capturedMail.push(message);
      if (process.env.NODE_ENV !== "test") {
        console.info(`[mail] SES not configured; captured "${message.subject}" for ${message.to} (dev only).`);
      }
      return;
    }
    throw new MailNotConfiguredError();
  }

  if (!client || clientRegion !== region) {
    client = new SESv2Client({ region });
    clientRegion = region;
  }

  await client.send(
    new SendEmailCommand({
      FromEmailAddress: from,
      Destination: { ToAddresses: [message.to] },
      Content: {
        Simple: {
          Subject: { Data: message.subject, Charset: "UTF-8" },
          Body: {
            Text: { Data: message.text, Charset: "UTF-8" },
            Html: { Data: message.html, Charset: "UTF-8" },
          },
        },
      },
    })
  );
}
